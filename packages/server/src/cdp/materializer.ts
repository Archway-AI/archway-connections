// Set-Based SQL Computed Traits & Audience Materializer + Real-Time Cohort Diff Sync (`audience_entered` / `audience_exited`).
// Keeps set operations directly in Postgres 18 (zero per-profile N+1 round trips), serializes per workspace via
// transaction-scoped advisory locks, topologically orders dependent `audience_ref` segments, reconciles router
// `consent_withdrawals` alongside `cdp_consent_ledger`, and chunks cohort diff events cleanly into Connections' router.
import { randomUUID } from "node:crypto";
import {
  AudienceIRSchema,
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
  PostgresWarehouseDriver,
} from "@archwayai/connections-cdp";
import type { AudienceCondition, AudienceIR } from "@archwayai/connections-cdp";
import { and, eq, isNull } from "drizzle-orm";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { sources } from "../db/schema.ts";
import { ingestRaw } from "../ingest.ts";

const COHORT_SYSTEM_SOURCE_NAME = "__archway_cdp_cohorts";
const COHORT_INGEST_CHUNK_SIZE = 100;

export interface MaterializeResult {
  readonly workspace_id: string;
  readonly as_of: string;
  readonly profiles_traits_updated: number;
  readonly audiences_evaluated: number;
  readonly audience_entries: number;
  readonly audience_exits: number;
  readonly cohort_events_emitted: number;
}

type PgPoolClientLike = {
  query: <T>(text: string, values?: readonly unknown[]) => Promise<{ rows: T[] }>;
  release: () => void;
};

type PgPoolLike = {
  connect: () => Promise<PgPoolClientLike>;
};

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

function collectAudienceRefs(node: AudienceCondition, out: Set<string>): void {
  if (node.kind === "audience_ref") {
    out.add(node.audienceId.toLowerCase());
    return;
  }
  if (node.kind === "group") {
    for (const child of node.children) collectAudienceRefs(child, out);
  } else if (node.kind === "relation" && node.where) {
    collectAudienceRefs(node.where, out);
  }
}

interface ParsedAudienceRow {
  readonly audienceId: string;
  readonly name: string;
  readonly ir: AudienceIR;
}

/** Kahn topological sort over `audience_ref` dependencies (cycles fall back deterministically to creation order). */
function topoSortAudiences(rows: readonly ParsedAudienceRow[]): ParsedAudienceRow[] {
  const byId = new Map<string, ParsedAudienceRow>();
  const orderIdx = new Map<string, number>();
  rows.forEach((r, i) => {
    const id = r.audienceId.toLowerCase();
    byId.set(id, r);
    orderIdx.set(id, i);
  });

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [id] of byId) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const [id, row] of byId) {
    const refs = new Set<string>();
    collectAudienceRefs(row.ir.root, refs);
    for (const ref of refs) {
      if (ref !== id && byId.has(ref)) {
        inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
        dependents.get(ref)!.push(id);
      }
    }
  }

  const ready: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) ready.push(id);
  }
  ready.sort((a, b) => (orderIdx.get(a) ?? 0) - (orderIdx.get(b) ?? 0));

  const sorted: ParsedAudienceRow[] = [];
  const visited = new Set<string>();
  while (ready.length > 0) {
    const cur = ready.shift()!;
    visited.add(cur);
    sorted.push(byId.get(cur)!);
    for (const dep of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(dep) ?? 1) - 1;
      inDegree.set(dep, nextDeg);
      if (nextDeg === 0) {
        ready.push(dep);
        ready.sort((a, b) => (orderIdx.get(a) ?? 0) - (orderIdx.get(b) ?? 0));
      }
    }
  }
  for (const r of rows) {
    const id = r.audienceId.toLowerCase();
    if (!visited.has(id)) sorted.push(r);
  }
  return sorted;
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
  const driver = new PostgresWarehouseDriver();
  const cohortEventsToEmit: Record<string, unknown>[] = [];

  const pool = (deps.db as unknown as { $client: PgPoolLike }).$client;
  const client = await pool.connect();
  let inTx = false;
  let summary: {
    profilesTraitsUpdated: number;
    audiencesEvaluated: number;
    audienceEntries: number;
    audienceExits: number;
  };

  try {
    await client.query("BEGIN");
    inTx = true;
    // Serialize concurrent materializer invocations for the same workspace cleanly.
    const lockKey = `cdp:materialize:${workspaceId.toLowerCase()}`;
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);

    // 1. Set-based SQL Computed Traits update directly inside Postgres 18, reconciling router `consent_withdrawals`!
    const traitsRes = await client.query<{
      profile_id: string;
      email_subscribed: boolean;
      analytics_subscribed: boolean;
    }>(
      `WITH order_agg AS (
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
       email_consent AS (
         SELECT DISTINCT ON (profile_id) profile_id, status, effective_at
         FROM cdp_consent_ledger
         WHERE workspace_id = $1::uuid
           AND channel = 'email'
           AND purpose = 'marketing'
           AND effective_at <= $2::timestamptz
         ORDER BY profile_id, effective_at DESC
       ),
       analytics_consent AS (
         SELECT DISTINCT ON (profile_id) profile_id, status, effective_at
         FROM cdp_consent_ledger
         WHERE workspace_id = $1::uuid
           AND channel = 'analytics'
           AND purpose = 'analytics'
           AND effective_at <= $2::timestamptz
         ORDER BY profile_id, effective_at DESC
       ),
       reconciled AS (
         SELECT p2.profile_id,
                coalesce(o.orders_count, 0) AS orders_count,
                coalesce(o.ltv_minor, 0) AS ltv_minor,
                coalesce(o.ltv_90d_minor, 0) AS ltv_90d_minor,
                coalesce(o.orders_30d, 0) AS orders_30d,
                (
                  p2.suppressed_at IS NULL
                  AND c.status = 'subscribed'
                  AND NOT EXISTS (
                    SELECT 1 FROM consent_withdrawals cw
                    WHERE cw.workspace_id = p2.workspace_id
                      AND cw.effective_at <= $2::timestamptz
                      AND cw.effective_at >= c.effective_at
                      AND cw.scope IN ('denied', 'unknown', 'analytics')
                      AND (
                        cw.person_key = 'uid:' || lower(p2.profile_id::text)
                        OR EXISTS (
                          SELECT 1 FROM cdp_identities ci
                          WHERE ci.workspace_id = p2.workspace_id
                            AND ci.profile_id = p2.profile_id
                            AND cw.person_key = CASE ci.id_type
                              WHEN 'email_hash' THEN 'em:' || ci.id_value_norm
                              WHEN 'phone_hash' THEN 'ph:' || ci.id_value_norm
                              WHEN 'instance_id' THEN 'iid:' || ci.id_value_norm
                              ELSE 'uid:' || ci.id_value_norm
                            END
                        )
                      )
                  )
                ) AS email_subscribed,
                (
                  p2.suppressed_at IS NULL
                  AND ac.status = 'subscribed'
                  AND NOT EXISTS (
                    SELECT 1 FROM consent_withdrawals cw
                    WHERE cw.workspace_id = p2.workspace_id
                      AND cw.effective_at <= $2::timestamptz
                      AND cw.effective_at > ac.effective_at
                      AND cw.scope IN ('denied', 'unknown')
                      AND (
                        cw.person_key = 'uid:' || lower(p2.profile_id::text)
                        OR EXISTS (
                          SELECT 1 FROM cdp_identities ci
                          WHERE ci.workspace_id = p2.workspace_id
                            AND ci.profile_id = p2.profile_id
                            AND cw.person_key = CASE ci.id_type
                              WHEN 'email_hash' THEN 'em:' || ci.id_value_norm
                              WHEN 'phone_hash' THEN 'ph:' || ci.id_value_norm
                              WHEN 'instance_id' THEN 'iid:' || ci.id_value_norm
                              ELSE 'uid:' || ci.id_value_norm
                            END
                        )
                      )
                  )
                ) AS analytics_subscribed
         FROM cdp_profiles p2
         LEFT JOIN order_agg o ON o.profile_id = p2.profile_id
         LEFT JOIN email_consent c ON c.profile_id = p2.profile_id
         LEFT JOIN analytics_consent ac ON ac.profile_id = p2.profile_id
         WHERE p2.workspace_id = $1::uuid
       )
       UPDATE cdp_profiles p
       SET traits_cache = coalesce(p.traits_cache, '{}'::jsonb) || jsonb_build_object(
             'orders_count', r.orders_count,
             'ltv_minor', r.ltv_minor,
             'ltv_90d_minor', r.ltv_90d_minor,
             'orders_30d', r.orders_30d,
             'email_subscribed', r.email_subscribed
           ),
           updated_at = $2::timestamptz
       FROM reconciled r
       WHERE p.workspace_id = $1::uuid
         AND p.profile_id = r.profile_id
       RETURNING p.profile_id, r.email_subscribed, r.analytics_subscribed`,
      [workspaceId, nowIso, d30Iso, d90Iso],
    );

    // Track ONLY positive opt-in consent per profile: never fabricate `analytics` for suppressed or zero-ledger profiles!
    const marketingSubscribed = new Set<string>();
    const analyticsSubscribed = new Set<string>();
    for (const r of traitsRes.rows) {
      const pid = String(r.profile_id);
      if (r.email_subscribed) marketingSubscribed.add(pid);
      if (r.analytics_subscribed) analyticsSubscribed.add(pid);
    }

    // 2. Evaluate all saved audiences in topological dependency order and compute exact per-profile diffs!
    const audRes = await client.query<{ audience_id: string; name: string; ir_json: unknown }>(
      "SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id = $1::uuid ORDER BY created_at ASC",
      [workspaceId],
    );
    const parsedAudiences: ParsedAudienceRow[] = [];
    for (const aud of audRes.rows) {
      const parsedIr = AudienceIRSchema.safeParse(aud.ir_json);
      if (!parsedIr.success) continue;
      parsedAudiences.push({
        audienceId: String(aud.audience_id),
        name: String(aud.name),
        ir: parsedIr.data,
      });
    }
    const orderedAudiences = topoSortAudiences(parsedAudiences);

    let audienceEntries = 0;
    let audienceExits = 0;

    for (const aud of orderedAudiences) {
      const compiled = driver.compileAudience(
        { ...aud.ir, workspaceId },
        DEFAULT_COMMERCE_SCHEMA_GRAPH,
        { context: "internal_personalization", nowIso, reconcileConsentWithdrawals: true },
      );
      const matchedRes = await client.query<{ profile_id: string }>(compiled.sql, [...compiled.params]);
      const matchedSet = new Set(matchedRes.rows.map((r) => String(r.profile_id)));

      const prevRes = await client.query<{ profile_id: string; prev_member: boolean }>(
        `SELECT profile_id, coalesce((audiences_cache ->> $2)::boolean, false) AS prev_member
         FROM cdp_profiles
         WHERE workspace_id = $1::uuid`,
        [workspaceId, aud.audienceId],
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
        // Single `uuid[]` bound parameter avoids PostgreSQL's 65,535-parameter limit on large cohorts.
        await client.query(
          `UPDATE cdp_profiles
           SET audiences_cache = coalesce(audiences_cache, '{}'::jsonb) || jsonb_build_object($1::text, true),
               updated_at = $2::timestamptz
           WHERE workspace_id = $3::uuid AND profile_id = ANY($4::uuid[])`,
          [aud.audienceId, nowIso, workspaceId, enteredIds],
        );
        audienceEntries += enteredIds.length;
        if (options.emitCohortEvents) {
          for (const pid of enteredIds) {
            const scope = marketingSubscribed.has(pid) ? "marketing" : analyticsSubscribed.has(pid) ? "analytics" : null;
            if (!scope) continue;
            cohortEventsToEmit.push({
              event_id: `cohort_in_${aud.audienceId.slice(0, 8)}_${pid.slice(0, 8)}_${randomUUID().slice(0, 8)}`,
              type: "track",
              event_name: "audience_entered",
              occurred_at: nowIso,
              identity: { user_id: pid },
              consent: { scope },
              properties: { audience_id: aud.audienceId, audience_name: aud.name },
            });
          }
        }
      }

      if (exitedIds.length > 0) {
        await client.query(
          `UPDATE cdp_profiles
           SET audiences_cache = coalesce(audiences_cache, '{}'::jsonb) || jsonb_build_object($1::text, false),
               updated_at = $2::timestamptz
           WHERE workspace_id = $3::uuid AND profile_id = ANY($4::uuid[])`,
          [aud.audienceId, nowIso, workspaceId, exitedIds],
        );
        audienceExits += exitedIds.length;
        if (options.emitCohortEvents) {
          for (const pid of exitedIds) {
            const scope = marketingSubscribed.has(pid) ? "marketing" : analyticsSubscribed.has(pid) ? "analytics" : null;
            if (!scope) continue;
            cohortEventsToEmit.push({
              event_id: `cohort_out_${aud.audienceId.slice(0, 8)}_${pid.slice(0, 8)}_${randomUUID().slice(0, 8)}`,
              type: "track",
              event_name: "audience_exited",
              occurred_at: nowIso,
              identity: { user_id: pid },
              consent: { scope },
              properties: { audience_id: aud.audienceId, audience_name: aud.name },
            });
          }
        }
      }
    }

    await client.query("COMMIT");
    inTx = false;
    summary = {
      profilesTraitsUpdated: traitsRes.rows.length,
      audiencesEvaluated: orderedAudiences.length,
      audienceEntries,
      audienceExits,
    };
  } catch (err) {
    if (inTx) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  let cohortEventsEmitted = 0;
  if (options.emitCohortEvents && cohortEventsToEmit.length > 0) {
    const src = await ensureCohortSource(deps, workspaceId);
    for (let i = 0; i < cohortEventsToEmit.length; i += COHORT_INGEST_CHUNK_SIZE) {
      const chunk = cohortEventsToEmit.slice(i, i + COHORT_INGEST_CHUNK_SIZE);
      const results = await ingestRaw(deps, src, chunk, {});
      cohortEventsEmitted += results.filter((r) => r.status === "accepted").length;
    }
  }

  return {
    workspace_id: workspaceId,
    as_of: nowIso,
    profiles_traits_updated: summary.profilesTraitsUpdated,
    audiences_evaluated: summary.audiencesEvaluated,
    audience_entries: summary.audienceEntries,
    audience_exits: summary.audienceExits,
    cohort_events_emitted: cohortEventsEmitted,
  };
}
