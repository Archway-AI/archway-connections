import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { createApp, isAdminSurfacePath, MAX_BODY_BYTES } from "./app.ts";
import { depsFromEnv } from "./config.ts";
import { CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS } from "./console-app-manifest.ts";
import {
  applyAdminResponseHeaders,
  hardenNodeHttpServer,
  resolveServerTimeouts,
  type NodeServerHardeningOptions,
} from "./console-http.ts";
import {
  assertUnambiguousAdminAuthMode,
  type ConsoleOidcVerifierOptions,
  type EnvRecord,
} from "./console-oidc.ts";
import { parseDraftReviewers, type Deps } from "./deps.ts";
import { startShopifyErasureRunner } from "./sources/shopify-shell-erasure.ts";

export interface StartConnectionsServerOptions extends NodeServerHardeningOptions {
  readonly env?: EnvRecord;
  readonly host?: string;
  readonly port?: number;
  readonly adapters?: Deps["adapters"];
  /** Optional pre-built Deps (e.g. for tests); if omitted, built via `depsFromEnv(env)`. */
  readonly deps?: Deps;
  /** Optional cleanup paired with pre-built `deps`; invoked on startup failure and on `close()`. */
  readonly closeDeps?: () => Promise<void>;
  readonly consoleOidcOptions?: ConsoleOidcVerifierOptions;
}

export interface StartedConnectionsServer {
  readonly server: Server;
  readonly app: ReturnType<typeof createApp>;
  readonly deps: Deps;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly keepAliveTimeout: number;
  readonly headersTimeout: number;
  readonly requestTimeout: number;
  readonly close: () => Promise<void>;
}

/**
 * Inspects raw HTTP wire headers (`req.rawHeaders`) for duplicate `Authorization` header lines
 * BEFORE Node's `IncomingMessage.headers` discards duplicates or `@hono/node-server` adapts them.
 */
export function hasDuplicateRawAuthorizationHeader(rawHeaders: readonly string[]): boolean {
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    if (name !== undefined && name.toLowerCase() === "authorization") {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}

function parseOptionalEnvInt(env: EnvRecord, name: string): number | undefined {
  if (!Object.prototype.hasOwnProperty.call(env, name)) return undefined;
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name}: expected a positive integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Invalid ${name}: integer out of safe range.`);
  }
  return value;
}

export function resolvePathnameFromRawUrl(rawUrl: string | undefined): string {
  if (!rawUrl) return "/";
  try {
    if (rawUrl.startsWith("/")) {
      // Parse origin-form request targets with single-arg concatenation so protocol-relative
      // targets like `//evil/metrics` preserve `//evil/metrics` in pathname instead of shifting host.
      return new URL(`http://127.0.0.1${rawUrl}`).pathname || "/";
    }
    return new URL(rawUrl).pathname || "/";
  } catch {
    const qIdx = rawUrl.indexOf("?");
    return (qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)) || "/";
  }
}

/**
 * Starts the hardened Archway Connections HTTP server.
 * Validates timeout bounds, bind port, and unambiguous admin auth mode BEFORE creating DB pools
 * or binding sockets; rejects wire-level duplicate `Authorization` headers on admin/config/metrics
 * surfaces; applies 65s/66s/30s Node HTTP timeouts; and guarantees clean teardown on listen errors.
 */
export async function startConnectionsServer(
  options: StartConnectionsServerOptions = {},
): Promise<StartedConnectionsServer> {
  const env: EnvRecord = options.env ?? (options.deps ? {} : process.env);

  // 1. Validate timeouts, port, and auth mode BEFORE creating DB pools or binding sockets.
  const timeouts = resolveServerTimeouts({
    keepAliveTimeoutMs:
      options.keepAliveTimeoutMs ?? parseOptionalEnvInt(env, "HTTP_KEEP_ALIVE_TIMEOUT_MS"),
    headersTimeoutMs:
      options.headersTimeoutMs ?? parseOptionalEnvInt(env, "HTTP_HEADERS_TIMEOUT_MS"),
    requestTimeoutMs:
      options.requestTimeoutMs ?? parseOptionalEnvInt(env, "HTTP_REQUEST_TIMEOUT_MS"),
  });

  const port = options.port ?? parseOptionalEnvInt(env, "PORT") ?? 8787;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("Invalid PORT: expected an integer between 0 and 65535.");
  }
  const host = options.host ?? env["HOST"] ?? "127.0.0.1";

  assertUnambiguousAdminAuthMode(env, CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS);

  let deps: Deps;
  let closeDeps: () => Promise<void>;
  if (options.deps) {
    deps = options.deps;
    closeDeps = options.closeDeps ?? (async () => {});
  } else {
    const built = await depsFromEnv(env as Record<string, string | undefined>, {
      ...(options.adapters ? { adapters: options.adapters } : {}),
      ...(options.consoleOidcOptions ? { consoleOidcOptions: options.consoleOidcOptions } : {}),
    });
    deps = built.deps;
    closeDeps = built.close;
  }

  let app: ReturnType<typeof createApp> | undefined;
  let server: Server | undefined;
  try {
    if (options.deps && env.CONNECTIONS_RETL_DRAFT_REVIEWERS !== undefined) {
      const retlDraftReviewers = parseDraftReviewers(env.CONNECTIONS_RETL_DRAFT_REVIEWERS);
      if (deps.retlDraftReviewers !== undefined && deps.retlDraftReviewers !== retlDraftReviewers) {
        throw new Error("CONNECTIONS_RETL_DRAFT_REVIEWERS conflicts with the supplied dependencies");
      }
      deps = { ...deps, retlDraftReviewers };
    }
    app = createApp(deps);
    const handleRequest = app.fetch;
    const requestListener = getRequestListener(async (request, bindings) => {
      const response = await handleRequest(request, bindings);
      // A length check can reject a batch before its upload finishes. A pooled
      // client must send its resized batch on a fresh HTTP/1 connection.
      if (response.status === 413 && bindings.incoming.httpVersionMajor === 1 && !bindings.incoming.readableEnded) {
        bindings.outgoing.setHeader("Connection", "close");
        // Discard a modest overrun so the uploader can read the 413 before
        // its write hits a closed socket. Never wait for an unknown or large
        // body, and leave cancellation to the HTTP adapter on timeout.
        const bytes = Number(bindings.incoming.headers["content-length"]);
        if (bytes <= 2 * MAX_BODY_BYTES && request.body && !request.body.locked) {
          await request.body.pipeTo(new WritableStream(), {
            signal: AbortSignal.timeout(100),
            preventCancel: true,
          }).catch(() => {});
        }
      }
      return response;
    });

    server = createServer((req, res) => {
      const pathname = resolvePathnameFromRawUrl(req.url);
      if (isAdminSurfacePath(pathname) && hasDuplicateRawAuthorizationHeader(req.rawHeaders)) {
        const body = JSON.stringify({ error: "dual_credentials_rejected" });
        const headers = applyAdminResponseHeaders({
          "content-type": "application/json; charset=utf-8",
          "content-length": String(Buffer.byteLength(body, "utf8")),
        });
        res.writeHead(401, headers);
        res.end(body);
        return;
      }
      void requestListener(req, res);
    });

    hardenNodeHttpServer(server, {
      keepAliveTimeoutMs: timeouts.keepAliveTimeout,
      headersTimeoutMs: timeouts.headersTimeout,
      requestTimeoutMs: timeouts.requestTimeout,
    });

    await new Promise<void>((resolve, reject) => {
      const onListenError = (err: Error): void => {
        reject(err);
      };
      server!.once("error", onListenError);
      server!.listen(port, host, () => {
        server!.off("error", onListenError);
        resolve();
      });
    });

    const stopErasures = deps.shopifyShellSecret ? startShopifyErasureRunner(deps) : undefined;

    const address = server.address() as AddressInfo;
    const boundPort = address.port;
    const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    let closing: Promise<void> | undefined;

    const close = (): Promise<void> => {
      if (!closing) {
        closing = (async () => {
          await new Promise<void>((resolve) => {
            if (!server!.listening) {
              resolve();
              return;
            }
            server!.close(() => resolve());
          });
          await app!.flushPendingLinkClicks().catch(() => {});
          await stopErasures?.();
          await closeDeps();
        })();
      }
      return closing;
    };

    return {
      server,
      app,
      deps,
      host,
      port: boundPort,
      url: `http://${urlHost}:${boundPort}`,
      keepAliveTimeout: server.keepAliveTimeout,
      headersTimeout: server.headersTimeout,
      requestTimeout: server.requestTimeout,
      close,
    };
  } catch (err) {
    if (server?.listening) {
      await new Promise<void>((resolve) => server!.close(() => resolve())).catch(() => {});
    }
    if (app) {
      await app.flushPendingLinkClicks().catch(() => {});
    }
    await closeDeps().catch(() => {});
    throw err;
  }
}
