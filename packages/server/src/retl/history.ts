import { and, desc, eq, gte, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import { retlSyncRuns, retlSyncs, retlSyncTriggers as requests, sources } from "../db/schema.ts";
import { inTransaction, nowOf, type Deps } from "../deps.ts";
import type { RetlSyncRow } from "./runner.ts";

type Sync = Pick<RetlSyncRow, "id" | "workspaceId">;

// Call under the sync lock. Restoring the old configuration must not revive a queued run.
export async function invalidatePendingRun(tx: Deps, sync: Sync) {
  await tx.db.update(requests).set({ stale: true }).where(and(
    eq(requests.workspaceId, sync.workspaceId), eq(requests.syncId, sync.id),
    isNull(requests.runId), eq(requests.stale, false),
  ));
}

function scope(sync: Sync) {
  return and(eq(retlSyncRuns.workspaceId, sync.workspaceId), eq(retlSyncRuns.syncId, sync.id));
}

function attempts(deps: Deps) {
  return deps.db.select({
    run: retlSyncRuns,
    token: retlSyncs.runningToken,
    until: retlSyncs.runningUntil,
    environment: sources.environment,
    kind: sources.kind,
  }).from(retlSyncRuns)
    .innerJoin(retlSyncs, and(eq(retlSyncRuns.syncId, retlSyncs.id), eq(retlSyncRuns.workspaceId, retlSyncs.workspaceId)))
    .innerJoin(sources, and(eq(sources.id, retlSyncs.sourceId), eq(sources.workspaceId, retlSyncs.workspaceId)));
}

// JSONB can hold more than its TypeScript type. Expose only the runner's recorded counts and timing.
const count = z.int().nonnegative();
const runSummary = z.object({
  as_of: z.iso.datetime({ offset: true }).optional(), phase: z.literal("Silent baseline").optional(),
  marketing: count.optional(), held_by_consent: count.optional(), queued_for_test: count.optional(),
  dry_run: z.boolean(), rows_scanned: count, added: count, updated: count, removed: count, unchanged: count,
  events_emitted: count, events_accepted: count, events_rejected: count, duration_ms: count,
}).nullable().catch(null);

function view({ run, token, until, environment, kind }: Awaited<ReturnType<typeof attempts>>[number], now: Date) {
  const expired = !run.finishedAt && (token !== run.leaseToken || !until || until <= now);
  const status = expired ? "expired" : run.status;
  return {
    id: run.id, sync_id: run.syncId, status, trigger: run.trigger,
    started_at: run.startedAt.toISOString(), finished_at: run.finishedAt?.toISOString() ?? null,
    summary: runSummary.parse(run.summary),
    ...(status === "cancelled" ? { warehouse_stop: run.warehouseStop ?? "unconfirmed" } : {}),
    can_cancel: status === "reading" && environment === "test" && kind === "reverse_etl",
  };
}

export async function findRetlSyncs(deps: Deps, workspaceId: string, limit: number, cursor?: string) {
  // Fetch the anchor with the page so membership and pagination use the same snapshot.
  const rows = await deps.db.select({
    id: retlSyncs.id, name: retlSyncs.name, driver: retlSyncs.driver, enabled: retlSyncs.enabled,
    last_run_at: retlSyncs.lastRunAt, last_run_status: retlSyncs.lastRunStatus,
  }).from(retlSyncs).where(and(eq(retlSyncs.workspaceId, workspaceId), cursor ? gte(retlSyncs.id, cursor) : undefined))
    .orderBy(retlSyncs.id).limit(cursor ? limit + 2 : limit + 1);
  if (cursor && rows.shift()?.id !== cursor.toLowerCase()) return null;
  return { syncs: rows.slice(0, limit), next_cursor: rows.length > limit ? rows[limit - 1]!.id : null };
}

export async function listRetlRuns(deps: Deps, sync: Sync, limit: number, cursor?: string) {
  let before: bigint | undefined;
  if (cursor) {
    const [anchor] = await deps.db.select({ position: retlSyncRuns.position }).from(retlSyncRuns)
      .where(and(scope(sync), eq(retlSyncRuns.id, cursor)));
    if (!anchor) return null;
    before = anchor.position;
  }
  const rows = await attempts(deps)
    .where(and(scope(sync), before === undefined ? undefined : lt(retlSyncRuns.position, before)))
    .orderBy(desc(retlSyncRuns.position)).limit(limit + 1);
  const now = nowOf(deps);
  const runs = rows.slice(0, limit).map(row => view(row, now));
  return { runs, next_cursor: rows.length > limit ? runs[limit - 1]!.id : null };
}

export async function getRetlRun(deps: Deps, sync: Sync, id: string) {
  const [row] = await attempts(deps).where(and(scope(sync), eq(retlSyncRuns.id, id)));
  return row && view(row, nowOf(deps));
}

export function cancelRetlRun(deps: Deps, sync: Sync, id: string) {
  return inTransaction(deps, async tx => {
    // Take the same lock as the reading → applying transition before rereading this attempt.
    const target = and(eq(retlSyncs.workspaceId, sync.workspaceId), eq(retlSyncs.id, sync.id));
    await tx.db.select({ id: retlSyncs.id }).from(retlSyncs).where(target).for("update");
    await tx.db.select({ id: retlSyncRuns.id }).from(retlSyncRuns)
      .where(and(scope(sync), eq(retlSyncRuns.id, id))).for("update");
    const run = await getRetlRun(tx, sync, id);
    if (!run || run.status === "cancelled") return run;
    if (!run.can_cancel) return null;
    const now = nowOf(tx);
    await tx.db.update(retlSyncs).set({
      runningToken: null, runningUntil: null, lastRunAt: now, updatedAt: now,
      lastRunStatus: "cancelled", lastRunError: null,
    }).where(target);
    await tx.db.update(retlSyncRuns).set({ status: "cancelled", finishedAt: now })
      .where(and(scope(sync), eq(retlSyncRuns.id, id)));
    return { ...run, status: "cancelled", finished_at: now.toISOString(), can_cancel: false, warehouse_stop: "unconfirmed" };
  });
}
