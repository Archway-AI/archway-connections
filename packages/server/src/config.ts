import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { notifierFromEnv } from "./alerts.ts";
import { createDb, runMigrations } from "./db/client.ts";
import type { Deps, ErasureSink } from "./deps.ts";
import { Metrics } from "./metrics.ts";
import { eraseFromClickHouse } from "./sinks/clickhouse-log.ts";
import { clickHouseFromEnv } from "./sinks/env.ts";
import type { WorkerOptions } from "./worker.ts";

const need = (env: Record<string, string | undefined>, name: string): string => {
  const v = env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};

const num = (env: Record<string, string | undefined>, name: string): number | undefined => {
  const v = env[name];
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
};

/** The ClickHouse erasure sink. It is given the person keys AND the ids of the events Postgres deleted: a ClickHouse row whose person keys differ (or are missing) is still found by its event id. */
export const clickHouseErasureSink = (env: Record<string, string | undefined>): ErasureSink => ({
  name: "clickhouse",
  erase: async ({ workspaceId, personKeys, eventIds }) => { await eraseFromClickHouse(clickHouseFromEnv(env), { workspaceId, personKeys, eventIds }); },
});

/** Reads the environment (Doppler fills it: `doppler run -p <project> -c <config> -- node packages/server/src/main.ts`). */
export async function depsFromEnv(env: Record<string, string | undefined> = process.env, o: { adapters?: Deps["adapters"] } = {}): Promise<{ deps: Deps; close: () => Promise<void> }> {
  const { db, pool } = createDb(need(env, "DATABASE_URL"), { max: num(env, "DB_POOL_MAX") ?? 10 });
  if (env.CONNECTIONS_MIGRATE !== "0") await runMigrations(db);
  const deps: Deps = {
    db, adapters: o.adapters ?? ADAPTERS, credentials: new EnvCredentialSource(env, { requireRef: true }), fetch, secretKey: need(env, "CONNECTIONS_SECRET_KEY"), adminKey: need(env, "CONNECTIONS_ADMIN_KEY"),
    cronSecret: env.CRON_SECRET, metrics: new Metrics(), notifier: notifierFromEnv(env),
    ...(num(env, "ENGINE_REPLAY_WINDOW_HOURS") ? { engineReplayWindowMs: num(env, "ENGINE_REPLAY_WINDOW_HOURS")! * 3600_000 } : {}),
    // With CLICKHOUSE_URL set, an erasure also deletes the person from ClickHouse.
    ...(env.CLICKHOUSE_URL ? { erasureSinks: [clickHouseErasureSink(env)] } : {}),
    // One JSON line per event. Never request bodies, never credentials.
    log: (line) => process.stdout.write(JSON.stringify(line) + "\n"),
  };
  return { deps, close: () => pool.end() };
}

/** Worker tuning from the environment. Every value has a default; set one only to change it. */
export function workerOptionsFromEnv(env: Record<string, string | undefined> = process.env): WorkerOptions & { pollMs?: number } {
  return {
    pollMs: num(env, "WORKER_POLL_MS"), limit: num(env, "WORKER_LIMIT"), maxAttempts: num(env, "WORKER_MAX_ATTEMPTS"), leaseMs: num(env, "WORKER_LEASE_MS"),
    backoffBaseMs: num(env, "WORKER_BACKOFF_BASE_MS"), backoffCapMs: num(env, "WORKER_BACKOFF_CAP_MS"), defaultConcurrency: num(env, "WORKER_CONCURRENCY"),
    breaker: { ...(num(env, "BREAKER_THRESHOLD") !== undefined ? { threshold: num(env, "BREAKER_THRESHOLD")! } : {}), ...(num(env, "BREAKER_OPEN_MS") !== undefined ? { openMs: num(env, "BREAKER_OPEN_MS")! } : {}), ...(num(env, "BREAKER_CAP_MS") !== undefined ? { capMs: num(env, "BREAKER_CAP_MS")! } : {}) },
  };
}
export { num as numFromEnv };
