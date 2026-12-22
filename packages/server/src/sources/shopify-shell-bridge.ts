// Server-to-server bridge for the public Shopify app. The app verifies Shopify's own signature, then forwards the webhook
// here signed with CONNECTIONS_SHOPIFY_SHELL_SECRET. One workspace and one engine source per Shopify shop id.
// Freshness is judged on the signature's timestamp, never on the order's date, so a late Shopify retry is accepted.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE } from "@archwayai/connections-sdk";
import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context, Env } from "hono";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { shopifyShops, sources, workspaces } from "../db/schema.ts";
import { eraseOrders, erasePerson, eraseWorkspace } from "../lifecycle.ts";
import { MemoryRateLimiter } from "../ratelimit.ts";
import type { SourceRateLimiter } from "../ratelimit.ts";
import { errorFacts } from "../safe-error.ts";
import { seal } from "../secrets.ts";
import { ingestEnginePayload } from "./engine-ingest.ts";
import { readWebhookBytes } from "./webhook-auth.ts";

export const SHOPIFY_SHELL_BRIDGE_CONTEXT = "connections-shopify-shell-v1";
export const SHOPIFY_SHELL_BRIDGE_PREFIX = "/v1/host/shopify/shell";
/** The app accepts 1 MiB from Shopify, and JSON string escaping can almost double it. */
export const MAX_SHOPIFY_SHELL_BODY_BYTES = 2.5 * 1024 * 1024;
/** The `__archway_` prefix keeps admin edits, key rotation and config-as-code away from the source. */
export const SHOPIFY_SHELL_SOURCE_NAME = "__archway_shopify_app";
const TOLERANCE_SECONDS = 300;
const MAX_NONCES = 50_000;
const SHOP_REQUESTS_PER_MINUTE = 600;

/** `v2=<hex>` HMAC-SHA256 over `[context, METHOD, pathname, timestamp, nonce, rawBody].join("\n")`. */
export function signShopifyShellRequest(secret: string, input: { path: string; timestamp: string; nonce: string; body: string | Uint8Array }): string {
  const hmac = createHmac("sha256", secret);
  hmac.update([SHOPIFY_SHELL_BRIDGE_CONTEXT, "POST", input.path, input.timestamp, input.nonce, ""].join("\n"));
  hmac.update(input.body);
  return `v2=${hmac.digest("hex")}`;
}

/** JSON.parse that keeps an integer too large for a double as its original digits. */
export function parseLosslessJson(text: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source) ? context.source : value;
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}

const shop = {
  shopId: z.string().regex(/^\d{1,20}$/),
  shopDomain: z.string().max(253).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/),
};
const ShopBody = z.strictObject(shop);
const OrderEventBody = z.strictObject({ ...shop, topic: z.enum(["orders/paid", "refunds/create"]), body: z.string() });
const RedactShopBody = z.strictObject({ ...shop, confirmedNotLive: z.boolean() });
const RedactCustomerBody = z.strictObject({ ...shop, body: z.string() });

type Obj = Record<string, unknown>;
const record = (value: unknown): Obj | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : undefined);
const scalar = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : undefined;
const parsedObject = (text: string): Obj | undefined => {
  try { return record(parseLosslessJson(text)); } catch { return undefined; }
};

class Refusal extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: string;
  constructor(status: 400 | 404 | 409, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function bindingFor(deps: Deps, shopId: string) {
  const [row] = await deps.db.select({ workspace: workspaces, source: sources }).from(shopifyShops)
    .innerJoin(workspaces, eq(workspaces.id, shopifyShops.workspaceId))
    .innerJoin(sources, eq(sources.id, shopifyShops.sourceId))
    .where(eq(shopifyShops.shopId, shopId));
  return row;
}

/** Creates the shop's workspace and source, or enables what it already has. A workspace this bridge did not create is never adopted. */
async function provision(deps: Deps, input: z.infer<typeof ShopBody>) {
  const conflict = () => new Refusal(409, "workspace_conflict");
  try {
    return await inTransaction(deps, async (tx) => {
      await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"connections:shopify-shop:" + input.shopId}, 0))`);
      const bound = await bindingFor(tx, input.shopId);
      if (bound) {
        if (bound.workspace.shopDomain !== input.shopDomain) {
          await tx.db.update(workspaces).set({ shopDomain: input.shopDomain }).where(eq(workspaces.id, bound.workspace.id));
        }
        await tx.db.update(sources).set({ disabledAt: null }).where(eq(sources.id, bound.source.id));
        return { status: "active", workspaceId: bound.workspace.id, sourceId: bound.source.id };
      }
      const [workspace] = await tx.db.insert(workspaces)
        .values({ slug: `shopify-${input.shopId}`, name: input.shopDomain, shopDomain: input.shopDomain })
        .onConflictDoNothing().returning();
      if (!workspace) throw conflict();
      const [source] = await tx.db.insert(sources).values({
        id: randomUUID(), workspaceId: workspace.id, kind: "engine", name: SHOPIFY_SHELL_SOURCE_NAME,
        // Never disclosed. A sealed secret makes this an active engine source, which pairs browser and server purchases.
        hmacSecretSealed: seal(randomBytes(32).toString("base64"), deps.secretKey),
        defaultConsentScope: "unknown", environment: "production", rateLimitPerMinute: DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE,
      }).returning();
      await tx.db.insert(shopifyShops).values({ shopId: input.shopId, workspaceId: workspace.id, sourceId: source!.id });
      return { status: "created", workspaceId: workspace.id, sourceId: source!.id };
    });
  } catch (err) {
    const facts = errorFacts(err);
    if ((facts.code ?? facts.cause_code) === "23505") throw conflict();
    throw err;
  }
}

async function orderEvent(deps: Deps, limiter: SourceRateLimiter, input: z.infer<typeof OrderEventBody>) {
  const bound = await bindingFor(deps, input.shopId);
  // A changed domain also answers this: the caller provisions, which records the new one, and sends again.
  if (!bound || bound.workspace.shopDomain !== input.shopDomain) throw new Refusal(404, "shop_not_provisioned");
  const slot = await limiter.take(deps.db, bound.source.id, bound.source.rateLimitPerMinute, nowOf(deps));
  if (!slot.disabled && !slot.ok) return { limited: slot.retryAfterSec };
  const payload = parsedObject(input.body);
  if (!payload) throw new Refusal(400, "invalid_order_body");
  // The status URL carries the order's access key, and neither block below is part of a Shopify payload.
  delete payload.order_status_url;
  delete payload.archway;
  delete payload.consent_scope;
  return inTransaction(deps, async (tx) => {
    // Shared lock: an uninstall waits for this event, and an event after the uninstall sees it.
    const [source] = await tx.db.select().from(sources).where(eq(sources.id, bound.source.id)).for("share");
    if (!source || source.disabledAt) throw new Refusal(409, "source_disabled");
    const outcome = await ingestEnginePayload(tx, source, input.topic, payload, nowOf(tx));
    return { body: outcome.accepted ? outcome.result : outcome.rejection };
  });
}

async function redactCustomer(deps: Deps, input: z.infer<typeof RedactCustomerBody>) {
  const payload = parsedObject(input.body);
  if (!payload) throw new Refusal(400, "invalid_redaction_body");
  const bound = await bindingFor(deps, input.shopId);
  if (!bound) return { status: "skipped_unknown_shop" };
  const customer = record(payload.customer);
  const subject = { user_id: scalar(customer?.id), email: scalar(customer?.email), phone: scalar(customer?.phone) };
  const orderIds = (Array.isArray(payload.orders_to_redact) ? payload.orders_to_redact : []).flatMap((id) => scalar(id) ?? []);
  if (orderIds.length > 10_000) throw new Refusal(400, "invalid_redaction_body");
  // Orders first: erasing the person removes the rows that name some of them, but not the ones stored without identity.
  const orderEvents = await eraseOrders(deps, bound.workspace.id, orderIds);
  if (Object.values(subject).some(Boolean)) {
    const erased = await erasePerson(deps, bound.workspace.id, subject, "shopify:customers/redact");
    if (erased.status !== "completed") throw new Error("shopify_customer_erasure_incomplete");
  }
  return { status: "redacted", order_events_deleted: orderEvents };
}

export function mountShopifyShellBridge<E extends Env>(app: Hono<E>, deps: Deps, sourceLimiter: SourceRateLimiter): void {
  const bridge = new Hono();
  const secret = deps.shopifyShellSecret;
  const shopLimiter = new MemoryRateLimiter();
  /** Signatures already used, with the time each stops being fresh. Only correctly signed requests get in. */
  const used = new Map<string, number>();

  const fail = (c: Context, status: 400 | 401 | 404 | 409 | 413 | 415 | 429, error: string, headers?: Record<string, string>) =>
    c.json({ error }, status, headers);

  const authenticate = async (c: Context, key: string): Promise<{ body: unknown } | Response> => {
    const timestamp = c.req.header("x-archway-timestamp") ?? "";
    const nonce = c.req.header("x-archway-nonce") ?? "";
    const signature = c.req.header("x-archway-signature") ?? "";
    if (!/^\d{1,12}$/.test(timestamp) || !/^[a-f0-9]{32,128}$/.test(nonce) || !/^v2=[a-f0-9]{64}$/.test(signature)) {
      return fail(c, 401, "invalid_signature");
    }
    const nowSeconds = nowOf(deps).getTime() / 1000;
    if (Math.abs(nowSeconds - Number(timestamp)) > TOLERANCE_SECONDS) return fail(c, 401, "stale_timestamp");
    const raw = await readWebhookBytes(c.req.raw.body, MAX_SHOPIFY_SHELL_BODY_BYTES);
    if (!raw) return fail(c, 413, "payload_too_large");
    const expected = signShopifyShellRequest(key, { path: new URL(c.req.url).pathname, timestamp, nonce, body: raw });
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return fail(c, 401, "invalid_signature");
    for (const [old, expires] of used) {
      if (expires > nowSeconds && used.size < MAX_NONCES) break;
      used.delete(old);
    }
    if (used.has(signature)) return fail(c, 401, "replayed_request");
    used.set(signature, nowSeconds + 2 * TOLERANCE_SECONDS);
    try {
      return { body: JSON.parse(raw.toString("utf8")) };
    } catch {
      return fail(c, 400, "invalid_request");
    }
  };

  const action = <T extends z.ZodType<{ shopId: string }>>(path: string, schema: T, run: (c: Context, input: z.infer<T>) => Promise<Response>) => {
    bridge.post(path, async (c) => {
      c.header("cache-control", "private, no-store");
      const auth = await authenticate(c, secret!);
      if (auth instanceof Response) return auth;
      const input = schema.safeParse(auth.body);
      if (!input.success) return fail(c, 400, "invalid_request");
      // Orders are limited by their source's window. Everything else is limited here, per shop and never per IP.
      if (path !== "/order-event") {
        const gate = shopLimiter.take(input.data.shopId, SHOP_REQUESTS_PER_MINUTE, nowOf(deps).getTime());
        if (!gate.ok) return fail(c, 429, "rate_limited", { "retry-after": String(gate.retryAfterSec) });
      }
      try {
        return await run(c, input.data);
      } catch (err) {
        if (err instanceof Refusal) return fail(c, err.status, err.code);
        throw err;
      }
    });
  };

  if (secret) {
    action("/provision", ShopBody, async (c, input) => c.json(await provision(deps, input)));
    action("/order-event", OrderEventBody, async (c, input) => {
      const outcome = await orderEvent(deps, sourceLimiter, input);
      return "limited" in outcome ? fail(c, 429, "rate_limited", { "retry-after": String(outcome.limited) }) : c.json(outcome.body);
    });
    action("/uninstall", ShopBody, async (c, input) => {
      const bound = await bindingFor(deps, input.shopId);
      if (!bound) return c.json({ status: "skipped_unknown_shop" });
      await deps.db.update(sources).set({ disabledAt: nowOf(deps) }).where(and(eq(sources.id, bound.source.id), sql`${sources.disabledAt} is null`));
      return c.json({ status: "uninstalled" });
    });
    action("/redact-shop", RedactShopBody, async (c, input) => {
      const bound = await bindingFor(deps, input.shopId);
      if (!bound) return c.json({ status: "skipped_unknown_shop" });
      // A delayed shop/redact must never purge a shop that reinstalled after its uninstall.
      if (!input.confirmedNotLive && !bound.source.disabledAt) return fail(c, 409, "shop_is_active");
      await eraseWorkspace(deps, bound.workspace.id);
      return c.json({ status: "redacted" });
    });
    action("/redact-customer", RedactCustomerBody, async (c, input) => c.json(await redactCustomer(deps, input)));
  }
  bridge.all("*", (c) => c.json({ error: "not_found" }, 404));
  app.route(SHOPIFY_SHELL_BRIDGE_PREFIX, bridge);
}
