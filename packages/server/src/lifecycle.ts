// Data lifecycle: retention (prune by age) and erasure (remove one person).
//
// Why prune and not partition: the idempotency of the whole service is two unique indexes, (source_id, event_id) on events and (destination_id, event_id) on deliveries.
// A partitioned table can only enforce a unique index that includes the partition key, so partitioning by time would let the same event id in twice. Pruning in small
// batches keeps both indexes whole. Each batch is one short statement, so it never holds locks the worker needs.
import { createHash, randomUUID } from "node:crypto";
import { insertId as warehouseInsertId, WAREHOUSE_SINK_ADAPTERS } from "@archwayai/connections-destinations";
import { legacyPhonePersonKeys, personKeysOf } from "@archwayai/connections-spec";
import type { PersonSubject } from "@archwayai/connections-spec";
import { and, arrayOverlaps, asc, desc, eq, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import { deleteConflicts } from "./cdp/idr.ts";
import { invalidateProfileDecisionCache } from "./cdp/decision-api.ts";
import { orderRefs } from "./sources/shopify-order-refs.ts";
import { SHOPIFY_SHELL_SOURCE_NAME } from "./sources/shopify-source-names.ts";
import { currentRlsScope, runWithSystemScope, runWithWorkspaceScope } from "./db/client.ts";
import type { Deps } from "./deps.ts";
import { inTransaction, nowOf } from "./deps.ts";
import { deliveries, destinations, erasureReceipts, events, sources, workspaces } from "./db/schema.ts";
import { anchorsOfEvents, forgetRefused, pruneAttribution } from "./order-attribution.ts";
import { DEFAULT_REPLAY_WINDOW_MS } from "./sources/engine.ts";
import { errorFacts, errorLabel, retryDeadlock } from "./safe-error.ts";
import { seal, unseal } from "./secrets.ts";
import { createWorkspaceWarehouseErasureRunner } from "./warehouses/erasure-executors.ts";

export type Retention = { eventsDays: number; deliveriesDays: number; logDays: number };
export const DEFAULT_RETENTION: Retention = { eventsDays: 90, deliveriesDays: 30, logDays: 30 };

export function retentionFromEnv(env: Record<string, string | undefined> = process.env): Retention {
  const n = (name: string, d: number) => { const v = Number(env[name]); return env[name] && Number.isFinite(v) && v > 0 ? v : d; };
  return { eventsDays: n("RETENTION_EVENTS_DAYS", DEFAULT_RETENTION.eventsDays), deliveriesDays: n("RETENTION_DELIVERIES_DAYS", DEFAULT_RETENTION.deliveriesDays), logDays: n("RETENTION_LOG_DAYS", DEFAULT_RETENTION.logDays) };
}

/** `attributionFailed` is present (and true) only when the prune of attribution threw in this pass; the rest of the pass ran. `attributionUnfinished` is present when it stopped at its limit with rows left. */
export type PruneResult = { log: number; deliveries: number; events: number; attributionFailed?: true; attributionUnfinished?: true };

/** Far longer than Shopify retries a webhook (four hours), after which an order body is not sent again. */
const SHOPIFY_ORDER_BODY_DAYS = 30;

/**
 * Deletes, oldest first, in batches: delivery log rows older than `logDays`; finished deliveries (delivered, dead, dropped, skipped, blocked) not touched for `deliveriesDays`;
 * events older than `eventsDays` that no longer have any delivery; Shopify order body hashes older than 30 days. A pending or in-flight delivery is never deleted, and its event stays with it.
 */
export async function pruneOnce(deps: Deps, retention: Retention = DEFAULT_RETENTION, o: { batch?: number; maxBatches?: number } = {}): Promise<PruneResult> {
  return runWithSystemScope(async () => {
  const now = nowOf(deps);
  const cutoff = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const batch = o.batch ?? 5000;
  const maxBatches = o.maxBatches ?? 1000;
  const loop = async (run: () => Promise<number>): Promise<number> => {
    let total = 0;
    for (let i = 0; i < maxBatches; i++) { const n = await run(); total += n; if (n < batch) break; }
    return total;
  };
  const del = async (query: ReturnType<typeof sql>): Promise<number> => (await deps.db.execute(query)).rowCount ?? 0;
  // Backfill durable dry_run provenance onto deliveries before pruning delivery_log rows (covers legacy rows created before worker stamped last_error_class = 'dry_run').
  await deps.db.execute(sql`UPDATE deliveries d SET last_error_class = 'dry_run'
    WHERE d.status = 'delivered' AND d.last_error_class IS NULL
      AND d.id IN (
        SELECT l.delivery_id FROM delivery_log l
        WHERE l.created_at < ${cutoff(retention.logDays)} AND l.outcome = 'dry_run'
          AND NOT EXISTS (SELECT 1 FROM delivery_log l2 WHERE l2.delivery_id = l.delivery_id AND l2.outcome = 'delivered' AND l2.id > l.id)
      )`);
  const log = await loop(() => del(sql`delete from delivery_log where id in (select id from delivery_log where created_at < ${cutoff(retention.logDays)} order by id limit ${batch})`));
  await loop(() => del(sql`DELETE FROM tracking_plan_violations WHERE id IN (
    SELECT id FROM tracking_plan_violations WHERE occurred_at < ${cutoff(retention.logDays)} ORDER BY occurred_at LIMIT ${batch})`));
  await loop(() => del(sql`DELETE FROM tracking_plan_windows WHERE ctid IN (
    SELECT ctid FROM tracking_plan_windows WHERE minute < ${cutoff(1)} ORDER BY minute LIMIT ${batch})`));
  await loop(() => del(sql`DELETE FROM deferred_link_intents WHERE id IN (
    SELECT id FROM deferred_link_intents WHERE expires_at < ${now} OR (consumed_at IS NOT NULL AND consumed_at < ${cutoff(retention.logDays)}) ORDER BY expires_at LIMIT ${batch})`));
  await loop(() => del(sql`DELETE FROM shopify_order_bodies WHERE sha256 IN (
    SELECT sha256 FROM shopify_order_bodies WHERE created_at < ${cutoff(SHOPIFY_ORDER_BODY_DAYS)} ORDER BY created_at LIMIT ${batch})`));
  // The same statement records, per destination, how far back finished deliveries are gone. Replay reads it: an event older than that with no delivery row may have been delivered.
  // Backfills and clock skew can predate creation. A second source sharing the delivery key can arrive after the cutoff.
  // Remember the destination on just the rows outside the normal horizon, until the events themselves expire.
  const delCutoff = cutoff(retention.deliveriesDays);
  const dels = await loop(async () => (await deps.db.execute<{ n: number }>(sql`
    with candidates as (
      select id, destination_id from deliveries
      where status not in ('pending', 'in_flight') and updated_at < ${delCutoff}
      order by updated_at limit ${batch}
    ), locked_destinations as (
      -- Match replay's destination-before-delivery lock order. Busy work waits for a later prune pass.
      select id from destinations where id in (select destination_id from candidates)
      order by id for no key update skip locked
    ), eligible as (
      -- Recheck eligibility on the target row as we lock it. Replay may have requeued a candidate.
      select d.id from deliveries d
      join candidates c on c.id = d.id
      join locked_destinations l on l.id = d.destination_id
      where d.status not in ('pending', 'in_flight') and d.updated_at < ${delCutoff}
      order by d.id for update of d skip locked
    ), gone as (
      delete from deliveries where id in (select id from eligible)
      returning workspace_id, event_id, destination_id
    ), marked as (
      update destinations set deliveries_pruned_through = greatest(coalesce(deliveries_pruned_through, ${delCutoff}), ${delCutoff})
      where id in (select destination_id from gone) returning id, workspace_id, created_at, deliveries_pruned_through
    ), exceptions as (
      select e.id, array_agg(g.destination_id) as ids from gone g
      join marked m on m.id = g.destination_id and m.workspace_id = g.workspace_id
      join events e on e.workspace_id = g.workspace_id and e.event_id = g.event_id
      where e.received_at < m.created_at or e.received_at >= m.deliveries_pruned_through
      group by e.id
    ), remembered as (
      update events e set pruned_delivery_destinations = array(
        select distinct id from unnest(e.pruned_delivery_destinations || b.ids) as dest(id)
      ) from exceptions b where e.id = b.id and (e.pruned_delivery_destinations @> b.ids) is not true
    )
    select count(*)::int as n from gone`)).rows[0]!.n);
  // Attribution: facts that the view hides are emptied (they keep their key), and whole facts go only past both the retention of events and the replay window of orders.
  // A dated refusal belongs to the message that stated it, and a message that is sent again while its event is retained is a duplicate of it. So a refusal is compacted only past the same time as a fact:
  // a message that is sent again after the retention of events is a new message, as on main.
  const replayBefore = new Date(now.getTime() - (deps.engineReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS));
  const retainedBefore = new Date(Math.min(cutoff(retention.eventsDays).getTime(), replayBefore.getTime()));
  // A prune of attribution that throws (a statement timeout on a large table) does not stop the deletion of old events below, which always runs, as on main. The prune reads no event, so it needs none that
  // the deletion removes. The next pass runs the prune again. The failure is logged with its class and code only, and the result says so. The line is written after the deletion has ended: the logger of production
  // (`process.stdout.write`) can throw, and a logger that throws must neither stop a batch of the deletion nor hide an error of the deletion, which still reaches the caller.
  let attributionFailure: ReturnType<typeof errorFacts> | undefined;
  let unfinished = false;
  try {
    unfinished = (await pruneAttribution(deps, { factsBefore: retainedBefore, refusalsBefore: retainedBefore, batch, maxRows: batch * maxBatches })).unfinished;
  } catch (e) {
    attributionFailure = errorFacts(e);
  }
  let evs: number;
  try {
    evs = await loop(() => del(sql`delete from events where id in (select e.id from events e where e.received_at < ${cutoff(retention.eventsDays)} and not exists (select 1 from deliveries d where d.event_row_id = e.id) limit ${batch})`));
  } finally {
    if (attributionFailure) {
      try { deps.log?.({ level: "warn", msg: "attribution prune failed", ...attributionFailure }); } catch { /* a logger that fails says nothing more, and it does not replace the error of the deletion */ }
    }
  }
  return { log, deliveries: dels, events: evs, ...(attributionFailure ? { attributionFailed: true as const } : {}), ...(unfinished ? { attributionUnfinished: true as const } : {}) };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type ErasureResult = { receipt_id: string; status: "completed" | "partial"; events_deleted: number; deliveries_cancelled: number; stopped_before_send: number; in_flight_cancelled: number; sinks: Record<string, { ok: boolean; error?: string }> };

const hashKey = (k: string): string => createHash("sha256").update(`erasure:${k}`, "utf8").digest("hex");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const canonicalUuid = (id: string): string => id.toLowerCase();
export const erasureHashOf = (personKey: string): string => hashKey(personKey);
export const profileLockKey = (workspaceId: string, profileId: string): string =>
  `${workspaceId.toLowerCase()}:profile:${profileId.toLowerCase()}`;
export const personKeyLockKey = (workspaceId: string, personKey: string): string =>
  `${workspaceId.toLowerCase()}:key:${personKey}`;

/** Expands canonical person keys (including lowercased UUID aliases & `profile:<uuid>` keys) into tombstone hashes and sorted advisory lock keys. */
export function erasureGuardsForKeys(workspaceId: string, keys: readonly string[]): { lockKeys: string[]; tombstoneHashes: string[] } {
  const lockSet = new Set<string>();
  const hashSet = new Set<string>();
  const wsLower = workspaceId.toLowerCase();
  for (const key of keys) {
    lockSet.add(`${wsLower}:key:${key}`);
    hashSet.add(hashKey(key));
    if (key.startsWith("uid:")) {
      const val = key.slice(4);
      if (UUID_RE.test(val)) {
        const lower = val.toLowerCase();
        lockSet.add(`${wsLower}:key:uid:${lower}`);
        lockSet.add(`${wsLower}:profile:${lower}`);
        hashSet.add(hashKey(`uid:${lower}`));
        hashSet.add(hashKey(`profile:${lower}`));
      }
    }
  }
  return { lockKeys: [...lockSet].sort(), tombstoneHashes: [...hashSet] };
}

/** Acquires PostgreSQL transaction-scoped advisory locks in deterministic sorted order to prevent deadlocks. */
export async function acquireErasureLocks(db: Deps["db"], lockKeys: readonly string[], opts?: { shared?: boolean }): Promise<void> {
  const sorted = [...new Set(lockKeys)].sort();
  if (sorted.length === 0) return;
  const lockFn = opts?.shared ? sql.raw("pg_advisory_xact_lock_shared") : sql.raw("pg_advisory_xact_lock");
  await db.execute(
    sql`SELECT ${lockFn}(hashtextextended(k, 0))
        FROM unnest(${sql.param(sorted)}::text[]) WITH ORDINALITY AS t(k, ord)
        ORDER BY ord`,
  );
}

/** Acquires sorted order/checkout correlation advisory locks matching `ingest.ts` (Level 2, always before Level 3 erasure/profile locks). */
export async function acquireCorrelationLocks(db: Deps["db"], workspaceId: string, keys: readonly string[]): Promise<void> {
  const sorted = [...new Set(keys)].sort();
  if (sorted.length === 0) return;
  const first: number[] = [];
  const second: number[] = [];
  for (const key of sorted) {
    const digest = createHash("sha256").update(`${workspaceId}|${key}`, "utf8").digest();
    first.push(digest.readInt32BE(0));
    second.push(digest.readInt32BE(4));
  }
  await db.execute(sql`
    SELECT pg_advisory_xact_lock(key_a, key_b)
    FROM unnest(${sql.param(first)}::int[], ${sql.param(second)}::int[]) WITH ORDINALITY AS locks(key_a, key_b, ord)
    ORDER BY ord
  `);
}

/** Returns true if a canonical profile UUID is tombstoned (under either `profile:<uuid>` or `uid:<uuid>`). */
export async function isProfileTombstoned(db: Deps["db"], workspaceId: string, profileId: string): Promise<boolean> {
  const run = async () => {
    const lower = canonicalUuid(profileId);
    const hashes = [hashKey(`profile:${lower}`), hashKey(`uid:${lower}`)];
    const arr = sql`ARRAY[${sql.join(hashes.map((v) => sql`${v}`), sql`, `)}]::text[]`;
    const res = await db.execute(
      sql`SELECT 1 FROM privacy_erasure_tombstones WHERE workspace_id = ${workspaceId}::uuid AND person_key_hash = ANY(${arr}) LIMIT 1`,
    );
    return res.rows.length > 0;
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

/** Returns true if ANY of the supplied tombstone hashes exists for the workspace. */
export async function hasAnyErasureTombstone(db: Deps["db"], workspaceId: string, tombstoneHashes: readonly string[]): Promise<boolean> {
  if (tombstoneHashes.length === 0) return false;
  const run = async () => {
    const arr = sql`ARRAY[${sql.join(tombstoneHashes.map((v) => sql`${v}`), sql`, `)}]::text[]`;
    const res = await db.execute(
      sql`SELECT 1 FROM privacy_erasure_tombstones WHERE workspace_id = ${workspaceId}::uuid AND person_key_hash = ANY(${arr}) LIMIT 1`,
    );
    return res.rows.length > 0;
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

// A first warehouse snapshot can contain 10,000 profiles. Serialize that one
// bulk checkpoint against erasure without taking tens of thousands of key locks.
// Ordinary erasures share this workspace lock and still use their per-key locks.
function baselineLock(workspaceId: string) {
  return workspaceId.toLowerCase() + ":retl-initial-baseline";
}

export async function baselineIncludesErasedPerson(db: Deps["db"], workspaceId: string, keys: string[]) {
  await acquireErasureLocks(db, [baselineLock(workspaceId)]);
  const guards = erasureGuardsForKeys(workspaceId, keys);
  return (await findErasureTombstones(db, workspaceId, guards.tombstoneHashes)).size > 0;
}

/** Matches all candidate hashes in one read after the caller has acquired the relevant locks. */
export async function findErasureTombstones(db: Deps["db"], workspaceId: string, hashes: readonly string[]): Promise<Set<string>> {
  if (hashes.length === 0) return new Set();
  const run = async () => {
    const res = await db.execute<{ person_key_hash: string }>(
      sql`SELECT person_key_hash FROM privacy_erasure_tombstones
          WHERE workspace_id = ${workspaceId}::uuid AND person_key_hash = ANY(${sql.param(hashes)}::text[])`,
    );
    return new Set(res.rows.map((row) => row.person_key_hash));
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

function cdpIdentityLookupPairs(subject: PersonSubject, keys: readonly string[]): { idTypes: string[]; idValues: string[]; directProfileIds: string[] } {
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
  if (subject.user_id && UUID_RE.test(subject.user_id)) {
    const lower = canonicalUuid(subject.user_id);
    if (!directProfileIds.includes(lower)) directProfileIds.push(lower);
  }
  return { idTypes, idValues, directProfileIds };
}

/**
 * Erases one person from a workspace. In ONE transaction: every unfinished delivery of the person's events is cancelled (a worker that holds a lease finds its token gone and
 * writes nothing), then the events are deleted, and their deliveries go with them, alongside all CDP profile/identity/journey/inbox rows and resurrection-blocking tombstones.
 * Then each sink (ClickHouse) is asked to delete. A receipt is stored with hashes only.
 * Safe to run again with the same subject: the second run finds nothing in Postgres and asks the sinks again, which is how a failed sink is retried.
 * The person is matched by any of their keys (email hash, user id, instance id, phone hash). Delivery log rows stay: they hold event ids, never personal data.
 * Not covered: copies a vendor already received. Those need the vendor's own deletion request.
 */
function personKeyFromCdpIdentityRow(idType: string, idValueNorm: string): string | null {
  switch (idType) {
    case "email_hash": return `em:${idValueNorm}`;
    case "phone_hash": return `ph:${idValueNorm}`;
    case "instance_id": return `iid:${idValueNorm}`;
    case "customer_id":
    case "external_id": return `uid:${idValueNorm}`;
    default: return null;
  }
}

// CDP may have been switched off while an earlier version of its schema remains.
async function cdpErasureSchema(db: Deps["db"]) {
  const res = await db.execute<{ present: boolean; projection_hashes: boolean; source_trust: boolean; cohorts: boolean }>(
    sql`SELECT to_regclass('public.cdp_identities') IS NOT NULL AS present, to_regclass('public.cdp_sync_members') IS NOT NULL AS cohorts,
        EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.cdp_events')
          AND attname = 'erasure_hashes' AND NOT attisdropped) AS projection_hashes,
        EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.cdp_events')
          AND attname = 'source_trust' AND NOT attisdropped) AS source_trust`,
  );
  return res.rows[0]!;
}

/** Everything the identity graph holds under these profiles. */
async function deleteGraphProfiles(tx: Deps, workspaceId: string, profileIds: readonly string[], cohorts: boolean, before?: Date): Promise<void> {
  const pidArr = sql`${sql.param([...profileIds])}::uuid[]`;
  if (cohorts) {
    await tx.db.execute(sql`SELECT cdp_revoke_members(${workspaceId}::uuid,${pidArr},${nowOf(tx).toISOString()}::timestamptz)`);
  }
  // An installation can switch CDP off while retaining an older optional schema.
  const ledger = await tx.db.execute(sql`SELECT 1 WHERE to_regclass('cdp_identity_edges') IS NOT NULL`);
  if (ledger.rowCount) {
    // Also purge earlier owners' revoked records for a key detached by a split.
    await tx.db.execute(sql`DELETE FROM cdp_identity_edges e WHERE e.workspace_id=${workspaceId}::uuid
      AND e.graph_type='person' AND (e.profile_id=ANY(${pidArr}) OR EXISTS (
        SELECT 1 FROM cdp_identities i WHERE i.workspace_id=e.workspace_id AND i.profile_id=ANY(${pidArr})
          AND i.id_type=e.id_type AND i.id_value_norm=e.id_value_norm))`);
    await tx.db.execute(sql`DELETE FROM cdp_idr_conflicts WHERE workspace_id=${workspaceId}::uuid
      AND existing_profile_id=ANY(${pidArr})`);
    await tx.db.execute(sql`DELETE FROM cdp_profile_splits WHERE workspace_id=${workspaceId}::uuid
      AND (source_profile_id=ANY(${pidArr}) OR split_profile_id=ANY(${pidArr}))`);
  }
  await tx.db.execute(sql`DELETE FROM in_app_messages WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`);
  await tx.db.execute(sql`DELETE FROM journey_exit_subscriptions WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`);
  await tx.db.execute(
    sql`DELETE FROM journey_run_steps WHERE workspace_id = ${workspaceId}::uuid AND run_id IN (
          SELECT run_id FROM journey_runs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})
        )`,
  );
  await tx.db.execute(sql`DELETE FROM journey_runs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`);
  await tx.db.execute(sql`DELETE FROM cdp_holdout_logs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`);
  await tx.db.execute(sql`DELETE FROM cdp_consent_ledger WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`);
  await tx.db.execute(sql`DELETE FROM cdp_channel_endpoints WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`);
  await tx.db.execute(
    sql`DELETE FROM cdp_profile_merges WHERE workspace_id = ${workspaceId}::uuid AND (from_profile_id = ANY(${pidArr}) OR to_profile_id = ANY(${pidArr}))`,
  );
  await tx.db.execute(sql`DELETE FROM cdp_events WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`);
  await tx.db.execute(sql`DELETE FROM commerce_orders WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`);
  await tx.db.execute(sql`DELETE FROM cdp_identities WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`);
  await tx.db.execute(
    sql`DELETE FROM cdp_cohort_outbox
        WHERE workspace_id = ${workspaceId}::uuid
          AND (payload_json -> 'identity' ->> 'user_id') = ANY(${sql.param([...profileIds])}::text[])`,
  );
  await tx.db.execute(
    sql`DELETE FROM deferred_link_intents
        WHERE workspace_id = ${workspaceId}::uuid
          AND profile_id = ANY(${pidArr})
          ${before ? sql`AND created_at <= ${before.toISOString()}::timestamptz` : sql``}`,
  );
  await tx.db.execute(sql`DELETE FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`);
}

/**
 * One profile holds a browser's ID, so another buyer's order made on that browser with no identity sits on it. Move any
 * surviving graph events and orders of another buyer to a profile of their own before the redacted buyer's profile is
 * deleted — including after retention has pruned the raw `events` table, and including legacy order/refund projections
 * with null or empty `erasure_hashes` whose exclusive ownership by the redacted buyer cannot be proven.
 */
async function setOthersRowsAside(
  tx: Deps,
  workspaceId: string,
  profileIds: readonly string[],
  hasProjectionHashes: boolean,
): Promise<void> {
  const profiles = sql`${sql.param([...profileIds])}::uuid[]`;
  const isGraphOrderEvent = sql`(c.event_id LIKE 'purchase!_%' ESCAPE '!' OR c.event_id LIKE 'refund!_%' ESCAPE '!' OR c.event_name IN ('purchase', 'refund'))`;
  // Every cdp_events row known to belong to the redacted buyer was already removed by `eraseOrders` or the preceding
  // `DELETE FROM cdp_events`. Any remaining row that either (a) still has a surviving `events` row, (b) carries non-empty
  // `erasure_hashes` (so it belongs to another buyer after retention), or (c) is a legacy order/refund projection with null
  // or empty `erasure_hashes` (unresolved ownership after retention) is preserved on its own profile rather than deleted.
  const eventKept = hasProjectionHashes
    ? sql`(cardinality(c.erasure_hashes) > 0
        OR (${isGraphOrderEvent} AND COALESCE(cardinality(c.erasure_hashes), 0) = 0)
        OR EXISTS (SELECT 1 FROM events e WHERE e.workspace_id = c.workspace_id AND e.event_id = c.event_id))`
    : sql`(${isGraphOrderEvent} OR EXISTS (SELECT 1 FROM events e WHERE e.workspace_id = c.workspace_id AND e.event_id = c.event_id))`;
  const orderKept = sql`(EXISTS (SELECT 1 FROM events e WHERE e.workspace_id = c.workspace_id AND e.event_id = 'purchase_' || c.order_id)
        OR EXISTS (SELECT 1 FROM cdp_events ce WHERE ce.workspace_id = c.workspace_id AND ce.event_id = 'purchase_' || c.order_id))`;
  const own = sql`c.workspace_id = ${workspaceId}::uuid AND c.profile_id = ANY(${profiles})`;
  const found = await tx.db.execute(sql`SELECT 1 WHERE EXISTS (SELECT 1 FROM cdp_events c WHERE ${own} AND ${eventKept})
    OR EXISTS (SELECT 1 FROM commerce_orders c WHERE ${own} AND ${orderKept})`);
  if (!found.rowCount) return;
  const aside = randomUUID();
  await tx.db.execute(sql`INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${workspaceId}::uuid, ${aside}::uuid)`);
  await tx.db.execute(sql`UPDATE cdp_events c SET profile_id = ${aside}::uuid WHERE ${own} AND ${eventKept}`);
  await tx.db.execute(sql`UPDATE commerce_orders c SET profile_id = ${aside}::uuid WHERE ${own} AND ${orderKept}`);
}

/** The event IDs that no stored event has. One order's ID can be on a deleted event and on another person's that stays. */
async function unstoredIds(tx: Deps, workspaceId: string, eventIds: readonly string[]): Promise<string[]> {
  const { rows } = await tx.db.execute<{ event_id: string }>(sql`SELECT DISTINCT event_id FROM events
    WHERE workspace_id = ${workspaceId}::uuid AND event_id = ANY(${sql.param([...eventIds])}::text[])`);
  const stored = new Set(rows.map((r) => r.event_id));
  return eventIds.filter((id) => !stored.has(id));
}

/**
 * Exact order-ID matching for refund rows without truncating underscore-containing order IDs:
 * when `properties.order_id` is populated, compare it directly; otherwise fall back to `refund_<oid>_<refund_id>`
 * (stripping the explicit `properties.refund_id` suffix if present, else the final `_`-delimited refund token).
 */
function pgRefundOrderMatch(
  eventIdExpr: SQL,
  orderIdPropExpr: SQL,
  refundIdPropExpr: SQL,
  orderIdsArrayExpr: SQL,
): SQL {
  const trimmedOrderId = sql`btrim(COALESCE((${orderIdPropExpr}), ''))`;
  const trimmedRefundId = sql`btrim(COALESCE((${refundIdPropExpr}), ''))`;
  return sql`(
    (${trimmedOrderId} <> '' AND octet_length(${trimmedOrderId}) <= 1024 AND ${trimmedOrderId} = ANY(${orderIdsArrayExpr}))
    OR (${trimmedOrderId} = '' AND ${eventIdExpr} LIKE 'refund!_%' ESCAPE '!' AND (
      (${trimmedRefundId} <> '' AND octet_length(${trimmedRefundId}) <= 1024
        AND right(${eventIdExpr}, length(${trimmedRefundId}) + 1) = '_' || ${trimmedRefundId}
        AND length(${eventIdExpr}) > 8 + length(${trimmedRefundId})
        AND substring(${eventIdExpr} FROM 8 FOR GREATEST(length(${eventIdExpr}) - 8 - length(${trimmedRefundId}), 0)) = ANY(${orderIdsArrayExpr}))
      OR (${trimmedRefundId} = ''
        AND ${eventIdExpr} LIKE 'refund!_%!_%' ESCAPE '!'
        AND regexp_replace(substring(${eventIdExpr} FROM 8), '_[^_]+$', '') = ANY(${orderIdsArrayExpr}))
    ))
  )`;
}

/**
 * The identity graph's copy of deleted events and orders, and any profile they or these browsers leave with no known identity
 * and nothing recorded. An order stored with no identity is under such a profile, which no customer ID or email finds.
 */
async function eraseGraphRows(
  tx: Deps,
  workspaceId: string,
  rows: { eventIds: readonly string[]; orderIds?: readonly string[]; browsers?: readonly string[] },
  opts: { prelocked?: boolean } = {},
): Promise<void> {
  const { present, cohorts } = await cdpErasureSchema(tx.db);
  if (!present) return;
  const texts = (list: readonly string[]) => sql`${sql.param([...list])}::text[]`;
  const orderIds = rows.orderIds ?? [];
  const browsers = (rows.browsers ?? []).map((key) => key.slice("iid:".length));
  // A row whose event is still stored is another person's: one order's ID is on the browser's event and the store's order.
  const refundMatch = pgRefundOrderMatch(sql`event_id`, sql`properties ->> 'order_id'`, sql`properties ->> 'refund_id'`, texts(orderIds));
  const graphEvents = sql`workspace_id = ${workspaceId}::uuid
    AND (event_id = ANY(${texts(rows.eventIds)}) OR (event_id LIKE 'refund!_%' ESCAPE '!' AND ${refundMatch}))
    AND NOT EXISTS (SELECT 1 FROM events e WHERE e.workspace_id = cdp_events.workspace_id AND e.event_id = cdp_events.event_id)`;
  const graphOrders = sql`workspace_id = ${workspaceId}::uuid AND order_id = ANY(${texts(orderIds)})`;
  const found = await tx.db.execute<{ profile_id: string }>(sql`
    SELECT profile_id FROM cdp_events WHERE ${graphEvents}
    UNION SELECT profile_id FROM commerce_orders WHERE ${graphOrders}
    UNION SELECT profile_id FROM cdp_identities
      WHERE workspace_id = ${workspaceId}::uuid AND id_type = 'instance_id' AND id_value_norm = ANY(${texts(browsers)})`);
  const touched = found.rows.map((r) => String(r.profile_id)).sort();
  // When callers pre-lock correlation/key/profile advisory locks before touching `events`, never acquire locks again after DML.
  if (!opts.prelocked && touched.length) await acquireErasureLocks(tx.db, touched.map((pid) => profileLockKey(workspaceId, pid)));
  const removed = await tx.db.execute<{ event_id: string }>(sql`DELETE FROM cdp_events WHERE ${graphEvents} RETURNING event_id`);
  await tx.db.execute(sql`DELETE FROM commerce_orders WHERE ${graphOrders}`);
  await deleteConflicts(tx, workspaceId, [], await unstoredIds(tx, workspaceId, [...rows.eventIds, ...removed.rows.map((r) => r.event_id)]));
  if (!touched.length) return;
  const empty = await tx.db.execute<{ profile_id: string }>(sql`SELECT p.profile_id FROM cdp_profiles p
    WHERE p.workspace_id = ${workspaceId}::uuid AND p.profile_id = ANY(${sql.param(touched)}::uuid[])
      AND NOT EXISTS (SELECT 1 FROM cdp_identities i WHERE i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id AND i.priority < 40)
      AND NOT EXISTS (SELECT 1 FROM cdp_events c WHERE c.workspace_id = p.workspace_id AND c.profile_id = p.profile_id)
      AND NOT EXISTS (SELECT 1 FROM commerce_orders c WHERE c.workspace_id = p.workspace_id AND c.profile_id = p.profile_id)`);
  if (!empty.rows.length) return;
  const gone = empty.rows.map((r) => String(r.profile_id));
  await deleteGraphProfiles(tx, workspaceId, gone, cohorts);
  // An event already on its way to one of these profiles must not write under it.
  await tx.db.execute(sql`INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, erased_at, request_id)
    SELECT ${workspaceId}::uuid, h, ${nowOf(tx).toISOString()}::timestamptz, 'shopify:customers/redact'
    FROM unnest(${texts(gone.map((pid) => erasureHashOf(`profile:${pid}`)).sort())}) AS t(h)
    ON CONFLICT (workspace_id, person_key_hash) DO NOTHING`);
}

class ErasureLineageChangedError extends Error {
  readonly profiles: string[];
  readonly keys: string[];
  readonly checkouts: string[];
  readonly checkoutRefs: string[];
  constructor(profiles: string[], keys: string[], checkouts: string[] = [], checkoutRefs: string[] = []) {
    super("erasure lineage changed during lock wait");
    this.profiles = profiles;
    this.keys = keys;
    this.checkouts = checkouts;
    this.checkoutRefs = checkoutRefs;
  }
}

/** Provenance metadata for one deleted Postgres event, pinning its warehouse `insert_id` (`sha256(ws:source:event_id:trust)`) and trust tier. */
export type WarehouseEventTarget = { eventId: string; insertId?: string; trust?: number };

function warehouseTargetForRow(workspaceId: string, row: { eventId: string; trust: number; source: string | null | undefined }): WarehouseEventTarget {
  const src = typeof row.source === "string" && row.source.trim().length > 0 ? row.source.trim() : undefined;
  return {
    eventId: row.eventId,
    ...(src ? { insertId: warehouseInsertId({ workspace_id: workspaceId, source: src, event_id: row.eventId, trust: row.trust }) } : {}),
    trust: row.trust,
  };
}

/** What an erasure is deleting, handed out inside the deleting transaction so it can be kept with it. */
export type ErasureScope = { personKeys: string[]; eventIds: string[]; eventTargets?: WarehouseEventTarget[]; warehouseAllowedKeys?: string[]; orderIds?: string[]; checkoutIds?: string[]; checkoutRefs?: string[]; latePersonKeys?: string[]; lateEventIds?: string[]; lateEventTargets?: WarehouseEventTarget[] };
export type RecordErasureScope = (tx: Deps, scope: ErasureScope) => Promise<void>;

export async function erasePerson(deps: Deps, workspaceId: string, subject: PersonSubject, reference?: string, record?: RecordErasureScope,
  /**
   * For a redaction on a browser that several people may use: an instance id alone does not take an event that names someone else,
   * and no instance id is blocked afterwards. It is a request to delete what is held, not to refuse what the browser does later.
   * `extraKeys` carries additional non-browser person keys discovered from the buyer's own orders/checkouts (e.g. an email hash
   * stored on an order or checkout event when a redaction request omitted the email).
   * `extraBrowserKeys` carries erased browser `iid:` keys allowed on explicit late-event warehouse matches under `keepOtherPeople`
   * without adding them to person tombstones or broad person-key matching.
   * `extraAllowedPersonKeys` carries additional verified owner keys observed on deleted server rows (permitted only in
   * `allowed_person_key_hashes` for explicit `insert_id` warehouse matches, never for broad matching or tombstones).
   * `extraEventTargets` carries provenance-bound warehouse targets (`eventId`, `insertId`, `trust`) already deleted from Postgres
   * by a preceding sweep step so automatic warehouse erasures pin exact rows without ever touching another buyer's server purchase.
   * `extraEventIds` carries fallback bare pre-cutoff event IDs (e.g. legacy sealed scopes without `extraEventTargets`).
   * `pendingSinkKey` names a durable scope key for `privacy_erasure_pending_sinks` when an order-only redaction has no person tombstones.
   * When `before` is provided (second-pass late-arrival sweep), local event/graph deletion, profile pruning, and downstream
   * sink notifications are bounded strictly to pre-cutoff activity (`<= before`) so newer returning-customer data stays intact.
   */
  o: {
    keepOtherPeople?: boolean;
    extraKeys?: readonly string[];
    extraBrowserKeys?: readonly string[];
    extraAllowedPersonKeys?: readonly string[];
    extraEventIds?: readonly string[];
    extraEventTargets?: readonly WarehouseEventTarget[];
    pendingSinkKey?: string;
    before?: Date;
  } = {}): Promise<ErasureResult> {
  return runWithWorkspaceScope(workspaceId, async () => {
  // A phone also erases what earlier releases stored under their own hashes of it (identity, endpoint, events, withdrawals), and tombstones each.
  const keys = [...new Set([...personKeysOf(subject), ...legacyPhonePersonKeys(subject.phone), ...(o.extraKeys ?? [])])];
  const extraBrowserKeys = [...new Set((o.extraBrowserKeys ?? []).filter((k) => typeof k === "string" && k.startsWith("iid:")))];
  const extraAllowedPersonKeys = [...new Set((o.extraAllowedPersonKeys ?? []).filter((k) => typeof k === "string" && k.length > 0))];
  const extraEventTargets = (o.extraEventTargets ?? []).filter((t) => typeof t?.eventId === "string" && t.eventId.length > 0);
  const extraEventIds = [...new Set((o.extraEventIds ?? []).filter((id) => typeof id === "string" && id.length > 0))];
  if (keys.length === 0 && extraEventIds.length === 0 && extraEventTargets.length === 0) {
    throw new Error("erasure needs at least one of email, phone, user_id, instance_id");
  }
  const now = nowOf(deps);
  const requestId = reference?.slice(0, 200) ?? `erasure:${now.toISOString()}`;
  const configuredSinks = [...(deps.erasureSinks ?? [])];
  const sinkNames = new Set(configuredSinks.map(sink => sink.name));
  if (sinkNames.size !== configuredSinks.length || [...sinkNames].some(name => !name.trim())) {
    throw new Error("Erasure sinks need distinct, non-empty names");
  }
  const pendingScopeHash = o.pendingSinkKey ? hashKey(`pending_scope:${workspaceId}:${o.pendingSinkKey}`) : undefined;
  const directEventSetSeed = [...new Set([
    ...extraEventTargets.map((t) => t.insertId ?? t.eventId),
    ...extraEventIds,
  ])].sort();
  const directEventSetHash = !pendingScopeHash && directEventSetSeed.length > 0
    ? hashKey(`pending_event_set:${workspaceId}:${createHash("sha256").update(directEventSetSeed.join("\n"), "utf8").digest("hex")}`)
    : undefined;

  const seedExtraProfiles = new Set<string>();
  const seedExtraKeys = new Set<string>();

  const runErasureTx = async () =>
    inTransaction(deps, async (tx) => {
      await acquireErasureLocks(tx.db, [baselineLock(workspaceId)], { shared: true });
      // One parameter for each list: a statement takes at most 65,535, and one person can have more events than that.
      const pgTextArray = (items: readonly string[]) => sql`${sql.param([...items])}::text[]`;
      const pgUuidArray = (items: readonly string[]) => sql`${sql.param([...items])}::uuid[]`;
      const { present: hasCdpTables, projection_hashes: hasProjectionHashes, cohorts } = await cdpErasureSchema(tx.db);

      const discoverClosure = async (
        initialProfiles: Iterable<string>,
        initialKeys: Iterable<string>,
      ): Promise<{ profiles: Set<string>; keys: Set<string> }> => {
        const currentKeys = new Set<string>(initialKeys);
        for (const k of [...currentKeys]) {
          if (k.startsWith("uid:") && UUID_RE.test(k.slice(4))) {
            currentKeys.add(`uid:${canonicalUuid(k.slice(4))}`);
          }
        }
        // Discover co-occurring email/phone keys on events directly identified by this person's non-browser keys
        // (never hopping across shared `iid:` keys). Under `keepOtherPeople`, restrict expansion to authenticated
        // server events (trust >= 2) or rows without a conflicting user_id so untrusted browser events cannot
        // promote another buyer's identifiers into this person's erasure closure.
        const ownDirectKeys = [...currentKeys].filter((k) => !k.startsWith("iid:"));
        const expectedUids = expectedUidKeysForSubject(subject);
        if (ownDirectKeys.length > 0) {
          const eventKeyRows = await tx.db.execute<{ person_keys: string[]; trust: number }>(
            sql`SELECT person_keys, trust FROM events
                WHERE workspace_id = ${workspaceId}::uuid
                  AND person_keys && ${pgTextArray(ownDirectKeys)}
                  ${o.before ? sql`AND occurred_at <= ${o.before.toISOString()}::timestamptz` : sql``}`,
          );
          for (const row of eventKeyRows.rows) {
            if (!Array.isArray(row.person_keys)) continue;
            const pks = row.person_keys.map(String);
            if (o.keepOtherPeople && Number(row.trust) < 2 && hasConflictingUid(pks, expectedUids)) continue;
            for (const pk of pks) {
              if (pk.startsWith("em:") || pk.startsWith("ph:")) currentKeys.add(pk);
            }
          }
        }
        const profileIds = new Set<string>(initialProfiles);
        if (!hasCdpTables) return { profiles: profileIds, keys: currentKeys };

        const lookup = cdpIdentityLookupPairs(subject, [...currentKeys]);
        for (const pid of lookup.directProfileIds) profileIds.add(canonicalUuid(pid));
        if (lookup.idTypes.length > 0) {
          const exactTypes: string[] = [];
          const exactValues: string[] = [];
          const exactSeen = new Set<string>();
          const uuidTypes: string[] = [];
          const uuidValuesLower: string[] = [];
          for (let i = 0; i < lookup.idTypes.length; i += 1) {
            const idType = lookup.idTypes[i]!;
            const idVal = lookup.idValues[i]!;
            const pushExact = (t: string, v: string) => {
              const k = `${t}\0${v}`;
              if (!exactSeen.has(k)) {
                exactSeen.add(k);
                exactTypes.push(t);
                exactValues.push(v);
              }
            };
            pushExact(idType, idVal);
            if ((idType === "customer_id" || idType === "external_id") && UUID_RE.test(idVal)) {
              const lower = idVal.toLowerCase();
              pushExact(idType, lower);
              pushExact(idType, idVal.toUpperCase());
              uuidTypes.push(idType);
              uuidValuesLower.push(lower);
            }
          }

          const matchedIdentities = await tx.db.execute<{ profile_id: string }>(
            sql`SELECT DISTINCT i.profile_id
                FROM cdp_identities i
                JOIN unnest(${pgTextArray(exactTypes)}, ${pgTextArray(exactValues)}) AS q(id_type, id_value_norm)
                  ON i.id_type = q.id_type
                 AND i.id_value_norm = q.id_value_norm
                WHERE i.workspace_id = ${workspaceId}::uuid`,
          );
          for (const r of matchedIdentities.rows) profileIds.add(canonicalUuid(String(r.profile_id)));

          if (uuidTypes.length > 0) {
            const matchedMixedUuid = await tx.db.execute<{ profile_id: string }>(
              sql`SELECT DISTINCT i.profile_id
                  FROM cdp_identities i
                  JOIN unnest(${pgTextArray(uuidTypes)}, ${pgTextArray(uuidValuesLower)}) AS q(id_type, id_value_lower)
                    ON i.id_type = q.id_type
                   AND lower(i.id_value_norm) = q.id_value_lower
                  WHERE i.workspace_id = ${workspaceId}::uuid
                    AND i.id_type IN ('customer_id', 'external_id')`,
            );
            for (const r of matchedMixedUuid.rows) profileIds.add(canonicalUuid(String(r.profile_id)));
          }
        }

        // Also match profiles via cdp_channel_endpoints so endpoint-only emails/phones are never missed.
        const emailHashes = [...currentKeys].filter((k) => k.startsWith("em:")).map((k) => k.slice(3));
        const phoneHashes = [...currentKeys].filter((k) => k.startsWith("ph:")).map((k) => k.slice(3));
        if (emailHashes.length > 0 || phoneHashes.length > 0) {
          const epConds = [];
          if (emailHashes.length > 0) {
            epConds.push(sql`(channel = 'email' AND address_hash = ANY(${pgTextArray(emailHashes)}))`);
          }
          if (phoneHashes.length > 0) {
            epConds.push(sql`(channel = 'sms' AND address_hash = ANY(${pgTextArray(phoneHashes)}))`);
          }
          const matchedEndpoints = await tx.db.execute<{ profile_id: string }>(
            sql`SELECT DISTINCT profile_id FROM cdp_channel_endpoints
                WHERE workspace_id = ${workspaceId}::uuid AND (${sql.join(epConds, sql` OR `)})`,
          );
          for (const r of matchedEndpoints.rows) profileIds.add(canonicalUuid(String(r.profile_id)));
        }

        if (profileIds.size > 0) {
          // Recursively expand merged profile lineage (both from_profile_id and to_profile_id edges).
          const seedArr = pgUuidArray([...profileIds]);
          const lineageRes = await tx.db.execute<{ profile_id: string }>(
            sql`WITH RECURSIVE lineage(profile_id) AS (
                  SELECT unnest(${seedArr})
                  UNION
                  SELECT CASE WHEN m.to_profile_id = l.profile_id THEN m.from_profile_id ELSE m.to_profile_id END
                  FROM cdp_profile_merges m
                  JOIN lineage l ON m.to_profile_id = l.profile_id OR m.from_profile_id = l.profile_id
                  WHERE m.workspace_id = ${workspaceId}::uuid
                )
                SELECT profile_id FROM lineage`,
          );
          for (const r of lineageRes.rows) profileIds.add(canonicalUuid(String(r.profile_id)));
        }

        const profileArr = [...profileIds];
        let expandableProfiles = profileArr;
        if (o.before && profileArr.length > 0) {
          // Under a Pass-2 cutoff, never pull post-cutoff identities/browsers from a profile that has newer returning-customer activity.
          const postCutoff = await tx.db.execute<{ profile_id: string }>(sql`
            SELECT DISTINCT profile_id FROM cdp_events
            WHERE workspace_id = ${workspaceId}::uuid
              AND profile_id = ANY(${pgUuidArray(profileArr)})
              AND effective_at > ${o.before.toISOString()}::timestamptz
            UNION
            SELECT DISTINCT profile_id FROM commerce_orders
            WHERE workspace_id = ${workspaceId}::uuid
              AND profile_id = ANY(${pgUuidArray(profileArr)})
              AND created_at > ${o.before.toISOString()}::timestamptz
            UNION
            SELECT DISTINCT profile_id FROM deferred_link_intents
            WHERE workspace_id = ${workspaceId}::uuid
              AND profile_id = ANY(${pgUuidArray(profileArr)})
              AND created_at > ${o.before.toISOString()}::timestamptz
          `);
          const newerProfiles = new Set(postCutoff.rows.map((r) => canonicalUuid(String(r.profile_id))));
          expandableProfiles = profileArr.filter((pid) => !newerProfiles.has(pid));
        }
        for (const pid of expandableProfiles) currentKeys.add(`uid:${pid}`);
        if (expandableProfiles.length > 0) {
          const pidArr = pgUuidArray(expandableProfiles);
          const linkedIdentities = await tx.db.execute<{ id_type: string; id_value_norm: string }>(
            sql`SELECT id_type, id_value_norm FROM cdp_identities WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr})`,
          );
          for (const row of linkedIdentities.rows) {
            const pk = personKeyFromCdpIdentityRow(String(row.id_type), String(row.id_value_norm));
            if (pk) currentKeys.add(pk);
          }
          const linkedEndpoints = await tx.db.execute<{ channel: string; address_hash: string }>(
            sql`SELECT channel, address_hash FROM cdp_channel_endpoints
                WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pidArr}) AND channel IN ('email', 'sms')`,
          );
          for (const row of linkedEndpoints.rows) {
            if (row.channel === "email") currentKeys.add(`em:${row.address_hash}`);
            else if (row.channel === "sms") currentKeys.add(`ph:${row.address_hash}`);
          }
        }

        return { profiles: profileIds, keys: currentKeys };
      };

      // 1. Discover initial closure (profiles, merged lineage, identities, endpoints) and acquire ALL advisory locks in ONE global sorted pass.
      const initial = await discoverClosure(seedExtraProfiles, [...keys, ...seedExtraKeys]);
      const erasedProfiles = [...initial.profiles].sort();
      const expandedKeys = [...initial.keys].sort();
      const guards = erasureGuardsForKeys(workspaceId, expandedKeys);
      const allLockKeys = [...new Set([
        ...guards.lockKeys,
        ...erasedProfiles.map((pid) => profileLockKey(workspaceId, pid)),
        ...(pendingScopeHash ? [`key:${pendingScopeHash}`] : []),
        ...(directEventSetHash ? [`key:${directEventSetHash}`] : []),
      ])];
      await acquireErasureLocks(tx.db, allLockKeys);

      // 1a. Revalidate closure AFTER waiting on locks: if a concurrent merge committed while we waited and expanded
      //     the profile/identity set, roll back cleanly and re-acquire the full sorted lock set (zero deadlock risk!).
      if (hasCdpTables) {
        const verified = await discoverClosure(initial.profiles, initial.keys);
        const newProfiles = [...verified.profiles].filter((p) => !initial.profiles.has(p));
        const newKeys = [...verified.keys].filter((k) => !initial.keys.has(k));
        if (newProfiles.length > 0 || newKeys.length > 0) {
          throw new ErasureLineageChangedError([...verified.profiles], [...verified.keys]);
        }
      }

    // 1c. Merge any encrypted pending sink retry payloads left over from a prior partial sink failure.
    // Fail closed if a pending payload cannot be decrypted (never drop linked identities or mark completed).
    const lookupHashes = [...new Set([
      ...guards.tombstoneHashes,
      ...erasedProfiles.map((pid) => hashKey(`profile:${pid}`)),
      ...(pendingScopeHash ? [pendingScopeHash] : []),
      ...(directEventSetHash ? [directEventSetHash] : []),
    ])];
    const pendingKeySet = new Set<string>(expandedKeys);
    const pendingBrowserKeySet = new Set<string>(extraBrowserKeys);
    const pendingAllowedKeySet = new Set<string>(extraAllowedPersonKeys);
    const pendingEventIdSet = new Set<string>(extraEventIds);
    const pendingOrderIdSet = new Set<string>();
    const pendingTargetMap = new Map<string, WarehouseEventTarget>();
    const newlyRecordedTargetMap = new Map<string, WarehouseEventTarget>();
    const newlyRecordedEventIdSet = new Set<string>();
    const seedTargetKeys = new Set<string>(extraEventTargets.map((t) => `${t.eventId}\0${t.insertId ?? ""}`));
    const seedEventIds = new Set<string>(extraEventIds);
    const addTarget = (t: WarehouseEventTarget, recordNew = false) => {
      if (!t.eventId) return;
      // Server-authenticated `purchase_*` / `refund_*` rows whose warehouse provenance is pinned via `insertId` are
      // already erased in ClickHouse through `eraseOrders`'s trust-gated `orderIds` predicate, so never re-add them
      // to ClickHouse's bare `eventIds` list (preserving cross-buyer isolation against colliding trust-1 pixels).
      const isServerCommerceInsert =
        Boolean(t.insertId) &&
        typeof t.trust === "number" &&
        t.trust >= 2 &&
        (t.eventId.startsWith("purchase_") || t.eventId.startsWith("refund_"));
      if (!isServerCommerceInsert) {
        pendingEventIdSet.add(t.eventId);
        if (recordNew && !seedEventIds.has(t.eventId)) newlyRecordedEventIdSet.add(t.eventId);
      }
      const k = `${t.eventId}\0${t.insertId ?? ""}`;
      const normalized: WarehouseEventTarget = {
        eventId: t.eventId,
        ...(t.insertId ? { insertId: t.insertId } : {}),
        ...(typeof t.trust === "number" ? { trust: t.trust } : {}),
      };
      const prev = pendingTargetMap.get(k);
      if (!prev) {
        pendingTargetMap.set(k, normalized);
      } else if (typeof t.trust === "number" && (prev.trust === undefined || t.trust > prev.trust)) {
        prev.trust = t.trust;
      }
      if (recordNew && !seedTargetKeys.has(k)) {
        const prevNew = newlyRecordedTargetMap.get(k);
        if (!prevNew) newlyRecordedTargetMap.set(k, { ...normalized });
        else if (typeof t.trust === "number" && (prevNew.trust === undefined || t.trust > prevNew.trust)) prevNew.trust = t.trust;
      }
    };
    for (const t of extraEventTargets) addTarget(t, false);
    // A deployment can temporarily remove a sink. Its earlier work must survive that change.
    const pendingSinks = new Set(sinkNames);
    const pendingWarehouseSet = new Set<string>();
    const loadedPendingHashes = new Set<string>();
    if (lookupHashes.length > 0) {
      const pendingRows = await tx.db.execute<{ key_hash: string; encrypted_payload: string }>(
        sql`SELECT key_hash, encrypted_payload
            FROM privacy_erasure_pending_sinks
            WHERE workspace_id = ${workspaceId}::uuid AND key_hash = ANY(${pgTextArray(lookupHashes)})`,
      );
      const seenCiphertexts = new Set<string>();
      for (const row of pendingRows.rows) {
        loadedPendingHashes.add(String(row.key_hash));
        const ciphertext = String(row.encrypted_payload);
        if (seenCiphertexts.has(ciphertext)) continue;
        seenCiphertexts.add(ciphertext);
        const decoded = JSON.parse(
          unseal(ciphertext, deps.secretKey, { previousSecretKeys: deps.previousSecretKeys }),
        ) as { keys?: string[]; browserKeys?: string[]; allowedKeys?: string[]; eventIds?: string[]; orderIds?: string[]; eventTargets?: WarehouseEventTarget[]; pendingWarehouses?: string[]; pendingSinks?: string[] };
        for (const k of decoded.keys ?? []) pendingKeySet.add(k);
        for (const bk of decoded.browserKeys ?? []) if (typeof bk === "string" && bk.startsWith("iid:")) pendingBrowserKeySet.add(bk);
        for (const ak of decoded.allowedKeys ?? []) if (typeof ak === "string" && ak.length > 0) pendingAllowedKeySet.add(ak);
        for (const eid of decoded.eventIds ?? []) {
          if (typeof eid === "string" && eid.length > 0) {
            pendingEventIdSet.add(eid);
            if (!seedEventIds.has(eid)) newlyRecordedEventIdSet.add(eid);
          }
        }
        for (const oid of decoded.orderIds ?? []) if (typeof oid === "string" && oid.length > 0) pendingOrderIdSet.add(oid);
        for (const t of decoded.eventTargets ?? []) if (t && typeof t.eventId === "string" && t.eventId.length > 0) addTarget(t, true);
        for (const wh of decoded.pendingWarehouses ?? []) pendingWarehouseSet.add(wh);
        for (const name of decoded.pendingSinks ?? []) pendingSinks.add(name);
      }
    }
    const allExpandedKeys = [...pendingKeySet];
    const erasedUuidList = [
      ...new Set([
        ...erasedProfiles,
        ...allExpandedKeys
          .filter((k) => k.startsWith("uid:") && UUID_RE.test(k.slice(4)))
          .map((k) => canonicalUuid(k.slice(4))),
      ]),
    ];

    // 2. Cancel pending/in-flight deliveries and delete all events + consent withdrawals matching ANY expanded key
    //    (including canonical case-insensitive UUID spellings in `events.person_keys` and legacy whitespace-padded aliases of the subject's own iid:/uid: keys).
    const trimmedIids = [...new Set(allExpandedKeys.filter((k) => k.startsWith("iid:")).map((k) => k.slice(4).trim()).filter(Boolean))];
    const trimmedUids = [...new Set(allExpandedKeys.filter((k) => k.startsWith("uid:")).map((k) => k.slice(4).trim()).filter(Boolean))];
    const eventPaddedIid = trimmedIids.length > 0 ? sql` OR EXISTS (SELECT 1 FROM unnest(person_keys) pk WHERE pk LIKE 'iid:%' AND btrim(substring(pk from 5)) = ANY(${pgTextArray(trimmedIids)}))` : sql``;
    const eventPaddedUid = trimmedUids.length > 0 ? sql` OR EXISTS (SELECT 1 FROM unnest(person_keys) pk WHERE pk LIKE 'uid:%' AND btrim(substring(pk from 5)) = ANY(${pgTextArray(trimmedUids)}))` : sql``;
    const uuidEventOverlap =
      erasedUuidList.length > 0
        ? sql` OR EXISTS (SELECT 1 FROM unnest(person_keys) pk WHERE pk LIKE 'uid:%' AND lower(btrim(substring(pk from 5))) = ANY(${pgTextArray(erasedUuidList)}))`
        : sql``;
    const ownOnly = o.keepOtherPeople
      ? sql` AND ((NOT EXISTS (SELECT 1 FROM unnest(person_keys) pk WHERE pk NOT LIKE 'iid:%') AND NOT ${serverOrder})
          OR person_keys && ${pgTextArray(allExpandedKeys.filter((k) => !k.startsWith("iid:")))}${eventPaddedUid}${uuidEventOverlap})`
      : sql``;
    const foundRes = await tx.db.execute<{ id: string; event_id: string; trust: number; source: string | null; person_keys: string[]; order_id: unknown; refund_id: unknown; checkout_id: unknown }>(
      sql`SELECT id, event_id, trust, payload ->> 'source' AS source, person_keys, payload -> 'properties' -> 'order_id' AS order_id, payload -> 'properties' -> 'refund_id' AS refund_id, payload -> 'properties' -> 'checkout_id' AS checkout_id FROM events
          WHERE workspace_id = ${workspaceId}::uuid
            AND (person_keys && ${pgTextArray(allExpandedKeys)}${eventPaddedIid}${eventPaddedUid}${uuidEventOverlap})${ownOnly}
            ${o.before ? sql`AND occurred_at <= ${o.before.toISOString()}::timestamptz` : sql``}
          ORDER BY id FOR UPDATE`,
    );
    const found = foundRes.rows.map((r) => ({
      id: String(r.id),
      eventId: String(r.event_id),
      trust: Number(r.trust),
      source: r.source === null || r.source === undefined ? null : String(r.source),
      personKeys: Array.isArray(r.person_keys) ? r.person_keys.map(String) : [],
      orderId: r.order_id,
      refundId: r.refund_id,
    }));
    const ids = found.map((r) => r.id);
    const trimmedIidSet = new Set(trimmedIids);
    const trimmedUidSet = new Set(trimmedUids);
    const scopedExpandedKeys = new Set<string>(allExpandedKeys);
    const discoveredServerOrderIds = new Set<string>();
    for (const r of found) {
      addTarget(warehouseTargetForRow(workspaceId, r), true);
      if (r.trust >= 2) {
        const oid = extractRowOrderId(r.eventId, r.orderId, r.refundId);
        if (oid) {
          discoveredServerOrderIds.add(oid);
          pendingOrderIdSet.add(oid);
        }
      }
      for (const pk of r.personKeys) {
        if (pk.startsWith("iid:")) pendingBrowserKeySet.add(pk);
        else if (r.trust >= 2) pendingAllowedKeySet.add(pk);
        if (pk.startsWith("iid:") && trimmedIidSet.has(pk.slice(4).trim())) scopedExpandedKeys.add(pk);
        else if (pk.startsWith("uid:") && trimmedUidSet.has(pk.slice(4).trim())) scopedExpandedKeys.add(pk);
      }
    }
    const finalExpandedKeys = [...scopedExpandedKeys];
    for (const k of finalExpandedKeys) if (k.startsWith("iid:")) pendingBrowserKeySet.add(k);
    const finalBrowserKeys = [...pendingBrowserKeySet].sort();
    const finalAllowedExtraKeys = [...pendingAllowedKeySet].sort();
    let eventsDeleted = 0;
    let cancelledCount = 0;
    let sending = 0;

    if (ids.length > 0) {
      const cancelled = await tx.db.update(deliveries).set({ status: "dropped", leaseToken: null, lockedUntil: null, lastError: "erased", lastErrorClass: "drop", updatedAt: now })
        .where(and(sql`${deliveries.eventRowId} = ANY(${sql.param(ids)}::uuid[])`, inArray(deliveries.status, ["pending", "in_flight"]))).returning({ id: deliveries.id, sendStartedAt: deliveries.sendStartedAt });
      sending = cancelled.filter((r) => r.sendStartedAt !== null).length;
      cancelledCount = cancelled.length;
      eventsDeleted = (await tx.db.delete(events).where(sql`${events.id} = ANY(${sql.param(ids)}::uuid[])`)).rowCount ?? 0;
    }
    // A split leaves earlier projections on the original profile. For projections
    // written before erasure digests existed, use the matching raw event IDs.
    if (hasCdpTables && (hasProjectionHashes || found.length > 0)) {
      const legacy = sql`event_id = ANY(${sql.param(found.map(row => row.eventId))}::text[])`;
      const hashesOf = (list: readonly string[]) => sql`${sql.param(list.map(hashKey))}::text[]`;
      // A shared browser's ID is on other people's rows too, and one order's ID is on the browser's checkout event and the
      // store's order. With others to keep, never delete a graph order or refund solely via a shared browser's `iid:` key
      // after retention has pruned `events`: only delete an order/refund when it names this person's non-browser keys or
      // its stored event was deleted here.
      const unstored = sql`NOT EXISTS (SELECT 1 FROM events e WHERE e.workspace_id = cdp_events.workspace_id AND e.event_id = cdp_events.event_id)`;
      const isGraphOrderEvent = sql`(event_id LIKE 'purchase!_%' ESCAPE '!' OR event_id LIKE 'refund!_%' ESCAPE '!' OR event_name IN ('purchase', 'refund'))`;
      const nonBrowserKeys = finalExpandedKeys.filter((k) => !k.startsWith("iid:"));
      const byNonBrowserHash = nonBrowserKeys.length > 0 ? sql`erasure_hashes && ${hashesOf(nonBrowserKeys)}` : sql`false`;
      const byId = o.keepOtherPeople ? sql`(${legacy} AND ${unstored})` : legacy;
      const byHash = o.keepOtherPeople
        ? sql`${byNonBrowserHash} OR ${byId}
            OR (cardinality(erasure_hashes) > 0 AND erasure_hashes <@ ${hashesOf(finalExpandedKeys)} AND ${unstored} AND NOT ${isGraphOrderEvent})`
        : sql`erasure_hashes && ${hashesOf(finalExpandedKeys)} OR (erasure_hashes IS NULL AND ${legacy})`;
      const matches = hasProjectionHashes ? byHash : byId;
      const beforeCdpEvent = o.before ? sql` AND effective_at <= ${o.before.toISOString()}::timestamptz` : sql``;
      const beforeOrder = o.before ? sql` AND created_at <= ${o.before.toISOString()}::timestamptz` : sql``;
      const purged = await tx.db.execute<{ event_id: string }>(sql`DELETE FROM cdp_events
        WHERE workspace_id = ${workspaceId}::uuid AND (${matches})${beforeCdpEvent} RETURNING event_id`);
      const purgedOrderIds: string[] = [];
      for (const row of purged.rows) {
        pendingEventIdSet.add(row.event_id);
        if (!seedEventIds.has(row.event_id)) newlyRecordedEventIdSet.add(row.event_id);
        if (row.event_id.startsWith("purchase_")) purgedOrderIds.push(row.event_id.slice("purchase_".length));
      }
      if (purgedOrderIds.length > 0) {
        const purgedRefundMatch = pgRefundOrderMatch(sql`event_id`, sql`properties ->> 'order_id'`, sql`properties ->> 'refund_id'`, pgTextArray(purgedOrderIds));
        const purgedRefunds = await tx.db.execute<{ event_id: string }>(sql`DELETE FROM cdp_events
          WHERE workspace_id = ${workspaceId}::uuid
            AND event_id LIKE 'refund!_%' ESCAPE '!'
            AND ${purgedRefundMatch}
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.workspace_id = cdp_events.workspace_id AND e.event_id = cdp_events.event_id)
            ${beforeCdpEvent}
          RETURNING event_id`);
        for (const row of purgedRefunds.rows) {
          pendingEventIdSet.add(row.event_id);
          if (!seedEventIds.has(row.event_id)) newlyRecordedEventIdSet.add(row.event_id);
        }
        await tx.db.execute(sql`DELETE FROM commerce_orders
          WHERE workspace_id = ${workspaceId}::uuid
            AND order_id = ANY(${pgTextArray(purgedOrderIds)})
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.workspace_id = commerce_orders.workspace_id AND e.event_id = 'purchase_' || commerce_orders.order_id)
            ${beforeOrder}`);
      }
    }
    // The person's consent history goes with the person (including any legacy whitespace-padded iid:/uid: aliases of the requested subject).
    // A shared browser's choice is not one person's: deleting it could send what another user of the browser refused.
    const consentKeys = o.keepOtherPeople ? finalExpandedKeys.filter((k) => !k.startsWith("iid:")) : finalExpandedKeys;
    const paddedIidMatch = trimmedIids.length > 0 ? sql` OR (person_key LIKE 'iid:%' AND btrim(substring(person_key from 5)) = ANY(${pgTextArray(trimmedIids)}))` : sql``;
    const paddedUidMatch = trimmedUids.length > 0 ? sql` OR (person_key LIKE 'uid:%' AND btrim(substring(person_key from 5)) = ANY(${pgTextArray(trimmedUids)}))` : sql``;
    const uuidWithdrawalMatch =
      erasedUuidList.length > 0
        ? sql` OR (person_key LIKE 'uid:%' AND lower(btrim(substring(person_key from 5))) = ANY(${pgTextArray(erasedUuidList)}))`
        : sql``;
    await tx.db.execute(
      sql`DELETE FROM consent_withdrawals
          WHERE workspace_id = ${workspaceId}::uuid
            AND (person_key = ANY(${pgTextArray(consentKeys)})${o.keepOtherPeople ? sql`` : paddedIidMatch}${paddedUidMatch}${uuidWithdrawalMatch})
            ${o.before ? sql`AND effective_at <= ${o.before.toISOString()}::timestamptz` : sql``}`,
    );

    // 2b. Purge Reverse ETL diff-state rows referencing erased user_id / instance_id keys so no residual identifiers survive erasure.
    const retlIdentityVals = [...new Set([...trimmedUids, ...trimmedIids, ...erasedUuidList])];
    if (retlIdentityVals.length > 0) {
      const pgRetlVals = pgTextArray(retlIdentityVals);
      const pgRetlLowerUuid = erasedUuidList.length > 0 ? pgTextArray(erasedUuidList) : null;
      const lowerUuidRetl = pgRetlLowerUuid
        ? sql` OR lower(btrim(row_key)) = ANY(${pgRetlLowerUuid}) OR lower(btrim(COALESCE(last_identity ->> 'user_id', ''))) = ANY(${pgRetlLowerUuid})`
        : sql``;
      await tx.db.execute(
        sql`DELETE FROM retl_sync_state
            WHERE sync_id IN (SELECT id FROM retl_syncs WHERE workspace_id = ${workspaceId}::uuid)
              AND (
                btrim(row_key) = ANY(${pgRetlVals})
                OR btrim(COALESCE(last_identity ->> 'user_id', '')) = ANY(${pgRetlVals})
                OR btrim(COALESCE(last_identity ->> 'instance_id', '')) = ANY(${pgRetlVals})
                ${lowerUuidRetl}
              )
              ${o.before ? sql`AND last_seen_at <= ${o.before.toISOString()}::timestamptz` : sql``}`,
      );
    }

    // 2c. Purge any deferred deep-link intents bound to erased profile UUIDs (core table, safe in both CDP=0 and CDP=1).
    if (erasedUuidList.length > 0) {
      await tx.db.execute(
        sql`DELETE FROM deferred_link_intents
            WHERE workspace_id = ${workspaceId}::uuid
              AND profile_id = ANY(${pgUuidArray(erasedUuidList)})
              ${o.before ? sql`AND created_at <= ${o.before.toISOString()}::timestamptz` : sql``}`,
      );
    }

    // 3. Delete all CDP profile-scoped records (only when optional CDP tables are present).
    //    Under a Pass-2 cutoff (`o.before`), preserve profiles that carry surviving post-cutoff customer activity.
    let profilesToDelete = erasedProfiles;
    if (o.before && hasCdpTables && erasedProfiles.length > 0) {
      const postCutoff = await tx.db.execute<{ profile_id: string }>(sql`
        SELECT DISTINCT profile_id FROM cdp_events
        WHERE workspace_id = ${workspaceId}::uuid
          AND profile_id = ANY(${pgUuidArray(erasedProfiles)})
          AND effective_at > ${o.before.toISOString()}::timestamptz
        UNION
        SELECT DISTINCT profile_id FROM commerce_orders
        WHERE workspace_id = ${workspaceId}::uuid
          AND profile_id = ANY(${pgUuidArray(erasedProfiles)})
          AND created_at > ${o.before.toISOString()}::timestamptz
        UNION
        SELECT DISTINCT profile_id FROM deferred_link_intents
        WHERE workspace_id = ${workspaceId}::uuid
          AND profile_id = ANY(${pgUuidArray(erasedProfiles)})
          AND created_at > ${o.before.toISOString()}::timestamptz
      `);
      const keepProfiles = new Set(postCutoff.rows.map((r) => canonicalUuid(String(r.profile_id))));
      profilesToDelete = erasedProfiles.filter((pid) => !keepProfiles.has(pid));
    }
    if (hasCdpTables && profilesToDelete.length > 0) {
      if (o.keepOtherPeople) await setOthersRowsAside(tx, workspaceId, profilesToDelete, hasProjectionHashes);
      await deleteGraphProfiles(tx, workspaceId, profilesToDelete, cohorts, o.before);
    }

    // A conflict is logged against the profile that already held an identifier, which can be another person's.
    if (hasCdpTables) {
      const own = cdpIdentityLookupPairs(subject, finalExpandedKeys.filter((k) => !o.keepOtherPeople || !k.startsWith("iid:")));
      await deleteConflicts(tx, workspaceId, own.idValues, await unstoredIds(tx, workspaceId, [...pendingEventIdSet]));
    }

    // 4. Write resurrection-blocking tombstones AND durably persist the sealed sink retry payload INSIDE the erasure transaction
    //    BEFORE committing or contacting external sinks, so a process crash mid-sink call never loses deleted linked keys.
    const allGuards = erasureGuardsForKeys(workspaceId, finalExpandedKeys);
    // Sort hashes deterministically so concurrent email-only and customer-ID-only partial-erasure retries acquire row locks in identical order.
    const blocked = o.keepOtherPeople ? erasureGuardsForKeys(workspaceId, finalExpandedKeys.filter((k) => !k.startsWith("iid:"))) : allGuards;
    const tombstoneHashes = [...new Set([...blocked.tombstoneHashes, ...profilesToDelete.map((pid) => hashKey(`profile:${pid}`))])].sort();
    const finalEventIds = [...pendingEventIdSet].sort();
    const finalOrderIds = [...pendingOrderIdSet].sort();
    const finalEventTargets = [...pendingTargetMap.values()];
    const warehouseServerInsertIds = [...new Set(
      finalEventTargets.flatMap((t) => (t.insertId && typeof t.trust === "number" && t.trust >= 2 ? [t.insertId] : [])),
    )].sort();
    const serverInsertIdSet = new Set(warehouseServerInsertIds);
    const warehouseBrowserInsertIds = [...new Set(
      finalEventTargets.flatMap((t) => (t.insertId && !serverInsertIdSet.has(t.insertId) ? [t.insertId] : [])),
    )].sort();
    const coveredByInsertId = new Set(finalEventTargets.filter((t) => Boolean(t.insertId)).map((t) => t.eventId));
    const warehouseFallbackEventIds = finalEventIds.filter((id) => !coveredByInsertId.has(id));
    const warehouseMaxEventTrust = warehouseBrowserInsertIds.length > 0 ? 1 : undefined;
    const currentWarehouseDests = await tx.db
      .select({ id: destinations.id, type: destinations.type })
      .from(destinations)
      .where(and(eq(destinations.workspaceId, workspaceId), inArray(destinations.type, Object.keys(WAREHOUSE_SINK_ADAPTERS))));
    const allPendingWarehouses = [...new Set([
      ...pendingWarehouseSet,
      ...currentWarehouseDests.map((wd) => `${wd.type}:${wd.id}`),
    ])];
    const warehouseTargets = allPendingWarehouses.map((entry) => {
      const sep = entry.indexOf(":");
      return { type: entry.slice(0, sep), id: entry.slice(sep + 1) };
    });
    const fallbackPendingHash =
      pendingScopeHash ??
      directEventSetHash ??
      (finalEventIds.length > 0 || warehouseBrowserInsertIds.length > 0 || warehouseServerInsertIds.length > 0
        ? hashKey(`pending_event_set:${workspaceId}:${createHash("sha256").update([...warehouseBrowserInsertIds, ...warehouseServerInsertIds, ...finalEventIds].sort().join("\n"), "utf8").digest("hex")}`)
        : undefined);
    // Include any prior scope-keyed or merged pending hashes alongside person tombstone hashes so when an order-only
    // erasure acquires person identities before retry, the original scope-keyed pending row is updated with the same
    // ciphertext and atomically reconciled/deleted under the exact ciphertext CAS guard once all sinks complete.
    const pendingSinkHashSet = new Set<string>([
      ...tombstoneHashes,
      ...(pendingScopeHash ? [pendingScopeHash] : []),
      ...loadedPendingHashes,
    ]);
    if (pendingSinkHashSet.size === 0 && fallbackPendingHash) pendingSinkHashSet.add(fallbackPendingHash);
    const pendingSinkHashes = [...pendingSinkHashSet].sort();
    let sealedPayload: string | null = null;
    if (tombstoneHashes.length > 0) {
      await tx.db.execute(
        sql`INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, erased_at, request_id)
            SELECT ${workspaceId}::uuid, h, ${now.toISOString()}::timestamptz, ${requestId}
            FROM unnest(${pgTextArray(tombstoneHashes)}) AS t(h)
            ON CONFLICT (workspace_id, person_key_hash) DO NOTHING`,
      );
    }
    const retryScope = {
      keys: finalExpandedKeys,
      ...(finalBrowserKeys.length > 0 ? { browserKeys: finalBrowserKeys } : {}),
      ...(finalAllowedExtraKeys.length > 0 ? { allowedKeys: finalAllowedExtraKeys } : {}),
      eventIds: finalEventIds,
      ...(finalOrderIds.length > 0 ? { orderIds: finalOrderIds } : {}),
      ...(finalEventTargets.length > 0 ? { eventTargets: finalEventTargets } : {}),
      ...(allPendingWarehouses.length > 0 ? { pendingWarehouses: allPendingWarehouses } : {}),
    };
    if (pendingSinkHashes.length > 0 && (pendingSinks.size > 0 || allPendingWarehouses.length > 0)) {
      sealedPayload = seal(JSON.stringify({ ...retryScope, pendingSinks: [...pendingSinks] }), deps.secretKey);
      await tx.db.execute(
        sql`INSERT INTO privacy_erasure_pending_sinks (workspace_id, key_hash, encrypted_payload, updated_at)
            SELECT ${workspaceId}::uuid, h, ${sealedPayload}, ${now.toISOString()}::timestamptz
            FROM unnest(${pgTextArray(pendingSinkHashes)}) AS t(h)
            ON CONFLICT (workspace_id, key_hash) DO UPDATE SET encrypted_payload = EXCLUDED.encrypted_payload, updated_at = EXCLUDED.updated_at`,
      );
    }
    // Ad credit: the orders and checkouts of the deleted events, and those that name an erased key, are refused for good and forgotten, so a copy that arrives later cannot return them (order-attribution.ts).
    await forgetRefused(tx, workspaceId, {
      refuse: anchorsOfEvents(foundRes.rows.map((r) => ({ eventId: String(r.event_id), orderId: r.order_id, checkoutId: r.checkout_id }))), keys: tombstoneHashes,
    });

      // Persist newly discovered provenance-bound warehouse targets, verified browser ownership keys, server order IDs,
      // and verified server-row owner keys atomically inside this erasure transaction so Pass 2 replays every event
      // discovered via verified person ownership (without redundantly re-merging already-sealed caller targets).
      const newlyRecordedTargets = [...newlyRecordedTargetMap.values()];
      await record?.(tx, {
        personKeys: [...new Set([...finalExpandedKeys, ...finalBrowserKeys])],
        eventIds: [...newlyRecordedEventIdSet],
        ...(newlyRecordedTargets.length > 0 ? { eventTargets: newlyRecordedTargets } : {}),
        ...(discoveredServerOrderIds.size > 0 ? { orderIds: [...discoveredServerOrderIds] } : {}),
        ...(finalAllowedExtraKeys.length > 0 ? { warehouseAllowedKeys: finalAllowedExtraKeys } : {}),
      });
      return {
        events: eventsDeleted,
        eventIds: finalEventIds,
        orderIds: finalOrderIds,
        warehouseBrowserInsertIds,
        warehouseServerInsertIds,
        warehouseFallbackEventIds,
        warehouseMaxEventTrust,
        expandedKeys: finalExpandedKeys,
        browserKeys: finalBrowserKeys,
        allowedExtraKeys: finalAllowedExtraKeys,
        tombstoneHashes,
        pendingSinkHashes,
        pendingSinks,
        retryScope,
        sealedPayload,
        warehouseDests: warehouseTargets,
        cancelled: cancelledCount,
        stopped: cancelledCount - sending,
        sending,
      };
    });

  let done!: Awaited<ReturnType<typeof runErasureTx>>;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      done = await retryDeadlock(deps, runErasureTx);
      break;
    } catch (err) {
      if (err instanceof ErasureLineageChangedError && attempt < 4) {
        for (const p of err.profiles) seedExtraProfiles.add(p);
        for (const k of err.keys) seedExtraKeys.add(k);
        continue;
      }
      throw err;
    }
  }
  invalidateProfileDecisionCache(workspaceId);
  const safeSinkError = (e: unknown): string => {
    const status = typeof (e as { status?: unknown })?.status === "number" ? (e as { status: number }).status : undefined;
    const label = errorLabel(e);
    return status !== undefined ? `${label} HTTP ${status}`.slice(0, 120) : label.slice(0, 120);
  };
  const sinks: ErasureResult["sinks"] = Object.fromEntries(
    [...done.pendingSinks].map(name => [name, { ok: false, error: "erasure_sink_not_configured" }]),
  );
  const allowedWarehouseKeys = [...new Set([...done.expandedKeys, ...done.browserKeys, ...done.allowedExtraKeys])];
  for (const sink of configuredSinks) {
    try {
      await sink.erase({
        workspaceId,
        personKeys: done.expandedKeys,
        eventIds: done.eventIds,
        ...(done.orderIds.length > 0 ? { orderIds: done.orderIds } : {}),
        ...(done.warehouseBrowserInsertIds.length > 0 ? { insertIds: done.warehouseBrowserInsertIds } : {}),
        ...(done.warehouseServerInsertIds.length > 0 ? { serverInsertIds: done.warehouseServerInsertIds } : {}),
        ...(o.keepOtherPeople ? { allowedPersonKeys: allowedWarehouseKeys } : {}),
        ...(done.warehouseMaxEventTrust !== undefined ? { maxEventTrust: done.warehouseMaxEventTrust } : {}),
        ...(o.before ? { receivedBefore: o.before } : {}),
        ...(o.keepOtherPeople ? { keepOtherPeople: true } : {}),
      });
      sinks[sink.name] = { ok: true };
    } catch (e) { sinks[sink.name] = { ok: false, error: safeSinkError(e) }; }
  }
  const unresolvedWarehouses = done.warehouseDests.filter((wd) => {
    const key = `${wd.type}:${wd.id}`;
    return !sinks[wd.type] && !sinks[key] && !sinks[`warehouse:${wd.id}`];
  });
  if (deps.autoWarehouseErasure && unresolvedWarehouses.length > 0) {
    const candidateIds = unresolvedWarehouses.filter((wd) => wd.type !== "object_storage_sink").map((wd) => wd.id);
    if (candidateIds.length > 0) {
      const destRows = await deps.db
        .select({ id: destinations.id, type: destinations.type, config: destinations.config, credentialRef: destinations.credentialRef })
        .from(destinations)
        .where(and(eq(destinations.workspaceId, workspaceId), inArray(destinations.id, candidateIds)));
      const runWarehouseErasure = createWorkspaceWarehouseErasureRunner({
        credentials: deps.credentials,
        fetch: deps.fetch,
        now: () => nowOf(deps),
      });
      const outcomes = await runWarehouseErasure({
        workspaceId,
        destinations: destRows,
        personKeys: done.expandedKeys,
        eventIds: done.warehouseFallbackEventIds,
        ...(done.warehouseBrowserInsertIds.length > 0 ? { insertIds: done.warehouseBrowserInsertIds } : {}),
        ...(done.warehouseServerInsertIds.length > 0 ? { serverInsertIds: done.warehouseServerInsertIds } : {}),
        ...(o.keepOtherPeople ? { allowedPersonKeys: allowedWarehouseKeys } : {}),
        ...(done.warehouseMaxEventTrust !== undefined ? { maxEventTrust: done.warehouseMaxEventTrust } : {}),
        ...(o.before ? { receivedBefore: o.before } : {}),
        ...(o.keepOtherPeople ? { keepOtherPeople: true } : {}),
      });
      for (const [key, outcome] of Object.entries(outcomes)) {
        sinks[key] = outcome.ok ? { ok: true } : { ok: false, error: outcome.error ?? "erasure_failed" };
      }
    }
  }
  for (const wd of done.warehouseDests) {
    const key = `${wd.type}:${wd.id}`;
    if (sinks[wd.type] || sinks[key] || sinks[`warehouse:${wd.id}`]) continue;
    sinks[key] = {
      ok: false,
      error: wd.type === "object_storage_sink" ? "object_storage_rewrite_pending" : "warehouse_erasure_sink_not_configured",
    };
  }
  const status = Object.values(sinks).every((s) => s.ok) ? "completed" : "partial";
  const pgTextArrayTop = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}`), sql`, `)}]::text[]`;
  // Delete the sealed retry payload ONLY once every configured sink confirms deletion, fenced to the exact AES-256-GCM
  // ciphertext this request persisted so a concurrent newer erasure's wider retry payload is never deleted.
  if (status === "completed" && done.sealedPayload && done.pendingSinkHashes.length > 0) {
    await deps.db.execute(
      sql`DELETE FROM privacy_erasure_pending_sinks
          WHERE workspace_id = ${workspaceId}::uuid
            AND key_hash = ANY(${pgTextArrayTop(done.pendingSinkHashes)})
            AND encrypted_payload = ${done.sealedPayload}`,
    );
  }
  // Only still-outstanding names need to return. Fence this update exactly like completion.
  if (status === "partial" && done.sealedPayload && configuredSinks.some(sink => sinks[sink.name]?.ok)) {
    const pendingSinks = [...done.pendingSinks].filter(name => !sinks[name]?.ok);
    const updated = seal(JSON.stringify({ ...done.retryScope, pendingSinks }), deps.secretKey);
    await deps.db.execute(
      sql`UPDATE privacy_erasure_pending_sinks SET encrypted_payload = ${updated}
          WHERE workspace_id = ${workspaceId}::uuid
            AND key_hash = ANY(${pgTextArrayTop(done.pendingSinkHashes)})
            AND encrypted_payload = ${done.sealedPayload}`,
    );
  }
  const [receipt] = await deps.db.insert(erasureReceipts).values({
    workspaceId, reference: reference?.slice(0, 200) ?? null, keyHashes: done.expandedKeys.map(hashKey), status, eventsDeleted: done.events, deliveriesCancelled: done.cancelled, stoppedBeforeSend: done.stopped, inFlightCancelled: done.sending, sinks,
    requestedAt: now, completedAt: nowOf(deps),
  }).returning();
  return { receipt_id: receipt!.id, status, events_deleted: done.events, deliveries_cancelled: done.cancelled, stopped_before_send: done.stopped, in_flight_cancelled: done.sending, sinks };
  });
}

/** A server's order or refund is never an anonymous visit, also when the only key it holds is a browser's: the order can reach the server before the browser does. */
const serverOrder = sql`(${events.trust} >= 2 AND (${events.eventId} LIKE 'purchase!_%' ESCAPE '!' OR ${events.eventId} LIKE 'refund!_%' ESCAPE '!'))`;

/** The delivery log rows of erased events. A delivery of a stored event that stays under the same event id keeps its rows. */
async function deleteLogRows(deps: Deps, workspaceId: string, eventIds: string[], erasing: SQL): Promise<void> {
  const ids = sql`${sql.param(eventIds)}::text[]`;
  // IS NOT TRUE: an event the match cannot decide (no order number in it) stays.
  await deps.db.execute(sql`DELETE FROM delivery_log WHERE workspace_id = ${workspaceId}::uuid AND event_id = ANY(${ids})
    AND delivery_id NOT IN (SELECT d.id FROM deliveries d WHERE d.event_row_id IN (
      SELECT ${events.id} FROM ${events} WHERE ${events.workspaceId} = ${workspaceId}::uuid AND ${events.eventId} = ANY(${ids}) AND (${erasing}) IS NOT TRUE))`);
}

const SHOPIFY_WEBHOOK_UID_RE = /^shopify:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(.+)$/i;

function normalizeUidForms(uidKey: string): string[] {
  const raw = uidKey.startsWith("uid:") ? uidKey.slice(4).trim() : uidKey.trim();
  if (!raw) return [];
  const forms = new Set<string>([`uid:${raw}`]);
  if (UUID_RE.test(raw)) forms.add(`uid:${canonicalUuid(raw)}`);
  const whMatch = raw.match(SHOPIFY_WEBHOOK_UID_RE);
  if (whMatch?.[1]) {
    forms.add(`uid:${whMatch[1]}`);
    forms.add(`uid:shopify:${whMatch[1]}`);
  } else if (raw.startsWith("shopify:")) {
    const bare = raw.slice("shopify:".length);
    if (bare) forms.add(`uid:${bare}`);
  } else {
    forms.add(`uid:shopify:${raw}`);
  }
  return [...forms];
}

function expectedUidKeysForSubject(subject?: PersonSubject): Set<string> {
  const out = new Set<string>();
  const raw = subject?.user_id?.trim();
  if (!raw) return out;
  for (const f of normalizeUidForms(`uid:${raw}`)) out.add(f);
  return out;
}

function hasConflictingUid(personKeys: readonly string[], expectedUids: ReadonlySet<string>): boolean {
  if (expectedUids.size === 0) return false;
  for (const pk of personKeys) {
    if (!pk.startsWith("uid:")) continue;
    const forms = normalizeUidForms(pk);
    if (!forms.some((f) => expectedUids.has(f))) return true;
  }
  return false;
}

async function resolveCheckoutRefsToIds(
  deps: Deps,
  workspaceId: string,
  checkoutRefs: ReadonlySet<string>,
  alreadyKnown: ReadonlySet<string>,
): Promise<string[]> {
  if (checkoutRefs.size === 0) return [];
  const candidateRows = await deps.db
    .select({
      checkoutId: sql<string | null>`${events.payload} -> 'properties' ->> 'checkout_id'`,
    })
    .from(events)
    .where(and(
      eq(events.workspaceId, workspaceId),
      sql`(${events.payload} -> 'properties' ->> 'checkout_id') IS NOT NULL`,
    ));
  const resolved: string[] = [];
  for (const row of candidateRows) {
    const cid = row.checkoutId?.trim();
    if (!cid || alreadyKnown.has(cid)) continue;
    if (orderRefs(deps, workspaceId, "checkout", cid).some((ref) => checkoutRefs.has(ref))) {
      resolved.push(cid);
    }
  }
  return [...new Set(resolved)];
}

function extractRowOrderId(eventId: string, orderIdProp: unknown, refundIdProp?: unknown): string | undefined {
  if (typeof orderIdProp === "string" && orderIdProp.trim()) return orderIdProp.trim();
  if (typeof orderIdProp === "number" && Number.isFinite(orderIdProp)) return String(orderIdProp);
  if (eventId.startsWith("purchase_")) return eventId.slice("purchase_".length) || undefined;
  if (eventId.startsWith("refund_")) {
    const body = eventId.slice("refund_".length);
    const refundId =
      typeof refundIdProp === "string" && refundIdProp.trim()
        ? refundIdProp.trim()
        : typeof refundIdProp === "number" && Number.isFinite(refundIdProp)
          ? String(refundIdProp)
          : undefined;
    if (refundId !== undefined) {
      // Explicit refund_id present: strip exact `_${refundId}` suffix and never fall back to last-underscore splitting,
      // matching PostgreSQL `pgRefundOrderMatch` and ClickHouse `eraseFromClickHouse` identically.
      const suffix = `_${refundId}`;
      if (body.length > suffix.length && body.endsWith(suffix)) {
        return body.slice(0, body.length - suffix.length) || undefined;
      }
      return undefined;
    }
    const lastUnderscore = body.lastIndexOf("_");
    return lastUnderscore > 0 ? body.slice(0, lastUnderscore) : undefined;
  }
  return undefined;
}

function hasConflictingOrderId(
  eventId: string,
  orderIdProp: unknown,
  allowedOrderIds: ReadonlySet<string>,
  refundIdProp?: unknown,
): boolean {
  const oid = extractRowOrderId(eventId, orderIdProp, refundIdProp);
  if (oid === undefined) return false;
  return allowedOrderIds.size === 0 || !allowedOrderIds.has(oid);
}

async function discoverPostRetentionKeysFromCdp(
  db: Deps["db"],
  workspaceId: string,
  orderIds: readonly string[],
  ownNonBrowserKeys: readonly string[],
  expectedUids: ReadonlySet<string>,
): Promise<string[]> {
  const ownKeyHashes = ownNonBrowserKeys.map(hashKey);
  if (orderIds.length === 0 && ownKeyHashes.length === 0) return [];
  const { present, projection_hashes, source_trust } = await cdpErasureSchema(db);
  if (!present || !projection_hashes || !source_trust) return [];
  const purchaseEventIds = orderIds.map((id) => `purchase_${id}`);
  const cdpMatchClauses: SQL[] = [];
  if (orderIds.length > 0) {
    const cdpRefundMatch = pgRefundOrderMatch(sql`event_id`, sql`properties ->> 'order_id'`, sql`properties ->> 'refund_id'`, sql`${sql.param([...orderIds])}::text[]`);
    cdpMatchClauses.push(
      sql`(event_id = ANY(${sql.param(purchaseEventIds)}::text[]) AND event_name = 'purchase')`,
      sql`(event_id LIKE 'refund!_%' ESCAPE '!' AND ${cdpRefundMatch} AND event_name = 'refund')`,
    );
  }
  if (ownKeyHashes.length > 0) {
    cdpMatchClauses.push(sql`(erasure_hashes && ${sql.param(ownKeyHashes)}::text[] AND event_name IN ('purchase', 'refund'))`);
  }
  // Only authenticated server commerce projections (`source_trust >= 2` and `purchase`/`refund`) may expand buyer keys
  // after raw-event retention expires so an untrusted `source_trust = 1` event reusing a `purchase_*` event_id can never
  // promote unrelated buyer emails into erasure tombstones.
  const cdpOrderRows = await db.execute<{ erasure_hashes: string[] | null }>(sql`
    SELECT erasure_hashes FROM cdp_events
    WHERE workspace_id = ${workspaceId}::uuid
      AND erasure_hashes IS NOT NULL
      AND source_trust >= 2
      AND event_name IN ('purchase', 'refund')
      AND (${sql.join(cdpMatchClauses, sql` OR `)})
  `);
  const orderHashes = [...new Set(cdpOrderRows.rows.flatMap((r) => (Array.isArray(r.erasure_hashes) ? r.erasure_hashes : [])))];
  if (orderHashes.length === 0) return [];
  const discovered = new Set<string>();
  const idMatches = await db.execute<{ id_type: string; id_value_norm: string }>(sql`
    SELECT id_type, id_value_norm
    FROM cdp_identities
    WHERE workspace_id = ${workspaceId}::uuid
      AND id_type IN ('email_hash', 'phone_hash', 'customer_id', 'external_id')
      AND encode(sha256(convert_to(
        'erasure:' || CASE id_type
          WHEN 'email_hash' THEN 'em:'
          WHEN 'phone_hash' THEN 'ph:'
          ELSE 'uid:'
        END || id_value_norm,
        'UTF8'
      )), 'hex') = ANY(${sql.param(orderHashes)}::text[])
  `);
  for (const row of idMatches.rows) {
    const pk = personKeyFromCdpIdentityRow(String(row.id_type), String(row.id_value_norm));
    if (!pk || pk.startsWith("iid:")) continue;
    if (pk.startsWith("uid:") && hasConflictingUid([pk], expectedUids)) continue;
    discovered.add(pk);
  }
  const epMatches = await db.execute<{ channel: string; address_hash: string }>(sql`
    SELECT channel, address_hash
    FROM cdp_channel_endpoints
    WHERE workspace_id = ${workspaceId}::uuid
      AND channel IN ('email', 'sms')
      AND encode(sha256(convert_to(
        'erasure:' || CASE channel WHEN 'email' THEN 'em:' ELSE 'ph:' END || address_hash,
        'UTF8'
      )), 'hex') = ANY(${sql.param(orderHashes)}::text[])
  `);
  for (const row of epMatches.rows) {
    discovered.add(row.channel === "email" ? `em:${row.address_hash}` : `ph:${row.address_hash}`);
  }
  return [...discovered];
}

/**
 * Discovers verified non-browser person keys (`em:`, `ph:`, `uid:`) and checkout IDs belonging to a buyer from:
 *   1. Authenticated server/order events (`trust >= 2`) matching the buyer's subject, keyed `customer_ref`, or `orderIds`;
 *   2. Browser/pixel checkout events (`trust < 2`) strictly bound to a server-proven `checkout_id` or keyed `checkout_ref`,
 *      quarantining any event carrying a conflicting buyer `user_id` so untrusted browser events can never expand one
 *      buyer's erasure onto another buyer;
 *   3. Post-retention `cdp_events.erasure_hashes` of the buyer's server-projected orders/refunds.
 */
export async function discoverBuyerPersonKeysForOrders(
  deps: Deps,
  workspaceId: string,
  subject: PersonSubject,
  orderIds: readonly string[],
  seedCheckoutIds: readonly string[] = [],
  seedCheckoutRefs: readonly string[] = [],
  until?: Date,
): Promise<{ personKeys: string[]; orderIds: string[]; checkoutIds: string[]; checkoutRefs: string[] }> {
  return runWithWorkspaceScope(workspaceId, async () => {
    const discoveredKeys = new Set<string>();
    const verifiedCheckouts = new Set<string>(seedCheckoutIds);
    const unenrichedCheckoutRefs = new Set<string>(seedCheckoutRefs);
    const allowedOrderIds = new Set<string>(orderIds);
    const expectedUids = expectedUidKeysForSubject(subject);
    const effectiveUids = new Set<string>(expectedUids);
    const ownKeys = [...personKeysOf(subject), ...legacyPhonePersonKeys(subject.phone)].filter((k) => !k.startsWith("iid:"));
    const customerRefs = subject.user_id ? orderRefs(deps, workspaceId, "customer", subject.user_id.trim()) : [];
    const purchaseEventIds = orderIds.map((id) => `purchase_${id}`);

    // Phase A: ONLY authenticated server events (`trust >= 2`) can establish order-to-checkout bindings or promote keys by order ID.
    // When `until` is set, subject/customerRef discovery is bounded by `occurred_at <= until` so Pass-1 retries never sweep newer orders.
    const serverConds: SQL[] = [];
    if (ownKeys.length > 0) {
      serverConds.push(until ? and(arrayOverlaps(events.personKeys, ownKeys), lte(events.occurredAt, until))! : arrayOverlaps(events.personKeys, ownKeys));
    }
    if (customerRefs.length > 0) {
      const custClause = sql`${events.customerRef} = ANY(${sql.param(customerRefs)}::text[])`;
      serverConds.push(until ? and(custClause, lte(events.occurredAt, until))! : custClause);
    }
    if (orderIds.length > 0) {
      const orderIdsArr = sql`${sql.param([...orderIds])}::text[]`;
      serverConds.push(
        sql`(octet_length(${events.payload} -> 'properties' ->> 'order_id') <= 1024 AND ${events.payload} -> 'properties' ->> 'order_id' = ANY(${orderIdsArr}))`,
        sql`${events.eventId} = ANY(${sql.param(purchaseEventIds)}::text[])`,
        sql`(${events.eventId} LIKE 'refund!_%' ESCAPE '!' AND ${pgRefundOrderMatch(sql`${events.eventId}`, sql`${events.payload} -> 'properties' ->> 'order_id'`, sql`${events.payload} -> 'properties' ->> 'refund_id'`, orderIdsArr)})`,
      );
    }

    if (serverConds.length > 0) {
      const serverRows = await deps.db
        .select({
          eventId: events.eventId,
          personKeys: events.personKeys,
          orderId: sql<unknown>`${events.payload} -> 'properties' -> 'order_id'`,
          refundId: sql<unknown>`${events.payload} -> 'properties' -> 'refund_id'`,
          checkoutId: sql<string | null>`${events.payload} -> 'properties' ->> 'checkout_id'`,
          checkoutRef: events.checkoutRef,
        })
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), sql`${events.trust} >= 2`, or(...serverConds)));
      for (const row of serverRows) {
        if (hasConflictingUid(row.personKeys, expectedUids)) continue;
        const oid = extractRowOrderId(row.eventId, row.orderId, row.refundId);
        if (oid) allowedOrderIds.add(oid);
        for (const pk of row.personKeys) {
          if (!pk.startsWith("iid:")) discoveredKeys.add(pk);
          if (pk.startsWith("uid:")) {
            for (const f of normalizeUidForms(pk)) effectiveUids.add(f);
          }
        }
        if (typeof row.checkoutId === "string" && row.checkoutId.trim()) {
          verifiedCheckouts.add(row.checkoutId.trim());
        }
        if (row.checkoutRef) unenrichedCheckoutRefs.add(row.checkoutRef);
      }
    }

    // Phase B: Resolve keyed HMAC `checkout_ref` values (proven by signed server orders) to matching checkout_ids.
    for (const cid of await resolveCheckoutRefsToIds(deps, workspaceId, unenrichedCheckoutRefs, verifiedCheckouts)) {
      verifiedCheckouts.add(cid);
    }

    // Phase C: Only browser/pixel events strictly bound to a verified server checkout_id (without a conflicting user_id
    // OR contradictory order_id, and bounded by `until` when set) may contribute checkout-step contact details to this buyer's scope.
    if (verifiedCheckouts.size > 0) {
      const checkoutRows = await deps.db
        .select({
          eventId: events.eventId,
          personKeys: events.personKeys,
          orderId: sql<unknown>`${events.payload} -> 'properties' -> 'order_id'`,
          refundId: sql<unknown>`${events.payload} -> 'properties' -> 'refund_id'`,
        })
        .from(events)
        .where(and(
          eq(events.workspaceId, workspaceId),
          until ? lte(events.occurredAt, until) : undefined,
          sql`(octet_length(${events.payload} -> 'properties' ->> 'checkout_id') <= 1024 AND ${events.payload} -> 'properties' ->> 'checkout_id' = ANY(${sql.param([...verifiedCheckouts])}::text[]))`,
        ));
      for (const row of checkoutRows) {
        if (hasConflictingUid(row.personKeys, effectiveUids)) continue;
        if (hasConflictingOrderId(row.eventId, row.orderId, allowedOrderIds, row.refundId)) continue;
        for (const pk of row.personKeys) {
          if (!pk.startsWith("iid:")) discoveredKeys.add(pk);
        }
      }
    }

    // Phase D: Post-retention recovery from server-projected `cdp_events.erasure_hashes`.
    for (const pk of await discoverPostRetentionKeysFromCdp(deps.db, workspaceId, [...allowedOrderIds], ownKeys, effectiveUids)) {
      discoveredKeys.add(pk);
    }

    return {
      personKeys: [...discoveredKeys],
      orderIds: [...allowedOrderIds],
      checkoutIds: [...verifiedCheckouts],
      checkoutRefs: [...unenrichedCheckoutRefs],
    };
  });
}

export type EraseOrdersDiscovered = {
  personKeys: string[];
  browsers: string[];
  orderIds: string[];
  checkoutIds: string[];
  checkoutRefs: string[];
};

export type EraseOrdersOptions = {
  subject?: PersonSubject;
  checkoutIds?: readonly string[];
  checkoutRefs?: readonly string[];
  until?: Date;
  onDiscovered?: (discovered: EraseOrdersDiscovered) => void;
};

/**
 * Removes the events of named orders (and any verified checkout-bound events), for buyers no person key can find: below
 * analytics consent an order is stored without traits, a user id or an order id, and only its event id (`purchase_<order>`,
 * `refund_<order>_<refund>`) names the order. Acquires correlation (`order:*`, `checkout:*`, `checkout_ref:*`), person-key,
 * and profile advisory locks strictly before modifying `events`, derives verified buyer keys from the FINAL locked rows
 * inside the deleting transaction, and persists them into the sealed erasure scope BEFORE deleting events so concurrent
 * arrivals and mid-redaction crashes cannot drop them.
 */
export async function eraseOrders(
  deps: Deps,
  workspaceId: string,
  orderIds: readonly string[],
  record?: RecordErasureScope,
  checkoutIdsOrOpts: readonly string[] | EraseOrdersOptions = [],
): Promise<number> {
  const opts: EraseOrdersOptions = Array.isArray(checkoutIdsOrOpts)
    ? { checkoutIds: checkoutIdsOrOpts }
    : (checkoutIdsOrOpts as EraseOrdersOptions);
  const initialCheckoutIds = opts.checkoutIds ?? [];
  const initialCheckoutRefs = opts.checkoutRefs ?? [];
  const subject = opts.subject;
  if (orderIds.length === 0 && initialCheckoutIds.length === 0 && initialCheckoutRefs.length === 0) return 0;
  return runWithWorkspaceScope(workspaceId, async () => {
    const expectedUids = expectedUidKeysForSubject(subject);
    const ownNonBrowserKeys = subject
      ? [...personKeysOf(subject), ...legacyPhonePersonKeys(subject.phone)].filter((k) => !k.startsWith("iid:"))
      : [];
    const ownNonBrowserKeySet = new Set<string>([...ownNonBrowserKeys, ...expectedUids]);
    const purchaseEventIds = orderIds.map((id) => `purchase_${id}`);

    const orderClauses = (): SQL[] => {
      if (orderIds.length === 0) return [];
      const named = sql`${sql.param([...orderIds])}::text[]`;
      return [
        sql`(octet_length(${events.payload} -> 'properties' ->> 'order_id') <= 1024 AND ${events.payload} -> 'properties' ->> 'order_id' = ANY(${named}))`,
        sql`${events.eventId} = ANY(${sql.param(purchaseEventIds)}::text[])`,
        sql`(${events.eventId} LIKE 'refund!_%' ESCAPE '!' AND ${pgRefundOrderMatch(sql`${events.eventId}`, sql`${events.payload} -> 'properties' ->> 'order_id'`, sql`${events.payload} -> 'properties' ->> 'refund_id'`, named)})`,
      ];
    };

    const discoverVerifiedIn = async (
      txDeps: Deps,
      extraCheckouts: Iterable<string>,
      extraCheckoutRefs: Iterable<string>,
      seedKeys: ReadonlySet<string>,
      seedProfiles: ReadonlySet<string>,
      hasCdpTables: boolean,
    ) => {
      const verifiedCheckouts = new Set<string>(extraCheckouts);
      const verifiedCheckoutRefs = new Set<string>(extraCheckoutRefs);
      const allowedOrderIds = new Set<string>(orderIds);
      const effectiveUids = new Set<string>(expectedUids);
      const serverOrdersWithCheckoutProof = new Set<string>();
      const verifiedBuyerKeys = new Set<string>();
      const verifiedBrowsers = new Set<string>();
      const lockKeysSet = new Set<string>(seedKeys);
      const matchedById = new Map<string, { id: string; eventId: string; trust: number; source: string | null; personKeys: string[]; orderId: unknown; refundId: unknown; checkoutId: unknown }>();

      // 1. Authoritative server rows (`trust >= 2`) for the named orders.
      const oClauses = orderClauses();
      if (oClauses.length > 0) {
        const serverRows = await txDeps.db.select({
          id: events.id,
          eventId: events.eventId,
          trust: events.trust,
          source: sql<string | null>`${events.payload} ->> 'source'`,
          personKeys: events.personKeys,
          checkoutRef: events.checkoutRef,
          orderId: sql<unknown>`${events.payload} -> 'properties' -> 'order_id'`,
          refundId: sql<unknown>`${events.payload} -> 'properties' -> 'refund_id'`,
          checkoutId: sql<unknown>`${events.payload} -> 'properties' -> 'checkout_id'`,
        }).from(events).where(and(eq(events.workspaceId, workspaceId), sql`${events.trust} >= 2`, or(...oClauses)));

        for (const row of serverRows) {
          if (hasConflictingUid(row.personKeys, expectedUids)) continue;
          matchedById.set(row.id, row);
          const cid = typeof row.checkoutId === "string" && row.checkoutId.trim() ? row.checkoutId.trim() : undefined;
          const oid = extractRowOrderId(row.eventId, row.orderId, row.refundId);
          if (oid) allowedOrderIds.add(oid);
          if (cid) {
            verifiedCheckouts.add(cid);
            if (oid) serverOrdersWithCheckoutProof.add(oid);
          }
          if (row.checkoutRef) {
            verifiedCheckoutRefs.add(row.checkoutRef);
            if (oid) serverOrdersWithCheckoutProof.add(oid);
          }
          for (const pk of row.personKeys) {
            lockKeysSet.add(pk);
            if (pk.startsWith("iid:")) verifiedBrowsers.add(pk);
            else {
              verifiedBuyerKeys.add(pk);
              if (pk.startsWith("uid:")) {
                for (const f of normalizeUidForms(pk)) effectiveUids.add(f);
              }
            }
          }
        }
      }

      // 2. Resolve server-proven keyed HMAC `checkout_ref` values into verified checkout_ids.
      for (const cid of await resolveCheckoutRefsToIds(txDeps, workspaceId, verifiedCheckoutRefs, verifiedCheckouts)) {
        verifiedCheckouts.add(cid);
      }

      // 3. Browser/pixel rows (`trust < 2`):
      //    - Rows bound to a server-proven `checkout_id` (carrying no conflicting `uid:` AND no contradictory `order_id`)
      //      are verified: deleted AND their non-browser keys are promoted into verifiedBuyerKeys.
      //    - Rows carrying a contradictory `order_id` (not in `allowedOrderIds`) are ALWAYS quarantined even when they
      //      carry a verified checkout token.
      //    - Rows matching `order_id` WITHOUT a server-proven checkout are quarantined when the order already has a server
      //      checkout proof or carries a conflicting `uid:` or unverified non-browser key, and NEVER promote non-browser keys.
      const browserClauses: SQL[] = [...oClauses];
      if (verifiedCheckouts.size > 0) {
        browserClauses.push(
          sql`(octet_length(${events.payload} -> 'properties' ->> 'checkout_id') <= 1024 AND ${events.payload} -> 'properties' ->> 'checkout_id' = ANY(${sql.param([...verifiedCheckouts])}::text[]))`,
        );
      }
      if (browserClauses.length > 0) {
        const browserRows = await txDeps.db.select({
          id: events.id,
          eventId: events.eventId,
          trust: events.trust,
          source: sql<string | null>`${events.payload} ->> 'source'`,
          personKeys: events.personKeys,
          orderId: sql<unknown>`${events.payload} -> 'properties' -> 'order_id'`,
          refundId: sql<unknown>`${events.payload} -> 'properties' -> 'refund_id'`,
          checkoutId: sql<unknown>`${events.payload} -> 'properties' -> 'checkout_id'`,
        }).from(events).where(and(
          eq(events.workspaceId, workspaceId),
          sql`${events.trust} < 2`,
          opts.until ? lte(events.occurredAt, opts.until) : undefined,
          or(...browserClauses),
        ));

        for (const row of browserRows) {
          if (hasConflictingUid(row.personKeys, effectiveUids)) continue;
          if (hasConflictingOrderId(row.eventId, row.orderId, allowedOrderIds, row.refundId)) continue;
          const cid = typeof row.checkoutId === "string" && row.checkoutId.trim() ? row.checkoutId.trim() : undefined;
          const checkoutProven = cid !== undefined && verifiedCheckouts.has(cid);
          const oid = extractRowOrderId(row.eventId, row.orderId, row.refundId);
          // Quarantine conflicting browser events whose checkout_id contradicts the server order's proven checkout.
          if (!checkoutProven && oid && serverOrdersWithCheckoutProof.has(oid)) continue;
          // Also quarantine an untrusted order_id-only browser event carrying another checkout_id when any verified checkout exists for this redaction.
          if (!checkoutProven && cid && verifiedCheckouts.size > 0) continue;
          // Quarantine an untrusted order_id-only browser event carrying any unverified non-browser key (e.g. another buyer's email/phone).
          if (
            !checkoutProven &&
            subject !== undefined &&
            row.personKeys.some((pk) => !pk.startsWith("iid:") && !verifiedBuyerKeys.has(pk) && !ownNonBrowserKeySet.has(pk))
          ) {
            continue;
          }

          matchedById.set(row.id, row);
          for (const pk of row.personKeys) {
            lockKeysSet.add(pk);
            if (checkoutProven) {
              if (pk.startsWith("iid:")) verifiedBrowsers.add(pk);
              else verifiedBuyerKeys.add(pk);
            } else if (pk.startsWith("iid:")) {
              // Uncontested anonymous (or buyer-verified) pixel checkout with no contradicting server checkout proof:
              // safe to sweep this browser's anonymous page views (never promotes untrusted non-browser keys).
              verifiedBrowsers.add(pk);
            }
          }
        }
      }

      // 4. Post-retention CDP erasure_hashes recovery inside the locked discovery pass.
      for (const pk of await discoverPostRetentionKeysFromCdp(txDeps.db, workspaceId, [...allowedOrderIds], ownNonBrowserKeys, effectiveUids)) {
        verifiedBuyerKeys.add(pk);
        lockKeysSet.add(pk);
      }

      const matched = [...matchedById.values()];
      const deleteIds = matched.map((r) => r.id).sort();
      const allEventIds = [...new Set([...matched.map((r) => r.eventId), ...purchaseEventIds])];
      const foundProfiles = new Set<string>(seedProfiles);
      if (hasCdpTables) {
        const texts = (list: readonly string[]) => sql`${sql.param([...list])}::text[]`;
        const cdpRefundMatch = pgRefundOrderMatch(sql`event_id`, sql`properties ->> 'order_id'`, sql`properties ->> 'refund_id'`, texts(orderIds));
        const graphEvents = sql`workspace_id = ${workspaceId}::uuid
          AND (event_id = ANY(${texts(allEventIds)}) OR (event_id LIKE 'refund!_%' ESCAPE '!' AND ${cdpRefundMatch}))`;
        const graphOrders = sql`workspace_id = ${workspaceId}::uuid AND order_id = ANY(${texts(orderIds)})`;
        const lookup = cdpIdentityLookupPairs(subject ?? {}, [...lockKeysSet]);
        for (const pid of lookup.directProfileIds) foundProfiles.add(canonicalUuid(pid));
        const byIdentities = lookup.idTypes.length > 0
          ? sql`UNION SELECT i.profile_id FROM cdp_identities i
                JOIN unnest(${texts(lookup.idTypes)}, ${texts(lookup.idValues)}) AS q(id_type, id_value_norm)
                  ON i.id_type = q.id_type AND i.id_value_norm = q.id_value_norm
                WHERE i.workspace_id = ${workspaceId}::uuid`
          : sql``;
        const profRes = await txDeps.db.execute<{ profile_id: string }>(sql`
          SELECT profile_id FROM cdp_events WHERE ${graphEvents}
          UNION SELECT profile_id FROM commerce_orders WHERE ${graphOrders}
          ${byIdentities}
        `);
        for (const r of profRes.rows) foundProfiles.add(canonicalUuid(String(r.profile_id)));
      }
      return {
        matched,
        deleteIds,
        allEventIds,
        foundKeys: lockKeysSet,
        foundProfiles,
        allowedOrderIds,
        verifiedCheckouts,
        verifiedCheckoutRefs,
        verifiedBuyerKeys,
        verifiedBrowsers,
      };
    };

    // Server-authenticated `purchase_<oid>` / `refund_<oid>_*` rows whose order ID is already in `orderIds` are erased
    // via the trust-gated `orderIds` predicate (`trust >= 2 AND event_name IN ('purchase', 'refund')`), so never emit
    // them as bare `eventIds` unless a verified `trust < 2` browser row was also matched for that `eventId` — preventing
    // any colliding trust-1 pixel `purchase_observed` row belonging to another buyer from being deleted.
    const sinkEventIdsOf = (
      rows: readonly { eventId: string; trust: number; orderId?: unknown; refundId?: unknown }[],
      coveredOrders: ReadonlySet<string>,
    ): string[] => {
      const browserMatchedIds = new Set(rows.filter((r) => r.trust < 2).map((r) => r.eventId));
      const out = new Set<string>();
      for (const r of rows) {
        if (r.trust < 2 || browserMatchedIds.has(r.eventId)) {
          out.add(r.eventId);
          continue;
        }
        const serverOid = r.eventId.startsWith("purchase_") || r.eventId.startsWith("refund_")
          ? extractRowOrderId(r.eventId, r.orderId, r.refundId)
          : undefined;
        if (!serverOid || !coveredOrders.has(serverOid)) out.add(r.eventId);
      }
      return [...out];
    };

    const { present: hasCdpPre } = await cdpErasureSchema(deps.db);
    const preDiscovered = await discoverVerifiedIn(deps, initialCheckoutIds, initialCheckoutRefs, new Set(), new Set(), hasCdpPre);
    const preOrderIds = [...preDiscovered.allowedOrderIds];
    const preSinkEventIds = sinkEventIdsOf(preDiscovered.matched, preDiscovered.allowedOrderIds);
    for (const sink of deps.erasureSinks ?? []) {
      await sink.erase({
        workspaceId,
        personKeys: [...preDiscovered.verifiedBuyerKeys],
        eventIds: preSinkEventIds,
        orderIds: preOrderIds,
        ...(opts.until ? { receivedBefore: opts.until } : {}),
        keepOtherPeople: true,
      });
    }

    const seedProfiles = new Set<string>();
    const seedKeys = new Set<string>();
    const seedCheckouts = new Set<string>([...initialCheckoutIds, ...preDiscovered.verifiedCheckouts]);
    const seedCheckoutRefs = new Set<string>([...initialCheckoutRefs, ...preDiscovered.verifiedCheckoutRefs]);

    const runOrderTx = () =>
      inTransaction(deps, async (tx) => {
        await acquireErasureLocks(tx.db, [baselineLock(workspaceId)], { shared: true });
        const { present: hasCdpTables } = await cdpErasureSchema(tx.db);
        const beforeLock = await discoverVerifiedIn(tx, seedCheckouts, seedCheckoutRefs, seedKeys, seedProfiles, hasCdpTables);
        // Strict global lock hierarchy: Level 2 (order + checkout + keyed checkout_ref correlation locks)
        // -> Level 3 (sorted key:* + profile:* locks) -> Level 5 (DML). Locking `checkout_ref:*` serializes
        // concurrent browser/contact arrivals against keyed-checkout discovery before browser-row selection.
        const corrKeys = [
          ...orderIds.map((id) => `order:${id}`),
          ...[...beforeLock.verifiedCheckouts].map((cid) => `checkout:${cid}`),
          ...[...beforeLock.verifiedCheckoutRefs].map((ref) => `checkout_ref:${ref}`),
        ];
        await acquireCorrelationLocks(tx.db, workspaceId, corrKeys);
        const keyLocks = erasureGuardsForKeys(workspaceId, [...beforeLock.foundKeys]).lockKeys;
        const profileLocks = [...beforeLock.foundProfiles].map((pid) => profileLockKey(workspaceId, pid));
        await acquireErasureLocks(tx.db, [...keyLocks, ...profileLocks]);

        // Revalidate after waiting on locks: if a concurrent event arrived with new keys/checkouts/checkout_refs/profiles/rows, roll back and retry cleanly.
        const afterLock = await discoverVerifiedIn(tx, beforeLock.verifiedCheckouts, beforeLock.verifiedCheckoutRefs, seedKeys, seedProfiles, hasCdpTables);
        const newProfiles = [...afterLock.foundProfiles].filter((p) => !beforeLock.foundProfiles.has(p));
        const newKeys = [...afterLock.foundKeys].filter((k) => !beforeLock.foundKeys.has(k));
        const newCheckouts = [...afterLock.verifiedCheckouts].filter((c) => !beforeLock.verifiedCheckouts.has(c));
        const newCheckoutRefs = [...afterLock.verifiedCheckoutRefs].filter((r) => !beforeLock.verifiedCheckoutRefs.has(r));
        const beforeIdSet = new Set(beforeLock.deleteIds);
        const hasNewRows = afterLock.deleteIds.some((id) => !beforeIdSet.has(id));
        if (newProfiles.length > 0 || newKeys.length > 0 || newCheckouts.length > 0 || newCheckoutRefs.length > 0 || hasNewRows) {
          throw new ErasureLineageChangedError(
            [...afterLock.foundProfiles],
            [...afterLock.foundKeys],
            [...afterLock.verifiedCheckouts],
            [...afterLock.verifiedCheckoutRefs],
          );
        }

        const eventIds = afterLock.matched.map((r) => r.eventId);
        const sinkEventIds = sinkEventIdsOf(afterLock.matched, afterLock.allowedOrderIds);
        const matchedTargets = afterLock.matched.map((r) => warehouseTargetForRow(workspaceId, r));
        const discoveredPayload: EraseOrdersDiscovered = {
          personKeys: [...afterLock.verifiedBuyerKeys],
          browsers: [...afterLock.verifiedBrowsers],
          orderIds: [...afterLock.allowedOrderIds],
          checkoutIds: [...afterLock.verifiedCheckouts],
          checkoutRefs: [...afterLock.verifiedCheckoutRefs],
        };
        // Persist EVERY verified buyer key, browser, order ID, checkout ID, keyed checkout_ref, sink event ID, and
        // provenance-bound warehouse target atomically BEFORE deleting rows so neither concurrent arrivals nor a
        // crash/order-only redaction can ever lose warehouse deletion evidence.
        if (
          sinkEventIds.length > 0 ||
          matchedTargets.length > 0 ||
          discoveredPayload.personKeys.length > 0 ||
          discoveredPayload.browsers.length > 0 ||
          discoveredPayload.orderIds.length > 0 ||
          discoveredPayload.checkoutIds.length > 0 ||
          discoveredPayload.checkoutRefs.length > 0
        ) {
          await record?.(tx, {
            personKeys: [...discoveredPayload.personKeys, ...discoveredPayload.browsers],
            eventIds: sinkEventIds,
            eventTargets: matchedTargets,
            orderIds: discoveredPayload.orderIds,
            checkoutIds: discoveredPayload.checkoutIds,
            checkoutRefs: discoveredPayload.checkoutRefs,
          });
        }
        if (afterLock.deleteIds.length > 0) {
          const idMatch = and(eq(events.workspaceId, workspaceId), sql`${events.id} = ANY(${sql.param(afterLock.deleteIds)}::uuid[])`);
          await tx.db.select({ id: events.id }).from(events).where(idMatch).orderBy(events.id).for("update");
          await deleteLogRows(tx, workspaceId, eventIds, idMatch!);
          await tx.db.delete(events).where(idMatch);
        }
        await eraseGraphRows(tx, workspaceId, { eventIds: afterLock.allEventIds, orderIds }, { prelocked: true });
        // The facts and links of the orders go, and the orders and their checkouts are refused for good, so a copy that arrives later is not stored. Last, after the events, as in the erasure of a person.
        await forgetRefused(tx, workspaceId, {
          refuse: anchorsOfEvents([...orderIds.map((orderId) => ({ eventId: "", orderId })), ...afterLock.matched]),
        });
        return { deleted: afterLock.deleteIds.length, eventIds: sinkEventIds, discovered: discoveredPayload };
      });

    let result: { deleted: number; eventIds: string[]; discovered: EraseOrdersDiscovered } = {
      deleted: 0,
      eventIds: [],
      discovered: { personKeys: [], browsers: [], orderIds: [], checkoutIds: [], checkoutRefs: [] },
    };
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        result = await retryDeadlock(deps, runOrderTx);
        break;
      } catch (err) {
        if (err instanceof ErasureLineageChangedError && attempt < 4) {
          for (const p of err.profiles) seedProfiles.add(p);
          for (const k of err.keys) seedKeys.add(k);
          for (const c of err.checkouts) seedCheckouts.add(c);
          for (const r of err.checkoutRefs) seedCheckoutRefs.add(r);
          continue;
        }
        throw err;
      }
    }
    // If concurrent events arrived after pre-sink notification, notify sinks with the newly discovered keys and event IDs too.
    const preEventSet = new Set(preSinkEventIds);
    const preKeySet = new Set(preDiscovered.verifiedBuyerKeys);
    const lateEventIds = result.eventIds.filter((id) => !preEventSet.has(id));
    const extraSinkKeys = result.discovered.personKeys.filter((k) => !preKeySet.has(k));
    if ((extraSinkKeys.length > 0 || lateEventIds.length > 0) && (deps.erasureSinks?.length ?? 0) > 0) {
      for (const sink of deps.erasureSinks ?? []) {
        await sink.erase({
          workspaceId,
          personKeys: extraSinkKeys,
          eventIds: lateEventIds,
          orderIds: result.discovered.orderIds,
          ...(opts.until ? { receivedBefore: opts.until } : {}),
          keepOtherPeople: true,
        });
      }
    }
    opts.onDiscovered?.(result.discovered);
    invalidateProfileDecisionCache(workspaceId);
    return result.deleted;
  });
}

/**
 * The order numbers a Shopify app store holds for this customer: found by the ID on the order, or by the keyed hash an order
 * stored without it keeps. A redaction request need not list them. Only the store's own server orders count.
 */
export async function linkedOrderIds(deps: Deps, workspaceId: string, userId: string, until?: Date): Promise<string[]> {
  return runWithWorkspaceScope(workspaceId, async () => {
    const refs = orderRefs(deps, workspaceId, "customer", userId.trim());
    const rows = await deps.db.select({ eventId: events.eventId }).from(events)
      .innerJoin(sources, eq(sources.id, events.sourceId))
      .where(and(
        eq(events.workspaceId, workspaceId),
        eq(sources.name, SHOPIFY_SHELL_SOURCE_NAME),
        until ? lte(events.occurredAt, until) : undefined,
        sql`(${events.customerRef} = ANY(${sql.param(refs)}::text[]) OR ${arrayOverlaps(events.personKeys, personKeysOf({ user_id: userId }))})`,
      ));
    return rows.flatMap((r) => (r.eventId.startsWith("purchase_") ? [r.eventId.slice("purchase_".length)] : []));
  });
}

/**
 * Removes the anonymous visits of the browsers a buyer used. A visit before checkout carries only the browser's instance id,
 * which no email, phone or customer id finds. Only authenticated server events (`trust >= 2`), verified buyer non-browser
 * keys, and server-proven `checkoutIds` (without conflicting user IDs) may contribute browser IDs so an untrusted browser
 * event naming another buyer's order cannot wipe an unrelated browser.
 */
export async function eraseAnonymousVisits(
  deps: Deps,
  workspaceId: string,
  subject: PersonSubject,
  orderIds: readonly string[],
  record?: RecordErasureScope,
  extraKeys: readonly string[] = [],
  checkoutIds: readonly string[] = [],
  until?: Date,
): Promise<number> {
  return runWithWorkspaceScope(workspaceId, async () => {
    const expectedUids = expectedUidKeysForSubject(subject);
    const nonBrowserKeys = [...new Set([...personKeysOf(subject), ...legacyPhonePersonKeys(subject.phone), ...extraKeys])].filter((k) => !k.startsWith("iid:"));
    const verifiedNonBrowserSet = new Set<string>([...nonBrowserKeys, ...expectedUids]);
    const seedBrowsers = [...new Set([...personKeysOf(subject), ...extraKeys])].filter((k) => k.startsWith("iid:"));
    const verifiedCheckoutSet = new Set<string>(checkoutIds);
    const allowedOrderIds = new Set<string>(orderIds);
    const named = orderIds.map((id) => `purchase_${id}`);
    const browsers = new Set<string>(seedBrowsers);
    const serverOrdersWithCheckoutProof = new Set<string>();

    // 1. Collect browsers from verified non-browser keys, verified checkout IDs, and authenticated server orders (`trust >= 2`).
    const verifiedLinked: SQL[] = [];
    if (nonBrowserKeys.length > 0) verifiedLinked.push(arrayOverlaps(events.personKeys, nonBrowserKeys));
    if (orderIds.length > 0) {
      verifiedLinked.push(and(
        sql`${events.trust} >= 2`,
        or(
          sql`${events.eventId} = ANY(${sql.param(named)}::text[])`,
          sql`(octet_length(${events.payload} -> 'properties' ->> 'order_id') <= 1024 AND (${events.payload} -> 'properties' ->> 'order_id') = ANY(${sql.param([...orderIds])}::text[]))`,
        ),
      )!);
    }
    if (checkoutIds.length > 0) {
      verifiedLinked.push(sql`(octet_length(${events.payload} -> 'properties' ->> 'checkout_id') <= 1024 AND ${events.payload} -> 'properties' ->> 'checkout_id' = ANY(${sql.param([...checkoutIds])}::text[]))`);
    }
    if (verifiedLinked.length > 0) {
      const rows = await deps.db.select({
        eventId: events.eventId,
        trust: events.trust,
        personKeys: events.personKeys,
        checkoutRef: events.checkoutRef,
        orderId: sql<unknown>`${events.payload} -> 'properties' -> 'order_id'`,
        refundId: sql<unknown>`${events.payload} -> 'properties' -> 'refund_id'`,
        checkoutId: sql<unknown>`${events.payload} -> 'properties' -> 'checkout_id'`,
      }).from(events).where(and(
        eq(events.workspaceId, workspaceId),
        until ? lte(events.occurredAt, until) : undefined,
        or(...verifiedLinked),
      ));
      // Process authenticated server rows (`trust >= 2`) before untrusted browser rows so `allowedOrderIds`,
      // `verifiedCheckoutSet`, and `verifiedNonBrowserSet` are populated before checking browser rows.
      for (const r of rows) {
        if (r.trust < 2 || hasConflictingUid(r.personKeys, expectedUids)) continue;
        const cid = typeof r.checkoutId === "string" && r.checkoutId.trim() ? r.checkoutId.trim() : undefined;
        const oid = extractRowOrderId(r.eventId, r.orderId, r.refundId);
        if (oid) allowedOrderIds.add(oid);
        if (cid) {
          verifiedCheckoutSet.add(cid);
          if (oid) serverOrdersWithCheckoutProof.add(oid);
        }
        if (r.checkoutRef && oid) serverOrdersWithCheckoutProof.add(oid);
        for (const k of r.personKeys) {
          if (k.startsWith("iid:")) browsers.add(k);
          else verifiedNonBrowserSet.add(k);
        }
      }
      for (const r of rows) {
        if (r.trust >= 2 || hasConflictingUid(r.personKeys, expectedUids)) continue;
        const directlySelfIdentified =
          r.personKeys.some((k) => !k.startsWith("iid:") && verifiedNonBrowserSet.has(k)) &&
          !r.personKeys.some((k) => !k.startsWith("iid:") && !verifiedNonBrowserSet.has(k));
        if (hasConflictingOrderId(r.eventId, r.orderId, allowedOrderIds, r.refundId) && !(allowedOrderIds.size === 0 && directlySelfIdentified)) {
          continue;
        }
        for (const k of r.personKeys) {
          if (k.startsWith("iid:")) browsers.add(k);
        }
      }
    }

    // 2. For pixel-only / uncontested browser checkouts (`trust < 2`) matching `orderIds` with NO contradicting server
    //    checkout proof and NO unverified non-browser buyer identifiers (e.g. an anonymous `iid:`-only `checkout_completed`),
    //    include the browser so its anonymous page views are also erased without allowing untrusted cross-buyer sweeps.
    if (orderIds.length > 0) {
      const browserOrderRows = await deps.db.select({
        eventId: events.eventId,
        personKeys: events.personKeys,
        orderId: sql<unknown>`${events.payload} -> 'properties' -> 'order_id'`,
        refundId: sql<unknown>`${events.payload} -> 'properties' -> 'refund_id'`,
        checkoutId: sql<unknown>`${events.payload} -> 'properties' -> 'checkout_id'`,
      }).from(events).where(and(
        eq(events.workspaceId, workspaceId),
        sql`${events.trust} < 2`,
        until ? lte(events.occurredAt, until) : undefined,
        or(
          sql`${events.eventId} = ANY(${sql.param(named)}::text[])`,
          sql`(octet_length(${events.payload} -> 'properties' ->> 'order_id') <= 1024 AND (${events.payload} -> 'properties' ->> 'order_id') = ANY(${sql.param([...orderIds])}::text[]))`,
        ),
      ));
      for (const r of browserOrderRows) {
        if (hasConflictingUid(r.personKeys, expectedUids)) continue;
        if (hasConflictingOrderId(r.eventId, r.orderId, allowedOrderIds, r.refundId)) continue;
        const cid = typeof r.checkoutId === "string" && r.checkoutId.trim() ? r.checkoutId.trim() : undefined;
        const checkoutProven = cid !== undefined && verifiedCheckoutSet.has(cid);
        const oid = extractRowOrderId(r.eventId, r.orderId, r.refundId);
        if (!checkoutProven && oid && serverOrdersWithCheckoutProof.has(oid)) continue;
        if (!checkoutProven && cid && verifiedCheckoutSet.size > 0) continue;
        if (!checkoutProven && r.personKeys.some((pk) => !pk.startsWith("iid:") && !verifiedNonBrowserSet.has(pk))) continue;
        for (const k of r.personKeys) {
          if (k.startsWith("iid:")) browsers.add(k);
        }
      }
    }

    return eraseBrowserVisits(deps, workspaceId, [...browsers], record, until);
  });
}

/**
 * Second-pass sweep recovery for late-arriving checkout/contact events bound to sealed `checkoutIds` or keyed
 * `checkoutRefs` (occurred before `until`). Acquires correlation (`checkout:*`, `checkout_ref:*`), person-key,
 * and CDP profile advisory locks with lock-wait revalidation strictly before deleting rows, persists newly
 * discovered keys, browsers, checkout IDs, and event IDs atomically into `scope_sealed` BEFORE deletion so
 * mid-sweep crashes never lose erasure evidence, and returns the discovered set for follow-up erasure.
 */
export async function sweepLateCheckoutEvents(
  deps: Deps,
  workspaceId: string,
  subject: PersonSubject,
  orderIds: readonly string[],
  checkoutIds: readonly string[],
  checkoutRefs: readonly string[],
  until: Date,
  record?: RecordErasureScope,
): Promise<{ eventIds: string[]; targets: WarehouseEventTarget[]; personKeys: string[]; browsers: string[]; checkoutIds: string[] }> {
  if (checkoutIds.length === 0 && checkoutRefs.length === 0) {
    return { eventIds: [], targets: [], personKeys: [], browsers: [], checkoutIds: [] };
  }
  return runWithWorkspaceScope(workspaceId, async () => {
    const expectedUids = expectedUidKeysForSubject(subject);
    const allowedOrderIds = new Set<string>(orderIds);
    const refSet = new Set<string>(checkoutRefs);
    const seedCheckouts = new Set<string>(checkoutIds);
    const seedKeys = new Set<string>();
    const seedProfiles = new Set<string>();

    const discoverIn = async (txDeps: Deps, hasCdpTables: boolean) => {
      const verifiedCheckouts = new Set<string>(seedCheckouts);
      for (const cid of await resolveCheckoutRefsToIds(txDeps, workspaceId, refSet, verifiedCheckouts)) {
        verifiedCheckouts.add(cid);
      }
      const matched: { id: string; eventId: string; trust: number; source: string | null; personKeys: string[]; orderId: unknown; checkoutId: unknown }[] = [];
      const deleteIds: string[] = [];
      const eventIds: string[] = [];
      const targets: WarehouseEventTarget[] = [];
      const discoveredKeys = new Set<string>();
      const discoveredBrowsers = new Set<string>();
      const lockKeys = new Set<string>(seedKeys);
      if (verifiedCheckouts.size > 0) {
        const rows = await txDeps.db.select({
          id: events.id,
          eventId: events.eventId,
          trust: events.trust,
          source: sql<string | null>`${events.payload} ->> 'source'`,
          personKeys: events.personKeys,
          orderId: sql<unknown>`${events.payload} -> 'properties' -> 'order_id'`,
          refundId: sql<unknown>`${events.payload} -> 'properties' -> 'refund_id'`,
          checkoutId: sql<unknown>`${events.payload} -> 'properties' -> 'checkout_id'`,
        }).from(events).where(and(
          eq(events.workspaceId, workspaceId),
          sql`${events.trust} < 2`,
          lte(events.occurredAt, until),
          sql`(octet_length(${events.payload} -> 'properties' ->> 'checkout_id') <= 1024 AND ${events.payload} -> 'properties' ->> 'checkout_id' = ANY(${sql.param([...verifiedCheckouts])}::text[]))`,
        ));
        for (const row of rows) {
          if (hasConflictingUid(row.personKeys, expectedUids)) continue;
          if (hasConflictingOrderId(row.eventId, row.orderId, allowedOrderIds, row.refundId)) continue;
          matched.push(row);
          deleteIds.push(row.id);
          eventIds.push(row.eventId);
          targets.push(warehouseTargetForRow(workspaceId, row));
          for (const pk of row.personKeys) {
            lockKeys.add(pk);
            if (pk.startsWith("iid:")) discoveredBrowsers.add(pk);
            else discoveredKeys.add(pk);
          }
        }
      }
      deleteIds.sort();
      const foundProfiles = new Set<string>(seedProfiles);
      if (hasCdpTables && (eventIds.length > 0 || lockKeys.size > 0)) {
        const texts = (list: readonly string[]) => sql`${sql.param([...list])}::text[]`;
        const browserValues = [...discoveredBrowsers].map((k) => k.slice("iid:".length));
        const lookup = cdpIdentityLookupPairs(subject, [...lockKeys]);
        for (const pid of lookup.directProfileIds) foundProfiles.add(canonicalUuid(pid));
        const parts: SQL[] = [];
        if (eventIds.length > 0) {
          parts.push(sql`SELECT profile_id FROM cdp_events WHERE workspace_id = ${workspaceId}::uuid AND event_id = ANY(${texts(eventIds)})`);
        }
        if (browserValues.length > 0) {
          parts.push(sql`SELECT profile_id FROM cdp_identities WHERE workspace_id = ${workspaceId}::uuid AND id_type = 'instance_id' AND id_value_norm = ANY(${texts(browserValues)})`);
        }
        if (lookup.idTypes.length > 0) {
          parts.push(sql`SELECT i.profile_id FROM cdp_identities i
            JOIN unnest(${texts(lookup.idTypes)}, ${texts(lookup.idValues)}) AS q(id_type, id_value_norm)
              ON i.id_type = q.id_type AND i.id_value_norm = q.id_value_norm
            WHERE i.workspace_id = ${workspaceId}::uuid`);
        }
        if (parts.length > 0) {
          const profRes = await txDeps.db.execute<{ profile_id: string }>(sql.join(parts, sql` UNION `));
          for (const r of profRes.rows) foundProfiles.add(canonicalUuid(String(r.profile_id)));
        }
      }
      return {
        verifiedCheckouts,
        matched,
        deleteIds,
        eventIds,
        targets,
        discoveredKeys,
        discoveredBrowsers,
        lockKeys,
        foundProfiles,
      };
    };

    const runSweepTx = () =>
      inTransaction(deps, async (tx) => {
        await acquireErasureLocks(tx.db, [baselineLock(workspaceId)], { shared: true });
        const { present: hasCdpTables } = await cdpErasureSchema(tx.db);
        const beforeLock = await discoverIn(tx, hasCdpTables);
        if (beforeLock.deleteIds.length === 0 && beforeLock.verifiedCheckouts.size === 0) {
          return { eventIds: [], targets: [], personKeys: [], browsers: [], checkoutIds: [] };
        }
        // Strict global lock hierarchy: Level 2 (checkout + keyed checkout_ref) -> Level 3 (sorted key:* + profile:*) -> Level 5 (DML).
        await acquireCorrelationLocks(tx.db, workspaceId, [
          ...[...beforeLock.verifiedCheckouts].map((cid) => `checkout:${cid}`),
          ...[...refSet].map((ref) => `checkout_ref:${ref}`),
        ]);
        const keyLocks = erasureGuardsForKeys(workspaceId, [...beforeLock.lockKeys]).lockKeys;
        const profileLocks = [...beforeLock.foundProfiles].map((pid) => profileLockKey(workspaceId, pid));
        await acquireErasureLocks(tx.db, [...keyLocks, ...profileLocks]);

        const afterLock = await discoverIn(tx, hasCdpTables);
        const newProfiles = [...afterLock.foundProfiles].filter((p) => !beforeLock.foundProfiles.has(p));
        const newKeys = [...afterLock.lockKeys].filter((k) => !beforeLock.lockKeys.has(k));
        const newCheckouts = [...afterLock.verifiedCheckouts].filter((c) => !beforeLock.verifiedCheckouts.has(c));
        const beforeIdSet = new Set(beforeLock.deleteIds);
        const hasNewRows = afterLock.deleteIds.some((id) => !beforeIdSet.has(id));
        if (newProfiles.length > 0 || newKeys.length > 0 || newCheckouts.length > 0 || hasNewRows) {
          throw new ErasureLineageChangedError(
            [...afterLock.foundProfiles],
            [...afterLock.lockKeys],
            [...afterLock.verifiedCheckouts],
          );
        }

        const personKeys = [...afterLock.discoveredKeys];
        const browsers = [...afterLock.discoveredBrowsers];
        const checkouts = [...afterLock.verifiedCheckouts];
        if (afterLock.deleteIds.length > 0) {
          // Atomically persist all late-discovered evidence (including provenance-bound warehouse insert_ids) into
          // `scope_sealed` BEFORE deleting events so an interrupted person-erasure or sink call resumes cleanly on retry.
          await record?.(tx, {
            personKeys: [...personKeys, ...browsers],
            eventIds: afterLock.eventIds,
            checkoutIds: checkouts,
            latePersonKeys: personKeys,
            lateEventIds: afterLock.eventIds,
            lateEventTargets: afterLock.targets,
          });
          const idMatch = and(eq(events.workspaceId, workspaceId), sql`${events.id} = ANY(${sql.param(afterLock.deleteIds)}::uuid[])`);
          await tx.db.select({ id: events.id }).from(events).where(idMatch).orderBy(events.id).for("update");
          await deleteLogRows(tx, workspaceId, afterLock.eventIds, idMatch!);
          await tx.db.delete(events).where(idMatch);
          await eraseGraphRows(tx, workspaceId, { eventIds: afterLock.eventIds, browsers }, { prelocked: true });
          await forgetRefused(tx, workspaceId, { refuse: anchorsOfEvents(afterLock.matched) });
        }
        return { eventIds: afterLock.eventIds, targets: afterLock.targets, personKeys, browsers, checkoutIds: checkouts };
      });

    let result: { eventIds: string[]; targets: WarehouseEventTarget[]; personKeys: string[]; browsers: string[]; checkoutIds: string[] } = {
      eventIds: [],
      targets: [],
      personKeys: [],
      browsers: [],
      checkoutIds: [],
    };
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        result = await retryDeadlock(deps, runSweepTx);
        break;
      } catch (err) {
        if (err instanceof ErasureLineageChangedError && attempt < 4) {
          for (const p of err.profiles) seedProfiles.add(p);
          for (const k of err.keys) seedKeys.add(k);
          for (const c of err.checkouts) seedCheckouts.add(c);
          continue;
        }
        throw err;
      }
    }
    if (result.eventIds.length > 0) invalidateProfileDecisionCache(workspaceId);
    return result;
  });
}

/** The anonymous events of these browsers (`iid:` keys), up to those that happened by `until`. */
export async function eraseBrowserVisits(
  deps: Deps,
  workspaceId: string,
  browsers: readonly string[],
  record?: RecordErasureScope,
  until?: Date,
  opts?: { recordAsLate?: boolean },
): Promise<number> {
  if (!browsers.length) return 0;
  return runWithWorkspaceScope(workspaceId, async () => {
    const match = and(
      eq(events.workspaceId, workspaceId),
      arrayOverlaps(events.personKeys, [...browsers]),
      sql`NOT EXISTS (SELECT 1 FROM unnest(${events.personKeys}) AS k WHERE k NOT LIKE 'iid:%')`,
      sql`NOT ${serverOrder}`,
      until ? lte(events.occurredAt, until) : undefined,
    );
    const preEventIds = (await deps.db.select({ eventId: events.eventId }).from(events).where(match)).map((r) => r.eventId);
    if (preEventIds.length) for (const sink of deps.erasureSinks ?? []) await sink.erase({ workspaceId, personKeys: [], eventIds: preEventIds, ...(until ? { receivedBefore: until } : {}), keepOtherPeople: true });

    const browserValues = browsers.map((key) => key.slice("iid:".length));
    const seedProfiles = new Set<string>();

    const runBrowserTx = () =>
      inTransaction(deps, async (tx) => {
        await acquireErasureLocks(tx.db, [baselineLock(workspaceId)], { shared: true });
        const { present: hasCdpTables } = await cdpErasureSchema(tx.db);
        const discover = async () => {
          const rows = await tx.db.select({
            eventId: events.eventId,
            trust: events.trust,
            source: sql<string | null>`${events.payload} ->> 'source'`,
          }).from(events).where(match);
          const eventIds = rows.map((r) => r.eventId);
          const targets = rows.map((r) => warehouseTargetForRow(workspaceId, r));
          const foundProfiles = new Set<string>(seedProfiles);
          if (hasCdpTables) {
            const texts = (list: readonly string[]) => sql`${sql.param([...list])}::text[]`;
            const profRes = await tx.db.execute<{ profile_id: string }>(sql`
              SELECT profile_id FROM cdp_events
              WHERE workspace_id = ${workspaceId}::uuid AND event_id = ANY(${texts(eventIds)})
              UNION SELECT profile_id FROM cdp_identities
              WHERE workspace_id = ${workspaceId}::uuid AND id_type = 'instance_id' AND id_value_norm = ANY(${texts(browserValues)})
            `);
            for (const r of profRes.rows) foundProfiles.add(canonicalUuid(String(r.profile_id)));
          }
          return { eventIds, targets, foundProfiles };
        };

        const beforeLock = await discover();
        // Level 3: lock browser person keys + touched profiles strictly BEFORE touching `events`.
        const keyLocks = erasureGuardsForKeys(workspaceId, browsers).lockKeys;
        const profileLocks = [...beforeLock.foundProfiles].map((pid) => profileLockKey(workspaceId, pid));
        await acquireErasureLocks(tx.db, [...keyLocks, ...profileLocks]);

        const afterLock = await discover();
        const newProfiles = [...afterLock.foundProfiles].filter((p) => !beforeLock.foundProfiles.has(p));
        if (newProfiles.length > 0) {
          throw new ErasureLineageChangedError([...afterLock.foundProfiles], []);
        }

        // The browsers and provenance targets are always sealed (on Pass 1 and Pass 2) so order-only
        // redactions without person keys or late arrivals still erase first-pass warehouse copies durably.
        await record?.(tx, {
          personKeys: [...browsers],
          eventIds: afterLock.eventIds,
          eventTargets: afterLock.targets,
          ...(opts?.recordAsLate ? { lateEventIds: afterLock.eventIds, lateEventTargets: afterLock.targets } : {}),
        });
        if (afterLock.eventIds.length) {
          await deleteLogRows(tx, workspaceId, afterLock.eventIds, match!);
          await tx.db.delete(events).where(match);
        }
        await eraseGraphRows(tx, workspaceId, { eventIds: afterLock.eventIds, browsers }, { prelocked: true });
        return afterLock.eventIds.length;
      });

    let deleted = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        deleted = await runBrowserTx();
        break;
      } catch (err) {
        if (err instanceof ErasureLineageChangedError && attempt < 4) {
          for (const p of err.profiles) seedProfiles.add(p);
          continue;
        }
        throw err;
      }
    }
    invalidateProfileDecisionCache(workspaceId);
    return deleted;
  });
}

/**
 * Removes a whole workspace and everything it holds. Copies outside Postgres go first. Tables that reference the workspace
 * cascade; the rest are found by their `workspace_id` column, so a new table cannot be left behind.
 */
export async function eraseWorkspace(deps: Deps, workspaceId: string): Promise<void> {
  return runWithWorkspaceScope(workspaceId, async () => {
    for (const sink of deps.erasureSinks ?? []) {
      if (!sink.eraseWorkspace) throw new Error(`erasure sink ${sink.name} cannot erase a workspace`);
      await sink.eraseWorkspace(workspaceId);
    }
    await retryDeadlock(deps, () => inTransaction(deps, async (tx) => {
      await tx.db.delete(workspaces).where(eq(workspaces.id, workspaceId));
      const rest = await tx.db.execute<{ table_name: string }>(sql`
        SELECT c.table_name FROM information_schema.columns c
        JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = current_schema() AND c.column_name = 'workspace_id' AND t.table_type = 'BASE TABLE'`);
      for (const { table_name } of rest.rows) {
        await tx.db.execute(sql`DELETE FROM ${sql.identifier(table_name)} WHERE workspace_id::text = ${workspaceId}`);
      }
    }));
    invalidateProfileDecisionCache(workspaceId);
  });
}

export const MAX_CUSTOMER_DATA_EXPORT_EVENTS = 1_000;

export type ExportedCustomerEvent = {
  eventId: string;
  eventName: string;
  occurredAt: string;
  receivedAt: string;
  payload: unknown;
};

/**
 * Returns all events in `workspaceId` linked to this customer by person keys (user_id/email/phone),
 * keyed customer_ref hash, explicit `orderIds`, or server-side linked orders. Bounded to `limit` rows
 * so a single export never exhausts memory; `truncated` is true when more rows exist.
 */
export async function exportCustomerData(
  deps: Deps,
  workspaceId: string,
  subject: PersonSubject,
  orderIds: readonly string[],
  limit = MAX_CUSTOMER_DATA_EXPORT_EVENTS,
): Promise<{ events: ExportedCustomerEvent[]; truncated: boolean }> {
  return runWithWorkspaceScope(workspaceId, async () => {
    const keys = personKeysOf(subject);
    const linked = subject.user_id ? await linkedOrderIds(deps, workspaceId, subject.user_id) : [];
    const allOrderIds = [...new Set([...orderIds, ...linked])];
    const purchaseEventIds = allOrderIds.map((id) => `purchase_${id}`);
    const customerRefs = subject.user_id ? orderRefs(deps, workspaceId, "customer", subject.user_id.trim()) : [];
    const predicates: SQL[] = [];
    if (keys.length) predicates.push(arrayOverlaps(events.personKeys, keys));
    if (customerRefs.length) predicates.push(sql`${events.customerRef} = ANY(${sql.param(customerRefs)}::text[])`);
    if (allOrderIds.length) {
      predicates.push(sql`${events.eventId} = ANY(${sql.param(purchaseEventIds)}::text[])`);
      predicates.push(sql`(${events.payload} -> 'properties' ->> 'order_id') = ANY(${sql.param(allOrderIds)}::text[])`);
    }
    if (!predicates.length) return { events: [], truncated: false };
    const cap = Math.max(1, Math.min(limit, MAX_CUSTOMER_DATA_EXPORT_EVENTS));
    const rows = await deps.db
      .select({
        eventId: events.eventId,
        eventName: events.eventName,
        occurredAt: events.occurredAt,
        receivedAt: events.receivedAt,
        payload: events.payload,
      })
      .from(events)
      .where(and(eq(events.workspaceId, workspaceId), or(...predicates)))
      .orderBy(asc(events.occurredAt), asc(events.eventId))
      .limit(cap + 1);
    const truncated = rows.length > cap;
    const sliced = truncated ? rows.slice(0, cap) : rows;
    return {
      events: sliced.map((r) => ({
        eventId: r.eventId,
        eventName: r.eventName,
        occurredAt: r.occurredAt instanceof Date ? r.occurredAt.toISOString() : String(r.occurredAt),
        receivedAt: r.receivedAt instanceof Date ? r.receivedAt.toISOString() : String(r.receivedAt),
        payload: r.payload,
      })),
      truncated,
    };
  });
}

export const listErasures = (deps: Deps, workspaceId: string, limit = 100) =>
  runWithWorkspaceScope(workspaceId, () =>
    deps.db.select().from(erasureReceipts).where(eq(erasureReceipts.workspaceId, workspaceId)).orderBy(desc(erasureReceipts.requestedAt)).limit(Math.min(limit, 500)),
  );
