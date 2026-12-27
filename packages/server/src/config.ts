import { z } from "zod";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { notifierFromEnv } from "./alerts.ts";
import { CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS } from "./console-app-manifest.ts";
import {
  assertUnambiguousAdminAuthMode,
  createStaticOrgScopeAuthorizer,
  validateConsoleOidcConfig,
  type ConsoleOidcConfig,
  type ConsoleOidcVerifierOptions,
} from "./console-oidc.ts";
import { createDb, runCdpMigrations, runMigrations } from "./db/client.ts";
import { parseDraftReviewers, type Deps, type ErasureSink } from "./deps.ts";
import { Metrics } from "./metrics.ts";
import { ingressGuardFromEnv } from "./ingress-guard.ts";
import { key32 } from "./secrets.ts";
import { shadowFenceFromEnv } from "./shadow-fence.ts";
import { eraseFromClickHouse, eraseWorkspaceFromClickHouse } from "./sinks/clickhouse-log.ts";
import { clickHouseFromEnv } from "./sinks/env.ts";
import type { WorkerOptions } from "./worker.ts";
import { ERASURE_SWEEP_DELAY_MS, idlePollLimit } from "./worker.ts";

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
  erase: async (input) => { await eraseFromClickHouse(clickHouseFromEnv(env), input); },
  eraseWorkspace: (workspaceId) => eraseWorkspaceFromClickHouse(clickHouseFromEnv(env), workspaceId),
});

const flag = (value: string | undefined): boolean => value === "1" || value?.toLowerCase() === "true";

/**
 * Real-time audiences: on with CONNECTIONS_CDP_REALTIME, and only while the CDP is on. Cohort events follow
 * CDP_EMIT_COHORT_EVENTS, the switch the batch materializer reads, so both paths emit or neither does.
 */
export function cdpRealtimeFromEnv(env: Record<string, string | undefined>, cdpEnabled: boolean): Deps["cdpRealtime"] {
  if (!cdpEnabled || !flag(env.CONNECTIONS_CDP_REALTIME)) return undefined;
  return { emitCohortEvents: flag(env.CDP_EMIT_COHORT_EVENTS) };
}

/** Reads configuration from the process environment. */
export async function depsFromEnv(
  env: Record<string, string | undefined> = process.env,
  o: { adapters?: Deps["adapters"]; consoleOidcOptions?: ConsoleOidcVerifierOptions } = {},
): Promise<{ deps: Deps; close: () => Promise<void> }> {
  // Validate auth mode, Console OIDC configuration, secrets, origins, and required env BEFORE opening any DB pool.
  const authMode = assertUnambiguousAdminAuthMode(env, CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS);
  let adminKey: string | undefined;
  let consoleOidc: ConsoleOidcConfig | undefined;
  let consoleOidcOptions: ConsoleOidcVerifierOptions | undefined = o.consoleOidcOptions;

  if (authMode.mode === "oidc") {
    const hasProgrammaticScope = Boolean(
      o.consoleOidcOptions?.resolveBinding || o.consoleOidcOptions?.authorizeOrgScope,
    );
    const validated = validateConsoleOidcConfig(env, {
      storeScope: "optional",
      requireStaticBindings: !hasProgrammaticScope,
    });
    if (!validated.ok) {
      throw new Error(
        "CONSOLE_OIDC_ENABLED=true requires valid Console OIDC configuration (CONSOLE_OIDC_ISSUER, CONSOLE_OIDC_AUDIENCE, CONSOLE_OIDC_CLIENT_ID, and CONSOLE_STORE_BINDINGS_JSON or CONSOLE_ORG_GRANTS_JSON).",
      );
    }
    consoleOidc = validated.config;
    if (
      validated.config.orgGrants &&
      validated.config.orgGrants.size > 0 &&
      !o.consoleOidcOptions?.authorizeOrgScope
    ) {
      consoleOidcOptions = {
        ...o.consoleOidcOptions,
        authorizeOrgScope: createStaticOrgScopeAuthorizer(validated.config.orgGrants),
      };
    }
  } else {
    const rawAdminKey = env.CONNECTIONS_ADMIN_KEY;
    if (typeof rawAdminKey !== "string" || rawAdminKey.trim().length === 0) {
      throw new Error("CONNECTIONS_ADMIN_KEY is required");
    }
    adminKey = rawAdminKey;
  }

  const secretKey = need(env, "CONNECTIONS_SECRET_KEY");
  key32(secretKey);
  const previousSecretKeys = (env.CONNECTIONS_PREVIOUS_SECRET_KEYS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const prev of previousSecretKeys) key32(prev);
  const collectorOrigins = (env.CONNECTIONS_COLLECTOR_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const origin of collectorOrigins) {
    const url = URL.parse(origin);
    if (!url || !["http:", "https:"].includes(url.protocol) || origin.includes("*") || url.origin !== origin) {
      throw new Error("CONNECTIONS_COLLECTOR_ORIGINS requires exact HTTP(S) origins without paths or wildcards");
    }
  }
  const linksSharedHost = env.CONNECTIONS_LINKS_SHARED_HOST?.trim().toLowerCase().replace(/\.+$/, "");
  if (env.CONNECTIONS_LINKS_SHARED_HOST && !z.hostname().safeParse(linksSharedHost).success) {
    throw new Error("CONNECTIONS_LINKS_SHARED_HOST must be a hostname without a scheme, port or path");
  }
  const shopifyShellSecret = env.CONNECTIONS_SHOPIFY_SHELL_SECRET || undefined;
  if (shopifyShellSecret !== undefined && (/\s/.test(shopifyShellSecret) || Buffer.byteLength(shopifyShellSecret) < 32)) {
    throw new Error("CONNECTIONS_SHOPIFY_SHELL_SECRET must be at least 32 bytes without whitespace");
  }
  const retlDraftReviewers = parseDraftReviewers(env.CONNECTIONS_RETL_DRAFT_REVIEWERS);
  const databaseUrl = need(env, "DATABASE_URL");
  const dbPoolMax = num(env, "DB_POOL_MAX") ?? 10;
  const replayHours = num(env, "ENGINE_REPLAY_WINDOW_HOURS");
  const notifier = notifierFromEnv(env);
  const ingressGuard = ingressGuardFromEnv(env);
  const shadowFence = shadowFenceFromEnv(env);
  const clickHouse = env.CLICKHOUSE_URL ? clickHouseFromEnv(env) : undefined;
  const erasureSinks = clickHouse ? [clickHouseErasureSink(env)] : undefined;
  const autoWarehouseErasure = env.CONNECTIONS_AUTO_WAREHOUSE_ERASURE === "1" || env.CONNECTIONS_AUTO_WAREHOUSE_ERASURE?.toLowerCase() === "true";
  const reportKey = authMode.mode === "oidc" ? undefined : env.CONNECTIONS_REPORT_KEY?.trim() || undefined;
  const cdpEnabled = env.CONNECTIONS_CDP_ENABLED === "1" || env.CONNECTIONS_CDP_ENABLED?.toLowerCase() === "true";
  const cdpRealtime = cdpRealtimeFromEnv(env, cdpEnabled);
  const shopifyAppProfiles = cdpEnabled && flag(env.CONNECTIONS_SHOPIFY_APP_PROFILES);
  const trustProxy = env.TRUST_PROXY === "1" || env.TRUST_PROXY?.toLowerCase() === "true";
  const logSkippedDeliveries = !(env.CONNECTIONS_LOG_SKIPPED_DELIVERIES === "0" || env.CONNECTIONS_LOG_SKIPPED_DELIVERIES?.toLowerCase() === "false");

  const { db, pool } = createDb(databaseUrl, { max: dbPoolMax });
  try {
    if (env.CONNECTIONS_MIGRATE !== "0") {
      await runMigrations(db);
      if (cdpEnabled) await runCdpMigrations(db);
    }
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
  const deps: Deps = {
    db, pool, adapters: o.adapters ?? ADAPTERS, credentials: new EnvCredentialSource(env, { requireRef: true }), fetch, secretKey,
    retlDraftReviewers,
    ...(linksSharedHost ? { linksSharedHost } : {}),
    ...(previousSecretKeys.length > 0 ? { previousSecretKeys } : {}),
    ...(adminKey !== undefined ? { adminKey } : {}),
    ...(reportKey !== undefined ? { reportKey } : {}),
    ...(shopifyShellSecret !== undefined ? { shopifyShellSecret } : {}),
    ...(clickHouse !== undefined ? { clickHouse } : {}),
    ...(consoleOidc !== undefined ? { consoleOidc } : {}),
    ...(consoleOidcOptions !== undefined ? { consoleOidcOptions } : {}),
    ...(consoleOidc && flag(env.CONNECTIONS_WORKSPACE_MCP_ENABLED) ? { workspaceMcpEnabled: true } : {}),
    ...(cdpRealtime ? { cdpRealtime } : {}),
    ...(shopifyAppProfiles ? { shopifyAppProfiles: true } : {}),
    cronSecret: env.CRON_SECRET, metrics: new Metrics(), notifier, cdpEnabled, trustProxy, collectorOrigins, ingressGuard, shadowFence, logSkippedDeliveries,
    ...(replayHours ? { engineReplayWindowMs: replayHours * 3600_000 } : {}),
    // With CLICKHOUSE_URL set, an erasure also deletes the person from ClickHouse.
    ...(erasureSinks ? { erasureSinks } : {}),
    ...(autoWarehouseErasure ? { autoWarehouseErasure: true } : {}),
    // One JSON line per event. Never request bodies, never credentials.
    log: (line) => process.stdout.write(JSON.stringify(line) + "\n"),
  };
  return { deps, close: () => pool.end() };
}

/** Worker tuning from the environment. Every value has a default; set one only to change it. */
export function workerOptionsFromEnv(env: Record<string, string | undefined> = process.env): WorkerOptions & { pollMs?: number } {
  const pollMs = num(env, "WORKER_POLL_MS");
  const listen = env.DATABASE_URL && !["0", "false", "off", "no"].includes(env.WORKER_LISTEN_NOTIFY?.trim().toLowerCase() ?? "");
  const leaseMs = num(env, "WORKER_LEASE_MS");
  if (leaseMs !== undefined && leaseMs >= ERASURE_SWEEP_DELAY_MS) {
    throw new Error(`WORKER_LEASE_MS must be below ${ERASURE_SWEEP_DELAY_MS}: erasures sweep copies again after that long`);
  }
  return {
    pollMs, maxIdlePollMs: listen ? idlePollLimit(pollMs, num(env, "WORKER_MAX_IDLE_POLL_MS")) : undefined,
    limit: num(env, "WORKER_LIMIT"), maxAttempts: num(env, "WORKER_MAX_ATTEMPTS"), leaseMs,
    backoffBaseMs: num(env, "WORKER_BACKOFF_BASE_MS"), backoffCapMs: num(env, "WORKER_BACKOFF_CAP_MS"), defaultConcurrency: num(env, "WORKER_CONCURRENCY"),
    breaker: { ...(num(env, "BREAKER_THRESHOLD") !== undefined ? { threshold: num(env, "BREAKER_THRESHOLD")! } : {}), ...(num(env, "BREAKER_OPEN_MS") !== undefined ? { openMs: num(env, "BREAKER_OPEN_MS")! } : {}), ...(num(env, "BREAKER_CAP_MS") !== undefined ? { capMs: num(env, "BREAKER_CAP_MS")! } : {}) },
  };
}
export { num as numFromEnv };
