import type { Context, Hono } from "hono";
import { z } from "zod";
import { DECLARATIVE_SOURCE_CONNECTORS, isSourceConnectorProvider, ReplayWindowSchema } from "@archwayai/connections-sdk";
import { rateLimitIp } from "../client-ip.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { MemoryRateLimiter } from "../ratelimit.ts";
import { answerConnectorHandshake, dbConnectorStore, planConnectorReplay, previewConnector, receiveConnectorWebhook } from "./connector-runtime.ts";
import type { ConnectorStore } from "./connector-runtime.ts";
import { connectorProviderOfKind } from "./providers.ts";

const PREAUTH_PER_MIN = 1200;
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const topic = z.string().min(1).max(64);

const PreviewBody = z.strictObject({
  payload: z.unknown().optional(),
  topic: topic.optional(),
  signature: z.strictObject({
    source_id: uuid,
    headers: z.record(z.string().max(128), z.string().max(4096)),
    raw_body: z.string().max(512 * 1024),
    method: z.string().max(16).optional(),
    uri: z.string().max(4096).optional(),
  }).optional(),
}).refine((b) => b.payload !== undefined || b.signature !== undefined, { message: "payload or signature.raw_body is required" });

const ReplayBody = z.strictObject({
  source_id: uuid,
  checkpoint: z.unknown().optional(),
  deliveries: z.array(z.strictObject({ payload: z.unknown(), topic: topic.optional() })).min(1).max(1000),
  window: ReplayWindowSchema.optional(),
  mode: z.enum(["dry_run", "live"]).default("dry_run"),
});

/** The URL the provider signed. Behind a trusted proxy, the forwarded scheme and host. */
function signedUri(c: Context, trustProxy: boolean): string {
  const url = new URL(c.req.url);
  if (trustProxy) {
    const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
    const host = c.req.header("x-forwarded-host")?.split(",")[0]?.trim();
    if (proto === "https" || proto === "http") url.protocol = proto + ":";
    if (host && /^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) url.host = host;
  }
  return url.toString();
}

const parseRaw = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

/**
 * Public signed connector webhook route. Must be mounted on `app` before `app.route("/v1", pub)`
 * so `/v1/sources/connectors/:provider/:sourceId/webhook` is not intercepted by write-key middleware.
 */
export function mountSourceConnectorWebhookRoute<E extends { Variables?: Record<string, unknown> }>(
  app: Hono<E>,
  deps: Deps,
  store: ConnectorStore = dbConnectorStore(deps),
): void {
  const preauth = new MemoryRateLimiter();
  const perSource = new MemoryRateLimiter();
  app.post("/v1/sources/connectors/:provider/:sourceId/webhook", async (c) => {
    const now = nowOf(deps);
    const gate = preauth.take(rateLimitIp(c, deps.trustProxy ?? false), PREAUTH_PER_MIN, now.getTime());
    if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
    const { provider, sourceId } = c.req.param();
    const outcome = await receiveConnectorWebhook(deps, store, {
      provider, sourceId, headers: c.req.raw.headers, body: c.req.raw.body, method: c.req.method, uri: signedUri(c, deps.trustProxy ?? false), now,
      admit: (source) => perSource.take(source.id, source.rateLimitPerMinute, now.getTime()),
    });
    if (outcome.status === 429) return c.json({ error: outcome.error }, 429, { "retry-after": String(outcome.retryAfterSec) });
    if (outcome.status !== 202) return c.json({ error: outcome.error }, outcome.status);
    return c.json(outcome.receipt, 202);
  });

  // Meta Lead Ads verifies the callback URL with a GET before it delivers: hub.mode, hub.verify_token and hub.challenge.
  app.get("/v1/sources/connectors/:provider/:sourceId/webhook", async (c) => {
    const now = nowOf(deps);
    const gate = preauth.take(rateLimitIp(c, deps.trustProxy ?? false), PREAUTH_PER_MIN, now.getTime());
    if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
    const { provider, sourceId } = c.req.param();
    const outcome = await answerConnectorHandshake(deps, store, {
      provider, sourceId, mode: c.req.query("hub.mode"), verifyToken: c.req.query("hub.verify_token"), challenge: c.req.query("hub.challenge"),
    });
    if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
    return c.text(outcome.challenge, 200, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
  });
}

/**
 * Admin connector catalog, write-free preview, and idempotent cursor replay planning routes.
 */
export function mountAdminSourceConnectorRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  store: ConnectorStore = dbConnectorStore(deps),
): void {
  admin.get("/sources/connectors", (c) => {
    c.header("cache-control", "no-store");
    return c.json({ connectors: DECLARATIVE_SOURCE_CONNECTORS });
  });

  /** The workspace, the provider, and (when named) a matching connector source of that workspace. 404 for any of them missing. */
  const scoped = async (c: Context, sourceId?: string) => {
    const w = await workspaceOf(c.req.param("ws")!);
    const provider = c.req.param("provider")!;
    if (!w || !isSourceConnectorProvider(provider)) return undefined;
    if (sourceId === undefined) return { w, provider, source: undefined };
    const source = await store.findSource(sourceId);
    return source && source.workspaceId === w.id && connectorProviderOfKind(source.kind) === provider
      ? { w, provider, source }
      : undefined;
  };

  admin.post("/workspaces/:ws/sources/connectors/:provider/preview", async (c) => {
    c.header("cache-control", "no-store");
    const body = PreviewBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
    const sig = body.data.signature;
    const target = await scoped(c, sig?.source_id);
    if (!target) return c.json({ error: "not_found" }, 404);
    const payload = body.data.payload !== undefined ? body.data.payload : parseRaw(sig!.raw_body);
    if (payload === undefined) return c.json({ error: "invalid_json" }, 400);
    const topicHeader = sig && Object.entries(sig.headers).find(([k]) => k.toLowerCase() === "x-recharge-topic")?.[1];
    return c.json(previewConnector(deps, {
      provider: target.provider,
      map: { payload, topic: body.data.topic ?? topicHeader },
      signature: sig && target.source ? { source: target.source, headers: sig.headers, rawBody: sig.raw_body, method: sig.method, uri: sig.uri, now: nowOf(deps) } : undefined,
    }));
  });

  admin.post("/workspaces/:ws/sources/connectors/:provider/replay-plan", async (c) => {
    c.header("cache-control", "no-store");
    const body = ReplayBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
    const target = await scoped(c, body.data.source_id);
    if (!target?.source) return c.json({ error: "not_found" }, 404);
    const outcome = await planConnectorReplay(store, {
      provider: target.provider, source: target.source, checkpoint: body.data.checkpoint,
      deliveries: body.data.deliveries.map((d) => ({ payload: d.payload, topic: d.topic })), window: body.data.window, mode: body.data.mode,
    });
    return outcome.ok ? c.json(outcome.body) : c.json({ error: outcome.error }, outcome.status);
  });
}

/**
 * Convenience mount for standalone tests that mount admin and webhook routes together.
 * `store` defaults to PostgreSQL. Tests pass their own.
 */
export function mountSourceConnectorRoutes<E extends { Variables?: Record<string, unknown> }>(
  app: Hono<E>,
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  store: ConnectorStore = dbConnectorStore(deps),
): void {
  mountSourceConnectorWebhookRoute(app, deps, store);
  mountAdminSourceConnectorRoutes(admin, deps, workspaceOf, store);
}
