// A worker process for the chaos run: the real worker process body (loop, ops server, graceful shutdown) with the chaos adapters.
import { depsFromEnv } from "../src/config.ts";
import { runWorkerProcess } from "../src/worker-process.ts";
import { chaosAdapters } from "./common.ts";

const { deps, close } = await depsFromEnv(process.env, { adapters: chaosAdapters(Number(process.env.CHAOS_VENDOR_BASE_PORT)) });
await runWorkerProcess(deps, close);
