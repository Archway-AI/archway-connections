import { createHash, randomUUID } from "node:crypto";
import {
  applyProfilePatch,
  DEFAULT_IDENTITY_POLICY,
  erasurePersonKeyForIdentity,
  identityConflict,
  identityDenylist,
  extractNormalizedIdentities,
  JourneyGraphSchema,
  journeyRequiresCorrelation,
} from "@archwayai/connections-cdp";
import type { IdentityPolicy, IdentityType, JourneyGraph, NormalizedIdentityKey, ProfilePatchOp } from "@archwayai/connections-cdp";
import { canonicalPhoneDigits, isPoisonIdentityId, legacyPhonePersonKeys, reconcileEffectiveAt, sanitizeIdentityId } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { projectMetricHistory } from "./metric-history.ts";
import { needsOrderedChannelProjection, projectChannelEffects, pushEndpointOf } from "./channel-projection.ts";
import { COOKIE_CONSENT_SOURCE, COOKIE_MARKETING_CHANNELS } from "./consent-channels.ts";
import { linkGroups, logConflict, moveMemberships, refuseUnsafeLink, splitProtected } from "./idr.ts";
import type { PoisonIdentity } from "./idr.ts";
import { revokeCohorts } from "./cohort-sync.ts";
import { enrollJourneyRuns } from "./journey-enroll.ts";
import { withdrawalFor } from "../consent-withdrawal.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, erasureHashOf, findErasureTombstones, hasAnyErasureTombstone, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { hasActiveEngineSource, isCommerceObservation, PAIRED_COMMERCE_EVENTS, storedEvent } from "../router.ts";
import type { EventRow } from "../router.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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
// Profile attributes copied from an event. Scores read `timezone` for the best send hour, and date-property triggers read `birthdate`.
const PROFILE_TRAIT_KEYS = ["first_name", "last_name", "city", "region", "postal_code", "country", "birthdate", "gender"] as const;
const PROFILE_CONTEXT_KEYS = ["timezone", "locale"] as const;

function extractSafeAttributeOps(event: ArchwayEvent): ProfilePatchOp[] {
  const ops: ProfilePatchOp[] = [];
  const pushSafe = (key: string, val: unknown) => {
    if (!key || FORBIDDEN_ATTR_KEYS.has(key) || val === undefined || val === null) return;
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      ops.push({ op: "set", key, value: val });
    }
  };
  for (const key of PROFILE_CONTEXT_KEYS) pushSafe(key, event.context?.[key]);
  const traits = event.traits;
  if (!traits || typeof traits !== "object") return ops;
  for (const key of PROFILE_TRAIT_KEYS) pushSafe(key, traits[key]);
  if (traits.extra && typeof traits.extra === "object" && !Array.isArray(traits.extra)) {
    for (const [k, v] of Object.entries(traits.extra as Record<string, unknown>)) {
      if (k.length <= 64 && /^[A-Za-z0-9_.-]+$/.test(k)) pushSafe(k, v);
    }
  }
  return ops;
}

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
  const hasFreqSends = await tx.db.execute<{ exists: boolean }>(
    sql`SELECT to_regclass('public.cdp_frequency_sends') IS NOT NULL AS exists`,
  );
  if (hasFreqSends.rows[0]?.exists) {
    await tx.db.execute(
      sql`UPDATE cdp_frequency_sends SET profile_id = ${toProfileId}::uuid
          WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
    );
  }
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
              AND ((t.correlation_key = f.correlation_key AND t.entry_seq = f.entry_seq) OR t.enrollment_key = f.enrollment_key)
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

function previousIdPersonKeys(event: ArchwayEvent): string[] {
  if (event.type !== "alias") return [];
  const rawPrev = typeof event.properties?.previous_id === "string" ? event.properties.previous_id.trim() : "";
  if (!rawPrev || isPoisonIdentityId(rawPrev)) return [];
  const keys = new Set<string>([`iid:${rawPrev}`, `uid:${rawPrev}`]);
  if (UUID_RE.test(rawPrev)) keys.add(`uid:${canonicalUuid(rawPrev)}`);
  return [...keys];
}

// `mapWebhook` (sources/webhook-events.ts) names a Shopify customer `shopify:<webhook source id>:<customer id>`; canonical import names the same customer
// `shopify:<customer id>` (an external_id, beside the bare customer_id). The webhook name implies the canonical one, so the projection links both and a
// customer seen first by either path, then by the other, stays one profile.
const SHOPIFY_WEBHOOK_USER_ID_RE = /^shopify:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(.+)$/i;

/** `uid:shopify:<customer id>` and bare `uid:<customer id>` for a Shopify webhook customer, else nothing. */
export function shopifyCustomerPersonKeys(event: Pick<ArchwayEvent, "identity">): string[] {
  const customerId = sanitizeIdentityId(event.identity?.user_id?.trim().match(SHOPIFY_WEBHOOK_USER_ID_RE)?.[1]);
  return customerId ? [`uid:shopify:${customerId}`, `uid:${customerId}`] : [];
}

/**
 * Person keys an event implies beyond its own identity: the previous id of an alias, and the canonical id of a Shopify webhook customer.
 * Ingest locks and checks the erasure tombstones of these keys with the event's own, so an erased customer cannot come back through the other name.
 */
export function aliasPreviousPersonKeys(event: ArchwayEvent): string[] {
  return [...previousIdPersonKeys(event), ...shopifyCustomerPersonKeys(event)];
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

export async function resolveBatchCdpProfileIds(tx: Deps, workspaceId: string, allKeys: readonly string[]): Promise<string[]> {
  if (!tx.cdpEnabled || allKeys.length === 0) return [];
  const lookup = identityPairsFromPersonKeys(allKeys);
  if (lookup.idTypes.length === 0 && lookup.directProfileIds.length === 0) return [];
  const found = new Set<string>();
  if (lookup.idTypes.length > 0) {
    const res = await tx.db.execute<{ profile_id: string }>(
      sql`SELECT DISTINCT i.profile_id
          FROM cdp_identities i
          JOIN unnest(${sql.param(lookup.idTypes)}::text[], ${sql.param(lookup.idValues)}::text[]) AS q(id_type, id_value_norm)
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
            AND profile_id = ANY(${sql.param(lookup.directProfileIds)}::uuid[])`,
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

export function prepareBatchCdpProjection(tx: Deps, workspaceId: string, lockedProfileIds: ReadonlySet<string>): BatchCdpProjection {
  let config: ReturnType<typeof loadProjectionConfig> | undefined;
  return { lockedProfileIds, config: () => (config ??= loadProjectionConfig(tx, workspaceId)) };
}

type ProjectionOptions = {
  readonly history?: HistoricalProjection[];
  readonly userIdKind?: "profile";
  readonly sourceKind?: string;
  readonly poison?: PoisonIdentity;
  readonly revocationKeys?: readonly string[];
  readonly withdrawn?: ConsentScope | null;
  readonly pairedShop?: boolean;
  readonly batch?: BatchCdpProjection;
};

type BatchProjection = { row: EventRow; withdrawn: ConsentScope | null; poison?: PoisonIdentity; pairedShop?: boolean; revocationKeys?: readonly string[] };

function projectionEffectiveAt(row: EventRow, event: ArchwayEvent): string {
  return reconcileEffectiveAt({
    occurredAt: row.occurredAt.toISOString(),
    sentAt: event.sent_at ?? null,
    receivedAt: row.receivedAt.toISOString(),
  }).effectiveAt;
}

const PROVENANCE_EVENTS = new Set(["purchase", "refund", "message_opened", "message_clicked"]);

type CdpEventProjection = {
  row: EventRow; event: ArchwayEvent; profileId: string; effectiveAt: string; createdAt: string;
};

type HistoricalProjection = CdpEventProjection & { createdProfile: boolean };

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

function liveJourneyTriggerEvents(liveJourneys: readonly JourneyGraph[]): Set<string> {
  const triggers = new Set<string>();
  for (const graph of liveJourneys) {
    const entryNode = graph.nodes.find((n) => n.id === graph.entryNodeId);
    if (entryNode?.type === "entry" && entryNode.triggerKind === "event" && entryNode.eventName) {
      triggers.add(entryNode.eventName);
    }
  }
  return triggers;
}

function canonicalIdentityLookupKey(idType: string, idValueNorm: string): string {
  if ((idType === "customer_id" || idType === "external_id") && UUID_RE.test(idValueNorm)) {
    return `${idType}:${canonicalUuid(idValueNorm)}`;
  }
  return `${idType}:${idValueNorm}`;
}

function extractSafeAttributePatch(event: ArchwayEvent): Record<string, string | number | boolean> | null {
  const ops = extractSafeAttributeOps(event);
  if (ops.length === 0) return null;
  const patch: Record<string, string | number | boolean> = Object.create(null) as Record<string, string | number | boolean>;
  for (const op of ops) {
    if (op.op === "set") patch[op.key] = op.value as string | number | boolean;
  }
  return patch;
}

type PreparedBulkEntry = {
  readonly index: number;
  readonly row: EventRow;
  readonly event: ArchwayEvent;
  readonly profileRef: boolean;
  readonly normalizedIds: readonly NormalizedIdentityKey[];
  readonly lookup: { readonly idTypes: string[]; readonly idValues: string[]; readonly directProfileIds: string[] };
  /** The legacy bare 10-digit hash of a US/CA phone. It is looked up in the slice's one identity query; a hit sends the event to the ordered path. */
  readonly legacyPhoneHashes: readonly string[];
  readonly attrPatch: Record<string, string | number | boolean> | null;
};

function prepareStaticBulkEntry(
  item: BatchProjection,
  index: number,
  policy: IdentityPolicy,
  blocked: ReadonlySet<string>,
  triggerEvents: ReadonlySet<string>,
  userIdKind?: "profile",
): { kind: "skip" } | { kind: "ordered" } | { kind: "bulk"; entry: PreparedBulkEntry } {
  const { row, withdrawn, poison } = item;
  if (poison || row.type === "group" || row.eventName === "group" || row.type === "alias") return { kind: "ordered" };
  if (row.eventName === "consent_updated" && row.consentStated) return { kind: "ordered" };
  if (PAIRED_COMMERCE_EVENTS.has(row.eventName) || triggerEvents.has(row.eventName)) return { kind: "ordered" };
  if ((row.consentScope !== "marketing" && row.consentScope !== "analytics") || row.personKeys.length === 0) {
    return { kind: "skip" };
  }
  const scope = withdrawn ? minScope(row.consentScope, withdrawn) : row.consentScope;
  if (scope !== "marketing" && scope !== "analytics") return { kind: "skip" };

  const event = storedEvent(row.payload);
  if (needsOrderedChannelProjection(event) || shopifyCustomerPersonKeys(event).length > 0) return { kind: "ordered" };
  const uid = event.identity?.user_id?.trim() ?? "";
  const profileRef = userIdKind === "profile" && UUID_RE.test(uid);
  if (profileRef) {
    return {
      kind: "bulk",
      entry: {
        index,
        row,
        event,
        profileRef: true,
        normalizedIds: [],
        lookup: { idTypes: [], idValues: [], directProfileIds: [canonicalUuid(uid)] },
        legacyPhoneHashes: [],
        attrPatch: extractSafeAttributePatch(event),
      },
    };
  }
  const normalizedIds = extractNormalizedIdentities({
    customerId: event.identity?.user_id ?? null,
    email: event.traits?.email ?? null,
    phone: event.traits?.phone ?? null,
    instanceId: event.identity?.instance_id ?? null,
  });
  if (normalizedIds.length === 0 || identityConflict(policy, normalizedIds, blocked)) return { kind: "ordered" };

  const expectedKeys = new Set<string>();
  for (const id of normalizedIds) {
    const pk = erasurePersonKeyForIdentity(id);
    expectedKeys.add(pk);
    if ((id.idType === "customer_id" || id.idType === "external_id") && UUID_RE.test(id.idValueNorm)) {
      expectedKeys.add(`uid:${canonicalUuid(id.idValueNorm)}`);
    }
  }
  if (row.personKeys.some((key) => !expectedKeys.has(key))) return { kind: "ordered" };

  const lookup = identityPairsFromPersonKeys(row.personKeys);
  if (lookup.idTypes.length === 0 && lookup.directProfileIds.length === 0) return { kind: "skip" };

  return {
    kind: "bulk",
    entry: {
      index,
      row,
      event,
      profileRef: false,
      normalizedIds,
      lookup,
      legacyPhoneHashes: legacyPhonePersonKeys(event.traits?.phone).map((key) => key.slice(3)),
      attrPatch: extractSafeAttributePatch(event),
    },
  };
}

async function projectSafeBatchSlice(
  tx: Deps,
  workspaceId: string,
  entries: readonly PreparedBulkEntry[],
  lockedProfileIds: ReadonlySet<string>,
  policy: IdentityPolicy,
  blocked: ReadonlySet<string>,
): Promise<number> {
  if (entries.length === 0) return 0;

  const allIdTypes: string[] = [];
  const allIdValues: string[] = [];
  const seenLookupPair = new Set<string>();
  const directProfileIdSet = new Set<string>();
  for (const entry of entries) {
    for (let i = 0; i < entry.lookup.idTypes.length; i++) {
      const idType = entry.lookup.idTypes[i]!;
      const idValue = entry.lookup.idValues[i]!;
      const dedupKey = `${idType}\0${idValue}`;
      if (!seenLookupPair.has(dedupKey)) {
        seenLookupPair.add(dedupKey);
        allIdTypes.push(idType);
        allIdValues.push(idValue);
      }
    }
    for (const hash of entry.legacyPhoneHashes) {
      const dedupKey = `phone_hash\0${hash}`;
      if (!seenLookupPair.has(dedupKey)) {
        seenLookupPair.add(dedupKey);
        allIdTypes.push("phone_hash");
        allIdValues.push(hash);
      }
    }
    for (const pid of entry.lookup.directProfileIds) directProfileIdSet.add(pid);
  }

  const dbIdentityMap = new Map<string, { profileId: string; priority: number }>();
  if (allIdTypes.length > 0) {
    const matches = await tx.db.execute<{ id_type: IdentityType; id_value_norm: string; profile_id: string; priority: number }>(
      sql`SELECT i.id_type, i.id_value_norm, i.profile_id, i.priority
          FROM cdp_identities i
          JOIN unnest(${sql.param(allIdTypes)}::text[], ${sql.param(allIdValues)}::text[]) AS q(id_type, id_value_norm)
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
    for (const r of matches.rows) {
      dbIdentityMap.set(canonicalIdentityLookupKey(r.id_type, r.id_value_norm), {
        profileId: canonicalUuid(String(r.profile_id)),
        priority: Number(r.priority ?? 100),
      });
    }
  }

  const dbDirectProfiles = new Set<string>();
  if (directProfileIdSet.size > 0) {
    const directRes = await tx.db.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_profiles
          WHERE workspace_id = ${workspaceId}::uuid
            AND profile_id = ANY(${sql.param([...directProfileIdSet])}::uuid[])`,
    );
    for (const r of directRes.rows) dbDirectProfiles.add(canonicalUuid(String(r.profile_id)));
  }

  const existingProfileSet = new Set<string>(dbDirectProfiles);
  for (const hit of dbIdentityMap.values()) existingProfileSet.add(hit.profileId);
  const existingProfiles = [...existingProfileSet];
  const unlockedProfiles = new Set(existingProfiles.filter((id) => !lockedProfileIds.has(id)));

  const journeyBusyProfiles = new Set<string>();
  if (existingProfiles.length > 0) {
    const sliceEventNames = [...new Set(entries.map((e) => e.row.eventName))];
    const activeRes = await tx.db.execute<{ profile_id: string }>(
      sql`SELECT DISTINCT profile_id FROM (
            SELECT profile_id FROM journey_runs
            WHERE workspace_id = ${workspaceId}::uuid
              AND profile_id = ANY(${sql.param(existingProfiles)}::uuid[])
              AND (
                status = 'running'
                OR (status = 'waiting_event' AND (context_vars -> '__hold_branches') ?| ${sql.param(sliceEventNames)}::text[])
              )
            UNION
            SELECT profile_id FROM journey_exit_subscriptions
            WHERE workspace_id = ${workspaceId}::uuid
              AND profile_id = ANY(${sql.param(existingProfiles)}::uuid[])
              AND event_name = ANY(${sql.param(sliceEventNames)}::text[])
          ) AS active_j`,
    );
    for (const r of activeRes.rows) journeyBusyProfiles.add(canonicalUuid(String(r.profile_id)));
  }

  const profilesNeedingFullIds = new Set<string>();
  for (const entry of entries) {
    const hits = new Set<string>();
    let matchedKnown = false;
    for (let i = 0; i < entry.lookup.idTypes.length; i++) {
      const hit = dbIdentityMap.get(canonicalIdentityLookupKey(entry.lookup.idTypes[i]!, entry.lookup.idValues[i]!));
      if (hit) {
        hits.add(hit.profileId);
        if (hit.priority < 40) matchedKnown = true;
      }
    }
    for (const pid of entry.lookup.directProfileIds) {
      if (dbDirectProfiles.has(pid)) {
        hits.add(pid);
        matchedKnown = true;
      }
    }
    if (hits.size !== 1) continue;
    const [pid] = hits;
    const incomingHasKnown = entry.normalizedIds.some((id) => id.priority < 40);
    const hasNewId = entry.normalizedIds.some((id) => {
      const hit = dbIdentityMap.get(canonicalIdentityLookupKey(id.idType, id.idValueNorm));
      return !hit || hit.profileId !== pid;
    });
    if (hasNewId || (incomingHasKnown && !matchedKnown)) {
      profilesNeedingFullIds.add(pid!);
    }
  }

  const existingFullIds = new Map<string, Array<{ idType: IdentityType; idValueNorm: string; priority: number }>>();
  if (profilesNeedingFullIds.size > 0) {
    const fullRes = await tx.db.execute<{ profile_id: string; id_type: IdentityType; id_value_norm: string; priority: number }>(
      sql`SELECT profile_id, id_type, id_value_norm, priority
          FROM cdp_identities
          WHERE workspace_id = ${workspaceId}::uuid
            AND profile_id = ANY(${sql.param([...profilesNeedingFullIds])}::uuid[])`,
    );
    for (const r of fullRes.rows) {
      const pid = canonicalUuid(String(r.profile_id));
      let list = existingFullIds.get(pid);
      if (!list) {
        list = [];
        existingFullIds.set(pid, list);
      }
      list.push({ idType: r.id_type, idValueNorm: r.id_value_norm, priority: Number(r.priority ?? 100) });
    }
  }

  const inBatchOwner = new Map<string, { profileId: string; priority: number }>();
  const inBatchProfileIds = new Set<string>();
  const profileFullIds = new Map<string, Array<{ idType: IdentityType; idValueNorm: string; priority: number }>>();
  const profileOwnedKeys = new Map<string, Set<string>>();
  const freshProfileIds = new Set<string>();

  const ensureProfileTracking = (pid: string) => {
    let list = profileFullIds.get(pid);
    let owned = profileOwnedKeys.get(pid);
    if (!list || !owned) {
      const seed = existingFullIds.get(pid) ?? [];
      list = [...seed];
      owned = new Set(seed.map((id) => canonicalIdentityLookupKey(id.idType, id.idValueNorm)));
      profileFullIds.set(pid, list);
      profileOwnedKeys.set(pid, owned);
    }
    return { list, owned };
  };

  type ResolvedItem = { readonly entry: PreparedBulkEntry; readonly profileId: string; readonly isFresh: boolean };
  const resolvedItems: ResolvedItem[] = [];
  let handledCount = 0;

  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx]!;
    const matchedPids = new Set<string>();
    let matchedKnown = false;

    for (let i = 0; i < entry.lookup.idTypes.length; i++) {
      const key = canonicalIdentityLookupKey(entry.lookup.idTypes[i]!, entry.lookup.idValues[i]!);
      const hit = inBatchOwner.get(key) ?? dbIdentityMap.get(key);
      if (hit) {
        matchedPids.add(hit.profileId);
        if (hit.priority < 40) matchedKnown = true;
      }
    }
    for (const pid of entry.lookup.directProfileIds) {
      if (inBatchProfileIds.has(pid) || dbDirectProfiles.has(pid)) {
        matchedPids.add(pid);
        matchedKnown = true;
      }
    }

    // An existing profile under the legacy phone hash is stitched by the ordered path, which prefers the canonical identity.
    let needsFallback = matchedPids.size > 1
      || entry.legacyPhoneHashes.some((hash) => dbIdentityMap.has(canonicalIdentityLookupKey("phone_hash", hash)));
    if (!needsFallback) {
      for (const pid of matchedPids) {
        if (unlockedProfiles.has(pid) || journeyBusyProfiles.has(pid)) {
          needsFallback = true;
          break;
        }
      }
    }
    if (needsFallback) break;

    if (matchedPids.size === 0) {
      if (entry.profileRef) {
        handledCount += 1;
        continue;
      }
      const rawUid = entry.event.identity?.user_id?.trim() ?? "";
      const newProfileId = UUID_RE.test(rawUid) ? canonicalUuid(rawUid) : randomUUID();
      if (inBatchProfileIds.has(newProfileId) || dbDirectProfiles.has(newProfileId)) break;
      freshProfileIds.add(newProfileId);
      inBatchProfileIds.add(newProfileId);
      const { list, owned } = ensureProfileTracking(newProfileId);
      for (const id of entry.normalizedIds) {
        const key = canonicalIdentityLookupKey(id.idType, id.idValueNorm);
        inBatchOwner.set(key, { profileId: newProfileId, priority: id.priority });
        if (!owned.has(key)) {
          owned.add(key);
          list.push({ idType: id.idType, idValueNorm: id.idValueNorm, priority: id.priority });
        }
      }
      resolvedItems.push({ entry, profileId: newProfileId, isFresh: true });
      handledCount += 1;
      continue;
    }

    const [primary] = matchedPids;
    const targetPid = primary!;
    const incomingHasKnown = entry.normalizedIds.some((id) => id.priority < 40);
    const { list, owned } = ensureProfileTracking(targetPid);

    if (incomingHasKnown && !matchedKnown && list.some((id) => id.priority < 40)) {
      break;
    }

    const additions: NormalizedIdentityKey[] = [];
    for (const id of entry.normalizedIds) {
      const key = canonicalIdentityLookupKey(id.idType, id.idValueNorm);
      const existingHit = inBatchOwner.get(key) ?? dbIdentityMap.get(key);
      if (existingHit?.profileId === targetPid || owned.has(key)) continue;
      additions.push(id);
    }

    if (additions.length > 0) {
      const proposed = [...list, ...additions];
      if (identityConflict(policy, proposed, blocked)) break;
      for (const id of additions) {
        const key = canonicalIdentityLookupKey(id.idType, id.idValueNorm);
        inBatchOwner.set(key, { profileId: targetPid, priority: id.priority });
        owned.add(key);
        list.push({ idType: id.idType, idValueNorm: id.idValueNorm, priority: id.priority });
      }
    }

    resolvedItems.push({ entry, profileId: targetPid, isFresh: freshProfileIds.has(targetPid) });
    handledCount += 1;
  }

  if (resolvedItems.length === 0) return handledCount;

  const freshToLock = [...freshProfileIds].filter((id) => !lockedProfileIds.has(id));
  if (freshToLock.length > 0) {
    await acquireErasureLocks(tx.db, freshToLock.map((id) => profileLockKey(workspaceId, id)));
  }
  const targetProfileIds = [...new Set(resolvedItems.map((r) => r.profileId))];
  const erased = await findErasureTombstones(tx.db, workspaceId, targetProfileIds.flatMap(profileTombstoneHashes));
  if (erased.size > 0) return 0;

  const newProfiles = new Map<string, { attrs: Record<string, string | number | boolean>; createdAt: string; updatedAt: string }>();
  const existingAttrUpdates = new Map<string, { patch: Record<string, string | number | boolean>; updatedAt: string }>();
  const identities = new Map<
    string,
    { idType: IdentityType; idValueNorm: string; profileId: string; priority: number; firstSeen: string; lastSeen: string; eventId: string }
  >();
  type BulkEndpoint = {
    endpointId: string; profileId: string; channel: string; address: string; addressHash: string; lastSeen: string; createdAt: string;
    platform: string | null; appVersion: string | null; osPermission: string | null;
  };
  const endpoints = new Map<string, BulkEndpoint>();
  const cdpEvents: CdpEventProjection[] = [];

  const recordEndpoint = (
    channel: string, address: string, addressHash: string, profileId: string, now: string,
    device: Pick<BulkEndpoint, "platform" | "appVersion" | "osPermission"> = { platform: null, appVersion: null, osPermission: null },
  ) => {
    const epKey = `${channel}\0${addressHash}`;
    const existing = endpoints.get(epKey);
    if (existing) {
      if (existing.profileId === profileId) {
        existing.lastSeen = now;
        existing.platform = device.platform ?? existing.platform;
        existing.appVersion = device.appVersion ?? existing.appVersion;
        existing.osPermission = device.osPermission ?? existing.osPermission;
      }
      return;
    }
    endpoints.set(epKey, { endpointId: randomUUID(), profileId, channel, address, addressHash, lastSeen: now, createdAt: now, ...device });
  };

  for (const { entry, profileId, isFresh } of resolvedItems) {
    const now = nowOf(tx).toISOString();
    if (isFresh) {
      let prof = newProfiles.get(profileId);
      if (!prof) {
        prof = { attrs: Object.create(null) as Record<string, string | number | boolean>, createdAt: now, updatedAt: now };
        newProfiles.set(profileId, prof);
      }
      if (entry.attrPatch) {
        Object.assign(prof.attrs, entry.attrPatch);
        prof.updatedAt = now;
      }
    } else if (entry.attrPatch) {
      let upd = existingAttrUpdates.get(profileId);
      if (!upd) {
        upd = { patch: Object.create(null) as Record<string, string | number | boolean>, updatedAt: now };
        existingAttrUpdates.set(profileId, upd);
      }
      Object.assign(upd.patch, entry.attrPatch);
      upd.updatedAt = now;
    }

    for (const id of entry.normalizedIds) {
      const dedupKey = `${id.idType}\0${id.idValueNorm}`;
      const existing = identities.get(dedupKey);
      if (existing) {
        if (existing.profileId === profileId) existing.lastSeen = now;
      } else {
        identities.set(dedupKey, {
          idType: id.idType, idValueNorm: id.idValueNorm, profileId, priority: id.priority,
          firstSeen: now, lastSeen: now, eventId: entry.row.eventId,
        });
      }
    }

    const rawEmail = entry.event.traits?.email?.trim().toLowerCase();
    if (rawEmail && rawEmail.includes("@")) recordEndpoint("email", rawEmail, sha256Hex(rawEmail), profileId, now);

    const rawPhone = entry.event.traits?.phone?.trim();
    const phoneDigits = canonicalPhoneDigits(rawPhone);
    if (rawPhone && phoneDigits) recordEndpoint("sms", rawPhone, sha256Hex(phoneDigits), profileId, now);

    const push = pushEndpointOf(entry.event);
    if (push) {
      recordEndpoint(push.channel, push.token, push.tokenHash, profileId, now, { platform: push.platform, appVersion: push.appVersion, osPermission: push.osPermission });
    }

    cdpEvents.push({ row: entry.row, event: entry.event, profileId, effectiveAt: projectionEffectiveAt(entry.row, entry.event), createdAt: now });
  }

  if (newProfiles.size > 0) {
    const rows = [...newProfiles.entries()];
    await tx.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at, updated_at)
          SELECT ${workspaceId}::uuid, v.profile_id, v.attributes, v.created_at, v.updated_at
          FROM unnest(
            ${sql.param(rows.map(([id]) => id))}::uuid[],
            ${sql.param(rows.map(([, p]) => JSON.stringify(p.attrs)))}::jsonb[],
            ${sql.param(rows.map(([, p]) => p.createdAt))}::timestamptz[],
            ${sql.param(rows.map(([, p]) => p.updatedAt))}::timestamptz[]
          ) AS v(profile_id, attributes, created_at, updated_at)
          ON CONFLICT (workspace_id, profile_id) DO NOTHING`,
    );
  }

  if (existingAttrUpdates.size > 0) {
    const rows = [...existingAttrUpdates.entries()];
    await tx.db.execute(
      sql`UPDATE cdp_profiles AS p
          SET attributes = COALESCE(p.attributes, '{}'::jsonb) || v.patch,
              updated_at = v.updated_at
          FROM unnest(
            ${sql.param(rows.map(([id]) => id))}::uuid[],
            ${sql.param(rows.map(([, u]) => JSON.stringify(u.patch)))}::jsonb[],
            ${sql.param(rows.map(([, u]) => u.updatedAt))}::timestamptz[]
          ) AS v(profile_id, patch, updated_at)
          WHERE p.workspace_id = ${workspaceId}::uuid
            AND p.profile_id = v.profile_id
            AND NOT COALESCE(p.attributes, '{}'::jsonb) @> v.patch`,
    );
  }

  if (identities.size > 0) {
    const rows = [...identities.values()];
    await tx.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
          SELECT ${workspaceId}::uuid, v.id_type, v.id_value_norm, v.profile_id, v.priority, v.first_seen, v.last_seen, v.event_id
          FROM unnest(
            ${sql.param(rows.map((r) => r.idType))}::text[],
            ${sql.param(rows.map((r) => r.idValueNorm))}::text[],
            ${sql.param(rows.map((r) => r.profileId))}::uuid[],
            ${sql.param(rows.map((r) => r.priority))}::smallint[],
            ${sql.param(rows.map((r) => r.firstSeen))}::timestamptz[],
            ${sql.param(rows.map((r) => r.lastSeen))}::timestamptz[],
            ${sql.param(rows.map((r) => r.eventId))}::text[]
          ) AS v(id_type, id_value_norm, profile_id, priority, first_seen, last_seen, event_id)
          ON CONFLICT (workspace_id, id_type, id_value_norm) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_identities.profile_id = EXCLUDED.profile_id`,
    );
  }

  if (endpoints.size > 0) {
    const rows = [...endpoints.values()];
    await tx.db.execute(
      sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, platform, app_version, os_permission, status, last_seen_at, created_at)
          SELECT ${workspaceId}::uuid, v.endpoint_id, v.profile_id, v.channel, v.address, v.address_hash, v.platform, v.app_version, v.os_permission, 'active', v.last_seen, v.created_at
          FROM unnest(
            ${sql.param(rows.map((r) => r.endpointId))}::uuid[],
            ${sql.param(rows.map((r) => r.profileId))}::uuid[],
            ${sql.param(rows.map((r) => r.channel))}::text[],
            ${sql.param(rows.map((r) => r.address))}::text[],
            ${sql.param(rows.map((r) => r.addressHash))}::text[],
            ${sql.param(rows.map((r) => r.platform))}::text[],
            ${sql.param(rows.map((r) => r.appVersion))}::text[],
            ${sql.param(rows.map((r) => r.osPermission))}::text[],
            ${sql.param(rows.map((r) => r.lastSeen))}::timestamptz[],
            ${sql.param(rows.map((r) => r.createdAt))}::timestamptz[]
          ) AS v(endpoint_id, profile_id, channel, address, address_hash, platform, app_version, os_permission, last_seen, created_at)
          ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at,
              platform = COALESCE(EXCLUDED.platform, cdp_channel_endpoints.platform),
              app_version = COALESCE(EXCLUDED.app_version, cdp_channel_endpoints.app_version),
              os_permission = COALESCE(EXCLUDED.os_permission, cdp_channel_endpoints.os_permission)
          WHERE cdp_channel_endpoints.profile_id = EXCLUDED.profile_id`,
    );
  }

  await insertCdpEvents(tx, workspaceId, cdpEvents);
  return handledCount;
}

export async function projectEventsToCdpAndJourneys(
  tx: Deps, workspaceId: string, events: readonly BatchProjection[], batch: BatchCdpProjection, userIdKind?: "profile", sourceKind?: string, historyOnly = false,
): Promise<void> {
  if (!tx.cdpEnabled || events.length === 0) return;
  if (historyOnly) {
    const history: HistoricalProjection[] = [];
    for (const { row, withdrawn, poison, pairedShop, revocationKeys } of events) {
      await projectEventToCdpAndJourneys(tx, row, { withdrawn, batch, poison, pairedShop, revocationKeys, userIdKind, sourceKind, history });
    }
    if (history.length) {
      await projectMetricHistory(tx.db.$client, workspaceId, nowOf(tx).toISOString(), history,
        () => insertCdpEvents(tx, workspaceId, history));
    }
    return;
  }

  const { liveJourneys, policy, blocked } = await batch.config();
  const triggerEvents = liveJourneyTriggerEvents(liveJourneys);

  const flushBulkRun = async (run: PreparedBulkEntry[]) => {
    let offset = 0;
    while (offset < run.length) {
      const handled = await projectSafeBatchSlice(tx, workspaceId, run.slice(offset), batch.lockedProfileIds, policy, blocked);
      offset += handled;
      if (offset < run.length) {
        const fallback = events[run[offset]!.index]!;
        await projectEventToCdpAndJourneys(tx, fallback.row, {
          withdrawn: fallback.withdrawn,
          batch,
          poison: fallback.poison,
          pairedShop: fallback.pairedShop,
          revocationKeys: fallback.revocationKeys,
          userIdKind,
          sourceKind,
        });
        offset += 1;
      }
    }
  };

  let bulkRun: PreparedBulkEntry[] = [];
  for (let i = 0; i < events.length; i++) {
    const item = events[i]!;
    const decision = prepareStaticBulkEntry(item, i, policy, blocked, triggerEvents, userIdKind);
    if (decision.kind === "skip") continue;
    if (decision.kind === "bulk") {
      bulkRun.push(decision.entry);
      continue;
    }
    if (bulkRun.length > 0) {
      await flushBulkRun(bulkRun);
      bulkRun = [];
    }
    await projectEventToCdpAndJourneys(tx, item.row, {
      withdrawn: item.withdrawn,
      batch,
      poison: item.poison,
      pairedShop: item.pairedShop,
      revocationKeys: item.revocationKeys,
      userIdKind,
      sourceKind,
    });
  }
  if (bulkRun.length > 0) {
    await flushBulkRun(bulkRun);
  }
}

async function filterNonTombstonedProfiles(db: Deps["db"], workspaceId: string, profileIds: readonly string[]): Promise<string[]> {
  if (profileIds.length === 0) return [];
  const hashes: string[] = [];
  const entries = profileIds.map((pid) => {
    const lower = canonicalUuid(pid);
    const profileHash = erasureHashOf(`profile:${lower}`);
    const uidHash = erasureHashOf(`uid:${lower}`);
    hashes.push(profileHash, uidHash);
    return { pid, profileHash, uidHash };
  });
  const tombstones = await findErasureTombstones(db, workspaceId, [...new Set(hashes)]);
  return entries
    .filter((entry) => !tombstones.has(entry.profileHash) && !tombstones.has(entry.uidHash))
    .map((entry) => entry.pid);
}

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
  const channels: string[] = [...COOKIE_MARKETING_CHANNELS];
  if (scope !== "analytics") channels.push("analytics");
  const liveProfiles = [...new Set(await filterNonTombstonedProfiles(tx.db, workspaceId, profiles))].sort();
  if (liveProfiles.length > 0) {
    await tx.db.execute(sql`INSERT INTO cdp_consent_ledger
      (consent_id,workspace_id,profile_id,channel,purpose,status,source,evidence,effective_at)
      SELECT uuidv7(),${workspaceId}::uuid,p.profile_id,ch.channel,
        CASE WHEN ch.channel='analytics' THEN 'analytics' ELSE 'marketing' END,
        'unsubscribed','v1_consent',${evidence}::jsonb,${effectiveAt}::timestamptz
      FROM unnest(${sql.param(liveProfiles)}::uuid[]) AS p(profile_id)
      CROSS JOIN unnest(${sql.param(channels)}::text[]) AS ch(channel)`);
  }
  if (Date.parse(effectiveAt) <= nowOf(tx).getTime()) await revokeCohorts(tx, workspaceId, profiles);
}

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

/** Why a verified profile did not get the device: the request's consent does not allow linking, or the profile or the device was erased, or the IDR policy refused the link. */
export type InstanceBindOutcome =
  | { readonly stitched: true; readonly mergedFromProfileId?: string }
  | { readonly stitched: false; readonly reason: "consent_required" | "erased" | "refused" };

/** The person keys whose erasure locks `bindInstanceToProfile` takes. A caller that locks first passes these too, so the bind takes no new lock. */
export function instanceBindPersonKeys(profileId: string, instanceId: string): string[] {
  return [`uid:${canonicalUuid(profileId)}`, `iid:${instanceId.trim()}`];
}

/**
 * Binds an anonymous device (`instance_id`) to a profile that a signed token proved: a click token on landing, or the profile a deferred link was clicked for.
 * Only a request with analytics or marketing consent binds, as the deferred-link stitch requires. It takes the erasure locks of both keys and of the device's
 * current owner in one call, refuses an erased profile or device, and leaves the IDR policy (denylist, caps, split protection) to `stitchAppInstanceToProfile`.
 * An anonymous profile that owns the device merges into the verified one.
 */
export async function bindInstanceToProfile(
  tx: Deps,
  input: {
    workspaceId: string;
    profileId: string;
    instanceId: string;
    scope: ConsentScope;
    eventId: string;
    nowIso: string;
    prelockedProfileIds?: ReadonlySet<string>;
  },
): Promise<InstanceBindOutcome> {
  const { workspaceId, profileId, instanceId, scope, eventId, nowIso } = input;
  const cleanId = instanceId.trim();
  if (scope !== "analytics" && scope !== "marketing") return { stitched: false, reason: "consent_required" };
  if (!tx.cdpEnabled || !cleanId || isPoisonIdentityId(cleanId) || !UUID_RE.test(profileId)) return { stitched: false, reason: "refused" };
  const targetPid = canonicalUuid(profileId);
  const keys = instanceBindPersonKeys(targetPid, cleanId);
  const guards = erasureGuardsForKeys(workspaceId, keys);
  const locked = new Set<string>(input.prelockedProfileIds ?? []);
  const lockNewOwners = async () => {
    const owners = await resolveBatchCdpProfileIds(tx, workspaceId, [keys[1]!]);
    const needed = owners.filter((pid) => !locked.has(pid));
    if (needed.length > 0 || locked.size === 0) {
      const lockKeys = [
        ...(input.prelockedProfileIds ? [] : guards.lockKeys),
        ...(locked.has(targetPid) ? [] : [profileLockKey(workspaceId, targetPid)]),
        ...needed.map((pid) => profileLockKey(workspaceId, pid)),
      ];
      if (lockKeys.length > 0) await acquireErasureLocks(tx.db, lockKeys);
      locked.add(targetPid);
      for (const pid of needed) locked.add(pid);
    }
    return owners;
  };
  let owners = await lockNewOwners();
  // Re-read after taking locks so a concurrent owner created before the lock is also locked before merge.
  const rechecked = await resolveBatchCdpProfileIds(tx, workspaceId, [keys[1]!]);
  if (rechecked.some((pid) => !locked.has(pid))) owners = await lockNewOwners();

  if (await hasAnyErasureTombstone(tx.db, workspaceId, guards.tombstoneHashes)) return { stitched: false, reason: "erased" };

  // Check profile suppression, analytics opt-out, and consent withdrawals before linking the device.
  const profRes = await tx.db.execute<{ suppressed_at: Date | string | null }>(
    sql`SELECT suppressed_at FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${targetPid}::uuid LIMIT 1`,
  );
  if (profRes.rows.length === 0) return { stitched: false, reason: "refused" };
  if (profRes.rows[0]!.suppressed_at !== null) return { stitched: false, reason: "consent_required" };

  const analyticsOptOut = await tx.db.execute<{ status: string }>(
    sql`SELECT l.status FROM cdp_consent_ledger l
        WHERE l.workspace_id = ${workspaceId}::uuid AND l.profile_id = ${targetPid}::uuid
          AND l.purpose = 'analytics' AND l.effective_at <= ${nowIso}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM cdp_split_grants g WHERE g.consent_id = l.consent_id)
        ORDER BY l.effective_at DESC, (l.endpoint_id IS NOT NULL) DESC,
          CASE l.status WHEN 'suppressed' THEN 0 WHEN 'unsubscribed' THEN 1 WHEN 'not_subscribed' THEN 2 WHEN 'pending_double_opt_in' THEN 3 ELSE 4 END
        LIMIT 1`,
  );
  if (analyticsOptOut.rows[0]?.status === "unsubscribed" || analyticsOptOut.rows[0]?.status === "suppressed") {
    return { stitched: false, reason: "consent_required" };
  }

  const idRows = await tx.db.execute<{ id_type: string; id_value_norm: string }>(
    sql`SELECT id_type, id_value_norm FROM cdp_identities
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${sql.param([...new Set([targetPid, ...owners])])}::uuid[])`,
  );
  const consentKeys = new Set<string>(keys);
  for (const r of idRows.rows) {
    if (r.id_type === "email_hash") consentKeys.add(`em:${r.id_value_norm}`);
    else if (r.id_type === "phone_hash") consentKeys.add(`ph:${r.id_value_norm}`);
    else if (r.id_type === "instance_id") consentKeys.add(`iid:${r.id_value_norm}`);
    else consentKeys.add(`uid:${r.id_value_norm}`);
  }
  const withdrawn = await withdrawalFor(tx, workspaceId, [...consentKeys], new Date(nowIso));
  const effective = withdrawn ? minScope(scope, withdrawn) : scope;
  if (effective !== "analytics" && effective !== "marketing") {
    return { stitched: false, reason: "consent_required" };
  }

  const result = await stitchAppInstanceToProfile(tx, workspaceId, targetPid, cleanId, eventId, nowIso);
  if (!result.stitched) return { stitched: false, reason: "refused" };
  return result.mergedFromProfileId ? { stitched: true, mergedFromProfileId: result.mergedFromProfileId } : { stitched: true };
}

export async function projectEventToCdpAndJourneys(
  tx: Deps,
  row: EventRow,
  options?: ProjectionOptions,
): Promise<CdpProjectionResult> {
  if (!tx.cdpEnabled) return EMPTY_RESULT;
  const lockProfiles = (ids: readonly string[]) => acquireErasureLocks(tx.db,
    ids.filter((id) => !options?.batch?.lockedProfileIds.has(id)).map((id) => profileLockKey(row.workspaceId, id)));

  if (
    row.eventName === "consent_updated" &&
    row.consentStated &&
    (row.consentScope === "denied" || row.consentScope === "unknown")
  ) {
    await recordCdpConsentWithdrawal(tx, {
      workspaceId: row.workspaceId, eventId: row.eventId, scope: row.consentScope,
      personKeys: [...new Set([...row.personKeys, ...legacyPhonePersonKeys(storedEvent(row.payload).traits?.phone), ...(options?.revocationKeys ?? [])])],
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

  if (isCommerceObservation(row)) {
    if (options?.pairedShop ?? await hasActiveEngineSource(tx, row.workspaceId)) return EMPTY_RESULT;
  }

  const config = await (options?.batch?.config() ?? loadProjectionConfig(tx, row.workspaceId));
  const stored = storedEvent(row.payload);
  const group = row.type === "group" || row.eventName === "group";
  const profileRef = options?.userIdKind === "profile";
  const uid = stored.identity?.user_id ?? "";
  if (profileRef && (row.type !== "track" || group || !UUID_RE.test(uid))) return EMPTY_RESULT;
  const event = group || profileRef ? { ...stored, traits: {} } : stored;
  const aliasPrevKeys = previousIdPersonKeys(event);
  const shopifyKeys = profileRef ? [] : shopifyCustomerPersonKeys(event);
  const deniedPrevious = aliasPrevKeys.find(key => config.blocked.has(key.slice(4).toLowerCase()));
  if (deniedPrevious) {
    await logConflict(tx, row.workspaceId, { reason: "denylisted_identifier", idType: "instance_id", idValueNorm: deniedPrevious.slice(4) }, row.eventId);
    return EMPTY_RESULT;
  }
  // A profile written before phones were canonical holds the bare 10-digit hash: match it too, behind the canonical one.
  const legacyPhoneKeys = profileRef ? [] : legacyPhonePersonKeys(event.traits?.phone);
  const legacyPhoneHashes = new Set(legacyPhoneKeys.map((key) => key.slice(3)));
  const currentLookup = profileRef
    ? { idTypes: [], idValues: [], directProfileIds: [canonicalUuid(uid)] }
    : identityPairsFromPersonKeys([...row.personKeys, ...legacyPhoneKeys, ...shopifyKeys]);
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

const AUTHORITATIVE_IDENTITY_PRIORITY = 10;
const ANONYMOUS_IDENTITY_PRIORITY = 40;

  const candidates: Array<{ profileId: string; priority: number; firstSeenMs: number; fromCurrentKnown: boolean; legacy: boolean }> = [];

  const queryIdentityCandidates = async (
    lk: { idTypes: string[]; idValues: string[]; directProfileIds: string[] },
    isCurrentEventKey: boolean,
  ) => {
    if (lk.idTypes.length > 0) {
      const res = await tx.db.execute<{ profile_id: string; priority: number; first_seen_at: Date | string; id_type: string; id_value_norm: string }>(
        sql`SELECT i.profile_id, i.priority, i.first_seen_at, i.id_type, i.id_value_norm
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
          priority: isCurrentEventKey ? prio : Math.max(prio, ANONYMOUS_IDENTITY_PRIORITY),
          firstSeenMs: Number.isFinite(ts) ? ts : 0,
          fromCurrentKnown: isCurrentEventKey && prio < ANONYMOUS_IDENTITY_PRIORITY,
          legacy: isCurrentEventKey && r.id_type === "phone_hash" && legacyPhoneHashes.has(String(r.id_value_norm)),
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
          priority: isCurrentEventKey ? AUTHORITATIVE_IDENTITY_PRIORITY : ANONYMOUS_IDENTITY_PRIORITY,
          firstSeenMs: Number.isFinite(ts) ? ts : 0,
          fromCurrentKnown: isCurrentEventKey,
          legacy: false,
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
      Number(a.legacy) - Number(b.legacy) ||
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

  const shopifyBareCustomerId = shopifyKeys[1]?.slice(4);
  const rawNormalizedIds = profileRef ? [] : extractNormalizedIdentities({
    customerId: event.identity?.user_id ?? null,
    email: event.traits?.email ?? null,
    phone: event.traits?.phone ?? null,
    instanceId: event.identity?.instance_id ?? null,
    externalId: shopifyKeys[0]?.slice(4) ?? null,
  });
  let normalizedIds = rawNormalizedIds;
  // Under strict_auth (customer_id cap = 1), a canonical-imported Shopify profile already holds the bare numeric
  // `customer_id = <id>` while a Shopify webhook carries `shopify:<sourceId>:<id>`. Both name the same customer, so
  // keep the existing bare customer_id and link via `external_id = shopify:<id>` instead of failing strict_auth.
  if (config.policy.strict_auth && shopifyBareCustomerId && matchedProfiles.length > 0) {
    const existingBare = await tx.db.execute<{ hit: number }>(
      sql`SELECT 1 AS hit FROM cdp_identities
          WHERE workspace_id = ${row.workspaceId}::uuid
            AND profile_id = ${matchedProfiles[0]!}::uuid
            AND id_type = 'customer_id'
            AND id_value_norm = ${shopifyBareCustomerId}
          LIMIT 1`,
    );
    if (existingBare.rows.length > 0) {
      normalizedIds = rawNormalizedIds.filter((id) => !(id.idType === "customer_id" && SHOPIFY_WEBHOOK_USER_ID_RE.test(id.idValueNorm)));
    }
  }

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
    if (normalizedIds.length === 0) return EMPTY_RESULT;
    const created = await materializeFreshProfile();
    if (!created) return EMPTY_RESULT;
    activeProfiles.push(created);
  } else {
    await lockProfiles(matchedProfiles);
    activeProfiles.push(...await filterNonTombstonedProfiles(tx.db, row.workspaceId, matchedProfiles));
    if (activeProfiles.length === 0) return EMPTY_RESULT;
    const primary = activeProfiles[0]!;
    const matchedKnown = candidates.some(c => c.profileId === primary && c.fromCurrentKnown);
    let separate = false;
    if (incomingHasKnownId && !matchedKnown) {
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

  const observedAt = options?.history ? effectiveAtIso : nowIso;
  const identityTimes = options?.history
    ? sql`first_seen_at = least(cdp_identities.first_seen_at, EXCLUDED.first_seen_at),
          last_seen_at = greatest(cdp_identities.last_seen_at, EXCLUDED.last_seen_at)`
    : sql`last_seen_at = EXCLUDED.last_seen_at`;
  if (normalizedIds.length > 0) {
    const dedupedIdsMap = new Map<string, (typeof normalizedIds)[number]>();
    for (const id of normalizedIds) {
      const key = `${id.idType}\0${id.idValueNorm}`;
      if (!dedupedIdsMap.has(key)) dedupedIdsMap.set(key, id);
    }
    const orderedIds = [...dedupedIdsMap.values()].sort(
      (a, b) => a.idType.localeCompare(b.idType) || a.idValueNorm.localeCompare(b.idValueNorm),
    );
    await tx.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
          SELECT ${row.workspaceId}::uuid, u.id_type, u.id_value_norm, ${primaryProfile}::uuid, u.priority, ${observedAt}::timestamptz, ${observedAt}::timestamptz, ${row.eventId}
          FROM unnest(
            ${sql.param(orderedIds.map((id) => id.idType))}::text[],
            ${sql.param(orderedIds.map((id) => id.idValueNorm))}::text[],
            ${sql.param(orderedIds.map((id) => id.priority))}::integer[]
          ) AS u(id_type, id_value_norm, priority)
          ON CONFLICT (workspace_id, id_type, id_value_norm) DO UPDATE
          SET ${identityTimes}
          WHERE cdp_identities.profile_id = ${primaryProfile}::uuid`,
    );
  }

  if (options?.history) {
    options.history.push({
      row, event, profileId: primaryProfile, effectiveAt: effectiveAtIso, createdAt: nowIso,
      createdProfile: !matchedProfiles.includes(primaryProfile),
    });
    return { ...EMPTY_RESULT, projectedProfileIds: [primaryProfile] };
  }
  if (group) await linkGroups(tx, row.workspaceId, primaryProfile, event, config.policy, config.blocked);

  const attrOps = extractSafeAttributeOps(event);
  if (attrOps.length > 0) {
    const curProf = await tx.db.execute<{ attributes: Record<string, unknown> | null }>(
      sql`SELECT attributes FROM cdp_profiles WHERE workspace_id = ${row.workspaceId}::uuid AND profile_id = ${primaryProfile}::uuid LIMIT 1`,
    );
    const current = curProf.rows[0]?.attributes ?? {};
    if (attrOps.some((op) => op.op !== "set" || current[op.key] !== op.value)) {
      await tx.db.execute(
        sql`UPDATE cdp_profiles SET attributes = ${JSON.stringify(applyProfilePatch(current, attrOps))}::jsonb, updated_at = ${nowIso}::timestamptz
            WHERE workspace_id = ${row.workspaceId}::uuid AND profile_id = ${primaryProfile}::uuid`,
      );
    }
  }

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
  const phoneDigits = canonicalPhoneDigits(rawPhone);
  if (rawPhone && phoneDigits) {
    const phoneHash = sha256Hex(phoneDigits);
    await tx.db.execute(
      sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
          VALUES (${row.workspaceId}::uuid, ${randomUUID()}::uuid, ${primaryProfile}::uuid, 'sms', ${rawPhone}, ${phoneHash}, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_channel_endpoints.profile_id = ${primaryProfile}::uuid`,
    );
  }
  await projectChannelEffects(tx, {
    workspaceId: row.workspaceId, profileId: primaryProfile, event, eventId: row.eventId,
    trusted: row.trust >= 2, sourceKind: options?.sourceKind, effectiveAt: effectiveAtIso, now: nowIso,
  });

  if (row.eventName === "consent_updated" && row.consentStated) {
    const mktStatus = effectiveConsent === "marketing" ? "subscribed" : "unsubscribed";
    if (mktStatus === "unsubscribed" && Date.parse(effectiveAtIso) <= nowOf(tx).getTime()) {
      await revokeCohorts(tx, row.workspaceId, [primaryProfile]);
    }
    const evJson = JSON.stringify({ event_id: row.eventId, scope: effectiveConsent });
    // A cookie grant still grants email. A cookie downgrade ends that grant through the withdrawal it records, and writes only the channels it governs.
    const marketingChannels = mktStatus === "subscribed" ? ["email"] : [...COOKIE_MARKETING_CHANNELS];
    const ledgerRows = [
      ...marketingChannels.map((ch) => ({
        id: randomUUID(),
        channel: ch,
        purpose: "marketing",
        status: mktStatus,
        source: COOKIE_CONSENT_SOURCE,
      })),
      {
        id: randomUUID(),
        channel: "analytics",
        purpose: "analytics",
        status: "subscribed",
        source: "v1_consent",
      },
    ];
    await tx.db.execute(
      sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
          SELECT u.consent_id, ${row.workspaceId}::uuid, ${primaryProfile}::uuid, u.channel, u.purpose, u.status, u.source, ${evJson}::jsonb, ${effectiveAtIso}::timestamptz
          FROM unnest(
            ${sql.param(ledgerRows.map((r) => r.id))}::uuid[],
            ${sql.param(ledgerRows.map((r) => r.channel))}::text[],
            ${sql.param(ledgerRows.map((r) => r.purpose))}::text[],
            ${sql.param(ledgerRows.map((r) => r.status))}::text[],
            ${sql.param(ledgerRows.map((r) => r.source))}::text[]
          ) AS u(consent_id, channel, purpose, status, source)`,
    );
  }

  await insertCdpEvents(tx, row.workspaceId, [{
    row, event, profileId: primaryProfile, effectiveAt: effectiveAtIso, createdAt: nowIso,
  }]);

  if (row.eventName === "purchase" && row.trust >= 2) {
    const orderId = typeof event.properties?.order_id === "string" ? event.properties.order_id.trim() : "";
    // The compatibility value can be merchandise revenue even when an inclusive order total was sent.
    const total = event.properties.order_total_minor ?? event.properties.value_minor;
    const totalMinor = typeof total === "number" && Number.isSafeInteger(total) ? total : 0;
    const currency = typeof event.properties?.currency === "string" && event.properties.currency.trim() ? event.properties.currency.trim().toUpperCase() : "USD";
    if (orderId) {
      await tx.db.execute(
        sql`INSERT INTO commerce_orders (workspace_id, order_id, profile_id, total_minor, currency, status, created_at)
            VALUES (${row.workspaceId}::uuid, ${orderId}, ${primaryProfile}::uuid, ${totalMinor}, ${currency}, 'paid', ${effectiveAtIso}::timestamptz)
            ON CONFLICT (workspace_id, order_id) DO NOTHING`,
      );
    }
  }

  const corrKeys = candidateCorrelationKeys(event.properties);
  // Keep the legacy checkout/cart/order lookup for runs without an explicit field.
  // Bind string properties only. Numeric IDs must not match a string key by coercion.
  const eventFields: Record<string, string> = Object.create(null);
  for (const [field, value] of Object.entries(event.properties ?? {})) {
    if (typeof value === "string" && value.trim()) eventFields[field] = value.trim();
  }
  const matchesRun = sql`CASE WHEN r.context_vars ? '__correlation_field'
    THEN r.correlation_key = (${JSON.stringify(eventFields)}::jsonb ->> (r.context_vars ->> '__correlation_field'))
    ELSE r.correlation_key = ANY(${pgTextArray(corrKeys)}) END`;
  const reason = `exit_event:${row.eventName}`;
  const exitedRunIds: string[] = [];
  const retractedMessageIds: string[] = [];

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
            SELECT s.run_id, s.correlation_key
            FROM journey_exit_subscriptions s
            WHERE s.workspace_id = ${row.workspaceId}::uuid
              AND s.profile_id = ${profileId}::uuid
              AND s.event_name = ${row.eventName}
          ),
          exited AS (
            UPDATE journey_runs r
            SET status = 'exited', next_wake_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ${nowIso}::timestamptz
            FROM matched m
            WHERE r.workspace_id = ${row.workspaceId}::uuid
              AND r.run_id = m.run_id
              AND (m.correlation_key = '' OR ${matchesRun})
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

    await tx.db.execute(
      sql`UPDATE journey_runs r
          SET status = 'waiting_time',
              next_wake_at = ${nowIso}::timestamptz,
              timeout_at = NULL,
              context_vars = coalesce(context_vars, '{}'::jsonb) || jsonb_build_object(
                '__hold_matched:' || current_node_id, ${row.eventName}::text,
                '__hold_event_id', ${row.eventId}::text
              ),
              updated_at = ${nowIso}::timestamptz
          WHERE workspace_id = ${row.workspaceId}::uuid
            AND profile_id = ${profileId}::uuid
            AND status = 'waiting_event'
            AND ${effectiveAtIso}::timestamptz BETWEEN updated_at AND ${nowIso}::timestamptz
            AND ${nowIso}::timestamptz <= timeout_at
            AND (context_vars -> '__hold_branches') ? ${row.eventName}::text
            AND ((context_vars ->> '__hold_match_correlation') IS DISTINCT FROM 'true'
              OR ${matchesRun})`,
    );
  }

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
      const explicitKey = corrField ? eventFields[corrField] : undefined;
      if (corrField && !explicitKey && journeyRequiresCorrelation(graph)) continue;
      const resolvedCorr = explicitKey ?? entryCorrKey;
      const runIds = await enrollJourneyRuns(tx.db, row.workspaceId, graph, [{
        profileId: primaryProfile,
        correlationKey: resolvedCorr,
        triggerEventId: row.eventId,
        triggerPayload: { ...(event.properties ?? {}), trigger_event_id: row.eventId, trigger_event_name: row.eventName },
      }], nowIso);
      enrolledRunIds.push(...runIds);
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
