// Real-time audiences. Right after an ingest or a profile write commits, the profiles it touched are evaluated against the
// workspace's real-time eligible audiences. A changed membership updates `audiences_cache`, enrolls journeys and queues the
// cohort event, all in one transaction and with the materializer's own consent rules and event shape.
//
// The batch materializer (materializer.ts) stays the authority. This path never waits for it, and it skips whatever it
// cannot do safely and quickly; the next batch pass reconciles that. Because the cache, the journey runs and the outbox
// row commit together, the batch pass diffs against the moved cache and finds no transition, so nothing is emitted twice.
import { assertAudienceIrBounds, AudienceCompileError, AudienceIRSchema, PostgresWarehouseDriver } from "@archwayai/connections-cdp";
import type { AudienceCondition, AudienceIR, CompiledSql, SchemaGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { runWithWorkspaceScope, withScopedClient } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import type { IngestResult, SourceRow } from "../ingest.ts";
import { acquireErasureLocks, canonicalUuid, erasureHashOf, findErasureTombstones, profileLockKey } from "../lifecycle.ts";
import { errorFacts } from "../safe-error.ts";
import { resolveBatchCdpProfileIds } from "./bridge.ts";
import { loadDataGraphSnapshot, materializerLockKey } from "./data-graph.ts";
import { invalidateProfileDecisionCache } from "./decision-api.ts";
import { enrollAudienceTransitions } from "./journey-enroll.ts";
import type { AudienceTransitions } from "./journey-enroll.ts";
import {
  COHORT_ANALYTICS_SUBSCRIBED_SQL,
  COHORT_EMAIL_SUBSCRIBED_SQL,
  COHORT_SYSTEM_SOURCE_NAME,
  cohortConsentCtes,
  cohortTransitionEvent,
  flushCohortOutbox,
  insertCohortOutbox,
} from "./materializer.ts";

/** More profiles than this in one write is a bulk load: the batch materializer handles it. */
export const MAX_REALTIME_PROFILES = 25;
/** At most this many eligible audiences per workspace are evaluated in real time, oldest first. The rest wait for the batch. */
export const MAX_REALTIME_AUDIENCES = 50;
// Bounds on the time the write's caller can wait. A timeout fails this pass only; the batch reconciles.
const LOCK_TIMEOUT = "2s";
const STATEMENT_TIMEOUT = "5s";
const REALTIME_BUDGET_MS = 3_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const driver = new PostgresWarehouseDriver();

export type RealtimeOrigin = "ingest" | "profile_upsert" | "consent_confirm";

export type RealtimeSkipReason =
  | "no_profiles"
  | "too_many_profiles"
  | "not_root_db"
  | "materializer_busy"
  | "audiences_rebuilding"
  | "no_eligible_audiences"
  | "budget_exceeded";

export type RealtimeOutcome =
  | { readonly kind: "skipped"; readonly reason: RealtimeSkipReason }
  | {
    readonly kind: "evaluated";
    readonly profiles: number;
    readonly audiences: number;
    readonly entries: number;
    readonly exits: number;
    readonly journeysEnrolled: number;
    readonly cohortEventsQueued: number;
  };

type RealtimeAudience = { readonly audienceId: string; readonly name: string; readonly ir: AudienceIR };

const skipped = (reason: RealtimeSkipReason): RealtimeOutcome => ({ kind: "skipped", reason });

function dependsOnAudience(node: AudienceCondition): boolean {
  if (node.kind === "audience_ref") return true;
  if (node.kind === "group") return node.children.some(dependsOnAudience);
  if (node.kind === "relation") return node.where !== undefined && dependsOnAudience(node.where);
  return false;
}

/**
 * A saved definition the real-time path may evaluate, or why it is left to the batch. A definition that reads another
 * audience's membership is batch-only: only the batch evaluates audiences in dependency order.
 */
export function parseRealtimeAudience(irJson: unknown):
  | { readonly ok: true; readonly ir: AudienceIR }
  | { readonly ok: false; readonly reason: "invalid_definition" | "depends_on_audience" } {
  try {
    assertAudienceIrBounds(irJson);
  } catch (err) {
    if (err instanceof AudienceCompileError) return { ok: false, reason: "invalid_definition" };
    throw err;
  }
  const parsed = AudienceIRSchema.safeParse(irJson);
  if (!parsed.success) return { ok: false, reason: "invalid_definition" };
  if (dependsOnAudience(parsed.data.root)) return { ok: false, reason: "depends_on_audience" };
  return { ok: true, ir: parsed.data };
}

/** The materializer's compilation (planWorkspaceAudiences), narrowed to one profile so it reads only that profile's rows. */
function compileForProfile(ir: AudienceIR, graph: SchemaGraph, workspaceId: string, nowIso: string, profileId: string): CompiledSql {
  return driver.compileAudience({ ...ir, workspaceId }, graph, {
    context: "internal_personalization",
    nowIso,
    reconcileConsentWithdrawals: true,
    audienceMemberships: "rebuilding",
    omitOrderBy: true,
    targetProfileId: profileId,
  });
}

const tombstoneHashes = (profileId: string): string[] => [erasureHashOf(`profile:${profileId}`), erasureHashOf(`uid:${profileId}`)];

// Writes the memberships that changed in one statement and returns them. A key is written true on entry and false on exit,
// as the materializer writes it.
const APPLY_SQL = `WITH evaluated AS (
    SELECT * FROM unnest($2::uuid[], $3::text[], $4::boolean[]) AS t(profile_id, audience_id, is_now)
  ),
  changed AS (
    SELECT e.profile_id, e.audience_id, e.is_now
    FROM evaluated e
    JOIN cdp_profiles p ON p.workspace_id = $1::uuid AND p.profile_id = e.profile_id
    WHERE e.is_now <> coalesce((p.audiences_cache ->> e.audience_id)::boolean, false)
  ),
  updated AS (
    UPDATE cdp_profiles p
    SET audiences_cache = coalesce(p.audiences_cache, '{}'::jsonb) || c.patch,
        updated_at = $5::timestamptz
    FROM (SELECT profile_id, jsonb_object_agg(audience_id, is_now) AS patch FROM changed GROUP BY profile_id) c
    WHERE p.workspace_id = $1::uuid AND p.profile_id = c.profile_id
  )
  SELECT profile_id::text AS profile_id, audience_id, is_now FROM changed ORDER BY audience_id, profile_id`;

/**
 * Evaluates the real-time eligible audiences for `profileIds` and applies the changed memberships, in one transaction
 * under the workspace's RLS scope. Returns what it did, or why it skipped; a skip leaves the profiles to the batch.
 *
 * An audience is eligible when it is `graph_usable`, its definition parses, it reads no other audience's membership, and
 * it compiles under the current Data Graph; the first `MAX_REALTIME_AUDIENCES` by creation are evaluated. A profile is
 * evaluated when it exists, is not tombstoned, and has no `previous_audiences_cache` (a Data Graph rebuild is pending).
 * A suppressed profile is evaluated like any other: every audience excludes it, so it exits, and with no consent it
 * emits nothing, exactly as in the batch.
 */
export async function evaluateRealtimeForProfiles(deps: Deps, workspaceId: string, profileIds: readonly string[]): Promise<RealtimeOutcome> {
  const ids = [...new Set(profileIds.filter((id) => UUID_RE.test(id)).map(canonicalUuid))].sort();
  if (ids.length === 0) return skipped("no_profiles");
  if (ids.length > MAX_REALTIME_PROFILES) return skipped("too_many_profiles");
  // Inside a caller's transaction there is no commit to follow yet; the batch covers that write.
  if (!(deps.db.$client instanceof pg.Pool)) return skipped("not_root_db");
  const nowIso = nowOf(deps).toISOString();
  const emitCohortEvents = deps.cdpRealtime?.emitCohortEvents === true;

  let traitsUpdated = 0;
  const outcome = await withScopedClient(deps.db, { kind: "workspace", workspaceId }, async (client): Promise<RealtimeOutcome> => {
    const txDb = drizzle(client) as unknown as Db;
    // Profile locks first, in the sorted order every writer uses, so an erasure or a merge cannot interleave.
    // The materializer lock comes second and is only tried: holding profile locks, this path never waits on it.
    await acquireErasureLocks(txDb, ids.map((id) => profileLockKey(workspaceId, id)));
    const lock = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok", [materializerLockKey(workspaceId)]);
    if (!lock.rows[0]?.ok) return skipped("materializer_busy");

    const state = await client.query<{ rebuilding: boolean; profile_ids: string[] }>(
      `SELECT EXISTS (SELECT 1 FROM cdp_data_graphs WHERE workspace_id = $1::uuid AND NOT audiences_ready) AS rebuilding,
              ARRAY(SELECT profile_id::text FROM cdp_profiles
                    WHERE workspace_id = $1::uuid AND profile_id = ANY($2::uuid[]) AND previous_audiences_cache IS NULL
                    ORDER BY profile_id) AS profile_ids`,
      [workspaceId, ids],
    );
    if (state.rows[0]?.rebuilding) return skipped("audiences_rebuilding");
    const erased = await findErasureTombstones(txDb, workspaceId, ids.flatMap(tombstoneHashes));
    const live = (state.rows[0]?.profile_ids ?? []).filter((id) => !tombstoneHashes(id).some((h) => erased.has(h)));
    if (live.length === 0) return skipped("no_profiles");

    const { graph } = await loadDataGraphSnapshot(client, workspaceId);
    const saved = await client.query<{ audience_id: string; name: string; ir_json: unknown }>(
      "SELECT audience_id::text AS audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id = $1::uuid AND graph_usable ORDER BY created_at ASC, audience_id ASC",
      [workspaceId],
    );
    const audiences: RealtimeAudience[] = [];
    for (const row of saved.rows) {
      if (audiences.length === MAX_REALTIME_AUDIENCES) break;
      const parsed = parseRealtimeAudience(row.ir_json);
      if (!parsed.ok) continue;
      try {
        compileForProfile(parsed.ir, graph, workspaceId, nowIso, live[0]!);
      } catch (err) {
        if (err instanceof AudienceCompileError) continue;
        throw err;
      }
      audiences.push({ audienceId: row.audience_id, name: row.name, ir: parsed.ir });
    }
    if (audiences.length === 0) return skipped("no_eligible_audiences");

    // Recompute the derived traits_cache fields for the live profiles before evaluating trait-based audiences so
    // email_subscribed, orders_count, ltv_minor, orders_30d, and ltv_90d_minor match materializer.ts immediately.
    const nowDate = new Date(nowIso);
    const d30Iso = new Date(nowDate.getTime() - 30 * 86_400_000).toISOString();
    const d90Iso = new Date(nowDate.getTime() - 90 * 86_400_000).toISOString();
    const traitsRes = await client.query<{ updated_count: number }>(
      `WITH order_agg AS (
         SELECT profile_id,
                count(*)::int AS orders_count,
                coalesce(sum(total_minor), 0)::bigint AS ltv_minor,
                coalesce(sum(total_minor) FILTER (WHERE created_at >= $5::timestamptz AND created_at <= $2::timestamptz), 0)::bigint AS ltv_90d_minor,
                count(*) FILTER (WHERE created_at >= $4::timestamptz AND created_at <= $2::timestamptz)::int AS orders_30d
         FROM commerce_orders
         WHERE workspace_id = $1::uuid
           AND profile_id = ANY($3::uuid[])
           AND status = 'paid'
           AND created_at <= $2::timestamptz
         GROUP BY profile_id
       ),
       ${cohortConsentCtes("$3")},
       reconciled AS (
         SELECT p2.profile_id,
                coalesce(p2.traits_cache, '{}'::jsonb) || jsonb_build_object(
                  'orders_count', coalesce(o.orders_count, 0),
                  'ltv_minor', coalesce(o.ltv_minor, 0),
                  'ltv_90d_minor', coalesce(o.ltv_90d_minor, 0),
                  'orders_30d', coalesce(o.orders_30d, 0),
                  'email_subscribed', ${COHORT_EMAIL_SUBSCRIBED_SQL}
                ) AS next_traits_cache
         FROM cdp_profiles p2
         LEFT JOIN order_agg o ON o.profile_id = p2.profile_id
         LEFT JOIN email_consent c ON c.profile_id = p2.profile_id
         LEFT JOIN analytics_consent ac ON ac.profile_id = p2.profile_id
         LEFT JOIN profile_withdrawals pw ON pw.profile_id = p2.profile_id
         WHERE p2.workspace_id = $1::uuid
           AND p2.profile_id = ANY($3::uuid[])
       ),
       updated AS (
         UPDATE cdp_profiles p
         SET traits_cache = r.next_traits_cache,
             updated_at = $2::timestamptz
         FROM reconciled r
         WHERE p.workspace_id = $1::uuid
           AND p.profile_id = r.profile_id
           AND p.traits_cache IS DISTINCT FROM r.next_traits_cache
         RETURNING p.profile_id
       )
       SELECT count(*)::int AS updated_count FROM updated`,
      [workspaceId, nowIso, live, d30Iso, d90Iso],
    );
    traitsUpdated = traitsRes.rows[0]?.updated_count ?? 0;

    const deadlineMs = Date.now() + REALTIME_BUDGET_MS;
    const evaluated = { profileIds: [] as string[], audienceIds: [] as string[], isNow: [] as boolean[] };
    for (const profileId of live) {
      for (const audience of audiences) {
        if (Date.now() > deadlineMs) return skipped("budget_exceeded");
        const point = compileForProfile(audience.ir, graph, workspaceId, nowIso, profileId);
        const res = await client.query<{ matched: boolean }>(`SELECT EXISTS (${point.sql}) AS matched`, [...point.params]);
        evaluated.profileIds.push(profileId);
        evaluated.audienceIds.push(audience.audienceId);
        evaluated.isNow.push(res.rows[0]?.matched === true);
      }
    }
    const changed = (await client.query<{ profile_id: string; audience_id: string; is_now: boolean }>(
      APPLY_SQL,
      [workspaceId, evaluated.profileIds, evaluated.audienceIds, evaluated.isNow, nowIso],
    )).rows;

    const transitions: AudienceTransitions[] = audiences.map((audience) => ({
      audienceId: audience.audienceId,
      audienceName: audience.name,
      entered: changed.filter((c) => c.audience_id === audience.audienceId && c.is_now).map((c) => c.profile_id),
      exited: changed.filter((c) => c.audience_id === audience.audienceId && !c.is_now).map((c) => c.profile_id),
    }));
    const journeysEnrolled = await enrollAudienceTransitions(txDb, workspaceId, transitions, nowIso);

    let cohortEventsQueued = 0;
    if (emitCohortEvents && changed.length > 0) {
      const consent = await client.query<{ profile_id: string; marketing: boolean; analytics: boolean }>(
        `WITH ${cohortConsentCtes("$3")}
         SELECT p2.profile_id::text AS profile_id,
                ${COHORT_EMAIL_SUBSCRIBED_SQL} AS marketing,
                ${COHORT_ANALYTICS_SUBSCRIBED_SQL} AS analytics
         FROM cdp_profiles p2
         LEFT JOIN email_consent c ON c.profile_id = p2.profile_id
         LEFT JOIN analytics_consent ac ON ac.profile_id = p2.profile_id
         LEFT JOIN profile_withdrawals pw ON pw.profile_id = p2.profile_id
         WHERE p2.workspace_id = $1::uuid AND p2.profile_id = ANY($3::uuid[])`,
        [workspaceId, nowIso, [...new Set(changed.map((c) => c.profile_id))]],
      );
      const consentOf = new Map(consent.rows.map((row) => [row.profile_id, row]));
      const names = new Map(audiences.map((a) => [a.audienceId, a.name]));
      const cohortEvents = changed.flatMap((c) => {
        const event = cohortTransitionEvent(
          { entered: c.is_now, audienceId: c.audience_id, audienceName: names.get(c.audience_id)!, profileId: c.profile_id },
          { marketing: consentOf.get(c.profile_id)?.marketing === true, analytics: consentOf.get(c.profile_id)?.analytics === true },
          nowIso,
        );
        return event ? [event] : [];
      });
      await insertCohortOutbox(client, workspaceId, nowIso, cohortEvents);
      cohortEventsQueued = cohortEvents.length;
    }

    return {
      kind: "evaluated",
      profiles: live.length,
      audiences: audiences.length,
      entries: changed.filter((c) => c.is_now).length,
      exits: changed.filter((c) => !c.is_now).length,
      journeysEnrolled,
      cohortEventsQueued,
    };
  }, { setupSql: [`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`, `SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`] });

  if (outcome.kind === "evaluated") {
    if (outcome.entries + outcome.exits > 0 || traitsUpdated > 0) {
      invalidateProfileDecisionCache(workspaceId, { settle: false });
    }
    if (outcome.cohortEventsQueued > 0) {
      // The events are committed in the outbox; a failed delivery leaves them there for the next flush.
      await flushCohortOutbox(deps, workspaceId).catch((err: unknown) => {
        deps.log?.({ level: "warn", msg: "cdp realtime cohort flush failed", workspace_id: workspaceId, ...errorFacts(err) });
      });
    }
  }
  return outcome;
}

/**
 * Runs the real-time evaluation for profiles a committed write touched, when the CDP and real-time audiences are on.
 * Best effort: a failure is logged and counted, never thrown, because the write it follows has already committed.
 */
export async function triggerRealtimeAudiences(
  deps: Deps,
  workspaceId: string,
  profileIds: readonly string[],
  origin: RealtimeOrigin,
): Promise<void> {
  if (!deps.cdpEnabled || !deps.cdpRealtime || profileIds.length === 0) return;
  try {
    const outcome = await evaluateRealtimeForProfiles(deps, workspaceId, profileIds);
    deps.metrics?.inc("connections_cdp_realtime_evaluations_total", "Real-time audience evaluations, by origin and outcome.", {
      origin, outcome: outcome.kind === "evaluated" ? "evaluated" : outcome.reason,
    });
    if (outcome.kind !== "evaluated" || outcome.entries + outcome.exits === 0) return;
    const help = "Audience memberships the real-time path changed, by direction.";
    deps.metrics?.inc("connections_cdp_realtime_transitions_total", help, { direction: "entered" }, outcome.entries);
    deps.metrics?.inc("connections_cdp_realtime_transitions_total", help, { direction: "exited" }, outcome.exits);
    deps.log?.({
      level: "info", msg: "cdp realtime audiences changed", workspace_id: workspaceId, origin,
      profiles: outcome.profiles, audiences: outcome.audiences, entries: outcome.entries, exits: outcome.exits,
      journeys_enrolled: outcome.journeysEnrolled, cohort_events_queued: outcome.cohortEventsQueued,
    });
  } catch (err) {
    deps.metrics?.inc("connections_cdp_realtime_evaluations_total", "Real-time audience evaluations, by origin and outcome.", { origin, outcome: "error" });
    try {
      deps.log?.({ level: "warn", msg: "cdp realtime evaluation failed", workspace_id: workspaceId, origin, ...errorFacts(err) });
    } catch {
      // A logger that throws must not fail a write that has already committed.
    }
  }
}

/**
 * The post-commit hook of ingest: finds the profiles of the accepted events from their stored person keys and evaluates
 * them. Cohort events that the outbox delivers are not evaluated again, so a transition never feeds itself.
 */
export async function triggerRealtimeAfterIngest(deps: Deps, source: SourceRow, results: readonly IngestResult[]): Promise<void> {
  if (!deps.cdpEnabled || !deps.cdpRealtime || source.name === COHORT_SYSTEM_SOURCE_NAME) return;
  const eventIds = [...new Set(results.flatMap((r) => (r.status === "accepted" && r.event_id ? [r.event_id] : [])))];
  if (eventIds.length === 0) return;
  let profileIds: string[];
  try {
    profileIds = await runWithWorkspaceScope(source.workspaceId, async () => {
      const { rows } = await deps.db.execute<{ person_keys: string[] | null }>(sql`
        SELECT person_keys FROM events
        WHERE workspace_id = ${source.workspaceId}::uuid AND source_id = ${source.id}::uuid
          AND event_id = ANY(${sql.param(eventIds)}::text[])`);
      return resolveBatchCdpProfileIds(deps, source.workspaceId, [...new Set(rows.flatMap((r) => r.person_keys ?? []))]);
    });
  } catch (err) {
    try {
      deps.log?.({ level: "warn", msg: "cdp realtime profile lookup failed", workspace_id: source.workspaceId, ...errorFacts(err) });
    } catch {
      // As above: the ingest has committed.
    }
    return;
  }
  await triggerRealtimeAudiences(deps, source.workspaceId, profileIds, "ingest");
}
