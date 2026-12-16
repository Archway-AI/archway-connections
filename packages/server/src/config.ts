import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { notifierFromEnv } from "./alerts.ts";
import { createDb, runCdpMigrations, runMigrations } from "./db/client.ts";
import type { Deps, ErasureSink } from "./deps.ts";
import { Metrics } from "./metrics.ts";
import { ingressGuardFromEnv } from "./ingress-guard.ts";
import { key32 } from "./secrets.ts";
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

/** Reads configuration from the process environment. */
export async function depsFromEnv(env: Record<string, string | undefined> = process.env, o: { adapters?: Deps["adapters"] } = {}): Promise<{ deps: Deps; close: () => Promise<void> }> {
  const secretKey = need(env, "CONNECTIONS_SECRET_KEY");
  key32(secretKey);
  const previousSecretKeys = (env.CONNECTIONS_PREVIOUS_SECRET_KEYS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const prev of previousSecretKeys) key32(prev);
  const adminKey = need(env, "CONNECTIONS_ADMIN_KEY");
  const collectorOrigins = (env.CONNECTIONS_COLLECTOR_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const origin of collectorOrigins) {
    const url = URL.parse(origin);
    if (!url || !["http:", "https:"].includes(url.protocol) || origin.includes("*") || url.origin !== origin) {
      throw new Error("CONNECTIONS_COLLECTOR_ORIGINS requires exact HTTP(S) origins without paths or wildcards");
    }
  }
  const { db, pool } = createDb(need(env, "DATABASE_URL"), { max: num(env, "DB_POOL_MAX") ?? 10 });
  const cdpEnabled = env.CONNECTIONS_CDP_ENABLED === "1" || env.CONNECTIONS_CDP_ENABLED?.toLowerCase() === "true";
  const trustProxy = env.TRUST_PROXY === "1" || env.TRUST_PROXY?.toLowerCase() === "true";
  if (env.CONNECTIONS_MIGRATE !== "0") {
    await runMigrations(db);
    if (cdpEnabled) await runCdpMigrations(db);
  }
  const deps: Deps = {
    db, adapters: o.adapters ?? ADAPTERS, credentials: new EnvCredentialSource(env, { requireRef: true }), fetch, secretKey,
    ...(previousSecretKeys.length > 0 ? { previousSecretKeys } : {}),
    adminKey, cronSecret: env.CRON_SECRET, metrics: new Metrics(), notifier: notifierFromEnv(env), cdpEnabled, trustProxy, collectorOrigins, ingressGuard: ingressGuardFromEnv(env),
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
