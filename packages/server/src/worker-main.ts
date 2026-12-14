// A worker process: `pnpm worker`. It runs the delivery loop and serves /healthz, /readyz and /metrics on WORKER_METRICS_PORT (default 9464, loopback).
// Run as many as the queue needs; rows have one claimant. SIGTERM and SIGINT stop it gracefully: no new send starts, rows claimed but not yet sent go back, sends in
// flight finish (up to WORKER_SHUTDOWN_GRACE_MS, default 30 s, then they are aborted and their leases lapse), then the pool closes. A second signal exits at once.
import { depsFromEnv } from "./config.ts";
import { runWorkerProcess } from "./worker-process.ts";

const { deps, close } = await depsFromEnv();
await runWorkerProcess(deps, close);
