// The long-running API process: `node packages/server/src/main.ts`. Set RUN_WORKER=1 to run the delivery loop in the same process (then /metrics on the API port serves its counters).
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { depsFromEnv, workerOptionsFromEnv } from "./config.ts";
import { newWorkerState, workerLoop } from "./worker.ts";

const { deps, close } = await depsFromEnv();
const state = newWorkerState();
const host = process.env.HOST ?? "127.0.0.1";
const app = createApp(deps);
const server = serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 8787), hostname: host });
const abort = new AbortController();
const sendAbort = new AbortController();
const loop = process.env.RUN_WORKER === "1" ? workerLoop(deps, { ...workerOptionsFromEnv(), state, signal: abort.signal, sendSignal: sendAbort.signal }) : Promise.resolve();
const stop = async () => {
  state.stopping = true;
  abort.abort();
  const grace = setTimeout(() => sendAbort.abort(), Number(process.env.WORKER_SHUTDOWN_GRACE_MS ?? 30_000));
  server.close();
  await app.flushPendingLinkClicks().catch(() => {});
  await loop;
  clearTimeout(grace);
  await close();
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
console.log(JSON.stringify({ msg: "archway-connections listening", port: process.env.PORT ?? 8787, worker: process.env.RUN_WORKER === "1" }));
