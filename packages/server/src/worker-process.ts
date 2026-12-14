// The body of a worker process: loop, ops server, graceful shutdown. `worker-main.ts` runs it with the real adapters; the chaos harness runs it with fake vendors.
import { alertConfigFromEnv, evaluateAlerts } from "./alerts.ts";
import { exportDeliveryLog } from "./sinks/clickhouse-log.ts";
import { clickHouseFromEnv } from "./sinks/env.ts";
import { numFromEnv, workerOptionsFromEnv } from "./config.ts";
import { pruneOnce, retentionFromEnv } from "./lifecycle.ts";
import type { Deps } from "./deps.ts";
import { errorFacts } from "./safe-error.ts";
import { startOpsServer } from "./ops-server.ts";
import { newWorkerState, workerLoop } from "./worker.ts";

export async function runWorkerProcess(deps: Deps, close: () => Promise<void>, env: Record<string, string | undefined> = process.env): Promise<void> {
  const opts = workerOptionsFromEnv(env);
  const state = newWorkerState();
  const abort = new AbortController();
  const sendAbort = new AbortController();
  const graceMs = numFromEnv(env, "WORKER_SHUTDOWN_GRACE_MS") ?? 30_000;
  const ops = await startOpsServer(deps, state, deps.metrics!, { port: numFromEnv(env, "WORKER_METRICS_PORT") ?? 9464, host: env.WORKER_METRICS_HOST, pollMs: opts.pollMs });

  // Alerts (when a notifier is set) and retention (when PRUNE_INTERVAL_MS is set) run beside the loop. Both are safe with many workers: alerts claim a row, prune deletes in small batches.
  const timers: NodeJS.Timeout[] = [];
  if (deps.notifier) timers.push(setInterval(() => { evaluateAlerts(deps, alertConfigFromEnv(env)).catch((e: unknown) => deps.log?.({ level: "warn", msg: "alert evaluation failed", ...errorFacts(e) })); }, numFromEnv(env, "ALERT_INTERVAL_MS") ?? 30_000));
  const pruneEvery = numFromEnv(env, "PRUNE_INTERVAL_MS");
  if (pruneEvery) timers.push(setInterval(() => { pruneOnce(deps, retentionFromEnv(env), { maxBatches: 50 }).catch((e: unknown) => deps.log?.({ level: "warn", msg: "prune failed", ...errorFacts(e) })); }, pruneEvery));
  // Copy the delivery log to ClickHouse every CLICKHOUSE_LOG_EXPORT_INTERVAL_MS (opt-in; enable it on one worker, a second one only repeats idempotent inserts).
  const exportEvery = numFromEnv(env, "CLICKHOUSE_LOG_EXPORT_INTERVAL_MS");
  if (exportEvery && env.CLICKHOUSE_URL) timers.push(setInterval(() => { exportDeliveryLog(deps.db, clickHouseFromEnv(env), { maxBatches: 20 }).catch((e: unknown) => deps.log?.({ level: "warn", msg: "delivery log export failed", ...errorFacts(e) })); }, exportEvery));
  for (const t of timers) t.unref();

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
  await workerLoop(deps, { ...opts, state, signal: abort.signal, sendSignal: sendAbort.signal });
  for (const t of timers) clearInterval(t);
  await new Promise<void>((r) => ops.close(() => r()));
  await close();
  console.log(JSON.stringify({ msg: "worker stopped" }));
}
