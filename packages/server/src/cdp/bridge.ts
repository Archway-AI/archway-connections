// Optional CDP & Unified JourneyEngine projection bridge.
// Runs inside the ingest transaction ONLY when `tx.cdpEnabled === true`.
// Projects consented events into `cdp_events` (and verified purchases into `commerce_orders`),
// atomically exits matching `journey_runs` (including runs freshly claimed by a racing timer worker),
// retracts open Bell Inbox cards in `in_app_messages`, and leaves unrelated shoppers untouched.
import { reconcileEffectiveAt } from "@archwayai/connections-spec";
import type { ConsentScope } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { withdrawalFor } from "../consent-withdrawal.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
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
}

const EMPTY_RESULT: CdpProjectionResult = {
  projectedProfileIds: [],
  exitedRunIds: [],
  retractedMessageIds: [],
};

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

/**
 * Projects a stored consented router event into optional CDP (`cdp_events`, `commerce_orders`) and
 * atomically fires matching journey exit rules + Bell Inbox card retractions inside the caller's transaction.
 * Preserves global advisory lock ordering (`:key:` acquired in ingest BEFORE sorted `:profile:` locks here).
 */
export async function projectEventToCdpAndJourneys(tx: Deps, row: EventRow): Promise<CdpProjectionResult> {
  if (!tx.cdpEnabled) return EMPTY_RESULT;
  if (row.consentScope !== "analytics" && row.consentScope !== "marketing") return EMPTY_RESULT;
  if (row.personKeys.length === 0) return EMPTY_RESULT;
  const withdrawn = await withdrawalFor(tx, row.workspaceId, row.personKeys, row.occurredAt);
  const effectiveConsent = withdrawn ? minScope(row.consentScope, withdrawn) : row.consentScope;
  if (effectiveConsent !== "analytics" && effectiveConsent !== "marketing") return EMPTY_RESULT;

  // On a paired shop (active signed engine source), never allow unverified browser purchase observations
  // to project as revenue or trigger `purchase` journey exits.
  if (row.trust < 2 && PURCHASE_EVENTS.has(row.eventName)) {
    if (await hasActiveEngineSource(tx, row.workspaceId)) return EMPTY_RESULT;
  }

  const lookup = identityPairsFromPersonKeys(row.personKeys);
  if (lookup.idTypes.length === 0 && lookup.directProfileIds.length === 0) return EMPTY_RESULT;

  const pgTextArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}`), sql`, `)}]::text[]`;
  const pgUuidArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}::uuid`), sql`, `)}]::uuid[]`;

  // Rank direct user-ID UUID profile matches alongside authoritative customer_id identities (priority 10),
  // strictly ahead of weaker shared-browser instance_id matches (priority 40+).
  const candidates: Array<{ profileId: string; priority: number; firstSeenMs: number }> = [];

  if (lookup.idTypes.length > 0) {
    const res = await tx.db.execute<{ profile_id: string; priority: number; first_seen_at: Date | string }>(
      sql`SELECT i.profile_id, i.priority, i.first_seen_at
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
          WHERE i.workspace_id = ${row.workspaceId}::uuid
          ORDER BY i.priority ASC, i.first_seen_at ASC`,
    );
    for (const r of res.rows) {
      const ts = r.first_seen_at instanceof Date ? r.first_seen_at.getTime() : Date.parse(String(r.first_seen_at));
      candidates.push({
        profileId: canonicalUuid(String(r.profile_id)),
        priority: Number(r.priority ?? 100),
        firstSeenMs: Number.isFinite(ts) ? ts : 0,
      });
    }
  }

  if (lookup.directProfileIds.length > 0) {
    const res = await tx.db.execute<{ profile_id: string; created_at: Date | string }>(
      sql`SELECT profile_id, created_at FROM cdp_profiles
          WHERE workspace_id = ${row.workspaceId}::uuid
            AND profile_id = ANY(${pgUuidArray(lookup.directProfileIds)})`,
    );
    for (const r of res.rows) {
      const ts = r.created_at instanceof Date ? r.created_at.getTime() : Date.parse(String(r.created_at));
      candidates.push({
        profileId: canonicalUuid(String(r.profile_id)),
        priority: 10,
        firstSeenMs: Number.isFinite(ts) ? ts : 0,
      });
    }
  }

  candidates.sort((a, b) => a.priority - b.priority || a.firstSeenMs - b.firstSeenMs || a.profileId.localeCompare(b.profileId));
  const matchedProfiles: string[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (!seen.has(c.profileId)) {
      seen.add(c.profileId);
      matchedProfiles.push(c.profileId);
    }
  }

  if (matchedProfiles.length === 0) return EMPTY_RESULT;

  // Acquire sorted `:profile:` advisory locks strictly after ingest's `:key:` locks (global deadlock-free order).
  await acquireErasureLocks(tx.db, matchedProfiles.map((pid) => profileLockKey(row.workspaceId, pid)));

  const activeProfiles: string[] = [];
  for (const pid of matchedProfiles) {
    if (!(await isProfileTombstoned(tx.db, row.workspaceId, pid))) {
      activeProfiles.push(pid);
    }
  }
  if (activeProfiles.length === 0) return EMPTY_RESULT;

  const event = storedEvent(row.payload);
  const nowIso = nowOf(tx).toISOString();
  const effectiveAtIso = reconcileEffectiveAt({
    occurredAt: row.occurredAt.toISOString(),
    sentAt: event.sent_at ?? null,
    receivedAt: row.receivedAt.toISOString(),
  }).effectiveAt;
  const propsJson = JSON.stringify(event.properties ?? {});
  const primaryProfile = activeProfiles[0]!;

  await tx.db.execute(
    sql`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, created_at)
        VALUES (${row.workspaceId}::uuid, ${row.eventId}, ${primaryProfile}::uuid, ${row.eventName}, ${effectiveAtIso}::timestamptz, ${propsJson}::jsonb, ${nowIso}::timestamptz)
        ON CONFLICT (workspace_id, event_id) DO NOTHING`,
  );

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
  if (activeProfiles.length > 1) {
    const others = activeProfiles.slice(1);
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
  }

  return {
    projectedProfileIds: exitProfiles,
    exitedRunIds,
    retractedMessageIds,
  };
}
