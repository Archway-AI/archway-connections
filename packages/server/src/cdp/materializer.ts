// Set-Based SQL Computed Traits & Audience Materializer + Real-Time Cohort Diff Sync (`audience_entered` / `audience_exited`).
// Keeps set operations directly in Postgres 18 (zero per-profile N+1 round trips), serializes per workspace via
// transaction-scoped advisory locks, topologically orders dependent `audience_ref` segments, reconciles router
// `consent_withdrawals` alongside `cdp_consent_ledger`, and chunks cohort diff events cleanly into Connections' router.
import { randomUUID } from "node:crypto";
import {
  assertAudienceIrBounds,
  AudienceCompileError,
  AudienceIRSchema,
  PostgresWarehouseDriver,
} from "@archwayai/connections-cdp";
import type { AudienceCondition, AudienceIR, CompiledSql, SchemaGraph } from "@archwayai/connections-cdp";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { sources } from "../db/schema.ts";
import { ingestRaw } from "../ingest.ts";
import { loadDataGraphSnapshot, materializerLockKey } from "./data-graph.ts";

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

export type SavedAudienceRow = { audience_id: string; name: string; ir_json: unknown };

interface ParsedAudienceRow {
  readonly audienceId: string;
  readonly name: string;
  readonly ir: AudienceIR;
}

function topoSortAudiences(rows: readonly ParsedAudienceRow[], requireValidDependencies: boolean): ParsedAudienceRow[] {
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
      if (!requireValidDependencies && (ref === id || !byId.has(ref))) continue;
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      dependents.get(ref)?.push(id);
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
  if (!requireValidDependencies) {
    for (const row of rows) {
      if (!visited.has(row.audienceId.toLowerCase())) sorted.push(row);
    }
  }
  return sorted;
}

/** A refused, missing or cyclic dependency makes its entire dependent definition unavailable. */
export function planWorkspaceAudiences(rows: SavedAudienceRow[], graph: SchemaGraph, workspaceId: string, nowIso: string, requireValidDependencies: boolean) {
  const driver = new PostgresWarehouseDriver();
  const compiledById = new Map<string, CompiledSql>();
  const parsedRows: ParsedAudienceRow[] = [];
  for (const row of rows) {
    try {
      assertAudienceIrBounds(row.ir_json);
      const parsed = AudienceIRSchema.safeParse(row.ir_json);
      if (!parsed.success) continue;
      const compiled = driver.compileAudience({ ...parsed.data, workspaceId }, graph, {
        context: "internal_personalization", nowIso, reconcileConsentWithdrawals: true,
        audienceMemberships: requireValidDependencies ? "rebuilding" : undefined,
      });
      compiledById.set(row.audience_id, compiled);
      parsedRows.push({ audienceId: row.audience_id, name: row.name, ir: parsed.data });
    } catch (err) {
      if (!requireValidDependencies || !(err instanceof AudienceCompileError)) throw err;
    }
  }
  const ordered = topoSortAudiences(parsedRows, requireValidDependencies);
  const planned = ordered.map(({ audienceId, name }) => ({ audienceId, name, compiled: compiledById.get(audienceId) }));
  if (requireValidDependencies) {
    const usable = new Set(ordered.map((row) => row.audienceId));
    for (const row of rows) {
      if (!usable.has(row.audience_id)) planned.push({ audienceId: row.audience_id, name: row.name, compiled: undefined });
    }
  }
  return planned;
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
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [materializerLockKey(workspaceId)]);
    const { graph, version } = await loadDataGraphSnapshot(client, workspaceId);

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
         FROM cdp_effective_consent
         WHERE workspace_id = $1::uuid
           AND channel = 'email'
           AND purpose = 'marketing'
           AND effective_at <= $2::timestamptz
         ORDER BY profile_id, effective_at DESC
       ),
       analytics_consent AS (
         SELECT DISTINCT ON (profile_id) profile_id, status, effective_at
         FROM cdp_effective_consent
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
                coalesce(
                  p2.suppressed_at IS NULL
                  AND coalesce(c.status = 'subscribed', false)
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
                  ),
                  false
                ) AS email_subscribed,
                coalesce(
                  p2.suppressed_at IS NULL
                  AND coalesce(ac.status = 'subscribed', false)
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
                  ),
                  false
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
    const audRes = await client.query<SavedAudienceRow>(
      "SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id = $1::uuid ORDER BY created_at ASC",
      [workspaceId],
    );
    const orderedAudiences = planWorkspaceAudiences(audRes.rows, graph, workspaceId, nowIso, version > 0);
    if (version > 0) {
      const validIds = orderedAudiences.filter((aud) => aud.compiled).map((aud) => aud.audienceId);
      await client.query(`UPDATE cdp_audiences SET graph_usable = audience_id = ANY($2::uuid[])
        WHERE workspace_id = $1::uuid AND graph_usable <> (audience_id = ANY($2::uuid[]))`, [workspaceId, validIds]);
    }

    let audienceEntries = 0;
    let audienceExits = 0;

    for (const aud of orderedAudiences) {
      const matchedSet = new Set<string>();
      if (aud.compiled) {
        const matched = await client.query<{ profile_id: string }>(aud.compiled.sql, [...aud.compiled.params]);
        for (const row of matched.rows) matchedSet.add(String(row.profile_id));
      }

      const prevRes = await client.query<{ profile_id: string; prev_member: boolean; active_member: boolean }>(
        `SELECT profile_id,
                coalesce((previous_audiences_cache ->> $2)::boolean, (audiences_cache ->> $2)::boolean, false) AS prev_member,
                coalesce((audiences_cache ->> $2)::boolean, false) AS active_member
         FROM cdp_profiles
         WHERE workspace_id = $1::uuid`,
        [workspaceId, aud.audienceId],
      );

      const enteredIds: string[] = [];
      const exitedIds: string[] = [];
      const activateIds: string[] = [];
      for (const row of prevRes.rows) {
        const pid = String(row.profile_id);
        const isNow = matchedSet.has(pid);
        const wasBefore = Boolean(row.prev_member);
        if (isNow && !wasBefore) enteredIds.push(pid);
        else if (!isNow && wasBefore) exitedIds.push(pid);
        if (isNow && !row.active_member) activateIds.push(pid);
      }

      if (activateIds.length > 0) {
        // Single `uuid[]` bound parameter avoids PostgreSQL's 65,535-parameter limit on large cohorts.
        await client.query(
          `UPDATE cdp_profiles
           SET audiences_cache = coalesce(audiences_cache, '{}'::jsonb) || jsonb_build_object($1::text, true),
               updated_at = $2::timestamptz
           WHERE workspace_id = $3::uuid AND profile_id = ANY($4::uuid[])`,
          [aud.audienceId, nowIso, workspaceId, activateIds],
        );
      }
      if (enteredIds.length > 0) {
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

    if (version > 0) {
      await client.query(`UPDATE cdp_profiles SET previous_audiences_cache = NULL
        WHERE workspace_id = $1::uuid AND previous_audiences_cache IS NOT NULL`, [workspaceId]);
      await client.query("UPDATE cdp_data_graphs SET audiences_ready = true WHERE workspace_id = $1::uuid AND NOT audiences_ready", [workspaceId]);
    }

    // Persist cohort diff events into transactional `cdp_cohort_outbox` INSIDE the same transaction
    // as `audiences_cache` updates so a crash or ingestion outage after COMMIT never loses cohort events.
    if (options.emitCohortEvents && cohortEventsToEmit.length > 0) {
      const evIds = cohortEventsToEmit.map((e) => String(e.event_id));
      const evPayloads = cohortEventsToEmit.map((e) => JSON.stringify(e));
      await client.query(
        `INSERT INTO cdp_cohort_outbox (workspace_id, event_id, payload_json, created_at)
         SELECT $1::uuid, t.eid, t.payload::jsonb, $2::timestamptz
         FROM unnest($3::text[], $4::text[]) AS t(eid, payload)
         ON CONFLICT (workspace_id, event_id) DO NOTHING`,
        [workspaceId, nowIso, evIds, evPayloads],
      );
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

  const cohortEventsEmitted = options.emitCohortEvents ? await flushCohortOutbox(deps, workspaceId) : 0;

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

/**
 * Drains pending `cdp_cohort_outbox` rows into Connections' router via `ingestRaw` in idempotent chunks.
 * Safe to retry after crashes or transient DB/source outages: `events` deduplicates by `(source_id, event_id)`,
 * and rows remain pending until confirmed processed.
 */
export async function flushCohortOutbox(deps: Deps, workspaceId: string, limit = 500): Promise<number> {
  const pendingRes = await deps.db.execute<{ event_id: string; payload_json: Record<string, unknown> }>(
    sql`SELECT event_id, payload_json
        FROM cdp_cohort_outbox
        WHERE workspace_id = ${workspaceId}::uuid AND delivered_at IS NULL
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
      // Accepted, duplicate, and permanent rejections (e.g. person_erased) are terminal; mark delivered.
      deliveredIds.push(String(slice[j]!.event_id));
    }
    if (deliveredIds.length > 0) {
      const pgIds = sql`ARRAY[${sql.join(deliveredIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
      await deps.db.execute(
        sql`UPDATE cdp_cohort_outbox
            SET delivered_at = ${nowIso}::timestamptz, attempts = attempts + 1
            WHERE workspace_id = ${workspaceId}::uuid AND event_id = ANY(${pgIds}) AND delivered_at IS NULL`,
      );
    }
  }
  return emitted;
}
