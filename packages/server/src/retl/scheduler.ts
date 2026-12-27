// Scheduled Reverse ETL Poller: executes due `retl_syncs` (`schedule_minutes IS NOT NULL`) safely across
// multiple workers using `runRetlSync`'s atomic fenced leases.
import { and, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { runWithSystemScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { retlSyncs } from "../db/schema.ts";
import { dependencyBlock, RetlBlocked } from "./dependencies.ts";
import { RetlCancelled, RetlSafeError, runRetlSync } from "./runner.ts";
import type { RetlQueryDriver, RetlRunResult } from "./runner.ts";

export interface ScheduledRetlPollSummary {
  readonly checked: number;
  readonly executed: number;
  readonly skippedRunning: number;
  readonly blocked: readonly RetlBlocked["detail"][];
  readonly failed: number;
  readonly cancelled: number;
  readonly results: readonly RetlRunResult[];
}

export async function runDueRetlSyncs(
  deps: Deps,
  options: { readonly limit?: number; readonly driver?: RetlQueryDriver; readonly maxRows?: number } = {},
): Promise<ScheduledRetlPollSummary> {
  const now = nowOf(deps);
  const nowIso = now.toISOString();
  const limit = Math.max(1, Math.min(50, options.limit ?? 10));

  const due = await runWithSystemScope(() =>
    deps.db
      .select({ id: retlSyncs.id, workspaceId: retlSyncs.workspaceId })
      .from(retlSyncs)
      .where(
        and(
          eq(retlSyncs.enabled, true),
          isNotNull(retlSyncs.scheduleMinutes),
          or(isNull(retlSyncs.runningUntil), lte(retlSyncs.runningUntil, now)),
          or(
            isNull(retlSyncs.lastRunAt),
            sql`${retlSyncs.lastRunAt} + (${retlSyncs.scheduleMinutes} * interval '1 minute') <= ${nowIso}::timestamptz`,
          ),
        ),
      )
      .orderBy(sql`(${dependencyBlock(now)}) IS NOT NULL, ${retlSyncs.lastRunAt} ASC NULLS FIRST, ${retlSyncs.id} ASC`)
      .limit(limit),
  );

  const blocked: RetlBlocked["detail"][] = [];
  const results: RetlRunResult[] = [];
  let skippedRunning = 0;
  let failed = 0;
  let cancelled = 0;
  for (const sync of due) {
    try {
      const res = await runRetlSync(deps, sync.id, {
        workspaceId: sync.workspaceId,
        requireScheduleDue: true,
        observedAt: now,
        ...(options.driver ? { driver: options.driver } : {}),
        ...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
      });
      results.push(res);
    } catch (err) {
      if (err instanceof RetlCancelled) {
        cancelled++;
      } else if (err instanceof RetlBlocked) {
        blocked.push(err.detail);
      } else if (err instanceof RetlSafeError && (err.message.includes("already running") || err.message.includes("not due yet"))) {
        skippedRunning += 1;
      } else {
        failed += 1;
      }
    }
  }

  return {
    checked: due.length,
    executed: results.length,
    skippedRunning,
    blocked,
    failed,
    cancelled,
    results,
  };
}
