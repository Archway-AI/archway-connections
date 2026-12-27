// The body of a worker process: loop, ops server, graceful shutdown. `worker-main.ts` runs it with the real adapters; the chaos harness runs it with fake vendors.
import { alertConfigFromEnv, evaluateAlerts } from "./alerts.ts";
import { HttpCampaignsChannelActionPort } from "./cdp/campaigns-channel-port.ts";
import { runDueCohortSyncs } from "./cdp/cohort-sync.ts";
import { runDateJourneySweep } from "./cdp/journey-enroll.ts";
import { newJourneyWorkerId, runJourneyWorkerCycle } from "./cdp/journey-worker.ts";
import { materializeWorkspaceCdp } from "./cdp/materializer.ts";
import { computeScores } from "./cdp/scores.ts";
import { runWithSystemScope } from "./db/client.ts";
import { workspaces } from "./db/schema.ts";
import { runDueRetlSyncs } from "./retl/scheduler.ts";
import { exportDeliveryLog } from "./sinks/clickhouse-log.ts";
import { clickHouseFromEnv } from "./sinks/env.ts";
import { numFromEnv, workerOptionsFromEnv } from "./config.ts";
import { pruneOnce, retentionFromEnv } from "./lifecycle.ts";
import type { Deps } from "./deps.ts";
import { errorFacts } from "./safe-error.ts";
import { startOpsServer } from "./ops-server.ts";
import { PgWakeupListener } from "./pg-wakeup.ts";
import { newWorkerState, workerLoop } from "./worker.ts";

export async function runWorkerProcess(deps: Deps, close: () => Promise<void>, env: Record<string, string | undefined> = process.env): Promise<void> {
  const opts = workerOptionsFromEnv(env);
  const state = newWorkerState();
  const abort = new AbortController();
  const sendAbort = new AbortController();
  const graceMs = numFromEnv(env, "WORKER_SHUTDOWN_GRACE_MS") ?? 30_000;
  const ops = await startOpsServer(deps, state, deps.metrics!, {
    port: numFromEnv(env, "WORKER_METRICS_PORT") ?? 9464, host: env.WORKER_METRICS_HOST,
    pollMs: opts.pollMs, maxIdlePollMs: opts.maxIdlePollMs,
  });

  // Alerts, retention, log export, rETL, and optional CDP loops run as non-overlapping timeout chains so slow cycles never stack up.
  const activeTimers = new Set<NodeJS.Timeout>();
  const scheduleNonOverlapping = (intervalMs: number, fn: () => Promise<void>) => {
    const scheduleNext = () => {
      if (abort.signal.aborted) return;
      const handle = setTimeout(async () => {
        activeTimers.delete(handle);
        if (abort.signal.aborted) return;
        try {
          await fn();
        } finally {
          scheduleNext();
        }
      }, intervalMs);
      handle.unref();
      activeTimers.add(handle);
    };
    scheduleNext();
  };

  if (deps.notifier) {
    scheduleNonOverlapping(numFromEnv(env, "ALERT_INTERVAL_MS") ?? 30_000, async () => {
      await evaluateAlerts(deps, alertConfigFromEnv(env)).catch((e: unknown) => deps.log?.({ level: "warn", msg: "alert evaluation failed", ...errorFacts(e) }));
    });
  }
  const pruneEvery = numFromEnv(env, "PRUNE_INTERVAL_MS");
  if (pruneEvery) {
    scheduleNonOverlapping(pruneEvery, async () => {
      await pruneOnce(deps, retentionFromEnv(env), { maxBatches: 50 }).catch((e: unknown) => deps.log?.({ level: "warn", msg: "prune failed", ...errorFacts(e) }));
    });
  }
  // Copy the delivery log to ClickHouse every CLICKHOUSE_LOG_EXPORT_INTERVAL_MS (opt-in; enable it on one worker, a second one only repeats idempotent inserts).
  const exportEvery = numFromEnv(env, "CLICKHOUSE_LOG_EXPORT_INTERVAL_MS");
  if (exportEvery && env.CLICKHOUSE_URL) {
    scheduleNonOverlapping(exportEvery, async () => {
      await exportDeliveryLog(deps.db, clickHouseFromEnv(env), { maxBatches: 20 }).catch((e: unknown) => deps.log?.({ level: "warn", msg: "delivery log export failed", ...errorFacts(e) }));
    });
  }
  // Scheduled Reverse ETL poller (opt-in via RETL_POLL_INTERVAL_MS; safe across multiple workers via fenced retl_syncs leases).
  const retlEvery = numFromEnv(env, "RETL_POLL_INTERVAL_MS");
  if (retlEvery) {
    scheduleNonOverlapping(Math.max(5_000, retlEvery), async () => {
      await runDueRetlSyncs(deps).catch((e: unknown) => deps.log?.({ level: "warn", msg: "scheduled retl poll failed", ...errorFacts(e) }));
    });
  }
  // Optional CDP JourneyEngine timer worker & SQL traits/audiences materializer (runs ONLY when deps.cdpEnabled === true).
  if (deps.cdpEnabled) {
    const journeyEvery = numFromEnv(env, "CDP_JOURNEY_POLL_INTERVAL_MS");
    if (journeyEvery) {
      const journeyWorkerId = newJourneyWorkerId();
      const channelPort = new HttpCampaignsChannelActionPort({
        db: deps.db,
        ...(env.CAMPAIGNS_BASE_URL ? { campaignsBaseUrl: env.CAMPAIGNS_BASE_URL } : {}),
        ...(env.CAMPAIGNS_ADMIN_KEY ? { campaignsAdminKey: env.CAMPAIGNS_ADMIN_KEY } : {}),
        fetch: deps.fetch,
        shadowFence: deps.shadowFence,
      });
      scheduleNonOverlapping(Math.max(1_000, journeyEvery), async () => {
        await runJourneyWorkerCycle(deps, { workerId: journeyWorkerId, channelPort }).catch((e: unknown) => deps.log?.({ level: "warn", msg: "cdp journey cycle failed", ...errorFacts(e) }));
      });
    }
    const materializeEvery = numFromEnv(env, "CDP_MATERIALIZE_INTERVAL_MS");
    if (materializeEvery) {
      const emitCohorts = env.CDP_EMIT_COHORT_EVENTS === "1" || env.CDP_EMIT_COHORT_EVENTS === "true";
      scheduleNonOverlapping(Math.max(10_000, materializeEvery), async () => {
        try {
          const allWs = await runWithSystemScope(() => deps.db.select({ id: workspaces.id }).from(workspaces));
          for (const ws of allWs) {
            if (abort.signal.aborted) break;
            try {
              await materializeWorkspaceCdp(deps, ws.id, { emitCohortEvents: emitCohorts });
            } catch (e: unknown) {
              deps.log?.({ level: "warn", msg: "cdp materialize workspace failed", workspace_id: ws.id, ...errorFacts(e) });
            }
          }
        } catch (e: unknown) {
          deps.log?.({ level: "warn", msg: "cdp materialize failed", ...errorFacts(e) });
        }
      });
    }
  }

  startScoresRefresh(deps, env, abort.signal, scheduleNonOverlapping);
  startCdpSchedules(deps, env, scheduleNonOverlapping);

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) { console.log(JSON.stringify({ msg: "second signal, exiting now", signal })); process.exit(1); }
    stopping = true;
    state.stopping = true;
    console.log(JSON.stringify({ msg: "worker stopping", signal, graceMs }));
    abort.abort();
    setTimeout(() => sendAbort.abort(), graceMs).unref();
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));
  console.log(JSON.stringify({ msg: "archway-connections worker started", metrics_port: (ops.address() as { port: number }).port }));
  const wakeup = opts.maxIdlePollMs !== undefined && env.DATABASE_URL
    ? new PgWakeupListener(env.DATABASE_URL, abort.signal, (e) =>
        deps.log?.({ level: "warn", msg: "pg wakeup listener disconnected", ...errorFacts(e) }),
      )
    : undefined;
  try {
    await workerLoop(deps, { ...opts, wakeup, state, signal: abort.signal, sendSignal: sendAbort.signal });
  } finally {
    abort.abort();
    await wakeup?.close();
    for (const t of activeTimers) clearTimeout(t);
    activeTimers.clear();
    await new Promise<void>((r) => ops.close(() => r()));
    await close();
  }
  console.log(JSON.stringify({ msg: "worker stopped" }));
}

/** An opt-in CDP interval: unset, zero, negative, or CDP off means the job does not run. Shorter than `minMs` runs every `minMs`. */
function cdpIntervalMs(env: Record<string, string | undefined>, name: string, cdpEnabled: boolean, minMs: number): number | undefined {
  const every = numFromEnv(env, name);
  return cdpEnabled && every !== undefined && every > 0 ? Math.max(minMs, every) : undefined;
}

/** CDP_SCORES_INTERVAL_MS turns the scheduled score refresh on. */
export function scoresRefreshIntervalMs(env: Record<string, string | undefined>, cdpEnabled: boolean): number | undefined {
  return cdpIntervalMs(env, "CDP_SCORES_INTERVAL_MS", cdpEnabled, 10_000);
}

/**
 * Opt-in CDP jobs, each turned on by its interval variable. Both are safe on several workers: cohort syncs hold fenced
 * leases, and the date sweep enrolls each profile once per date property and day.
 */
export const CDP_SCHEDULES: readonly { readonly env: string; readonly minMs: number; readonly run: (deps: Deps) => Promise<unknown> }[] = [
  { env: "CDP_COHORT_SYNC_INTERVAL_MS", minMs: 10_000, run: runDueCohortSyncs },
  { env: "CDP_JOURNEY_DATE_SWEEP_INTERVAL_MS", minMs: 60_000, run: runDateJourneySweep },
];

/** Schedules the CDP jobs whose interval is set. Returns the variables of the jobs it scheduled. */
export function startCdpSchedules(
  deps: Deps,
  env: Record<string, string | undefined>,
  schedule: (intervalMs: number, run: () => Promise<void>) => void,
  schedules = CDP_SCHEDULES,
): string[] {
  const started: string[] = [];
  for (const job of schedules) {
    const every = cdpIntervalMs(env, job.env, deps.cdpEnabled === true, job.minMs);
    if (every === undefined) continue;
    schedule(every, async () => {
      await job.run(deps).catch((e: unknown) => deps.log?.({ level: "warn", msg: "cdp scheduled job failed", job: job.env, ...errorFacts(e) }));
    });
    started.push(job.env);
  }
  return started;
}

interface ScoresRefreshHooks {
  readonly workspaceIds?: () => Promise<string[]>;
  readonly compute?: (deps: Deps, workspaceId: string) => Promise<unknown>;
}

/** Recomputes the CDP scores of every workspace in turn. One workspace failing is logged and does not stop the rest. */
export async function refreshWorkspaceScores(
  deps: Deps,
  signal: AbortSignal,
  { workspaceIds = async () => (await runWithSystemScope(() => deps.db.select({ id: workspaces.id }).from(workspaces))).map((w) => w.id), compute = computeScores }: ScoresRefreshHooks = {},
): Promise<{ refreshed: number; failed: number }> {
  const result = { refreshed: 0, failed: 0 };
  let ids: string[];
  try {
    ids = await workspaceIds();
  } catch (e: unknown) {
    deps.log?.({ level: "warn", msg: "cdp scores refresh could not list workspaces", ...errorFacts(e) });
    return result;
  }
  for (const id of ids) {
    if (signal.aborted) break;
    try {
      await compute(deps, id);
      result.refreshed++;
    } catch (e: unknown) {
      result.failed++;
      deps.log?.({ level: "warn", msg: "cdp scores refresh workspace failed", workspace_id: id, ...errorFacts(e) });
    }
  }
  return result;
}

/** Schedules the refresh when CDP_SCORES_INTERVAL_MS asks for it. Returns whether it did. */
export function startScoresRefresh(
  deps: Deps,
  env: Record<string, string | undefined>,
  signal: AbortSignal,
  schedule: (intervalMs: number, run: () => Promise<void>) => void,
  hooks?: ScoresRefreshHooks,
): boolean {
  const every = scoresRefreshIntervalMs(env, deps.cdpEnabled === true);
  if (every === undefined) return false;
  schedule(every, async () => { await refreshWorkspaceScores(deps, signal, hooks); });
  return true;
}
