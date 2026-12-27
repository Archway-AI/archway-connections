// The worker's small HTTP surface for the platform: /healthz (is the loop alive), /readyz (can it reach the database and is it taking work), /metrics (Prometheus text).
// It binds to loopback unless told otherwise. No secrets and no personal data are served.
import { createServer } from "node:http";
import type { Server } from "node:http";
import { sql } from "drizzle-orm";
import {
  applyAdminResponseHeaders,
  hardenNodeHttpServer,
  PROBE_SECURITY_HEADERS,
  resolveServerTimeouts,
  type NodeServerHardeningOptions,
} from "./console-http.ts";
import {
  createConnectionsConsoleOidcResolver,
  createConsoleOidcVerifier,
  extractBearerToken,
  isConnectionsAdminDenial,
  rejectDualCredentials,
  type ConnectionsAdminSessionResolver,
} from "./console-oidc.ts";
import type { Deps } from "./deps.ts";
import { hasDuplicateRawAuthorizationHeader, resolvePathnameFromRawUrl } from "./http-server.ts";
import { errorFacts } from "./safe-error.ts";
import { safeEqual } from "./secrets.ts";
import { renderMetrics } from "./metrics.ts";
import type { Metrics } from "./metrics.ts";
import type { WorkerState } from "./worker.ts";

const DEFAULT_OPS_READINESS_TIMEOUT_MS = 1_500;
const READY_STATEMENT_TIMEOUT_MS = 1_000;

export type OpsOptions = NodeServerHardeningOptions & {
  port: number;
  host?: string;
  pollMs?: number;
  maxIdlePollMs?: number;
  metricsCacheMs?: number;
  readinessTimeoutMs?: number;
};

export function startOpsServer(deps: Deps, state: WorkerState, metrics: Metrics, o: OpsOptions): Promise<Server> {
  if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65_535) {
    throw new Error("Invalid port (must be integer 0..65535).");
  }
  const timeouts = resolveServerTimeouts(o);
  const readinessTimeoutMs = o.readinessTimeoutMs ?? DEFAULT_OPS_READINESS_TIMEOUT_MS;
  if (!Number.isInteger(readinessTimeoutMs) || readinessTimeoutMs < 100 || readinessTimeoutMs > 15_000) {
    throw new Error("Invalid readinessTimeoutMs (must be integer 100..15000).");
  }

  const hasStaticAdminKey = typeof deps.adminKey === "string" && deps.adminKey.trim().length > 0;
  if (deps.consoleOidc && deps.consoleOidcVerifier) {
    throw new Error("Ambiguous admin auth configuration: set consoleOidc or consoleOidcVerifier, not both.");
  }
  if ((deps.consoleOidc || deps.consoleOidcVerifier) && hasStaticAdminKey) {
    throw new Error("Ambiguous admin auth configuration: Console OIDC cannot coexist with static adminKey.");
  }
  if (deps.consoleOidc?.storeScope === "none" || deps.consoleOidcVerifier?.storeScope === "none") {
    throw new Error('Connections Console OIDC does not support storeScope "none".');
  }

  const oidcResolver: ConnectionsAdminSessionResolver | null = deps.consoleOidcVerifier
    ? createConnectionsConsoleOidcResolver(deps.consoleOidcVerifier)
    : deps.consoleOidc
      ? createConnectionsConsoleOidcResolver(createConsoleOidcVerifier(deps.consoleOidc, deps.consoleOidcOptions))
      : null;

  const poll = o.pollMs ?? 500;
  let cache: { at: number; text: string } | undefined;
  let inflightProbe: Promise<boolean> | undefined;

  async function probeDatabaseReadiness(): Promise<boolean> {
    if (deps.readinessCheck) {
      return Boolean(await deps.readinessCheck());
    }
    const pgPool =
      deps.pool ??
      (deps.db as unknown as {
        $client?: {
          connect?: () => Promise<{
            query(q: string, p?: readonly unknown[]): Promise<unknown>;
            release(destroy?: boolean): void;
          }>;
        };
      }).$client;
    if (pgPool && typeof pgPool.connect === "function") {
      const client = await pgPool.connect();
      let broken = false;
      try {
        await client.query("BEGIN READ ONLY");
        await client.query("SELECT set_config('statement_timeout', $1, true)", [
          String(READY_STATEMENT_TIMEOUT_MS),
        ]);
        await client.query("SELECT 1");
        await client.query("COMMIT");
        return true;
      } catch {
        broken = true;
        return false;
      } finally {
        client.release(broken);
      }
    }
    await deps.db.execute(sql`SELECT 1`);
    return true;
  }

  function startOrReuseReadinessProbe(): Promise<boolean> {
    if (inflightProbe) return inflightProbe;
    const probe = Promise.resolve()
      .then(() => probeDatabaseReadiness())
      .then(
        (ok) => ok === true,
        () => false,
      )
      .finally(() => {
        if (inflightProbe === probe) inflightProbe = undefined;
      });
    inflightProbe = probe;
    return probe;
  }

  async function checkReadinessSingleFlight(): Promise<boolean> {
    const probe = startOrReuseReadinessProbe();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), readinessTimeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([probe, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  const staleAfterMs = Math.max(30_000, poll * 20, (o.maxIdlePollMs ?? 0) * 2);
  const alive = () => state.lastCycleAt !== null && Date.now() - state.lastCycleAt.getTime() < staleAfterMs;
  const bindHost = o.host ?? "127.0.0.1";
  const isLoopback = bindHost === "127.0.0.1" || bindHost === "::1" || bindHost === "localhost";

  const server = createServer(async (req, res) => {
    const rawPath = resolvePathnameFromRawUrl(req.url);
    const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") || "/" : rawPath;
    const isMetricsPath = path === "/metrics";
    const send = (code: number, body: string, type = "application/json") => {
      const headers: Record<string, string> = {
        "content-type": type,
        "content-length": String(Buffer.byteLength(body, "utf8")),
      };
      if (isMetricsPath) {
        applyAdminResponseHeaders(headers);
      } else {
        Object.assign(headers, PROBE_SECURITY_HEADERS);
      }
      res.writeHead(code, headers);
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(body);
      }
    };
    try {
      if (path === "/healthz") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          return send(404, JSON.stringify({ error: "not_found" }));
        }
        const ok = alive();
        return send(ok ? 200 : 503, JSON.stringify({ ok, stopping: state.stopping, destinations: state.activeDestinations, cycles: state.cycles, last_work_at: state.lastWorkAt, last_error: state.lastError, last_error_at: state.lastErrorAt }));
      }
      if (path === "/readyz") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          return send(404, JSON.stringify({ error: "not_found" }));
        }
        const db = await checkReadinessSingleFlight();
        const ready = db && !state.stopping && alive();
        return send(ready ? 200 : 503, JSON.stringify({ ready, database: db, stopping: state.stopping }));
      }
      if (path === "/metrics") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          return send(404, JSON.stringify({ error: "not_found" }));
        }
        if (hasDuplicateRawAuthorizationHeader(req.rawHeaders)) {
          return send(401, JSON.stringify({ error: "dual_credentials_rejected" }));
        }
        const dual = rejectDualCredentials(req.headers);
        if (!dual.ok) {
          return send(dual.status, JSON.stringify({ error: dual.error }));
        }
        if (!isLoopback) {
          const token = extractBearerToken(req.headers);
          if (!token) {
            return send(401, JSON.stringify({ error: "unauthorized" }));
          }
          if (oidcResolver) {
            const resolved = await oidcResolver(token);
            if (resolved === null) {
              return send(401, JSON.stringify({ error: "unauthorized" }));
            }
            if (isConnectionsAdminDenial(resolved)) {
              return send(resolved.status, JSON.stringify({ error: resolved.error }));
            }
            if (req.headers["x-store-id"] !== undefined) {
              return send(403, JSON.stringify({ error: "forbidden" }));
            }
            if (resolved.scope !== "org" || resolved.localRole !== "operator") {
              return send(403, JSON.stringify({ error: "forbidden" }));
            }
          } else if (!hasStaticAdminKey || !deps.adminKey || !safeEqual(token, deps.adminKey)) {
            return send(401, JSON.stringify({ error: "unauthorized" }));
          }
        }
        // One scrape at a time reads Postgres; a burst of scrapes shares the answer for a moment.
        if (!cache || Date.now() - cache.at > (o.metricsCacheMs ?? 2000)) cache = { at: Date.now(), text: await renderMetrics(deps.db, metrics) };
        return send(200, cache.text, "text/plain; version=0.0.4");
      }
      send(404, JSON.stringify({ error: "not_found" }));
    } catch (e) { send(500, JSON.stringify({ error: "scrape_failed", detail: errorFacts(e).error })); }
  });

  hardenNodeHttpServer(server, {
    keepAliveTimeoutMs: timeouts.keepAliveTimeout,
    headersTimeoutMs: timeouts.headersTimeout,
    requestTimeoutMs: timeouts.requestTimeout,
  });

  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once("error", onError);
    server.listen(o.port, bindHost, () => {
      server.off("error", onError);
      resolve(server);
    });
  });
}
