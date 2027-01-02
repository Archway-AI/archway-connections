import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AudienceCompileError, evaluateColumnAccess } from "@archwayai/connections-cdp";
import type { SchemaGraph } from "@archwayai/connections-cdp";
import { compareMatchRates } from "@archwayai/connections-sdk";
import { ConsentBlock } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import type { Pool } from "pg";
import { z } from "zod";
import { currentRlsScope, rlsScopeSql, runWithWorkspaceScope, withScopedClient } from "../db/client.ts";
import { inTransaction, nowOf } from "../deps.ts";
import type { Deps } from "../deps.ts";
import { errorFacts } from "../safe-error.ts";
import { seal, sha256Hex, unseal } from "../secrets.ts";
import {
  destinationTypes, emailOnlyDestinations, klaviyoProfileId, readKlaviyoList, sendCohortBatch, validateCohortDestination, validCohortMember,
} from "./cohort-adapters.ts";
import type { CohortDestination, CohortMember } from "./cohort-adapters.ts";
import { MAX_SYNC_BATCHES, runCohortBatch, type ScheduledSync } from "./cohort-schedule.ts";
import { planWorkspaceAudiences } from "./audience-plan.ts";
import type { SavedAudienceRow } from "./audience-plan.ts";
import { loadDataGraph, loadDataGraphBundles, loadDataGraphSnapshot, materializerLockKey, readDataGraphBundle } from "./data-graph.ts";
import { governAdminMutation } from "../governance/routes.ts";

type Client = { query: <T>(text: string, values?: readonly unknown[]) => Promise<{ rows: T[] }> };
type Sync = {
  id: string;
  workspace_id: string;
  audience_id: string;
  destination_type: CohortDestination;
  enabled: boolean;
  name: string;
  sealed_credentials: string;
  config_json: Record<string, unknown>;
  schedule_minutes: number;
  last_synced_at: Date | null;
  last_generation: string;
};
type Entry = {
  id: string;
  profile_id: string;
  sealed_payload: string;
  tiktok_email_accepted: boolean;
  idempotency_key: string;
  action: "add" | "remove";
  attempts: number;
};

const credentials = z.record(z.string().max(64), z.string().min(1).max(16384));
const settings = z.strictObject({
  enabled: z.boolean().optional(),
  name: z.string().trim().min(1).max(128).optional(),
  schedule_minutes: z.number().int().min(1).max(10080).optional(),
  credentials: credentials.optional(),
});
const create = settings.extend({
  audience_id: z.uuid(),
  name: z.string().trim().min(1).max(128),
  destination_type: z.enum(destinationTypes),
  config: z.record(z.string(), z.unknown()),
  credentials,
});
const crm = new Set(["hubspot_list", "salesforce_campaign", "klaviyo_list"]);
const nonAdDestinations = [...crm, "signed_webhook"];
const aad = (ws: string, id: string) => "cohort:" + ws + ":" + id;
const memberAad = (sync: Sync, profile: string) => aad(sync.workspace_id, sync.id) + ":member:" + profile;
const publicSync = (s: Sync) => ({
  sync_id: s.id,
  audience_id: s.audience_id,
  name: s.name,
  destination_type: s.destination_type,
  enabled: s.enabled,
  schedule_minutes: s.schedule_minutes,
  last_synced_at: s.last_synced_at,
  last_generation: Number(s.last_generation),
});

function columns(graph: SchemaGraph, type: CohortDestination, config: Record<string, unknown>) {
  const allowed = (field: string) => evaluateColumnAccess(graph, graph.parentModel, field, "external_sync").allowed;
  if (crm.has(type)) {
    const field = config.external_id_field;
    const meta = typeof field === "string" ? graph.models[graph.parentModel]?.columns[field] : undefined;
    const permitted = typeof field === "string" && meta && ["string", "uuid"].includes(meta.valueType) && allowed(field);
    return [false, false, permitted ? field : null] as const;
  }
  return [allowed("email_hash"), !emailOnlyDestinations.has(type) && allowed("phone_hash"), null] as const;
}

function permittedAudiences(rows: SavedAudienceRow[], graph: SchemaGraph, ws: string, now: string) {
  // Validate references transitively, so a second audience cannot re-export a blocked predicate.
  const plan = planWorkspaceAudiences(rows, graph, ws, now, "external_sync");
  return new Set(plan.filter((a) => a.compiled).map((a) => a.audienceId));
}

// Review needs a stable set of active consumers. Pauses and removals must
// neither block delivery nor wait behind unrelated materialization work.
export function syncReviewLockKey(ws: string): string {
  return `cdp:review-syncs:${ws.toLowerCase()}`;
}

async function canChangeSyncSet(tx: Deps, ws: string, activating: boolean) {
  const key = activating ? materializerLockKey(ws) : syncReviewLockKey(ws);
  const result = await tx.db.execute<{ acquired: boolean }>(activating
    ? sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS acquired`
    : sql`SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) AS acquired`);
  return result.rows[0]?.acquired;
}

async function canActivateAudience(tx: Deps, graph: SchemaGraph, ws: string, audienceId: string) {
  const definitions = await tx.db.execute<SavedAudienceRow>(sql`
    SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id=${ws} AND graph_usable`);
  return permittedAudiences(definitions.rows, graph, ws, nowOf(tx).toISOString()).has(audienceId.toLowerCase());
}

async function activationPolicy(client: Client, graph: SchemaGraph, ws: string, now: string) {
  const definitions = await client.query<SavedAudienceRow>(
    "SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id=$1 AND graph_usable",
    [ws],
  );
  return permittedAudiences(definitions.rows, graph, ws, now);
}

function openSettings(deps: Deps, sync: Sync) {
  return JSON.parse(unseal(sync.sealed_credentials, deps.secretKey, {
    aad: aad(sync.workspace_id, sync.id),
    previousSecretKeys: deps.previousSecretKeys,
  })) as { config: Record<string, unknown>; credentials: Record<string, string> };
}

function consentedCandidates(args: string, recheckOnly: boolean) {
  return `SELECT c.profile_id, permitted.member, c.in_audience, c.digest AS candidate_digest,
      CASE WHEN permitted.member = c.member THEN c.digest
        ELSE encode(sha256(convert_to(c.digest || permitted.member::text, 'UTF8')), 'hex') END AS digest
    FROM (VALUES (${args})) AS cfg(ws,audience,as_of,email,phone,external_field,sid,requires_ads)
    CROSS JOIN LATERAL cdp_sync_candidates(cfg.ws,cfg.audience,cfg.as_of,cfg.email,cfg.phone,cfg.external_field,cfg.sid,${recheckOnly}) c
    CROSS JOIN LATERAL (
      SELECT c.member WHERE NOT cfg.requires_ads
      UNION ALL
      SELECT jsonb_object_agg(field.key,ep.address_hash)
      FROM (VALUES ('email_hash','email'),('phone_hash','sms')) field(key,channel)
      JOIN cdp_channel_endpoints ep ON ep.workspace_id=cfg.ws AND ep.profile_id=c.profile_id
        AND ep.channel=field.channel AND ep.address_hash=c.member->>field.key AND ep.status='active'
      CROSS JOIN LATERAL (
        SELECT l.status,l.effective_at FROM cdp_effective_consent l
        WHERE l.workspace_id=cfg.ws AND l.profile_id=c.profile_id AND l.channel='ads'
          AND l.purpose='marketing' AND l.effective_at<=cfg.as_of
          AND (l.endpoint_id IS NULL OR l.endpoint_id=ep.endpoint_id)
        ORDER BY l.effective_at DESC,(l.status='subscribed') LIMIT 1
      ) ad
      WHERE cfg.requires_ads AND ad.status='subscribed' AND NOT EXISTS (
          SELECT 1 FROM consent_withdrawal_times w
          WHERE w.workspace_id=cfg.ws AND w.scope<>'marketing' AND w.effective_at BETWEEN ad.effective_at AND cfg.as_of
            AND ((left(w.person_key,4)='uid:' AND lower(btrim(substr(w.person_key,5)))=c.profile_id::text) OR EXISTS (
              SELECT 1 FROM cdp_identities i WHERE i.workspace_id=cfg.ws AND i.profile_id=c.profile_id
                AND CASE i.id_type
                  WHEN 'email_hash' THEN w.person_key='em:'||i.id_value_norm
                  WHEN 'phone_hash' THEN w.person_key='ph:'||i.id_value_norm
                  WHEN 'instance_id' THEN left(w.person_key,4)='iid:' AND btrim(substr(w.person_key,5))=i.id_value_norm
                  ELSE left(w.person_key,4)='uid:' AND (btrim(substr(w.person_key,5))=i.id_value_norm OR
                    (i.id_value_norm ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
                      AND lower(btrim(substr(w.person_key,5)))=lower(i.id_value_norm)))
                END
            ))
        )
    ) permitted WHERE permitted.member IS NOT NULL`;
}

const candidateArgs = "$1::uuid,$2::uuid,$3::timestamptz,$4::boolean,$5::boolean,$6::text,$7::uuid,$8::boolean";
const boundCandidates = consentedCandidates(candidateArgs, false);
const recheckedCandidates = consentedCandidates(candidateArgs, true);
const scheduledCandidates = consentedCandidates(`s.workspace_id,s.audience_id,$1::timestamptz,
  (s.config_json->>'allow_email')::boolean,(s.config_json->>'allow_phone')::boolean,
  s.config_json->>'external_id_field',s.id,s.destination_type <> ALL($2::text[])`, true);

// cdp_recheck_member compares the original candidate digest. The add receipt tracks
// the actual identifiers sealed for delivery, which an endpoint grant can narrow.
function priorMembers(workspace: string, sync: string, requiresAds: string) {
  return `SELECT m.profile_id, CASE WHEN ${requiresAds} THEN coalesce(a.payload_digest,'') ELSE m.payload_digest END AS payload_digest
    FROM cdp_sync_members m
    LEFT JOIN (
      SELECT DISTINCT ON (profile_id) profile_id,payload_digest FROM cdp_cohort_outbox
      WHERE ${requiresAds} AND workspace_id=${workspace} AND sync_id=${sync} AND action='add'
      ORDER BY profile_id,generation DESC
    ) a USING(profile_id)
    WHERE m.workspace_id=${workspace} AND m.sync_id=${sync}`;
}

const boundMembers = priorMembers("$1", "$7", "$8::boolean");
const scheduledMembers = priorMembers("s.workspace_id", "s.id", "s.destination_type <> ALL($2::text[])");

/** Run in the materializer's transaction, including when router events are disabled. */
export async function reconcileCohorts(client: Client, deps: Deps, ws: string, graph: SchemaGraph, now: string) {
  const syncs = await client.query<Sync>(
    "SELECT * FROM cdp_audience_syncs WHERE workspace_id=$1 AND enabled ORDER BY id FOR UPDATE",
    [ws],
  );
  if (!syncs.rows.length) return;
  const permitted = await activationPolicy(client, graph, ws, now);
  for (const sync of syncs.rows) {
    if (!permitted.has(sync.audience_id)) {
      await client.query(
        `SELECT cdp_remove_members($1,$2,ARRAY(
        SELECT profile_id FROM cdp_sync_members WHERE workspace_id=$1 AND sync_id=$2),true,$3)`,
        [ws, sync.id, now],
      );
      continue;
    }
    // Publish the input keys in the same transaction as the membership,
    // even if the new definition produces no changes to the delivered set.
    const identifiers = columns(graph, sync.destination_type, sync.config_json);
    const [allow_email, allow_phone] = identifiers;
    await client.query(
      `WITH snapshot AS MATERIALIZED (
         SELECT $3::jsonb || jsonb_build_object('verified_consent_inputs',
           cdp_sync_consent_inputs($1,$4)) AS settings
       )
       UPDATE cdp_audience_syncs SET config_json=config_json || snapshot.settings
       FROM snapshot WHERE workspace_id=$1 AND id=$2 AND config_json IS DISTINCT FROM (config_json || snapshot.settings)`,
      [ws, sync.id, JSON.stringify({ allow_email, allow_phone }), sync.audience_id],
    );
    const diff = await client.query<{
      profile_id: string; member: CohortMember | null; candidate_digest: string; digest: string; existed: boolean; urgent: boolean;
    }>(
      `WITH desired AS (${boundCandidates}), prior AS (${boundMembers})
       SELECT profile_id, CASE WHEN d.in_audience THEN d.member END AS member, d.candidate_digest, d.digest,
         p.payload_digest IS NOT NULL AS existed, d.digest IS NULL OR d.digest <> p.payload_digest AS urgent
       FROM desired d FULL JOIN prior p USING(profile_id)
       WHERE (CASE WHEN d.in_audience THEN d.digest END) IS DISTINCT FROM p.payload_digest ORDER BY profile_id`,
      [ws, sync.audience_id, now, ...identifiers, sync.id, !nonAdDestinations.includes(sync.destination_type)],
    );
    for (const urgent of [true, false]) {
      const removals = diff.rows.filter((r) => r.existed && r.urgent === urgent).map((r) => r.profile_id);
      if (removals.length) await client.query("SELECT cdp_remove_members($1,$2,$3,$4,$5)", [ws, sync.id, removals, urgent, now]);
    }
    const adds = diff.rows.filter((r) => r.member).map((r) => ({
      pid: r.profile_id,
      candidate_digest: r.candidate_digest,
      digest: r.digest,
      sealed: seal(JSON.stringify(r.member), deps.secretKey, { aad: memberAad(sync, r.profile_id) }),
    }));
    if (!adds.length) continue;
    await client.query(
      `WITH generation AS (
         UPDATE cdp_audience_syncs SET last_generation=last_generation+1 WHERE workspace_id=$1 AND id=$2
         RETURNING last_generation AS gen
       ), additions AS (
         SELECT * FROM jsonb_to_recordset($4::jsonb) AS a(pid uuid,sealed text,candidate_digest text,digest text)
       ), members AS (
         INSERT INTO cdp_sync_members(workspace_id,sync_id,audience_id,profile_id,sealed_payload,payload_digest)
         SELECT $1,$2,$3,pid,sealed,candidate_digest FROM additions RETURNING *
       ), delta AS (
         SELECT m.*,a.digest,gen,concat_ws(':',workspace_id,sync_id,audience_id,profile_id,gen,'add') AS k
         FROM members m JOIN additions a ON m.profile_id=a.pid CROSS JOIN generation
       )
       INSERT INTO cdp_cohort_outbox(workspace_id,event_id,payload_json,sync_id,audience_id,profile_id,
         generation,action,idempotency_key,priority,status,next_attempt_at,sealed_payload,payload_digest,created_at,updated_at)
       SELECT workspace_id,k,'{}',sync_id,audience_id,profile_id,gen,'add',k,'normal','pending',$5,sealed_payload,digest,$5,$5 FROM delta`,
      [ws, sync.id, sync.audience_id, JSON.stringify(adds), now],
    );
  }
}

export async function revokeCohorts(tx: Deps, ws: string, ids: readonly string[]) {
  if (!ids.length) return;
  const run = () => tx.db.execute(sql`SELECT cdp_revoke_members(${ws}::uuid,${sql.param(ids)}::uuid[],${nowOf(tx).toISOString()}::timestamptz)`);
  if (currentRlsScope()) await run();
  else await runWithWorkspaceScope(ws, run);
}

// A changed digest revokes the old identifiers just like a missing profile.
// Set difference evaluates eligibility once per sync. With stale statistics,
// a correlated left join can run the whole permission check once per member.
function invalidMembers(members: string, rechecked: string) {
  return `SELECT profile_id, payload_digest FROM (${members}) m
    EXCEPT
    SELECT profile_id, digest FROM (${rechecked}) c WHERE in_audience`;
}

// An unpublished graph holds additions, including retries. Let explicit
// removals drain and preserve the schedule for the next verified snapshot.
const published = (workspace: string) =>
  `NOT EXISTS (SELECT 1 FROM cdp_data_graphs g WHERE g.workspace_id=${workspace} AND NOT g.audiences_ready)`;

// The transaction holds the sync lock through one bounded request. Revocation
// either wins before the claim or follows this send with an ordered removal.
// A crash rolls the lease back and replays with the same idempotency key.
async function sendNext(client: Client, deps: Deps, sync: Sync, regularDue: boolean, urgentOnly: boolean) {
  const ws = sync.workspace_id;
  const now = nowOf(deps).toISOString();
  const { graph } = await loadDataGraphSnapshot(client, ws);
  const permitted = await activationPolicy(client, graph, ws, now);
  const identifiers = permitted.has(sync.audience_id) && sync.enabled
    ? columns(graph, sync.destination_type, sync.config_json)
    : [false, false, null];
  const invalid = await client.query<{ profile_id: string }>(
    invalidMembers(boundMembers, recheckedCandidates),
    [ws, sync.audience_id, now, ...identifiers, sync.id, !nonAdDestinations.includes(sync.destination_type)],
  );
  if (invalid.rows.length) {
    await client.query("SELECT cdp_remove_members($1,$2,$3,true,$4)", [
      ws,
      sync.id,
      invalid.rows.map((r) => r.profile_id),
      now,
    ]);
  }
  const { rows } = await client.query<Entry>(
    `WITH due AS (
      SELECT o.* FROM cdp_cohort_outbox o
      WHERE o.workspace_id=$1 AND o.sync_id=$2 AND o.status='pending' AND o.next_attempt_at <= $3
        AND (o.action='remove' OR ($4 AND ${published('$1')}))
        -- Keep the same eligible batch for the first send and every retry.
        -- Urgency decides which batch can start, not which members it contains.
        AND ($5 OR o.priority='urgent' OR o.attempts>0)
        AND NOT EXISTS (SELECT 1 FROM cdp_cohort_outbox prev
          WHERE prev.workspace_id=o.workspace_id AND prev.sync_id=o.sync_id AND prev.profile_id=o.profile_id
            AND prev.generation<o.generation AND prev.status IN ('pending','leased'))
      ORDER BY priority DESC, next_attempt_at, generation, id LIMIT 100 FOR UPDATE SKIP LOCKED
    ), first_due AS (
      SELECT action,generation,attempts FROM due WHERE NOT $6 OR priority='urgent'
      ORDER BY priority DESC,next_attempt_at,generation,id LIMIT 1
    )
    UPDATE cdp_cohort_outbox o SET status='leased', attempts=o.attempts+1, updated_at=$3
    FROM due d JOIN first_due USING(action,generation,attempts) WHERE d.id=o.id
    RETURNING o.id,o.profile_id,o.idempotency_key,o.sealed_payload,o.action,o.attempts,
      o.payload_json @> '{"tiktok_email_accepted":true}'::jsonb AS tiktok_email_accepted`,
    [ws, sync.id, now, sync.enabled, regularDue, urgentOnly],
  );
  if (!rows.length) return null;
  rows.sort((a, b) => a.id.localeCompare(b.id));
  const first = rows[0]!;
  // Isolate invalid bindings inside a generation. A malformed contact must
  // never prevent an unrelated member's opt-out from reaching its destination.
  const batch: { id: string; member: CohortMember }[] = [];
  for (const row of rows) {
    try {
      const member = {
        ...JSON.parse(unseal(row.sealed_payload, deps.secretKey, {
          aad: memberAad(sync, row.profile_id),
          previousSecretKeys: deps.previousSecretKeys,
        })) as CohortMember,
        idempotency_key: sha256Hex(row.idempotency_key),
      };
      if (sync.destination_type === "tiktok_custom_audience" && row.tiktok_email_accepted) delete member.email_hash;
      if (!validCohortMember(sync.destination_type, member)) continue;
      batch.push({ id: row.id, member });
    } catch {
      // Unreadable ciphertext takes the same bounded retry path as an invalid binding.
    }
  }
  const accepted: string[] = [];
  const pendingPhoneIds: string[] = [];
  if (batch.length) {
    let emailAccepted = false;
    try {
      const settings = openSettings(deps, sync);
      if (crm.has(sync.destination_type) && settings.config.external_id_field !== sync.config_json.external_id_field) {
        throw new Error("Cohort binding mismatch");
      }
      await sendCohortBatch({
        ...settings,
        destination: sync.destination_type,
        action: first.action,
        members: batch.map(({ member }) => member),
        onTikTokEmailAccepted: () => { emailAccepted = true; },
        loopbackOrigin: deps.cohortLoopbackOrigin,
        shadowFence: deps.shadowFence,
        fetch: deps.fetch,
      });
      accepted.push(...batch.map(({ id }) => id));
    } catch {
      if (emailAccepted) {
        for (const { id, member } of batch) {
          if (!member.email_hash) continue;
          if (member.phone_hash) pendingPhoneIds.push(id);
          else accepted.push(id);
        }
      }
    }
  }
  const failed: "dead_letter" | "pending" = first.attempts >= 5 ? "dead_letter" : "pending";
  const next = new Date(Date.parse(now) + Math.min(3600, 30 * 2 ** (first.attempts - 1)) * 1000);
  await client.query(
    `UPDATE cdp_cohort_outbox SET status=CASE WHEN id=ANY($1::uuid[]) THEN 'delivered' ELSE $2 END,
      next_attempt_at=$3, updated_at=$4,
      delivered_at=CASE WHEN id=ANY($1::uuid[]) THEN $4::timestamptz END,
      sealed_payload=CASE WHEN id=ANY($1::uuid[]) THEN NULL ELSE sealed_payload END,
      payload_json=CASE WHEN id=ANY($8::uuid[]) THEN payload_json || '{"tiktok_email_accepted":true}'::jsonb
        WHEN id=ANY($1::uuid[]) THEN payload_json - 'tiktok_email_accepted' ELSE payload_json END,
      last_error=CASE WHEN id=ANY($1::uuid[]) THEN NULL ELSE 'delivery_failed' END
      WHERE workspace_id=$5 AND sync_id=$6 AND id=ANY($7::uuid[])`,
    [accepted, failed, next, now, ws, sync.id, rows.map((r) => r.id), pendingPhoneIds],
  );
  return { delivered: accepted.length, failureStatus: failed, failures: rows.length - accepted.length } as const;
}

export async function runCohortSync(deps: Deps, ws: string, id: string, trigger: "manual" | "cron" = "manual") {
  const result = await drainCohortSync(deps, ws, id, trigger, MAX_SYNC_BATCHES);
  return result?.counts ?? null;
}

async function drainCohortSync(deps: Deps, ws: string, id: string, trigger: "manual" | "cron" | "urgent" | "removals", budget: number) {
  return runWithWorkspaceScope(ws, async () => {
    // A due run can span multiple transactions. An urgent-only wake-up never
    // advances the regular schedule or sends newly queued normal work early.
    const urgentOnly = trigger === "urgent";
    const removalsOnly = trigger === "removals";
    let regularDue: boolean | undefined;
    const counts = { delivered: 0, pending: 0, dead_letter: 0 };
    const scopeSql = rlsScopeSql({ kind: "workspace", workspaceId: ws });
    const client = await (deps.db.$client as Pool).connect();
    let inTx = false;
    let broken = false;
    try {
      let remaining = budget;
      while (remaining > 0) {
        await client.query(`BEGIN; ${scopeSql}`);
        inTx = true;
        const result = await client.query<Sync>(
          "SELECT * FROM cdp_audience_syncs WHERE workspace_id=$1 AND id=$2 FOR UPDATE SKIP LOCKED",
          [ws, id],
        );
        const sync = result.rows[0];
        if (!sync) {
          // Check existence inside the workspace-scoped transaction before rolling back so lock contention
          // does not run an unscoped query (which would fail closed under FORCE RLS and return a false 404).
          const found = await client.query("SELECT 1 FROM cdp_audience_syncs WHERE workspace_id=$1 AND id=$2", [ws, id]);
          await client.query("ROLLBACK");
          inTx = false;
          if (removalsOnly && remaining < budget) break;
          return found.rowCount ? { counts, remaining: 0, lockedBeforeStart: remaining === budget } : null;
        }
        // A resume can commit between batches. Keep the receipt for work already committed.
        if (removalsOnly && sync.enabled) {
          await client.query("ROLLBACK");
          inTx = false;
          if (remaining < budget) break;
          return { counts, remaining: 0, conflict: "sync_not_paused" };
        }
        const checkedAt = nowOf(deps);
        regularDue ??= trigger === "manual" || removalsOnly || !sync.last_synced_at ||
          sync.last_synced_at.getTime() + sync.schedule_minutes * 60_000 <= checkedAt.getTime();
        const sent = await sendNext(client, deps, sync, regularDue, urgentOnly);
        if (regularDue && !urgentOnly && !removalsOnly) {
          await client.query(`UPDATE cdp_audience_syncs SET last_synced_at=$3 WHERE workspace_id=$1 AND id=$2 AND ${published('$1')}`, [ws, id, checkedAt]);
        }
        await client.query("COMMIT");
        inTx = false;
        if (!sent) break;
        remaining--;
        counts.delivered += sent.delivered;
        counts[sent.failureStatus] += sent.failures;
      }
      return { counts, remaining };
    } catch (error) {
      if (inTx) {
        try {
          await client.query("ROLLBACK");
        } catch {
          broken = true;
        }
      } else {
        broken = true;
      }
      throw error;
    } finally {
      client.release(broken);
    }
  });
}

// A legacy definition edit can revoke export permission without changing
// the cached membership or the consent digest. Saving an unchanged default
// graph can mark it ready without a rebuild. Recheck policy once per workspace
// with prior members, independently of readiness, before assigning slots.
async function checkSyncPolicies(client: Client, now: string) {
  const pending = await client.query<{ workspace_id: string; id: string; audience_id: string; has_members: boolean }>(`
    WITH placements AS MATERIALIZED (
      SELECT s.workspace_id, s.id, s.audience_id, EXISTS (
        SELECT 1 FROM cdp_sync_members m WHERE m.workspace_id=s.workspace_id AND m.sync_id=s.id
      ) AS has_members
      FROM cdp_audience_syncs s
    )
    SELECT * FROM placements s
    WHERE s.has_members OR EXISTS (
      -- An explicit removal can outlive the last member. Check its workspace
      -- before LIMIT so failed claims cannot crowd out healthy withdrawals.
      SELECT 1 FROM cdp_cohort_outbox o WHERE o.workspace_id=s.workspace_id AND o.sync_id=s.id
        AND o.action='remove' AND o.status='pending' AND o.next_attempt_at<=$1
    )`, [now]);
  const revoked: { workspace_id: string; id: string }[] = [];
  const invalidGraphs: string[] = [];
  const placements = Map.groupBy(pending.rows, row => row.workspace_id);
  const workspaces = [...placements.keys()];
  const batchSize = 64;
  for (let start = 0; start < workspaces.length; start += batchSize) {
    const bundles = await loadDataGraphBundles(client, workspaces.slice(start, start + batchSize));
    const graphs = new Map<string, SchemaGraph>();
    for (const bundle of bundles) {
      const ws = bundle.workspace_id;
      try {
        const { graph } = readDataGraphBundle(bundle);
        if (placements.get(ws)!.some(sync => sync.has_members)) graphs.set(ws, graph);
      } catch (error) {
        if (!(error instanceof AudienceCompileError)) throw error;
        invalidGraphs.push(ws);
      }
    }
    if (!graphs.size) continue;

    const definitions = await client.query<SavedAudienceRow & { workspace_id: string }>(
      "SELECT workspace_id, audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id=ANY($1::uuid[]) AND graph_usable",
      [[...graphs.keys()]],
    );
    const byWorkspace = Map.groupBy(definitions.rows, row => row.workspace_id);
    for (const [ws, graph] of graphs) {
      const allowed = permittedAudiences(byWorkspace.get(ws) ?? [], graph, ws, now);
      for (const sync of placements.get(ws)!) {
        if (sync.has_members && !allowed.has(sync.audience_id)) revoked.push({ workspace_id: ws, id: sync.id });
      }
    }
  }
  return { revoked, invalidGraphs };
}

export async function runDueCohortSyncs(deps: Deps) {
  const now = nowOf(deps).toISOString();
  const due = await withScopedClient(deps.db, { kind: "system" }, async client => {
    const { revoked, invalidGraphs } = await checkSyncPolicies(client, now);
    const { rows } = await client.query<ScheduledSync>(`
      WITH candidates AS (
        SELECT s.workspace_id, s.id, o.priority, o.next_attempt_at FROM cdp_audience_syncs s
        JOIN cdp_cohort_outbox o ON o.workspace_id=s.workspace_id AND o.sync_id=s.id
        WHERE o.status='pending' AND o.next_attempt_at<=$1
          AND (o.action='remove' OR ${published('s.workspace_id')})
          AND (o.priority='urgent' OR o.attempts>0 OR s.last_synced_at IS NULL
            OR s.last_synced_at+make_interval(mins=>s.schedule_minutes)<=$1)
        UNION ALL
        SELECT workspace_id,id,'urgent',NULL::timestamptz
        FROM jsonb_to_recordset($3::jsonb) AS revoked(workspace_id uuid, id uuid)
        UNION ALL
        -- Look at live permission even on an idle sync. Router withdrawals and
        -- ledger decisions can become effective long after their original write.
        SELECT s.workspace_id,s.id,'urgent',NULL::timestamptz FROM cdp_audience_syncs s
        WHERE EXISTS (${invalidMembers(scheduledMembers, scheduledCandidates)})
      ), due AS (
        SELECT workspace_id, id, max(priority) AS priority, bool_or(priority='normal') AS has_normal,
          bool_or(priority='urgent' AND next_attempt_at IS NOT NULL) AS queued_withdrawal,
          coalesce(min(next_attempt_at) FILTER (WHERE priority='urgent'), min(next_attempt_at), $1) AS due_at
        FROM candidates WHERE workspace_id <> ALL($4::uuid[])
        GROUP BY workspace_id, id
      ), ranked AS (
        -- A live consent check has no persisted due time. Reserve a turn
        -- for each source so fresh queued work cannot crowd it out forever.
        SELECT *, row_number() OVER (
          PARTITION BY priority, queued_withdrawal ORDER BY due_at, id
        ) = 1 AS reserved FROM due
      )
      -- A reservation already uses that workspace's turn. Only a workspace
      -- leading both sources can take two slots before other workspaces.
      SELECT workspace_id, id, priority, has_normal,
        lead(id) OVER turn AS sibling_id, lead(has_normal) OVER turn AS sibling_has_normal
      FROM ranked
      WINDOW turn AS (PARTITION BY workspace_id, priority ORDER BY reserved DESC, due_at, id)
      ORDER BY priority DESC, reserved DESC, row_number() OVER turn, due_at, id
      LIMIT 25`, [now, nonAdDestinations, JSON.stringify(revoked), invalidGraphs]);
    return { rows, invalidCount: invalidGraphs.length };
  }, { setupSql: ["SET LOCAL jit = off"] });
  const failed = await runCohortBatch(due.rows, async (sync, budget) => {
    const trigger = sync.priority === "urgent" ? "urgent" : "cron";
    return (await drainCohortSync(deps, sync.workspace_id, sync.id, trigger, budget)) ?? undefined;
  }, (sync, cause) => {
    deps.log?.({
      level: "warn", msg: "scheduled cohort sync failed", workspace_id: sync.workspace_id,
      sync_id: sync.id, phase: sync.priority, ...errorFacts(cause),
    });
  });
  const result = { attempted: due.rows.length, failed };
  if (!due.invalidCount) return result;
  deps.log?.({ level: "warn", msg: "cohort sync held for invalid data graph", invalid_graph_workspaces: due.invalidCount });
  return { ...result, invalid_graph_workspaces: due.invalidCount };
}

const matchTarget = z.strictObject({
  workspaceId: z.uuid(), audienceId: z.uuid(), syncId: z.uuid(),
  accountId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  provider: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  region: z.string().regex(/^[a-z0-9-]{2,32}$/),
  revision: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/),
});
type MatchTarget = z.infer<typeof matchTarget>;
const assignment = z.strictObject({
  subject: z.uuid(), arm: z.enum(["treatment", "holdout"]), consent: ConsentBlock, suppressed: z.boolean(),
});
const roster = z.strictObject({ asOf: z.iso.datetime(), assignments: z.array(assignment).max(100_000) });
const receipt = z.strictObject({
  target: matchTarget, asOf: z.iso.datetime(),
  outcomes: z.array(z.strictObject({
    subject: z.uuid(), match: z.enum(["matched", "unmatched", "unobservable"]), exposed: z.boolean(),
  })).max(100_000),
});
export type CohortMatchReader = {
  target: MatchTarget;
  read: (asOf: string) => Promise<unknown>;
};

function sameTarget(a: MatchTarget, b: MatchTarget) {
  return a.workspaceId === b.workspaceId && a.audienceId === b.audienceId && a.syncId === b.syncId &&
    a.accountId === b.accountId && a.provider === b.provider && a.region === b.region && a.revision === b.revision;
}

/**
 * Read a pre-existing account snapshot. The host owns the grants, assignment and consent at the cutoff.
 * A provider supplies only match and exposure outcomes. No roster or identifiers go to the reader.
 */
export async function readCohortMatchReport(
  deps: Deps, readers: readonly CohortMatchReader[], requested: MatchTarget, snapshot: z.infer<typeof roster>,
) {
  const target = matchTarget.parse(requested);
  function approvedReader() {
    const eligible = readers.filter(r => sameTarget(r.target, target));
    if (eligible.length !== 1) throw new Error("Cohort measurement target is not uniquely approved");
    return eligible[0]!;
  }
  const reader = approvedReader();
  const { asOf, assignments } = roster.parse(snapshot);
  const subjects = new Set(assignments.map(row => row.subject.toLowerCase()));
  if (subjects.size !== assignments.length) throw new Error("Duplicate cohort assignment");
  const { workspaceId, syncId, audienceId, accountId, ...provider } = target;
  const scope = () => runWithWorkspaceScope(workspaceId, () => deps.db.execute(sql`
    SELECT 1 FROM cdp_audience_syncs
    WHERE workspace_id=${workspaceId} AND id=${syncId} AND audience_id=${audienceId}
      AND (SELECT count(*) FROM cdp_profiles WHERE workspace_id=${workspaceId}
        AND profile_id = ANY(${sql.param([...subjects])}::uuid[])) = ${subjects.size}`));
  if ((await scope()).rowCount !== 1) throw new Error("Cohort measurement scope mismatch");
  // Both scope verification and remote reads yield to the host. A revoked or replaced reader
  // can neither start a lookup nor release results from an earlier grant.
  if (approvedReader() !== reader) throw new Error("Cohort measurement reader changed");
  let raw: unknown;
  try {
    raw = await reader.read(asOf);
  } catch {
    throw new Error("Cohort measurement lookup failed");
  }
  if ((await scope()).rowCount !== 1) throw new Error("Cohort measurement scope mismatch");
  const result = receipt.safeParse(raw);
  if (approvedReader() !== reader) throw new Error("Cohort measurement reader changed");
  if (!result.success || result.data.asOf !== asOf || !sameTarget(result.data.target, target)) {
    throw new Error("Cohort measurement receipt mismatch");
  }
  const outcomes = new Map(result.data.outcomes.map(row => [row.subject.toLowerCase(), row]));
  if (outcomes.size !== subjects.size || outcomes.size !== result.data.outcomes.length) {
    throw new Error("Cohort measurement requires one outcome per assignment");
  }
  const observations = assignments.map(row => {
    const outcome = outcomes.get(row.subject.toLowerCase());
    if (!outcome) throw new Error("Missing cohort measurement outcome");
    return { ...row, match: outcome.match, exposed: outcome.exposed };
  });
  const source = { workspaceId, ...provider };
  return { syncId, audienceId, accountId, ...compareMatchRates([source], { ...source, asOf, observations }) };
}

const maxLocalMembers = 10_000;
const listMember = z.strictObject({ external_id: klaviyoProfileId });
type ListSnapshot = Sync & {
  members: { profile_id: string; sealed_payload: string }[];
  pending: number;
  dead_letter: number;
};

// One statement captures the sync, its sealed membership and the unsettled work at one database snapshot.
async function listSnapshot(deps: Deps, workspace: string, id: string) {
  const result = await deps.db.execute<ListSnapshot>(sql`
    SELECT s.*, s.xmin::text AS sync_version, jobs.*,
      (SELECT coalesce(json_agg(m ORDER BY m.profile_id),'[]') FROM (
        SELECT profile_id, sealed_payload, payload_digest FROM cdp_sync_members
        WHERE workspace_id=s.workspace_id AND sync_id=s.id ORDER BY profile_id LIMIT ${maxLocalMembers + 1}
      ) m) AS members
    FROM cdp_audience_syncs s
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE status IN ('pending','leased'))::int AS pending,
             count(*) FILTER (WHERE status='dead_letter')::int AS dead_letter,
             count(*) FILTER (WHERE status='leased')::int AS leased,
             sum(attempts)::text AS attempts, max(updated_at)::text AS last_change
      FROM cdp_cohort_outbox WHERE workspace_id=s.workspace_id AND sync_id=s.id AND status<>'delivered'
    ) jobs
    WHERE s.workspace_id=${workspace} AND s.id=${id} AND s.destination_type='klaviyo_list'`);
  return result.rows[0];
}

function openListSnapshot(deps: Deps, sync: ListSnapshot) {
  const settings = openSettings(deps, sync);
  validateCohortDestination("klaviyo_list", settings.config, settings.credentials, deps.cohortLoopbackOrigin);
  const field = settings.config.external_id_field;
  if (typeof field !== "string" || !field || field !== sync.config_json.external_id_field) throw new Error();
  const expected = new Set<string>();
  for (const row of sync.members) {
    const payload = unseal(row.sealed_payload, deps.secretKey, {
      aad: memberAad(sync, row.profile_id),
      previousSecretKeys: deps.previousSecretKeys,
    });
    expected.add(listMember.parse(JSON.parse(payload)).external_id);
  }
  return { expected, settings };
}

export function mountCohortRoutes(admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>) {
  const path = "/workspaces/:ws/cdp/audience-syncs";
  admin.get(path, async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const result = await deps.db.execute<Sync>(sql`SELECT * FROM cdp_audience_syncs WHERE workspace_id=${w.id} ORDER BY id`);
    return c.json(result.rows.map(publicSync));
  });
  admin.get(`${path}/:syncId/klaviyo-membership`, async (c) => {
    c.header("Cache-Control", "no-store");
    if (c.req.method !== "GET" || new URL(c.req.url).search || c.req.raw.body ||
        c.req.header("transfer-encoding") || (c.req.header("content-length") ?? "0") !== "0") {
      return c.json({ error: "invalid_request" }, 400);
    }
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("syncId");
    if (!w || !z.uuid().safeParse(id).success) return c.json({ error: "not_found" }, 404);
    const sync = await listSnapshot(deps, w.id, id);
    if (!sync) return c.json({ error: "not_found" }, 404);
    if (sync.members.length > maxLocalMembers) return c.json({ error: "membership_limit" }, 422);
    let local;
    try {
      local = openListSnapshot(deps, sync);
    } catch {
      return c.json({ error: "membership_unavailable" }, 409);
    }
    let remote;
    try {
      remote = await readKlaviyoList({
        ...local.settings, loopbackOrigin: deps.cohortLoopbackOrigin, shadowFence: deps.shadowFence,
      }, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(12_000)]));
    } catch {
      return c.json({ error: "membership_read_failed" }, 502);
    }
    if (remote.error) return c.json({ error: remote.error }, remote.error === "membership_limit" ? 422 : 409);
    if (!isDeepStrictEqual(sync, await listSnapshot(deps, w.id, id))) return c.json({ error: "membership_changed" }, 409);
    const expected = local.expected.size;
    const observed = remote.members.size;
    const matched = local.expected.intersection(remote.members).size;
    return c.json({
      sync_id: sync.id, checked_at: nowOf(deps).toISOString(), expected, observed, matched,
      missing: expected - matched, other: observed - matched, pages: remote.pages,
      pending: sync.pending, dead_letter: sync.dead_letter,
    });
  });
  admin.post(path, async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const parsed = create.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_sync" }, 400);
    const { config, credentials, destination_type: type, ...body } = parsed.data;
    try {
      validateCohortDestination(type, config, credentials, deps.cohortLoopbackOrigin);
    } catch {
      return c.json({ error: "invalid_destination" }, 400);
    }
    const id = randomUUID();
    const sealed = seal(JSON.stringify({ config, credentials }), deps.secretKey, { aad: aad(w.id, id) });
    const runCreate = () => inTransaction(deps, async (tx) => {
      await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(w.id)}, 0))`);
      const { graph } = await loadDataGraph(tx.db, w.id);
      const [allow_email, allow_phone, external_id_field] = columns(graph, type, config);
      if (!allow_email && !allow_phone && !external_id_field) return c.json({ error: "identifiers_disallowed" }, 400);
      if (!(await canActivateAudience(tx, graph, w.id, body.audience_id))) {
        return c.json({ error: "audience_disallowed" }, 400);
      }
      const publicConfig = { allow_email, allow_phone, external_id_field };
      const result = await tx.db.execute<Sync>(sql`INSERT INTO cdp_audience_syncs
      (id,workspace_id,audience_id,name,destination_type,config_json,sealed_credentials,enabled,schedule_minutes)
      SELECT ${id},workspace_id,audience_id,${body.name},${type},${JSON.stringify(publicConfig)}::jsonb,${sealed},${body.enabled ?? true},${
        body.schedule_minutes ?? 60
      }
      FROM cdp_audiences WHERE workspace_id=${w.id} AND audience_id=${body.audience_id}
      ON CONFLICT DO NOTHING RETURNING *`);
      return result.rows[0] ? c.json(publicSync(result.rows[0]), 201) : c.json({ error: "sync_conflict" }, 409);
    });
    if ((body.enabled ?? true) === true) {
      return governAdminMutation(
        c,
        deps,
        {
          workspaceId: w.id,
          actionType: "connections.audience_sync.activate",
          riskTier: "high",
          summary: `Activate audience sync to ${type}`,
          impactPreview: { audience_id: body.audience_id, destination_type: type, enabled: true },
        },
        runCreate,
      );
    }
    return runCreate();
  });
  admin.patch(`${path}/:syncId`, async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("syncId");
    if (!w || !z.uuid().safeParse(id).success) return c.json({ error: "not_found" }, 404);
    const body = settings.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_sync" }, 400);
    const runPatch = async () => {
      const updated = await inTransaction(deps, async (tx) => {
        if (body.data.enabled !== undefined && !await canChangeSyncSet(tx, w.id, body.data.enabled)) {
          return "audiences_busy";
        }
        const found = await tx.db.execute<Sync>(sql`SELECT * FROM cdp_audience_syncs WHERE workspace_id=${w.id} AND id=${id} FOR UPDATE`);
        const sync = found.rows[0];
        if (!sync) return null;
        if (body.data.enabled === true) {
          const { graph } = await loadDataGraph(tx.db, w.id);
          if (!(await canActivateAudience(tx, graph, w.id, sync.audience_id))) return "audience_disallowed";
        }
        let sealed = sync.sealed_credentials;
        if (body.data.credentials) {
          let config: Record<string, unknown>;
          try {
            config = openSettings(deps, sync).config;
            validateCohortDestination(sync.destination_type, config, body.data.credentials, deps.cohortLoopbackOrigin);
          } catch {
            return "invalid";
          }
          sealed = seal(JSON.stringify({ config, credentials: body.data.credentials }), deps.secretKey, { aad: aad(w.id, sync.id) });
        }
        if (body.data.enabled === false) {
          await tx.db.execute(sql`SELECT cdp_remove_members(${w.id},${id}, ARRAY(
            SELECT profile_id FROM cdp_sync_members WHERE workspace_id=${w.id} AND sync_id=${id}),true,${nowOf(tx).toISOString()})`);
        }
        const result = await tx.db.execute<Sync>(sql`UPDATE cdp_audience_syncs SET enabled=${body.data.enabled ?? sync.enabled},
          name=${body.data.name ?? sync.name}, schedule_minutes=${body.data.schedule_minutes ?? sync.schedule_minutes},
          sealed_credentials=${sealed} WHERE workspace_id=${w.id} AND id=${id} RETURNING *`);
        return result.rows[0]!;
      });
      if (!updated) return c.json({ error: "not_found" }, 404);
      if (updated === "audiences_busy") return c.json({ error: updated }, 409);
      if (updated === "audience_disallowed") return c.json({ error: updated }, 400);
      if (updated === "invalid") return c.json({ error: "invalid_destination" }, 400);
      return c.json(publicSync(updated));
    };
    if (body.data.enabled === true) {
      return governAdminMutation(
        c,
        deps,
        {
          workspaceId: w.id,
          actionType: "connections.audience_sync.activate",
          riskTier: "high",
          summary: `Enable audience sync ${id}`,
          impactPreview: { sync_id: id, enabled: true },
        },
        runPatch,
      );
    }
    return runPatch();
  });
  admin.delete(`${path}/:syncId`, async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("syncId");
    if (!w || !z.uuid().safeParse(id).success) return c.json({ error: "not_found" }, 404);
    const result = await inTransaction(deps, async (tx) => {
      if (!await canChangeSyncSet(tx, w.id, false)) return "audiences_busy";
      const sync = await tx.db.execute(sql`SELECT 1 FROM cdp_audience_syncs WHERE workspace_id=${w.id} AND id=${id} FOR UPDATE`);
      if (!sync.rowCount) return 404;
      const active = await tx.db.execute(sql`SELECT 1 FROM cdp_sync_members WHERE workspace_id=${w.id} AND sync_id=${id}
        UNION ALL SELECT 1 FROM cdp_cohort_outbox WHERE workspace_id=${w.id} AND sync_id=${id} AND status <> 'delivered' LIMIT 1`);
      if (active.rowCount) return 409;
      await tx.db.execute(sql`DELETE FROM cdp_audience_syncs WHERE workspace_id=${w.id} AND id=${id}`);
      return 200;
    });
    if (result === "audiences_busy") return c.json({ error: result }, 409);
    return result === 200 ? c.json({ deleted: true }) : c.json({ error: result === 404 ? "not_found" : "drain_required" }, result);
  });
  for (const action of ["run", "run-removals"] as const) {
    admin.post(`${path}/:syncId/${action}`, async (c) => {
      const w = await workspaceOf(c.req.param("ws"));
      const id = c.req.param("syncId");
      if (!w || !z.uuid().safeParse(id).success) return c.json({ error: "not_found" }, 404);
      const trigger = action === "run-removals" ? "removals" : "manual";
      const result = await drainCohortSync(deps, w.id, id, trigger, MAX_SYNC_BATCHES);
      if (!result) return c.json({ error: "not_found" }, 404);
      if (trigger === "removals" && "lockedBeforeStart" in result && result.lockedBeforeStart) {
        return c.json({ error: "sync_busy" }, 409);
      }
      if ("conflict" in result) return c.json({ error: result.conflict }, 409);
      return c.json(result.counts);
    });
  }
  admin.get("/workspaces/:ws/cdp/cohort-outbox", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const counts = await deps.db.execute<{ status: string; n: number }>(sql`SELECT status,count(*)::int AS n FROM cdp_cohort_outbox
      WHERE workspace_id=${w.id} AND sync_id IS NOT NULL GROUP BY status`);
    const rows = await deps.db.execute(sql`SELECT id,sync_id,audience_id,generation,action,priority,status,attempts,
      next_attempt_at,last_error,created_at,updated_at FROM cdp_cohort_outbox
      WHERE workspace_id=${w.id} AND sync_id IS NOT NULL ORDER BY updated_at DESC,id DESC LIMIT 100`);
    return c.json({
      counts: { pending: 0, leased: 0, delivered: 0, dead_letter: 0, ...Object.fromEntries(counts.rows.map((r) => [r.status, r.n])) },
      rows: rows.rows,
    });
  });
}
