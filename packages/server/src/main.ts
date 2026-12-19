import { workerOptionsFromEnv } from "./config.ts";
import { startConnectionsServer } from "./http-server.ts";
import { newWorkerState, workerLoop } from "./worker.ts";

const started = await startConnectionsServer();
const state = newWorkerState();
const abort = new AbortController();
const sendAbort = new AbortController();
const loop = process.env.RUN_WORKER === "1"
  ? workerLoop(started.deps, { ...workerOptionsFromEnv(), state, signal: abort.signal, sendSignal: sendAbort.signal })
  : Promise.resolve();

const stop = async () => {
  state.stopping = true;
  abort.abort();
  const grace = setTimeout(() => sendAbort.abort(), Number(process.env.WORKER_SHUTDOWN_GRACE_MS ?? 30_000));
  started.server.close();
  await started.app.flushPendingLinkClicks().catch(() => {});
  await loop;
  clearTimeout(grace);
  await started.close();
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
console.log(JSON.stringify({ msg: "archway-connections listening", port: started.port, worker: process.env.RUN_WORKER === "1" }));
