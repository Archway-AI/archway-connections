// `pnpm prune`: one retention pass (RETENTION_EVENTS_DAYS, RETENTION_DELIVERIES_DAYS, RETENTION_LOG_DAYS; defaults 90, 30, 30). Run it from a timer.
import { depsFromEnv } from "./config.ts";
import { pruneOnce, retentionFromEnv } from "./lifecycle.ts";

const { deps, close } = await depsFromEnv();
const retention = retentionFromEnv();
const result = await pruneOnce(deps, retention);
console.log(JSON.stringify({ msg: "pruned", retention, ...result }));
// A prune of attribution that failed still lets the rest of the pass run; the run then ends with a failure, as it did when the prune threw.
if (result.attributionFailed) process.exitCode = 1;
await close();
