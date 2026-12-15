// Optional CDP & Unified JourneyEngine projection bridge.
// Runs inside the ingest transaction ONLY when `tx.cdpEnabled === true`.
// Projects consented events into `cdp_events` (and verified purchases into `commerce_orders`),
// atomically exits matching `journey_runs` (including runs freshly claimed by a racing timer worker),
// retracts open Bell Inbox cards in `in_app_messages`, and leaves unrelated shoppers untouched.
import { createHash, randomUUID } from "node:crypto";
import {
  applyProfilePatch,
  DEFAULT_IDENTITY_POLICY,
  identityDenylist,
  extractNormalizedIdentities,
  JourneyGraphSchema,
} from "@archwayai/connections-cdp";
import type { IdentityPolicy, ProfilePatchOp } from "@archwayai/connections-cdp";
import { isPoisonIdentityId, reconcileEffectiveAt } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { linkGroups, logConflict, moveMemberships, refuseUnsafeLink, splitProtected } from "./idr.ts";
import type { PoisonIdentity } from "./idr.ts";
import { revokeCohorts } from "./cohort-sync.ts";
import { withdrawalFor } from "../consent-withdrawal.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, erasureHashOf, findErasureTombstones, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { hasActiveEngineSource, storedEvent } from "../router.ts";
import type { EventRow } from "../router.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURCHASE_EVENTS = new Set(["purchase", "purchase_observed"]);
const SCOPE_RANK: Record<ConsentScope, number> = { denied: 0, unknown: 1, analytics: 2, marketing: 3 };
const minScope = (a: ConsentScope, b: ConsentScope): ConsentScope => (SCOPE_RANK[a] <= SCOPE_RANK[b] ? a : b);

export interface CdpProjectionResult {
  readonly projectedProfileIds: string[];
  readonly exitedRunIds: string[];
  readonly retractedMessageIds: string[];
  readonly enrolledRunIds: string[];
  readonly mergedFromProfileIds: string[];
}

const EMPTY_RESULT: CdpProjectionResult = {
  projectedProfileIds: [],
  exitedRunIds: [],
  retractedMessageIds: [],
  enrolledRunIds: [],
  mergedFromProfileIds: [],
};

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const FORBIDDEN_ATTR_KEYS = new Set(["__proto__", "constructor", "prototype", "email", "raw_email", "phone", "ssn_last4", "password", "secret"]);

function extractSafeAttributeOps(event: ArchwayEvent): ProfilePatchOp[] {
  const traits = event.traits;
  if (!traits || typeof traits !== "object") return [];
  const ops: ProfilePatchOp[] = [];
  const pushSafe = (key: string, val: unknown) => {
    if (!key || FORBIDDEN_ATTR_KEYS.has(key) || val === undefined || val === null) return;
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      ops.push({ op: "set", key, value: val });
    }
  };
  pushSafe("first_name", traits.first_name);
  pushSafe("last_name", traits.last_name);
  pushSafe("city", traits.city);
  pushSafe("region", traits.region);
  pushSafe("postal_code", traits.postal_code);
  pushSafe("country", traits.country);
  if (traits.extra && typeof traits.extra === "object" && !Array.isArray(traits.extra)) {
    for (const [k, v] of Object.entries(traits.extra as Record<string, unknown>)) {
      if (k.length <= 64 && /^[A-Za-z0-9_.-]+$/.test(k)) pushSafe(k, v);
    }
  }
  return ops;
}

/**
 * Reassigns all CDP state from an anonymous-only profile into a surviving known profile inside the caller's tx.
 * Only called when `fromProfileId` has ZERO known identities (`priority < 40`) so two known shoppers on a shared
 * browser are NEVER merged automatically.
 */
async function mergeAnonProfileIntoKnown(
  tx: Deps,
  workspaceId: string,
  fromProfileId: string,
  toProfileId: string,
  nowIso: string,
): Promise<boolean> {
  if (fromProfileId === toProfileId) return false;
  const knownCheck = await tx.db.execute<{ hit: number }>(
    sql`SELECT 1 AS hit FROM cdp_identities
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid AND priority < 40
        UNION ALL
        SELECT 1 AS hit WHERE ${splitProtected(workspaceId, sql`${fromProfileId}::uuid`)}
        LIMIT 1`,
  );
  if (knownCheck.rows.length > 0) return false;

  const [fromProfRes, toProfRes] = await Promise.all([
    tx.db.execute<{ attributes: Record<string, unknown> | null; suppressed_at: Date | string | null }>(
      sql`SELECT attributes, suppressed_at FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid LIMIT 1`,
    ),
    tx.db.execute<{ attributes: Record<string, unknown> | null; suppressed_at: Date | string | null }>(
      sql`SELECT attributes, suppressed_at FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${toProfileId}::uuid LIMIT 1`,
    ),
  ]);
  if (!fromProfRes.rows[0] || !toProfRes.rows[0]) return false;

  const fromAttrs = fromProfRes.rows[0].attributes ?? {};
  const toAttrs = toProfRes.rows[0].attributes ?? {};
  const setOnceOps: ProfilePatchOp[] = Object.entries(fromAttrs)
    .filter(([k, v]) => !FORBIDDEN_ATTR_KEYS.has(k) && v !== undefined && v !== null)
    .map(([key, value]) => ({ op: "setOnce" as const, key, value }));
  const toSup = toProfRes.rows[0].suppressed_at ? new Date(toProfRes.rows[0].suppressed_at).toISOString() : null;
  const fromSup = fromProfRes.rows[0].suppressed_at ? new Date(fromProfRes.rows[0].suppressed_at).toISOString() : null;
  const mergedSup = toSup && fromSup ? (toSup <= fromSup ? toSup : fromSup) : (toSup ?? fromSup);
  const mergedAttrs = setOnceOps.length > 0 ? applyProfilePatch(toAttrs, setOnceOps) : toAttrs;
  if (setOnceOps.length > 0 || mergedSup !== toSup) {
    await tx.db.execute(
      sql`UPDATE cdp_profiles
          SET attributes = ${JSON.stringify(mergedAttrs)}::jsonb,
              suppressed_at = ${mergedSup}::timestamptz,
              updated_at = ${nowIso}::timestamptz
          WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${toProfileId}::uuid`,
    );
  }

  await tx.db.execute(
    sql`INSERT INTO cdp_profile_merges (merge_id, workspace_id, from_profile_id, to_profile_id, reason, merged_at)
        VALUES (${randomUUID()}::uuid, ${workspaceId}::uuid, ${fromProfileId}::uuid, ${toProfileId}::uuid, 'anon_to_known', ${nowIso}::timestamptz)`,
  );
  await tx.db.execute(
    sql`UPDATE cdp_identities SET profile_id = ${toProfileId}::uuid, last_seen_at = ${nowIso}::timestamptz
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE cdp_events SET profile_id = ${toProfileId}::uuid
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE commerce_orders SET profile_id = ${toProfileId}::uuid
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE cdp_consent_ledger SET profile_id = ${toProfileId}::uuid
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE cdp_channel_endpoints SET profile_id = ${toProfileId}::uuid, last_seen_at = ${nowIso}::timestamptz
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE in_app_messages SET profile_id = ${toProfileId}::uuid
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`INSERT INTO cdp_holdout_logs (workspace_id, audience_id, profile_id, arm, bucket, assigned_at)
        SELECT workspace_id, audience_id, ${toProfileId}::uuid, arm, bucket, assigned_at
        FROM cdp_holdout_logs
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid
        ON CONFLICT (workspace_id, audience_id, profile_id) DO NOTHING`,
  );
  await tx.db.execute(
    sql`DELETE FROM cdp_holdout_logs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE journey_runs f
        SET profile_id = ${toProfileId}::uuid, updated_at = ${nowIso}::timestamptz
        WHERE f.workspace_id = ${workspaceId}::uuid AND f.profile_id = ${fromProfileId}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM journey_runs t
            WHERE t.workspace_id = f.workspace_id
              AND t.journey_id = f.journey_id
              AND t.profile_id = ${toProfileId}::uuid
              AND t.correlation_key = f.correlation_key
              AND t.entry_seq = f.entry_seq
          )`,
  );
  await tx.db.execute(
    sql`DELETE FROM journey_exit_subscriptions
        WHERE workspace_id = ${workspaceId}::uuid
          AND run_id IN (SELECT run_id FROM journey_runs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid)`,
  );
  await tx.db.execute(
    sql`DELETE FROM journey_run_steps
        WHERE workspace_id = ${workspaceId}::uuid
          AND run_id IN (SELECT run_id FROM journey_runs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid)`,
  );
  await tx.db.execute(
    sql`DELETE FROM journey_runs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE journey_exit_subscriptions SET profile_id = ${toProfileId}::uuid
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await moveMemberships(tx, workspaceId, fromProfileId, toProfileId);
  await revokeCohorts(tx, workspaceId, [fromProfileId, toProfileId]);
  await tx.db.execute(
    sql`DELETE FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  return true;
}

/** Extracts lookup & lock person keys for Segment-compatible `alias` events carrying `properties.previous_id`. */
export function aliasPreviousPersonKeys(event: ArchwayEvent): string[] {
  if (event.type !== "alias") return [];
  const rawPrev = typeof event.properties?.previous_id === "string" ? event.properties.previous_id.trim() : "";
  if (!rawPrev || isPoisonIdentityId(rawPrev)) return [];
  const keys = new Set<string>([`iid:${rawPrev}`, `uid:${rawPrev}`]);
  if (UUID_RE.test(rawPrev)) keys.add(`uid:${canonicalUuid(rawPrev)}`);
  return [...keys];
}

function identityPairsFromPersonKeys(keys: readonly string[]): { idTypes: string[]; idValues: string[]; directProfileIds: string[] } {
  const idTypes: string[] = [];
  const idValues: string[] = [];
  const directProfileIds: string[] = [];
  for (const key of keys) {
    if (key.startsWith("em:")) {
      idTypes.push("email_hash");
      idValues.push(key.slice(3));
    } else if (key.startsWith("ph:")) {
      idTypes.push("phone_hash");
      idValues.push(key.slice(3));
    } else if (key.startsWith("uid:")) {
      const val = key.slice(4);
      idTypes.push("customer_id", "external_id");
      idValues.push(val, val);
      if (UUID_RE.test(val)) {
        const lower = canonicalUuid(val);
        if (lower !== val) {
          idTypes.push("customer_id", "external_id");
          idValues.push(lower, lower);
        }
        if (!directProfileIds.includes(lower)) directProfileIds.push(lower);
      }
    } else if (key.startsWith("iid:")) {
      idTypes.push("instance_id");
      idValues.push(key.slice(4));
    }
  }
  return { idTypes, idValues, directProfileIds };
}

function candidateCorrelationKeys(props: Record<string, unknown> | undefined): string[] {
  const out = new Set<string>();
  for (const key of ["checkout_id", "cart_id", "order_id"]) {
    const v = props?.[key];
    if (typeof v === "string" && v.trim()) out.add(v.trim());
  }
  return [...out];
}

/**
 * Resolves all candidate CDP profile IDs matching any incoming person keys for an entire batch so
 * `prelockEventsBatch` can acquire the union of `:key:` and `:profile:` locks in one global sorted order.
 */
export async function resolveBatchCdpProfileIds(tx: Deps, workspaceId: string, allKeys: readonly string[]): Promise<string[]> {
  if (!tx.cdpEnabled || allKeys.length === 0) return [];
  const lookup = identityPairsFromPersonKeys(allKeys);
  if (lookup.idTypes.length === 0 && lookup.directProfileIds.length === 0) return [];
  const pgTextArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}`), sql`, `)}]::text[]`;
  const pgUuidArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}::uuid`), sql`, `)}]::uuid[]`;
  const found = new Set<string>();
  if (lookup.idTypes.length > 0) {
    const res = await tx.db.execute<{ profile_id: string }>(
      sql`SELECT DISTINCT i.profile_id
          FROM cdp_identities i
          JOIN unnest(${pgTextArray(lookup.idTypes)}, ${pgTextArray(lookup.idValues)}) AS q(id_type, id_value_norm)
            ON i.id_type = q.id_type
           AND (
             i.id_value_norm = q.id_value_norm
             OR (
               i.id_type IN ('customer_id', 'external_id')
               AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               AND lower(i.id_value_norm) = lower(q.id_value_norm)
             )
           )
          WHERE i.workspace_id = ${workspaceId}::uuid`,
    );
    for (const r of res.rows) found.add(canonicalUuid(String(r.profile_id)));
  }
  if (lookup.directProfileIds.length > 0) {
    const res = await tx.db.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_profiles
          WHERE workspace_id = ${workspaceId}::uuid
            AND profile_id = ANY(${pgUuidArray(lookup.directProfileIds)})`,
    );
    for (const r of res.rows) found.add(canonicalUuid(String(r.profile_id)));
  }
  return [...found].sort();
}

async function loadProjectionConfig(tx: Deps, workspaceId: string) {
  const { rows } = await tx.db.execute<{ graph_json: unknown; policy: IdentityPolicy | null }>(
    sql`SELECT jv.graph_json, NULL::jsonb AS policy
        FROM journeys j
        JOIN LATERAL (
          SELECT graph_json
          FROM journey_versions
          WHERE workspace_id = j.workspace_id
            AND journey_id = j.journey_id
            AND (j.active_version_id IS NULL OR version_id = j.active_version_id)
          ORDER BY version_num DESC
          LIMIT 1
        ) jv ON true
        WHERE j.workspace_id = ${workspaceId}::uuid
          AND j.status = 'active'
        UNION ALL SELECT NULL, to_jsonb(p) FROM cdp_idr_policies p WHERE workspace_id = ${workspaceId}::uuid`,
  );
  const policy = rows.find(row => row.policy)?.policy ?? DEFAULT_IDENTITY_POLICY;
  const liveJourneys = rows.flatMap((row) => {
    if (row.policy) return [];
    const parsed = JourneyGraphSchema.safeParse(row.graph_json);
    return parsed.success ? [parsed.data] : [];
  });
  return { liveJourneys, policy, blocked: identityDenylist(policy) };
}

export type BatchCdpProjection = {
  readonly lockedProfileIds: ReadonlySet<string>;
  readonly config: () => ReturnType<typeof loadProjectionConfig>;
};

/** The active definitions are shared across input groups separated by withdrawals and browser purchases. */
export function prepareBatchCdpProjection(tx: Deps, workspaceId: string, lockedProfileIds: ReadonlySet<string>): BatchCdpProjection {
  let config: ReturnType<typeof loadProjectionConfig> | undefined;
  return { lockedProfileIds, config: () => (config ??= loadProjectionConfig(tx, workspaceId)) };
}

type ProjectionOptions = {
  readonly userIdKind?: "profile";
  readonly poison?: PoisonIdentity;
  readonly revocationKeys?: readonly string[];
  readonly withdrawn?: ConsentScope | null;
  readonly pairedShop?: boolean;
  readonly batch?: BatchCdpProjection;
};

type BatchProjection = { row: EventRow; withdrawn: ConsentScope | null; poison?: PoisonIdentity };

function projectionEffectiveAt(row: EventRow, event: ArchwayEvent): string {
  return reconcileEffectiveAt({
    occurredAt: row.occurredAt.toISOString(),
    sentAt: event.sent_at ?? null,
    receivedAt: row.receivedAt.toISOString(),
  }).effectiveAt;
}

const PROVENANCE_EVENTS = new Set(["refund", "message_opened", "message_clicked"]);

type CdpEventProjection = {
  row: EventRow; event: ArchwayEvent; profileId: string; effectiveAt: string; createdAt: string;
};

async function insertCdpEvents(tx: Deps, workspaceId: string, projections: CdpEventProjection[]): Promise<void> {
  if (projections.length === 0) return;
  const requiresProvenance = (row: EventRow) => row.trust >= 2 && PROVENANCE_EVENTS.has(row.eventName);
  const requestedSources = [...new Set(projections.flatMap(({ row }) => requiresProvenance(row) ? [row.sourceId] : []))];
  const trustedSources = new Set<string>();
  if (requestedSources.length > 0) {
    const { rows } = await tx.db.execute<{ id: string }>(sql`
      SELECT id FROM sources WHERE workspace_id = ${workspaceId}::uuid AND id = ANY(${sql.param(requestedSources)}::uuid[])
        AND key_hash IS NULL AND ((kind = 'engine' AND hmac_secret_sealed IS NOT NULL) OR kind = 'reverse_etl')
    `);
    for (const { id } of rows) trustedSources.add(id);
  }
  const values = projections.map(({ row, event, profileId, effectiveAt, createdAt }) => sql`
    (${workspaceId}::uuid, ${row.eventId}, ${profileId}::uuid, ${row.eventName},
      ${effectiveAt}::timestamptz, ${JSON.stringify(event.properties ?? {})}::jsonb,
      ${createdAt}::timestamptz, ${sql.param(row.personKeys.map(erasureHashOf))}::text[],
      ${requiresProvenance(row) && trustedSources.has(row.sourceId) ? 2 : 1})`);
  // Trust and profile ownership move together only when a verified event supersedes the same event name and ID.
  await tx.db.execute(sql`
    INSERT INTO cdp_events AS current_event
      (workspace_id, event_id, profile_id, event_name, effective_at, properties, created_at, erasure_hashes, source_trust)
    VALUES ${sql.join(values, sql`, `)}
    ON CONFLICT (workspace_id, event_id) DO UPDATE SET
      profile_id = excluded.profile_id,
      effective_at = excluded.effective_at, properties = excluded.properties,
      created_at = excluded.created_at, erasure_hashes = excluded.erasure_hashes,
      source_trust = excluded.source_trust
    WHERE current_event.event_name = excluded.event_name AND current_event.source_trust < 2 AND excluded.source_trust >= 2
  `);
}

function profileTombstoneHashes(id: string): string[] {
  return [erasureHashOf(`profile:${id}`), erasureHashOf(`uid:${id}`)];
}

async function projectInstanceEvents(
  tx: Deps, workspaceId: string, batch: readonly BatchProjection[], lockedProfileIds: ReadonlySet<string>, blocked: ReadonlySet<string>,
): Promise<boolean> {
  const projected: { row: EventRow; event: ArchwayEvent; iid: string; priority: number }[] = [];
  for (const { row, withdrawn, poison } of batch) {
    if (poison || row.type === "group" || row.eventName === "group") return false;
    if (row.eventName === "consent_updated" && row.consentStated) return false;
    if (row.consentScope !== "marketing" && row.consentScope !== "analytics" || row.personKeys.length === 0) continue;
    const scope = withdrawn ? minScope(row.consentScope, withdrawn) : row.consentScope;
    if (scope !== "marketing" && scope !== "analytics") continue;
    const event = storedEvent(row.payload);
    const [identity] = extractNormalizedIdentities({ instanceId: event.identity.instance_id });
    // A single canonical iid and passive traits-free telemetry need no identity merges, attribute patches,
    // consent ledger writes or commerce side effects. Other events retain the ordered projector.
    if (!identity || blocked.has(identity.idValueNorm.toLowerCase()) || row.personKeys.length !== 1 || row.personKeys[0] !== `iid:${identity.idValueNorm}`
        || row.type === "identify" || row.type === "alias" || PURCHASE_EVENTS.has(row.eventName)
        || event.traits?.email || event.traits?.phone || extractSafeAttributeOps(event).length > 0) return false;
    projected.push({ row, event, iid: identity.idValueNorm, priority: identity.priority });
  }
  if (projected.length === 0) return true;

  const iids = [...new Set(projected.map(({ iid }) => iid))];
  // Resolve again under the iid locks. Another transaction may have created a mapping while prelock waited.
  const matches = await tx.db.execute<{ id_value_norm: string; profile_id: string }>(
    sql`SELECT id_value_norm, profile_id FROM cdp_identities
        WHERE workspace_id = ${workspaceId}::uuid AND id_type = 'instance_id'
          AND id_value_norm = ANY(${sql.param(iids)}::text[])`,
  );
  const ids = new Map(matches.rows.map((row) => [row.id_value_norm, canonicalUuid(row.profile_id)]));
  const existing = [...new Set(ids.values())];
  if (existing.some((id) => !lockedProfileIds.has(id))) return false;

  if (existing.length > 0) {
    // A timer worker can park a running journey on an event during this transaction. Include every
    // live run status so the ordered path still reads the status at the point it handles the event.
    const { rows: [state] } = await tx.db.execute<{ has_runs: boolean; has_subscriptions: boolean }>(
      sql`SELECT EXISTS (
            SELECT 1 FROM journey_runs WHERE workspace_id = ${workspaceId}::uuid
              AND profile_id = ANY(${sql.param(existing)}::uuid[])
              AND status IN ('running', 'waiting_time', 'waiting_event', 'waiting_delivery', 'awaiting_review')
          ) AS has_runs, EXISTS (
            SELECT 1 FROM journey_exit_subscriptions WHERE workspace_id = ${workspaceId}::uuid
              AND profile_id = ANY(${sql.param(existing)}::uuid[])
          ) AS has_subscriptions`,
    );
    if (state?.has_runs || state?.has_subscriptions) return false;
  }

  const fresh = new Set<string>();
  for (const iid of iids) {
    if (ids.has(iid)) continue;
    const id = randomUUID();
    ids.set(iid, id);
    fresh.add(id);
  }
  await acquireErasureLocks(tx.db, [...fresh].map((id) => profileLockKey(workspaceId, id)));
  const erased = await findErasureTombstones(tx.db, workspaceId, [...new Set(ids.values())].flatMap(profileTombstoneHashes));

  const newProfiles = new Map<string, string>();
  const identities = new Map<string, { iid: string; id: string; priority: number; firstSeen: string; lastSeen: string; eventId: string }>();
  const cdpEvents: CdpEventProjection[] = [];
  for (const { row, event, iid, priority } of projected) {
    const id = ids.get(iid)!;
    if (profileTombstoneHashes(id).some((hash) => erased.has(hash))) continue;
    const now = nowOf(tx).toISOString();
    if (fresh.has(id) && !newProfiles.has(id)) newProfiles.set(id, now);
    const identity = identities.get(iid);
    if (identity) identity.lastSeen = now;
    else identities.set(iid, { iid, id, priority, firstSeen: now, lastSeen: now, eventId: row.eventId });
    cdpEvents.push({ row, event, profileId: id, effectiveAt: projectionEffectiveAt(row, event), createdAt: now });
  }

  if (newProfiles.size > 0) {
    await tx.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, created_at, updated_at)
          VALUES ${sql.join([...newProfiles].map(([id, now]) => sql`(${workspaceId}::uuid, ${id}::uuid, ${now}::timestamptz, ${now}::timestamptz)`), sql`, `)}
          ON CONFLICT (workspace_id, profile_id) DO NOTHING`,
    );
  }
  if (identities.size > 0) {
    await tx.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
          VALUES ${sql.join([...identities.values()].map(({ iid, id, priority, firstSeen, lastSeen, eventId }) => sql`(${workspaceId}::uuid, 'instance_id', ${iid}, ${id}::uuid, ${priority}, ${firstSeen}::timestamptz, ${lastSeen}::timestamptz, ${eventId})`), sql`, `)}
          ON CONFLICT (workspace_id, id_type, id_value_norm) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_identities.profile_id = EXCLUDED.profile_id`,
    );
    await insertCdpEvents(tx, workspaceId, cdpEvents);
  }
  return true;
}

/** Projects a contiguous group in ingest order when journey or identity transitions need to be observed. */
export async function projectEventsToCdpAndJourneys(
  tx: Deps, workspaceId: string, events: readonly BatchProjection[], batch: BatchCdpProjection, userIdKind?: "profile",
): Promise<void> {
  if (!tx.cdpEnabled || events.length === 0) return;
  const { liveJourneys, blocked } = await batch.config();
  if (!userIdKind && liveJourneys.length === 0 && await projectInstanceEvents(tx, workspaceId, events, batch.lockedProfileIds, blocked)) return;
  for (const { row, withdrawn, poison } of events) {
    await projectEventToCdpAndJourneys(tx, row, { withdrawn, batch, poison, userIdKind });
  }
}

/** A contract refusal must not prevent a withdrawal. This path only revokes known owners. */
export async function recordCdpConsentWithdrawal(tx: Deps, input: {
  workspaceId: string; eventId: string; scope: "denied" | "unknown" | "analytics";
  personKeys: readonly string[]; occurredAt: Date; sentAt?: string; receivedAt: Date;
}) {
  if (!tx.cdpEnabled || input.personKeys.length === 0) return;
  const { workspaceId, eventId, scope, personKeys } = input;
  const guards = erasureGuardsForKeys(workspaceId, personKeys);
  const erased = await findErasureTombstones(tx.db, workspaceId, guards.tombstoneHashes);
  const liveKeys = personKeys.filter(key => !erasureGuardsForKeys(workspaceId, [key]).tombstoneHashes.some(hash => erased.has(hash)));
  const profiles = await resolveBatchCdpProfileIds(tx, workspaceId, liveKeys);
  if (!profiles.length) return;
  await acquireErasureLocks(tx.db, profiles.map(pid => profileLockKey(workspaceId, pid)));
  const effectiveAt = reconcileEffectiveAt({
    occurredAt: input.occurredAt.toISOString(), sentAt: input.sentAt ?? null, receivedAt: input.receivedAt.toISOString(),
  }).effectiveAt;
  const evidence = JSON.stringify({ event_id: eventId, scope });
  const channels = ["email", "sms", "push", "in_app", "ads"];
  if (scope !== "analytics") channels.push("analytics");
  for (const pid of profiles) {
    if (await isProfileTombstoned(tx.db, workspaceId, pid)) continue;
    await tx.db.execute(sql`INSERT INTO cdp_consent_ledger
      (consent_id,workspace_id,profile_id,channel,purpose,status,source,evidence,effective_at)
      SELECT uuidv7(),${workspaceId}::uuid,${pid}::uuid,channel,
        CASE WHEN channel='analytics' THEN 'analytics' ELSE 'marketing' END,
        'unsubscribed','v1_consent',${evidence}::jsonb,${effectiveAt}::timestamptz
      FROM unnest(${sql.param(channels)}::text[]) AS ch(channel)`);
  }
  if (Date.parse(effectiveAt) <= nowOf(tx).getTime()) await revokeCohorts(tx, workspaceId, profiles);
}

/**
 * Projects a stored consented router event into optional CDP (`cdp_events`, `commerce_orders`) and
 * atomically fires matching journey exit rules + Bell Inbox card retractions inside the caller's transaction.
 * Preserves global advisory lock ordering (`:key:` acquired in ingest BEFORE sorted `:profile:` locks here).
 */
/**
 * Guarded installation-stitch operation: attaches an app `instance_id` to a verified canonical profile UUID
 * (absorbing an existing anonymous-only profile via `mergeAnonProfileIntoKnown` or inserting a fresh binding).
 * Caller MUST hold the complete sorted erasure/profile lock set for both `verifiedProfileId` and any current
 * owner of `instanceId` before invoking.
 */
export async function stitchAppInstanceToProfile(
  tx: Deps,
  workspaceId: string,
  verifiedProfileId: string,
  instanceId: string,
  eventId: string,
  nowIso: string,
): Promise<{ stitched: boolean; mergedFromProfileId?: string }> {
  if (!tx.cdpEnabled) return { stitched: false };
  const cleanId = instanceId.trim();
  if (!cleanId || isPoisonIdentityId(cleanId)) return { stitched: false };
  const targetPid = canonicalUuid(verifiedProfileId);
  if (await isProfileTombstoned(tx.db, workspaceId, targetPid)) return { stitched: false };

  const profRes = await tx.db.execute<{ profile_id: string }>(
    sql`SELECT profile_id FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${targetPid}::uuid LIMIT 1`,
  );
  if (profRes.rows.length === 0) return { stitched: false };

  const existingRes = await tx.db.execute<{ profile_id: string }>(
    sql`SELECT profile_id FROM cdp_identities
        WHERE workspace_id = ${workspaceId}::uuid AND id_type = 'instance_id' AND id_value_norm = ${cleanId}
        LIMIT 1`,
  );
  const existingOwner = existingRes.rows[0] ? canonicalUuid(String(existingRes.rows[0].profile_id)) : null;
  if (existingOwner === targetPid) {
    await tx.db.execute(
      sql`UPDATE cdp_identities SET last_seen_at = ${nowIso}::timestamptz
          WHERE workspace_id = ${workspaceId}::uuid AND id_type = 'instance_id' AND id_value_norm = ${cleanId} AND profile_id = ${targetPid}::uuid`,
    );
    return { stitched: true };
  }

  const incoming = [{ idType: "instance_id" as const, idValueNorm: cleanId }];
  if (existingOwner) {
    if (await isProfileTombstoned(tx.db, workspaceId, existingOwner)) return { stitched: false };
    if (await refuseUnsafeLink(tx, workspaceId, [targetPid, existingOwner], incoming, { eventId, merge: "anonymous" })) {
      return { stitched: false };
    }
    const merged = await mergeAnonProfileIntoKnown(tx, workspaceId, existingOwner, targetPid, nowIso);
    return merged ? { stitched: true, mergedFromProfileId: existingOwner } : { stitched: false };
  }

  if (await refuseUnsafeLink(tx, workspaceId, [targetPid], incoming, { eventId })) {
    return { stitched: false };
  }
  await tx.db.execute(
    sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
        VALUES (${workspaceId}::uuid, 'instance_id', ${cleanId}, ${targetPid}::uuid, 40, ${nowIso}::timestamptz, ${nowIso}::timestamptz, ${eventId})
        ON CONFLICT (workspace_id, id_type, id_value_norm) DO NOTHING`,
  );
  return { stitched: true };
}

export async function projectEventToCdpAndJourneys(
  tx: Deps,
  row: EventRow,
  options?: ProjectionOptions,
): Promise<CdpProjectionResult> {
  if (!tx.cdpEnabled) return EMPTY_RESULT;
  const lockProfiles = (ids: readonly string[]) => acquireErasureLocks(tx.db,
    ids.filter((id) => !options?.batch?.lockedProfileIds.has(id)).map((id) => profileLockKey(row.workspaceId, id)));

  // Handle explicit `/v1/consent` revocations (`denied` / `unknown`) BEFORE the consent-scope early return:
  // record `unsubscribed` in `cdp_consent_ledger` on EXISTING non-tombstoned profiles without creating profiles,
  // storing PII, or writing `cdp_events`.
  if (
    row.eventName === "consent_updated" &&
    row.consentStated &&
    (row.consentScope === "denied" || row.consentScope === "unknown")
  ) {
    await recordCdpConsentWithdrawal(tx, {
      workspaceId: row.workspaceId, eventId: row.eventId, scope: row.consentScope,
      personKeys: [...new Set([...row.personKeys, ...(options?.revocationKeys ?? [])])],
      occurredAt: row.occurredAt, sentAt: storedEvent(row.payload).sent_at ?? undefined, receivedAt: row.receivedAt,
    });
    return EMPTY_RESULT;
  }

  if (row.consentScope !== "analytics" && row.consentScope !== "marketing") return EMPTY_RESULT;
  if (options?.poison) {
    await logConflict(tx, row.workspaceId, { ...options.poison, reason: "denylisted_identifier" }, row.eventId);
    return EMPTY_RESULT;
  }
  if (row.personKeys.length === 0) return EMPTY_RESULT;
  const withdrawn = options?.withdrawn === undefined ? await withdrawalFor(tx, row.workspaceId, row.personKeys, row.occurredAt) : options.withdrawn;
  const effectiveConsent = withdrawn ? minScope(row.consentScope, withdrawn) : row.consentScope;
  if (effectiveConsent !== "analytics" && effectiveConsent !== "marketing") return EMPTY_RESULT;

  // On a paired shop (active signed engine source), never allow unverified browser purchase observations
  // to project as revenue or trigger `purchase` journey exits.
  if (row.trust < 2 && PURCHASE_EVENTS.has(row.eventName)) {
    if (options?.pairedShop ?? await hasActiveEngineSource(tx, row.workspaceId)) return EMPTY_RESULT;
  }

  const config = await (options?.batch?.config() ?? loadProjectionConfig(tx, row.workspaceId));
  const stored = storedEvent(row.payload);
  // Organization traits describe the group, never the person joining it.
  const group = row.type === "group" || row.eventName === "group";
  // Cohort and inbox telemetry address one existing profile. Its UUID on the wire
  // is neither a new customer identity nor a reason to fall back to another owner.
  const profileRef = options?.userIdKind === "profile";
  const uid = stored.identity?.user_id ?? "";
  if (profileRef && (row.type !== "track" || group || !UUID_RE.test(uid))) return EMPTY_RESULT;
  const event = group || profileRef ? { ...stored, traits: {} } : stored;
  const aliasPrevKeys = row.type === "alias" ? aliasPreviousPersonKeys(event) : [];
  const deniedPrevious = aliasPrevKeys.find(key => config.blocked.has(key.slice(4).toLowerCase()));
  if (deniedPrevious) {
    await logConflict(tx, row.workspaceId, { reason: "denylisted_identifier", idType: "instance_id", idValueNorm: deniedPrevious.slice(4) }, row.eventId);
    return EMPTY_RESULT;
  }
  const currentLookup = profileRef
    ? { idTypes: [], idValues: [], directProfileIds: [canonicalUuid(uid)] }
    : identityPairsFromPersonKeys(row.personKeys);
  const prevLookup = aliasPrevKeys.length > 0 ? identityPairsFromPersonKeys(aliasPrevKeys) : { idTypes: [], idValues: [], directProfileIds: [] };
  if (
    currentLookup.idTypes.length === 0 &&
    currentLookup.directProfileIds.length === 0 &&
    prevLookup.idTypes.length === 0 &&
    prevLookup.directProfileIds.length === 0
  ) {
    return EMPTY_RESULT;
  }

  const pgTextArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}`), sql`, `)}]::text[]`;
  const pgUuidArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}::uuid`), sql`, `)}]::uuid[]`;

  // Rank direct user-ID UUID profile matches alongside authoritative customer_id identities (priority 10),
  // strictly ahead of weaker shared-browser instance_id / alias previous_id matches (priority 40+).
  const candidates: Array<{ profileId: string; priority: number; firstSeenMs: number; fromCurrentKnown: boolean }> = [];

  const queryIdentityCandidates = async (
    lk: { idTypes: string[]; idValues: string[]; directProfileIds: string[] },
    isCurrentEventKey: boolean,
  ) => {
    if (lk.idTypes.length > 0) {
      const res = await tx.db.execute<{ profile_id: string; priority: number; first_seen_at: Date | string }>(
        sql`SELECT i.profile_id, i.priority, i.first_seen_at
            FROM cdp_identities i
            JOIN unnest(${pgTextArray(lk.idTypes)}, ${pgTextArray(lk.idValues)}) AS q(id_type, id_value_norm)
              ON i.id_type = q.id_type
             AND (
               i.id_value_norm = q.id_value_norm
               OR (
                 i.id_type IN ('customer_id', 'external_id')
                 AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 AND lower(i.id_value_norm) = lower(q.id_value_norm)
               )
             )
            WHERE i.workspace_id = ${row.workspaceId}::uuid
            ORDER BY i.priority ASC, i.first_seen_at ASC`,
      );
      for (const r of res.rows) {
        const ts = r.first_seen_at instanceof Date ? r.first_seen_at.getTime() : Date.parse(String(r.first_seen_at));
        const prio = Number(r.priority ?? 100);
        candidates.push({
          profileId: canonicalUuid(String(r.profile_id)),
          // Previous-id alias matches must never outrank the event's current authoritative identity.
          priority: isCurrentEventKey ? prio : Math.max(prio, 40),
          firstSeenMs: Number.isFinite(ts) ? ts : 0,
          fromCurrentKnown: isCurrentEventKey && prio < 40,
        });
      }
    }
    if (lk.directProfileIds.length > 0) {
      const res = await tx.db.execute<{ profile_id: string; created_at: Date | string }>(
        sql`SELECT profile_id, created_at FROM cdp_profiles
            WHERE workspace_id = ${row.workspaceId}::uuid
              AND profile_id = ANY(${pgUuidArray(lk.directProfileIds)})`,
      );
      for (const r of res.rows) {
        const ts = r.created_at instanceof Date ? r.created_at.getTime() : Date.parse(String(r.created_at));
        candidates.push({
          profileId: canonicalUuid(String(r.profile_id)),
          priority: isCurrentEventKey ? 10 : 40,
          firstSeenMs: Number.isFinite(ts) ? ts : 0,
          fromCurrentKnown: isCurrentEventKey,
        });
      }
    }
  };

  await queryIdentityCandidates(currentLookup, true);
  if (aliasPrevKeys.length > 0) {
    await queryIdentityCandidates(prevLookup, false);
  }

  candidates.sort(
    (a, b) =>
      Number(b.fromCurrentKnown) - Number(a.fromCurrentKnown) ||
      a.priority - b.priority ||
      a.firstSeenMs - b.firstSeenMs ||
      a.profileId.localeCompare(b.profileId),
  );
  const matchedProfiles: string[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (!seen.has(c.profileId)) {
      seen.add(c.profileId);
      matchedProfiles.push(c.profileId);
    }
  }

  const nowIso = nowOf(tx).toISOString();
  const effectiveAtIso = projectionEffectiveAt(row, event);

  const normalizedIds = profileRef ? [] : extractNormalizedIdentities({
    customerId: event.identity?.user_id ?? null,
    email: event.traits?.email ?? null,
    phone: event.traits?.phone ?? null,
    instanceId: event.identity?.instance_id ?? null,
  });

  const incomingHasKnownId = normalizedIds.some((id) => id.priority < 40);
  const activeProfiles: string[] = [];
  const materializeFreshProfile = async (): Promise<string | null> => {
    const rawUid = event.identity?.user_id?.trim() ?? "";
    const newProfileId = UUID_RE.test(rawUid) ? canonicalUuid(rawUid) : randomUUID();
    await lockProfiles([newProfileId]);
    if (await isProfileTombstoned(tx.db, row.workspaceId, newProfileId)) return null;
    await tx.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, created_at, updated_at)
          VALUES (${row.workspaceId}::uuid, ${newProfileId}::uuid, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          ON CONFLICT (workspace_id, profile_id) DO NOTHING`,
    );
    return newProfileId;
  };

  if (matchedProfiles.length === 0) {
    if (profileRef) return EMPTY_RESULT;
    if (await refuseUnsafeLink(tx, row.workspaceId, [], normalizedIds, { policy: config.policy, blocked: config.blocked, eventId: row.eventId })) return EMPTY_RESULT;
    // Live Auto-IDR: materialize a brand-new CDP profile & identity links for consented incoming events!
    if (normalizedIds.length === 0) return EMPTY_RESULT;
    const created = await materializeFreshProfile();
    if (!created) return EMPTY_RESULT;
    activeProfiles.push(created);
  } else {
    // Acquire sorted `:profile:` advisory locks strictly after ingest's `:key:` locks (global deadlock-free order).
    await lockProfiles(matchedProfiles);
    for (const pid of matchedProfiles) {
      if (!(await isProfileTombstoned(tx.db, row.workspaceId, pid))) {
        activeProfiles.push(pid);
      }
    }
    if (activeProfiles.length === 0) return EMPTY_RESULT;
    const primary = activeProfiles[0]!;
    const matchedKnown = candidates.some(c => c.profileId === primary && c.fromCurrentKnown);
    let separate = false;
    if (incomingHasKnownId && !matchedKnown) {
      // A new shopper using a known shopper's device needs a separate owner, not the union of both profiles.
      const existing = await tx.db.execute(sql`SELECT 1 FROM cdp_identities WHERE workspace_id=${row.workspaceId}::uuid
        AND profile_id=${primary}::uuid AND priority < 40 LIMIT 1`);
      separate = Boolean(existing.rowCount);
    }
    if (!profileRef && await refuseUnsafeLink(tx, row.workspaceId, activeProfiles, normalizedIds, {
      policy: config.policy, blocked: config.blocked, eventId: row.eventId, separate,
      merge: row.type === "identify" || row.type === "alias" ? "anonymous" : undefined,
    })) return EMPTY_RESULT;
    if (separate) {
      const created = await materializeFreshProfile();
      if (!created) return EMPTY_RESULT;
      activeProfiles.unshift(created);
    }
  }

  const primaryProfile = activeProfiles[0]!;
  const remainingProfiles = activeProfiles.slice(1);
  const mergedFromProfileIds: string[] = [];

  // Governed anon->known auto-merge: ONLY on explicit `identify` / `alias` events (never on passive `track` /
  // `orders/paid` webhooks, protecting shared-browser shoppers!), absorb strictly anonymous-only secondary profiles.
  const isIdentityBindingEvent = row.type === "identify" || row.type === "alias";
  const primaryHasKnownId =
    incomingHasKnownId ||
    candidates.some((c) => c.profileId === primaryProfile && c.priority < 40);
  if (isIdentityBindingEvent && primaryHasKnownId && remainingProfiles.length > 0) {
    for (const otherPid of remainingProfiles) {
      const merged = await mergeAnonProfileIntoKnown(tx, row.workspaceId, otherPid, primaryProfile, nowIso);
      if (merged) mergedFromProfileIds.push(otherPid);
    }
  }

  // Upsert normalized identities onto primaryProfile (never stealing an identity owned by another profile).
  for (const id of normalizedIds) {
    await tx.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
          VALUES (${row.workspaceId}::uuid, ${id.idType}, ${id.idValueNorm}, ${primaryProfile}::uuid, ${id.priority}, ${nowIso}::timestamptz, ${nowIso}::timestamptz, ${row.eventId})
          ON CONFLICT (workspace_id, id_type, id_value_norm) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_identities.profile_id = ${primaryProfile}::uuid`,
    );
  }

  if (group) await linkGroups(tx, row.workspaceId, primaryProfile, event, config.policy, config.blocked);

  // Auto-patch safe profile attributes from consented traits.
  const attrOps = extractSafeAttributeOps(event);
  if (attrOps.length > 0) {
    const curProf = await tx.db.execute<{ attributes: Record<string, unknown> | null }>(
      sql`SELECT attributes FROM cdp_profiles WHERE workspace_id = ${row.workspaceId}::uuid AND profile_id = ${primaryProfile}::uuid LIMIT 1`,
    );
    const mergedAttrs = applyProfilePatch(curProf.rows[0]?.attributes ?? {}, attrOps);
    await tx.db.execute(
      sql`UPDATE cdp_profiles SET attributes = ${JSON.stringify(mergedAttrs)}::jsonb, updated_at = ${nowIso}::timestamptz
          WHERE workspace_id = ${row.workspaceId}::uuid AND profile_id = ${primaryProfile}::uuid`,
    );
  }

  // Monotonically upsert email & SMS channel endpoints (preserving suppressed/bounced/revoked status if set).
  const rawEmail = event.traits?.email?.trim().toLowerCase();
  if (rawEmail && rawEmail.includes("@")) {
    const emailHash = sha256Hex(rawEmail);
    await tx.db.execute(
      sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
          VALUES (${row.workspaceId}::uuid, ${randomUUID()}::uuid, ${primaryProfile}::uuid, 'email', ${rawEmail}, ${emailHash}, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_channel_endpoints.profile_id = ${primaryProfile}::uuid`,
    );
  }
  const rawPhone = event.traits?.phone?.trim();
  const phoneDigits = rawPhone?.replace(/\D/g, "") ?? "";
  if (rawPhone && phoneDigits.length >= 7) {
    const phoneHash = sha256Hex(phoneDigits);
    await tx.db.execute(
      sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
          VALUES (${row.workspaceId}::uuid, ${randomUUID()}::uuid, ${primaryProfile}::uuid, 'sms', ${rawPhone}, ${phoneHash}, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_channel_endpoints.profile_id = ${primaryProfile}::uuid`,
    );
  }

  // Explicit `/v1/consent` (`consent_updated` with stated consent) appends time-bounded ledger rows.
  if (row.eventName === "consent_updated" && row.consentStated) {
    const mktStatus = effectiveConsent === "marketing" ? "subscribed" : "unsubscribed";
    if (mktStatus === "unsubscribed" && Date.parse(effectiveAtIso) <= nowOf(tx).getTime()) {
      await revokeCohorts(tx, row.workspaceId, [primaryProfile]);
    }
    const evJson = JSON.stringify({ event_id: row.eventId, scope: effectiveConsent });
    for (const ch of ["email", "sms", "push", "in_app", "ads"] as const) {
      if (ch === "email" || mktStatus === "unsubscribed") {
        await tx.db.execute(
          sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
              VALUES (${randomUUID()}::uuid, ${row.workspaceId}::uuid, ${primaryProfile}::uuid, ${ch}, 'marketing', ${mktStatus}, 'v1_consent', ${evJson}::jsonb, ${effectiveAtIso}::timestamptz)`,
        );
      }
    }
    await tx.db.execute(
      sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
          VALUES (${randomUUID()}::uuid, ${row.workspaceId}::uuid, ${primaryProfile}::uuid, 'analytics', 'analytics', 'subscribed', 'v1_consent', ${evJson}::jsonb, ${effectiveAtIso}::timestamptz)`,
    );
  }

  await insertCdpEvents(tx, row.workspaceId, [{
    row, event, profileId: primaryProfile, effectiveAt: effectiveAtIso, createdAt: nowIso,
  }]);

  if (row.eventName === "purchase" && row.trust >= 2) {
    const orderId = typeof event.properties?.order_id === "string" ? event.properties.order_id.trim() : "";
    const valueMinor = typeof event.properties?.value_minor === "number" && Number.isFinite(event.properties.value_minor) ? Math.trunc(event.properties.value_minor) : 0;
    const currency = typeof event.properties?.currency === "string" && event.properties.currency.trim() ? event.properties.currency.trim().toUpperCase() : "USD";
    if (orderId) {
      await tx.db.execute(
        sql`INSERT INTO commerce_orders (workspace_id, order_id, profile_id, total_minor, currency, status, created_at)
            VALUES (${row.workspaceId}::uuid, ${orderId}, ${primaryProfile}::uuid, ${valueMinor}, ${currency}, 'paid', ${effectiveAtIso}::timestamptz)
            ON CONFLICT (workspace_id, order_id) DO NOTHING`,
      );
    }
  }

  const corrKeys = candidateCorrelationKeys(event.properties);
  const corrFilter = corrKeys.length > 0
    ? sql`(s.correlation_key = '' OR s.correlation_key = ANY(${pgTextArray(corrKeys)}))`
    : sql`s.correlation_key = ''`;
  const reason = `exit_event:${row.eventName}`;
  const exitedRunIds: string[] = [];
  const retractedMessageIds: string[] = [];

  // Restrict journey exits to the resolved primary profile plus any profiles explicitly merged into it,
  // so shared-browser co-occurring instance_ids belonging to another unmerged shopper are never retracted.
  let exitProfiles: string[] = [primaryProfile];
  if (remainingProfiles.length > 0) {
    const others = remainingProfiles;
    const mergedRes = await tx.db.execute<{ from_profile_id: string }>(
      sql`WITH RECURSIVE lineage AS (
            SELECT from_profile_id, to_profile_id
            FROM cdp_profile_merges
            WHERE workspace_id = ${row.workspaceId}::uuid
              AND to_profile_id = ${primaryProfile}::uuid
            UNION
            SELECT m.from_profile_id, m.to_profile_id
            FROM cdp_profile_merges m
            JOIN lineage l ON m.to_profile_id = l.from_profile_id
            WHERE m.workspace_id = ${row.workspaceId}::uuid
          )
          SELECT from_profile_id FROM lineage WHERE from_profile_id = ANY(${pgUuidArray(others)})`,
    );
    const mergedSet = new Set(mergedRes.rows.map((r) => canonicalUuid(String(r.from_profile_id))));
    exitProfiles = [primaryProfile, ...others.filter((pid) => mergedSet.has(pid))];
  }

  for (const profileId of exitProfiles) {
    const exitRes = await tx.db.execute<{ exited_run_ids: string[] | null; retracted_message_ids: string[] | null }>(
      sql`WITH matched AS (
            SELECT s.run_id
            FROM journey_exit_subscriptions s
            WHERE s.workspace_id = ${row.workspaceId}::uuid
              AND s.profile_id = ${profileId}::uuid
              AND s.event_name = ${row.eventName}
              AND ${corrFilter}
          ),
          exited AS (
            UPDATE journey_runs r
            SET status = 'exited', next_wake_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ${nowIso}::timestamptz
            FROM matched m
            WHERE r.workspace_id = ${row.workspaceId}::uuid
              AND r.run_id = m.run_id
              AND r.status IN ('running', 'waiting_time', 'waiting_event', 'waiting_delivery', 'awaiting_review')
            RETURNING r.run_id
          ),
          retracted AS (
            UPDATE in_app_messages m
            SET delivery_status = 'retracted', retracted_at = ${nowIso}::timestamptz, retract_reason = ${reason}
            WHERE m.workspace_id = ${row.workspaceId}::uuid
              AND m.journey_run_id IN (SELECT run_id FROM exited)
              AND m.retracted_at IS NULL
            RETURNING m.message_id, m.journey_run_id
          ),
          logged AS (
            INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
            SELECT ${row.workspaceId}::uuid, r.journey_run_id, '__exit__', 'retracted',
                   jsonb_build_object('message_id', r.message_id, 'reason', ${reason}::text, 'event_id', ${row.eventId}::text),
                   ${nowIso}::timestamptz
            FROM retracted r
            RETURNING detail ->> 'message_id' AS message_id
          ),
          held_retractions AS (
            INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
            SELECT DISTINCT ${row.workspaceId}::uuid, s.run_id, '__exit__', 'retraction_pending',
                   jsonb_build_object('message_id', s.detail ->> 'send_id', 'reason', ${reason}::text, 'event_id', ${row.eventId}::text),
                   ${nowIso}::timestamptz
            FROM journey_run_steps s
            WHERE s.workspace_id = ${row.workspaceId}::uuid
              AND s.run_id IN (SELECT run_id FROM exited)
              AND s.outcome = 'held_for_review'
              AND (s.detail ->> 'send_id') IS NOT NULL
            RETURNING run_id
          ),
          cleared AS (
            DELETE FROM journey_exit_subscriptions
            WHERE workspace_id = ${row.workspaceId}::uuid
              AND run_id IN (SELECT run_id FROM exited)
            RETURNING run_id
          )
          SELECT
            COALESCE((SELECT array_agg(run_id) FROM exited), ARRAY[]::uuid[]) AS exited_run_ids,
            COALESCE((SELECT array_agg(message_id) FROM logged), ARRAY[]::text[]) AS retracted_message_ids`,
    );
    const out = exitRes.rows[0];
    for (const id of out?.exited_run_ids ?? []) exitedRunIds.push(String(id));
    for (const id of out?.retracted_message_ids ?? []) retractedMessageIds.push(String(id));

    // Wake any `waiting_event` (`hold_until`) journey runs listening for `row.eventName`.
    await tx.db.execute(
      sql`UPDATE journey_runs
          SET status = 'waiting_time',
              next_wake_at = ${nowIso}::timestamptz,
              timeout_at = NULL,
              context_vars = coalesce(context_vars, '{}'::jsonb) || jsonb_build_object('__hold_matched:' || current_node_id, ${row.eventName}::text),
              updated_at = ${nowIso}::timestamptz
          WHERE workspace_id = ${row.workspaceId}::uuid
            AND profile_id = ${profileId}::uuid
            AND status = 'waiting_event'
            AND (context_vars -> '__hold_branches') ? ${row.eventName}::text`,
    );
  }

  // Auto-enroll primaryProfile into any LIVE journeys whose entry node triggers on `row.eventName`.
  // Runs directly inside the caller's already-locked transaction (zero nested BEGIN/COMMIT; atomic with ingest!).
  const enrolledRunIds: string[] = [];
  const { liveJourneys } = config;
  if (liveJourneys.length > 0) {
    const entryCorrKey = corrKeys[0] ?? "";
    for (const graph of liveJourneys) {
      const entryNode = graph.nodes.find((n) => n.id === graph.entryNodeId);
      if (!entryNode || entryNode.type !== "entry" || entryNode.triggerKind !== "event" || entryNode.eventName !== row.eventName) {
        continue;
      }
      const corrField = entryNode.correlationField;
      const resolvedCorr =
        corrField && typeof event.properties?.[corrField] === "string" && event.properties[corrField].trim()
          ? event.properties[corrField].trim()
          : entryCorrKey;
      const requiresCorr = graph.exitRules.some((r) => r.matchCorrelationKey);
      if (requiresCorr && !resolvedCorr) continue;

      // Collapse exit rules identically to `PostgresJourneyRunner.enroll()` (uncorrelated "" wins over correlated).
      const collapsedSubs = new Map<string, string>();
      for (const rule of graph.exitRules) {
        const ruleCorr = rule.matchCorrelationKey ? resolvedCorr : "";
        const prev = collapsedSubs.get(rule.eventName);
        if (prev === undefined || ruleCorr === "") collapsedSubs.set(rule.eventName, ruleCorr);
      }
      const subEvents = [...collapsedSubs.keys()];
      const subCorrKeys = [...collapsedSubs.values()];
      const runId = randomUUID();
      const triggerPayloadJson = JSON.stringify({
        ...(event.properties ?? {}),
        trigger_event_id: row.eventId,
        trigger_event_name: row.eventName,
      });

      const insRes = await tx.db.execute<{ run_id: string }>(
        sql`INSERT INTO journey_runs (
              workspace_id, run_id, journey_id, journey_version_id, profile_id,
              correlation_key, entry_seq, trigger_event_id, trigger_payload,
              current_node_id, status, next_wake_at, created_at, updated_at
            ) VALUES (
              ${row.workspaceId}::uuid, ${runId}::uuid, ${graph.journeyId}::uuid, ${graph.versionId}::uuid, ${primaryProfile}::uuid,
              ${resolvedCorr}, 1, ${row.eventId}, ${triggerPayloadJson}::jsonb,
              ${graph.entryNodeId}, 'waiting_time', ${nowIso}::timestamptz, ${nowIso}::timestamptz, ${nowIso}::timestamptz
            )
            ON CONFLICT (workspace_id, journey_id, profile_id, correlation_key, entry_seq) DO NOTHING
            RETURNING run_id`,
      );
      if (insRes.rows[0]?.run_id) {
        if (subEvents.length > 0) {
          await tx.db.execute(
            sql`INSERT INTO journey_exit_subscriptions (workspace_id, run_id, profile_id, event_name, correlation_key, created_at)
                SELECT ${row.workspaceId}::uuid, ${runId}::uuid, ${primaryProfile}::uuid, sub.event_name, sub.correlation_key, ${nowIso}::timestamptz
                FROM unnest(${pgTextArray(subEvents)}, ${pgTextArray(subCorrKeys)}) AS sub(event_name, correlation_key)
                ON CONFLICT DO NOTHING`,
          );
        }
        enrolledRunIds.push(String(insRes.rows[0].run_id));
      }
    }
  }

  return {
    projectedProfileIds: exitProfiles,
    exitedRunIds,
    retractedMessageIds,
    enrolledRunIds,
    mergedFromProfileIds,
  };
}
