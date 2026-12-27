import { randomUUID } from "node:crypto";
import { planWorkspaceAudiences } from "./audience-plan.ts";
import type { SavedAudienceRow } from "./audience-plan.ts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { runWithWorkspaceScope, withScopedClient } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { sources } from "../db/schema.ts";
import { ingestRaw } from "../ingest.ts";
import { reconcileCohorts } from "./cohort-sync.ts";
import { loadDataGraphSnapshot, materializerLockKey } from "./data-graph.ts";
import { invalidateProfileDecisionCache } from "./decision-api.ts";
import { enrollAudienceTransitions } from "./journey-enroll.ts";
import type { AudienceTransitions } from "./journey-enroll.ts";

/** The system source that cohort events are ingested through. */
export const COHORT_SYSTEM_SOURCE_NAME = "__archway_cdp_cohorts";
const COHORT_INGEST_CHUNK_SIZE = 100;

/**
 * The consent CTEs that decide the scope of a cohort event: `email_consent`, `analytics_consent` and
 * `profile_withdrawals`. `$1` is the workspace and `$2` the as-of time. `profileIdsParam` names a `uuid[]` parameter
 * that restricts every CTE to those profiles; without it they cover the whole workspace.
 */
export function cohortConsentCtes(profileIdsParam?: string): string {
  const only = (column: string) => (profileIdsParam ? `\n           AND ${column} = ANY(${profileIdsParam}::uuid[])` : "");
  return `email_consent AS (
         SELECT DISTINCT ON (profile_id) profile_id, status, effective_at, source
         FROM cdp_effective_consent
         WHERE workspace_id = $1::uuid
           AND channel = 'email'
           AND purpose = 'marketing'
           AND effective_at <= $2::timestamptz
           -- An explicit email row stands through a cookie withdrawal; only a grant that cookie consent wrote (v1_consent) ends with the cookie.
           AND (source <> 'v1_consent' OR status = 'subscribed')${only("profile_id")}
         ORDER BY profile_id, effective_at DESC
       ),
       analytics_consent AS (
         SELECT DISTINCT ON (profile_id) profile_id, status, effective_at
         FROM cdp_effective_consent
         WHERE workspace_id = $1::uuid
           AND channel = 'analytics'
           AND purpose = 'analytics'
           AND effective_at <= $2::timestamptz${only("profile_id")}
         ORDER BY profile_id, effective_at DESC
       ),
       profile_withdrawals AS (
         SELECT pk.profile_id,
                max(cw.effective_at) FILTER (WHERE cw.scope IN ('denied', 'unknown', 'analytics')) AS max_marketing_withdrawal_at,
                max(cw.effective_at) FILTER (WHERE cw.scope IN ('denied', 'unknown')) AS max_analytics_withdrawal_at
         FROM (
           SELECT p_pk.profile_id, 'uid:' || lower(p_pk.profile_id::text) AS person_key
           FROM cdp_profiles p_pk
           WHERE p_pk.workspace_id = $1::uuid${only("p_pk.profile_id")}
           UNION ALL
           SELECT ci.profile_id,
                  CASE ci.id_type
                    WHEN 'email_hash' THEN 'em:' || ci.id_value_norm
                    WHEN 'phone_hash' THEN 'ph:' || ci.id_value_norm
                    WHEN 'instance_id' THEN 'iid:' || ci.id_value_norm
                    ELSE 'uid:' || ci.id_value_norm
                  END AS person_key
           FROM cdp_identities ci
           WHERE ci.workspace_id = $1::uuid${only("ci.profile_id")}
         ) pk
         JOIN consent_withdrawal_times cw
           ON cw.workspace_id = $1::uuid
          AND cw.person_key = pk.person_key
          AND cw.effective_at <= $2::timestamptz
          AND cw.scope IN ('denied', 'unknown', 'analytics')
         GROUP BY pk.profile_id
       )`;
}

/** Marketing consent of profile `p2`, joined to `email_consent c` and `profile_withdrawals pw`. */
export const COHORT_EMAIL_SUBSCRIBED_SQL = `coalesce(
                  p2.suppressed_at IS NULL
                  AND coalesce(c.status = 'subscribed', false)
                  AND (c.source <> 'v1_consent' OR pw.max_marketing_withdrawal_at IS NULL OR pw.max_marketing_withdrawal_at < c.effective_at),
                  false
                )`;

/** Analytics consent of profile `p2`, joined to `analytics_consent ac` and `profile_withdrawals pw`. */
export const COHORT_ANALYTICS_SUBSCRIBED_SQL = `coalesce(
                  p2.suppressed_at IS NULL
                  AND coalesce(ac.status = 'subscribed', false)
                  AND (pw.max_analytics_withdrawal_at IS NULL OR pw.max_analytics_withdrawal_at <= ac.effective_at),
                  false
                )`;

/**
 * The `audience_entered` or `audience_exited` event of one transition. Its scope is marketing with email marketing
 * consent, else analytics with analytics consent; with neither there is no event.
 */
export function cohortTransitionEvent(
  transition: { readonly entered: boolean; readonly audienceId: string; readonly audienceName: string; readonly profileId: string },
  consent: { readonly marketing: boolean; readonly analytics: boolean },
  nowIso: string,
): Record<string, unknown> | null {
  const scope = consent.marketing ? "marketing" : consent.analytics ? "analytics" : null;
  if (!scope) return null;
  const { entered, audienceId, audienceName, profileId } = transition;
  return {
    event_id: `${entered ? "cohort_in" : "cohort_out"}_${audienceId.slice(0, 8)}_${profileId.slice(0, 8)}_${randomUUID().slice(0, 8)}`,
    type: "track",
    event_name: entered ? "audience_entered" : "audience_exited",
    occurred_at: nowIso,
    identity: { user_id: profileId },
    consent: { scope },
    properties: { audience_id: audienceId, audience_name: audienceName },
  };
}

/** Queues cohort events in `cdp_cohort_outbox`, in the caller's transaction. `flushCohortOutbox` delivers them. */
export async function insertCohortOutbox(
  client: { query: (text: string, values?: unknown[]) => Promise<unknown> },
  workspaceId: string,
  nowIso: string,
  cohortEvents: readonly Record<string, unknown>[],
): Promise<void> {
  if (cohortEvents.length === 0) return;
  await client.query(
    `INSERT INTO cdp_cohort_outbox (workspace_id, event_id, payload_json, created_at)
     SELECT $1::uuid, t.eid, t.payload::jsonb, $2::timestamptz
     FROM unnest($3::text[], $4::text[]) AS t(eid, payload)
     ON CONFLICT (workspace_id, event_id) DO NOTHING`,
    [workspaceId, nowIso, cohortEvents.map((e) => String(e.event_id)), cohortEvents.map((e) => JSON.stringify(e))],
  );
}

export interface MaterializeResult {
  readonly workspace_id: string;
  readonly as_of: string;
  readonly profiles_traits_updated: number;
  readonly audiences_evaluated: number;
  readonly audience_entries: number;
  readonly audience_exits: number;
  readonly cohort_events_emitted: number;
  /** Journey runs started by this pass's audience entries and exits. */
  readonly journeys_enrolled: number;
}

async function ensureCohortSource(deps: Deps, workspaceId: string) {
  await deps.db
    .insert(sources)
    .values({
      workspaceId,
      kind: "reverse_etl",
      name: COHORT_SYSTEM_SOURCE_NAME,
      defaultConsentScope: "analytics",
      environment: "production",
    })
    .onConflictDoNothing({ target: [sources.workspaceId, sources.name] });
  const [existing] = await deps.db
    .select()
    .from(sources)
    .where(and(eq(sources.workspaceId, workspaceId), eq(sources.name, COHORT_SYSTEM_SOURCE_NAME), isNull(sources.disabledAt)))
    .limit(1);
  if (!existing) throw new Error("Failed to resolve workspace CDP cohort system source.");
  return existing;
}

/**
 * Recomputes `cdp_profiles.traits_cache` (`orders_count`, `ltv_minor`, `ltv_90d_minor`, `orders_30d`, `email_subscribed`)
 * in ONE set-based Postgres 18 statement, refreshes `cdp_profiles.audiences_cache` for all saved `cdp_audiences` in
 * topological dependency order, and optionally emits canonical `audience_entered` / `audience_exited` events strictly
 * for unsuppressed profiles with positive opt-in consent.
 */
export async function materializeWorkspaceCdp(
  deps: Deps,
  workspaceId: string,
  options: { readonly emitCohortEvents?: boolean } = {},
): Promise<MaterializeResult> {
  const now = nowOf(deps);
  const nowIso = now.toISOString();
  const d30Iso = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const d90Iso = new Date(now.getTime() - 90 * 86_400_000).toISOString();
  const cohortEventsToEmit: Record<string, unknown>[] = [];

  const summary = await withScopedClient(deps.db, { kind: "workspace", workspaceId }, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [materializerLockKey(workspaceId)]);
    const { graph, version } = await loadDataGraphSnapshot(client, workspaceId);

    const emitEvents = options.emitCohortEvents === true;
    const traitsBaseSql = `WITH order_agg AS (
         SELECT profile_id,
                count(*)::int AS orders_count,
                coalesce(sum(total_minor), 0)::bigint AS ltv_minor,
                coalesce(sum(total_minor) FILTER (WHERE created_at >= $4::timestamptz AND created_at <= $2::timestamptz), 0)::bigint AS ltv_90d_minor,
                count(*) FILTER (WHERE created_at >= $3::timestamptz AND created_at <= $2::timestamptz)::int AS orders_30d
         FROM commerce_orders
         WHERE workspace_id = $1::uuid
           AND status = 'paid'
           AND created_at <= $2::timestamptz
         GROUP BY profile_id
       ),
       ${cohortConsentCtes()},
       reconciled AS (
         SELECT p2.profile_id,
                ${COHORT_EMAIL_SUBSCRIBED_SQL} AS email_subscribed,
                ${COHORT_ANALYTICS_SUBSCRIBED_SQL} AS analytics_subscribed,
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
       )`;

    const marketingSubscribed = new Set<string>();
    const analyticsSubscribed = new Set<string>();
    let profilesTraitsUpdated: number;

    if (emitEvents) {
      const traitsRes = await client.query<{
        updated_count: number;
        subscribed: Array<{ profile_id: string; email_subscribed: boolean; analytics_subscribed: boolean }> | null;
      }>(
        `${traitsBaseSql}
         SELECT
           (SELECT count(*)::int FROM updated) AS updated_count,
           coalesce((
             SELECT jsonb_agg(jsonb_build_object(
               'profile_id', r.profile_id,
               'email_subscribed', r.email_subscribed,
               'analytics_subscribed', r.analytics_subscribed
             ))
             FROM reconciled r
             WHERE r.email_subscribed OR r.analytics_subscribed
           ), '[]'::jsonb) AS subscribed`,
        [workspaceId, nowIso, d30Iso, d90Iso],
      );
      profilesTraitsUpdated = traitsRes.rows[0]?.updated_count ?? 0;
      for (const r of traitsRes.rows[0]?.subscribed ?? []) {
        const pid = String(r.profile_id);
        if (r.email_subscribed) marketingSubscribed.add(pid);
        if (r.analytics_subscribed) analyticsSubscribed.add(pid);
      }
    } else {
      const traitsRes = await client.query<{ updated_count: number }>(
        `${traitsBaseSql}
         SELECT count(*)::int AS updated_count FROM updated`,
        [workspaceId, nowIso, d30Iso, d90Iso],
      );
      profilesTraitsUpdated = traitsRes.rows[0]?.updated_count ?? 0;
    }

    const audRes = await client.query<SavedAudienceRow>(
      "SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id = $1::uuid ORDER BY created_at ASC",
      [workspaceId],
    );
    const orderedAudiences = planWorkspaceAudiences(audRes.rows, graph, workspaceId, nowIso);
    if (orderedAudiences.length) {
      const validIds = orderedAudiences.filter((aud) => aud.compiled).map((aud) => aud.audienceId);
      await client.query(`UPDATE cdp_audiences SET graph_usable = audience_id = ANY($2::uuid[])
        WHERE workspace_id = $1::uuid AND graph_usable <> (audience_id = ANY($2::uuid[]))`, [workspaceId, validIds]);
    }

    let audienceEntries = 0;
    let audienceExits = 0;
    const transitions: AudienceTransitions[] = [];

    for (const aud of orderedAudiences) {
      const baseParams = aud.compiled ? [...aud.compiled.params] : [];
      const pWs = baseParams.length + 1;
      const pAud = baseParams.length + 2;
      const pNow = baseParams.length + 3;
      const matchedSql = aud.compiled ? aud.compiled.sql : "SELECT NULL::uuid AS profile_id WHERE FALSE";

      // Compute membership diff and update only changed `audiences_cache` rows inside one Postgres CTE,
      // returning only entered/exited transitions instead of streaming all workspace profiles to Node.
      const diffRes = await client.query<{ profile_id: string; is_now: boolean }>(
        `WITH matched AS (${matchedSql}),
         delta AS (
           SELECT p.profile_id,
                  (m.profile_id IS NOT NULL) AS is_now,
                  coalesce((p.previous_audiences_cache ->> $${pAud})::boolean, (p.audiences_cache ->> $${pAud})::boolean, false) AS was_before,
                  coalesce((p.audiences_cache ->> $${pAud})::boolean, false) AS is_active
           FROM cdp_profiles p
           LEFT JOIN matched m ON m.profile_id = p.profile_id
           WHERE p.workspace_id = $${pWs}::uuid
             AND (
               ((m.profile_id IS NOT NULL) <> coalesce((p.previous_audiences_cache ->> $${pAud})::boolean, (p.audiences_cache ->> $${pAud})::boolean, false))
               OR ((m.profile_id IS NOT NULL) AND NOT coalesce((p.audiences_cache ->> $${pAud})::boolean, false))
             )
         ),
         updated AS (
           UPDATE cdp_profiles p
           SET audiences_cache = coalesce(p.audiences_cache, '{}'::jsonb) || jsonb_build_object($${pAud}::text, d.is_now),
               updated_at = $${pNow}::timestamptz
           FROM delta d
           WHERE p.workspace_id = $${pWs}::uuid
             AND p.profile_id = d.profile_id
             AND ((d.is_now AND NOT d.is_active) OR (NOT d.is_now AND d.was_before))
         )
         SELECT profile_id, is_now
         FROM delta
         WHERE is_now <> was_before`,
        [...baseParams, workspaceId, aud.audienceId, nowIso],
      );
      transitions.push({
        audienceId: aud.audienceId,
        audienceName: aud.name,
        entered: diffRes.rows.filter((row) => row.is_now).map((row) => String(row.profile_id)),
        exited: diffRes.rows.filter((row) => !row.is_now).map((row) => String(row.profile_id)),
      });

      for (const row of diffRes.rows) {
        const pid = String(row.profile_id);
        if (row.is_now) audienceEntries += 1;
        else audienceExits += 1;
        if (!emitEvents) continue;
        const event = cohortTransitionEvent(
          { entered: row.is_now, audienceId: aud.audienceId, audienceName: aud.name, profileId: pid },
          { marketing: marketingSubscribed.has(pid), analytics: analyticsSubscribed.has(pid) },
          nowIso,
        );
        if (event) cohortEventsToEmit.push(event);
      }
    }

    await client.query(`UPDATE cdp_profiles SET previous_audiences_cache = NULL
      WHERE workspace_id = $1::uuid AND previous_audiences_cache IS NOT NULL`, [workspaceId]);
    const restored = version > 0 && (await client.query(
      "UPDATE cdp_data_graphs SET audiences_ready = true WHERE workspace_id = $1::uuid AND NOT audiences_ready", [workspaceId],
    )).rowCount === 1;

    await reconcileCohorts(client, deps, workspaceId, graph, nowIso);
    // In this transaction, so a committed audience transition and the journey runs it starts cannot part.
    const txDb = drizzle(client) as unknown as Db;
    const journeysEnrolled = await enrollAudienceTransitions(txDb, workspaceId, transitions, nowIso);

    if (options.emitCohortEvents) await insertCohortOutbox(client, workspaceId, nowIso, cohortEventsToEmit);

    return {
      restored,
      profilesTraitsUpdated,
      audiencesEvaluated: orderedAudiences.length,
      audienceEntries,
      audienceExits,
      journeysEnrolled,
    };
  });

  if (summary.restored || summary.profilesTraitsUpdated || summary.audienceEntries || summary.audienceExits) {
    invalidateProfileDecisionCache(workspaceId, { settle: false });
  }
  const cohortEventsEmitted = options.emitCohortEvents ? await flushCohortOutbox(deps, workspaceId) : 0;

  return {
    workspace_id: workspaceId,
    as_of: nowIso,
    profiles_traits_updated: summary.profilesTraitsUpdated,
    audiences_evaluated: summary.audiencesEvaluated,
    audience_entries: summary.audienceEntries,
    audience_exits: summary.audienceExits,
    cohort_events_emitted: cohortEventsEmitted,
    journeys_enrolled: summary.journeysEnrolled,
  };
}

export async function flushCohortOutbox(deps: Deps, workspaceId: string, limit = 500): Promise<number> {
  return runWithWorkspaceScope(workspaceId, async () => {
    const pendingRes = await deps.db.execute<{ event_id: string; payload_json: Record<string, unknown> }>(
      sql`SELECT event_id, payload_json
          FROM cdp_cohort_outbox
          WHERE workspace_id = ${workspaceId}::uuid AND sync_id IS NULL AND delivered_at IS NULL
          ORDER BY created_at ASC, event_id ASC
          LIMIT ${Math.max(1, Math.min(2_000, limit))}`,
    );
    if (pendingRes.rows.length === 0) return 0;

    const src = await ensureCohortSource(deps, workspaceId);
    const nowIso = nowOf(deps).toISOString();
    let emitted = 0;

    for (let i = 0; i < pendingRes.rows.length; i += COHORT_INGEST_CHUNK_SIZE) {
      const slice = pendingRes.rows.slice(i, i + COHORT_INGEST_CHUNK_SIZE);
      const payloads = slice.map((r) => r.payload_json);
      const results = await ingestRaw(deps, { ...src, userIdKind: "profile" }, payloads, {});
      const deliveredIds: string[] = [];
      for (let j = 0; j < slice.length; j++) {
        const r = results[j];
        if (!r) continue;
        if (r.status === "accepted") emitted += 1;
        deliveredIds.push(String(slice[j]!.event_id));
      }
      if (deliveredIds.length > 0) {
        const pgIds = sql`ARRAY[${sql.join(deliveredIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
        await deps.db.execute(
          sql`UPDATE cdp_cohort_outbox
              SET delivered_at = ${nowIso}::timestamptz, attempts = attempts + 1
              WHERE workspace_id = ${workspaceId}::uuid AND event_id = ANY(${pgIds}) AND sync_id IS NULL AND delivered_at IS NULL`,
        );
      }
    }
    return emitted;
  });
}
