// Set-Based SQL Computed Traits & Audience Materializer + Real-Time Cohort Diff Sync (`audience_entered` / `audience_exited`).
// Keeps set operations directly in Postgres 18 (zero per-profile N+1 round trips) and emits canonical cohort
// membership diff events into Connections' own router so all enabled destinations stay synchronized.
import { randomUUID } from "node:crypto";
import {
  AudienceIRSchema,
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
  PostgresWarehouseDriver,
} from "@archwayai/connections-cdp";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { sources } from "../db/schema.ts";
import { ingestRaw } from "../ingest.ts";

const COHORT_SYSTEM_SOURCE_NAME = "__archway_cdp_cohorts";

export interface MaterializeResult {
  readonly workspace_id: string;
  readonly as_of: string;
  readonly profiles_traits_updated: number;
  readonly audiences_evaluated: number;
  readonly audience_entries: number;
  readonly audience_exits: number;
  readonly cohort_events_emitted: number;
}

async function ensureCohortSource(deps: Deps, workspaceId: string) {
  const [existing] = await deps.db
    .select()
    .from(sources)
    .where(and(eq(sources.workspaceId, workspaceId), eq(sources.name, COHORT_SYSTEM_SOURCE_NAME), isNull(sources.disabledAt)))
    .limit(1);
  if (existing) return existing;
  const [created] = await deps.db
    .insert(sources)
    .values({
      workspaceId,
      kind: "reverse_etl",
      name: COHORT_SYSTEM_SOURCE_NAME,
      defaultConsentScope: "analytics",
      environment: "production",
    })
    .returning();
  return created!;
}

/**
 * Recomputes `cdp_profiles.traits_cache` (`orders_count`, `ltv_minor`, `ltv_90d_minor`, `orders_30d`, `email_subscribed`)
 * in ONE set-based Postgres 18 statement, refreshes `cdp_profiles.audiences_cache` for all saved `cdp_audiences`,
 * and optionally emits canonical `audience_entered` / `audience_exited` events to all enabled destinations.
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

  // 1. Set-based SQL Computed Traits update directly inside Postgres 18!
  const traitsRes = await deps.db.execute<{ profile_id: string; email_subscribed: boolean; analytics_denied: boolean }>(
    sql`WITH order_agg AS (
          SELECT profile_id,
                 count(*)::int AS orders_count,
                 coalesce(sum(total_minor), 0)::bigint AS ltv_minor,
                 coalesce(sum(total_minor) FILTER (WHERE created_at >= ${d90Iso}::timestamptz AND created_at <= ${nowIso}::timestamptz), 0)::bigint AS ltv_90d_minor,
                 count(*) FILTER (WHERE created_at >= ${d30Iso}::timestamptz AND created_at <= ${nowIso}::timestamptz)::int AS orders_30d
          FROM commerce_orders
          WHERE workspace_id = ${workspaceId}::uuid
            AND status = 'paid'
            AND created_at <= ${nowIso}::timestamptz
          GROUP BY profile_id
        ),
        email_consent AS (
          SELECT DISTINCT ON (profile_id) profile_id, (status = 'subscribed') AS email_subscribed
          FROM cdp_consent_ledger
          WHERE workspace_id = ${workspaceId}::uuid
            AND channel = 'email'
            AND purpose = 'marketing'
            AND effective_at <= ${nowIso}::timestamptz
          ORDER BY profile_id, effective_at DESC
        ),
        analytics_consent AS (
          SELECT DISTINCT ON (profile_id) profile_id, (status <> 'subscribed') AS analytics_denied
          FROM cdp_consent_ledger
          WHERE workspace_id = ${workspaceId}::uuid
            AND channel = 'analytics'
            AND purpose = 'analytics'
            AND effective_at <= ${nowIso}::timestamptz
          ORDER BY profile_id, effective_at DESC
        )
        UPDATE cdp_profiles p
        SET traits_cache = coalesce(p.traits_cache, '{}'::jsonb) || jsonb_build_object(
              'orders_count', coalesce(o.orders_count, 0),
              'ltv_minor', coalesce(o.ltv_minor, 0),
              'ltv_90d_minor', coalesce(o.ltv_90d_minor, 0),
              'orders_30d', coalesce(o.orders_30d, 0),
              'email_subscribed', (p.suppressed_at IS NULL AND coalesce(c.email_subscribed, false))
            ),
            updated_at = ${nowIso}::timestamptz
        FROM cdp_profiles p2
        LEFT JOIN order_agg o ON o.profile_id = p2.profile_id
        LEFT JOIN email_consent c ON c.profile_id = p2.profile_id
        LEFT JOIN analytics_consent ac ON ac.profile_id = p2.profile_id
        WHERE p.workspace_id = ${workspaceId}::uuid
          AND p2.workspace_id = p.workspace_id
          AND p2.profile_id = p.profile_id
        RETURNING p.profile_id,
                  (p.suppressed_at IS NULL AND coalesce(c.email_subscribed, false)) AS email_subscribed,
                  coalesce(ac.analytics_denied, false) AS analytics_denied`,
  );

  // Preserve each profile's real effective consent scope on cohort diff events so emitting `audience_entered`
  // NEVER falsely downgrades a marketing-subscribed shopper to analytics-only (or emits for analytics-denied users).
  const marketingSubscribed = new Set<string>();
  const analyticsDenied = new Set<string>();
  for (const r of traitsRes.rows) {
    const pid = String(r.profile_id);
    if (r.email_subscribed) marketingSubscribed.add(pid);
    if (r.analytics_denied) analyticsDenied.add(pid);
  }

  // 2. Evaluate all saved audiences and compute exact per-profile enter/exit membership diffs!
  const audRes = await deps.db.execute<{ audience_id: string; name: string; ir_json: unknown }>(
    sql`SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id = ${workspaceId}::uuid ORDER BY created_at ASC`,
  );
  const driver = new PostgresWarehouseDriver();
  const pool = (deps.db as unknown as { $client: { query: <T>(q: string, v: unknown[]) => Promise<{ rows: T[] }> } }).$client;

  let audienceEntries = 0;
  let audienceExits = 0;
  let cohortEventsEmitted = 0;
  const cohortEventsToEmit: Record<string, unknown>[] = [];

  for (const aud of audRes.rows) {
    const parsedIr = AudienceIRSchema.safeParse(aud.ir_json);
    if (!parsedIr.success) continue;
    const compiled = driver.compileAudience(
      { ...parsedIr.data, workspaceId },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      { context: "internal_personalization", nowIso },
    );
    const matchedRes = await pool.query<{ profile_id: string }>(compiled.sql, [...compiled.params]);
    const matchedSet = new Set(matchedRes.rows.map((r) => String(r.profile_id)));

    const prevRes = await deps.db.execute<{ profile_id: string; prev_member: boolean }>(
      sql`SELECT profile_id, coalesce((audiences_cache ->> ${aud.audience_id})::boolean, false) AS prev_member
          FROM cdp_profiles
          WHERE workspace_id = ${workspaceId}::uuid`,
    );

    const enteredIds: string[] = [];
    const exitedIds: string[] = [];
    for (const row of prevRes.rows) {
      const pid = String(row.profile_id);
      const isNow = matchedSet.has(pid);
      const wasBefore = Boolean(row.prev_member);
      if (isNow && !wasBefore) enteredIds.push(pid);
      else if (!isNow && wasBefore) exitedIds.push(pid);
    }

    if (enteredIds.length > 0) {
      const pgIds = sql`ARRAY[${sql.join(enteredIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[]`;
      await deps.db.execute(
        sql`UPDATE cdp_profiles
            SET audiences_cache = coalesce(audiences_cache, '{}'::jsonb) || jsonb_build_object(${aud.audience_id}::text, true),
                updated_at = ${nowIso}::timestamptz
            WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pgIds})`,
      );
      audienceEntries += enteredIds.length;
      if (options.emitCohortEvents) {
        for (const pid of enteredIds) {
          if (analyticsDenied.has(pid) && !marketingSubscribed.has(pid)) continue;
          cohortEventsToEmit.push({
            event_id: `cohort_in_${aud.audience_id.slice(0, 8)}_${pid.slice(0, 8)}_${randomUUID().slice(0, 8)}`,
            type: "track",
            event_name: "audience_entered",
            occurred_at: nowIso,
            identity: { user_id: pid },
            consent: { scope: marketingSubscribed.has(pid) ? "marketing" : "analytics" },
            properties: { audience_id: aud.audience_id, audience_name: aud.name },
          });
        }
      }
    }

    if (exitedIds.length > 0) {
      const pgIds = sql`ARRAY[${sql.join(exitedIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[]`;
      await deps.db.execute(
        sql`UPDATE cdp_profiles
            SET audiences_cache = coalesce(audiences_cache, '{}'::jsonb) || jsonb_build_object(${aud.audience_id}::text, false),
                updated_at = ${nowIso}::timestamptz
            WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${pgIds})`,
      );
      audienceExits += exitedIds.length;
      if (options.emitCohortEvents) {
        for (const pid of exitedIds) {
          if (analyticsDenied.has(pid) && !marketingSubscribed.has(pid)) continue;
          cohortEventsToEmit.push({
            event_id: `cohort_out_${aud.audience_id.slice(0, 8)}_${pid.slice(0, 8)}_${randomUUID().slice(0, 8)}`,
            type: "track",
            event_name: "audience_exited",
            occurred_at: nowIso,
            identity: { user_id: pid },
            consent: { scope: marketingSubscribed.has(pid) ? "marketing" : "analytics" },
            properties: { audience_id: aud.audience_id, audience_name: aud.name },
          });
        }
      }
    }
  }

  if (options.emitCohortEvents && cohortEventsToEmit.length > 0) {
    const src = await ensureCohortSource(deps, workspaceId);
    const results = await ingestRaw(deps, src, cohortEventsToEmit, {});
    cohortEventsEmitted = results.filter((r) => r.status === "accepted").length;
  }

  return {
    workspace_id: workspaceId,
    as_of: nowIso,
    profiles_traits_updated: traitsRes.rows.length,
    audiences_evaluated: audRes.rows.length,
    audience_entries: audienceEntries,
    audience_exits: audienceExits,
    cohort_events_emitted: cohortEventsEmitted,
  };
}
