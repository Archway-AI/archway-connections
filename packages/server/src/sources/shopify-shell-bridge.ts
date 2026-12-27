// Server-to-server bridge for the public Shopify app. The app verifies Shopify's own signature, then forwards the webhook
// here signed with CONNECTIONS_SHOPIFY_SHELL_SECRET. One workspace and one engine source per Shopify shop id.
// Freshness is judged on the signature's timestamp, never on the order's date, so a late Shopify retry is accepted.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE } from "@archwayai/connections-sdk";
import { and, desc, eq, gte, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context, Env } from "hono";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { runWithWorkspaceScope, withWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { createWorkspaceRecord, lookupShopifyShopWorkspace } from "../db/preauth-lookups.ts";
import { destinations, events, shopifyErasures, shopifyOrderBodies, shopifyShops, sources, workspaces } from "../db/schema.ts";
import { MemoryRateLimiter } from "../ratelimit.ts";
import type { SourceRateLimiter } from "../ratelimit.ts";
import { errorFacts, retryDeadlock } from "../safe-error.ts";
import { newWriteKey, seal, unseal } from "../secrets.ts";
import { attributeBridgeOrderBeforeIngest, AttributionPending, bridgeAttributionTargets, cleanupOrphanedBridgeAttribution, reconcileDeactivatedShopAttribution } from "../order-attribution.ts";
import { ingestEnginePayload, recordEnginePayloadRejectionIfInvalid } from "./engine-ingest.ts";
import { exportCustomerData } from "../lifecycle.ts";
import type { CustomerRedaction } from "./shopify-shell-erasure.ts";
import { SHOPIFY_PIXEL_RATE_LIMIT_PER_MINUTE, SHOPIFY_PIXEL_SOURCE_NAME, SHOPIFY_SHELL_SOURCE_NAME } from "./shopify-source-names.ts";
import { readWebhookBytes } from "./webhook-auth.ts";

export const SHOPIFY_SHELL_BRIDGE_CONTEXT = "connections-shopify-shell-v1";
export const SHOPIFY_SHELL_BRIDGE_PREFIX = "/v1/host/shopify/shell";
/** The app accepts 1 MiB from Shopify, and JSON string escaping can almost double it. */
export const MAX_SHOPIFY_SHELL_BODY_BYTES = 2.5 * 1024 * 1024;
export { SHOPIFY_PIXEL_SOURCE_NAME, SHOPIFY_SHELL_SOURCE_NAME };
/** How far back provisioning looks for the pixel's latest event. The caller decides what is recent. */
const PIXEL_EVENT_LOOKBACK_MS = 30 * 24 * 3600_000;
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
/** `installationGeneration` orders a shop's installations, so a delayed request about an earlier one is refused. */
const installation = { ...shop, installationGeneration: z.int().positive() };
const InstallationBody = z.strictObject(installation);
const OrderEventBody = z.strictObject({ ...installation, topic: z.enum(["orders/paid", "order_transactions/create"]), body: z.string() });
const RedactCustomerBody = z.strictObject({ ...shop, body: z.string() });
const DataRequestBody = z.strictObject({ ...shop, body: z.string() });

type Obj = Record<string, unknown>;
const record = (value: unknown): Obj | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : undefined);
const scalar = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : undefined;
const parsedObject = (text: string): Obj | undefined => {
  try { return record(parseLosslessJson(text)); } catch { return undefined; }
};

class Refusal extends Error {
  readonly status: 400 | 404 | 409 | 503;
  readonly code: string;
  constructor(status: 400 | 404 | 409 | 503, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const erasing = () => new Refusal(503, "shop_erasing");

/** Serializes provisioning, uninstall and redaction of one shop across processes, until the transaction ends. */
const lockShop = (tx: Deps, shopId: string) =>
  tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"connections:shopify-shop:" + shopId}, 0))`);

async function bindingFor(deps: Deps, shopId: string) {
  const [row] = await deps.db.select({ shop: shopifyShops, workspace: workspaces, source: sources }).from(shopifyShops)
    .innerJoin(workspaces, eq(workspaces.id, shopifyShops.workspaceId))
    .innerJoin(sources, eq(sources.id, shopifyShops.sourceId))
    .where(eq(shopifyShops.shopId, shopId));
  return row;
}

async function bindingForShop(deps: Deps, shopId: string) {
  const wsId = await lookupShopifyShopWorkspace(deps.db, shopId);
  if (!wsId) return undefined;
  return runWithWorkspaceScope(wsId, () => bindingFor(deps, shopId));
}
async function ensurePixel(tx: Deps, shopRow: typeof shopifyShops.$inferSelect): Promise<{ publishableKey: string; enabledAt: Date }> {
  const aad = `shopify-pixel-key:${shopRow.workspaceId}`;
  const [existing] = shopRow.pixelSourceId ? await tx.db.select().from(sources).where(eq(sources.id, shopRow.pixelSourceId)) : [];
  if (existing && shopRow.pixelKeySealed && shopRow.pixelEnabledAt) {
    const publishableKey = unseal(shopRow.pixelKeySealed, tx.secretKey, { previousSecretKeys: tx.previousSecretKeys, aad });
    if (!existing.disabledAt) return { publishableKey, enabledAt: shopRow.pixelEnabledAt };
    const enabledAt = nowOf(tx);
    await tx.db.update(sources).set({ disabledAt: null }).where(eq(sources.id, existing.id));
    await tx.db.update(shopifyShops).set({ pixelEnabledAt: enabledAt }).where(eq(shopifyShops.shopId, shopRow.shopId));
    return { publishableKey, enabledAt };
  }
  const key = newWriteKey();
  const enabledAt = nowOf(tx);
  const id = randomUUID();
  await tx.db.insert(sources).values({
    id, workspaceId: shopRow.workspaceId, kind: "pixel", name: SHOPIFY_PIXEL_SOURCE_NAME, keyPrefix: key.prefix, keyHash: key.hash,
    defaultConsentScope: "unknown", environment: "production", rateLimitPerMinute: SHOPIFY_PIXEL_RATE_LIMIT_PER_MINUTE,
  });
  await tx.db.update(shopifyShops).set({ pixelSourceId: id, pixelKeySealed: seal(key.key, tx.secretKey, { aad }), pixelEnabledAt: enabledAt })
    .where(eq(shopifyShops.shopId, shopRow.shopId));
  return { publishableKey: key.key, enabledAt };
}

/** When the pixel's newest event since it was enabled arrived, or null. A consent change alone is not a visit. */
async function lastPixelEventAt(tx: Deps, workspaceId: string, sourceId: string, enabledAt: Date): Promise<string | null> {
  const from = new Date(Math.max(enabledAt.getTime(), nowOf(tx).getTime() - PIXEL_EVENT_LOOKBACK_MS));
  // Bounded on occurred_at for the (workspace, time) index; a day of slack covers a browser clock that runs behind. An
  // event dated in the future is left out, so that one wrong clock cannot stand in front of every later event.
  const [row] = await tx.db.select({ receivedAt: events.receivedAt }).from(events)
    .where(and(
      eq(events.workspaceId, workspaceId), gte(events.occurredAt, new Date(from.getTime() - 24 * 3600_000)),
      lte(events.occurredAt, new Date(nowOf(tx).getTime() + 5 * 60_000)),
      eq(events.sourceId, sourceId), gte(events.receivedAt, enabledAt), ne(events.eventName, "consent_updated"),
    ))
    .orderBy(desc(events.occurredAt)).limit(1);
  return row ? row.receivedAt.toISOString() : null;
}

/** Disables both of a shop's sources. */
const disableSources = (tx: Deps, shopRow: typeof shopifyShops.$inferSelect) =>
  tx.db.update(sources).set({ disabledAt: nowOf(tx) })
    .where(and(inArray(sources.id, [shopRow.sourceId, ...(shopRow.pixelSourceId ? [shopRow.pixelSourceId] : [])]), isNull(sources.disabledAt)));

/** Creates the shop's workspace and sources, or enables what it already has. A workspace this bridge did not create is never adopted. */
async function provision(deps: Deps, input: z.infer<typeof InstallationBody>) {
  const conflict = () => new Refusal(409, "workspace_conflict");
  try {
    return await inTransaction(deps, async (outerTx) => {
      await lockShop(outerTx, input.shopId);
      const existingWsId = await lookupShopifyShopWorkspace(outerTx.db, input.shopId);
      const generation = input.installationGeneration;
      const answer = async (tx: Deps, status: "active" | "created", shopRow: typeof shopifyShops.$inferSelect) => {
        const pixel = await ensurePixel(tx, shopRow);
        const [current] = await tx.db.select({ pixelSourceId: shopifyShops.pixelSourceId }).from(shopifyShops).where(eq(shopifyShops.shopId, input.shopId));
        const lastEventAt = await lastPixelEventAt(tx, shopRow.workspaceId, current!.pixelSourceId!, pixel.enabledAt);
        return { status, workspaceId: shopRow.workspaceId, sourceId: shopRow.sourceId, pixel: { publishableKey: pixel.publishableKey, lastEventAt } };
      };
      if (existingWsId) {
        return withWorkspaceScope(outerTx.db, existingWsId, async (wsDb) => {
          const tx: Deps = { ...outerTx, db: wsDb as unknown as Db };
          const bound = await bindingFor(tx, input.shopId);
          if (!bound) throw conflict();
          if (bound.shop.erasingAt) throw erasing();
          // Only a newer installation may enable a source again after its uninstall.
          const known = bound.shop.installationGeneration;
          if (generation < known || (bound.source.disabledAt && generation === known)) {
            throw new Refusal(409, "stale_installation");
          }
          if (known < generation) {
            await tx.db.update(shopifyShops).set({ installationGeneration: generation }).where(eq(shopifyShops.shopId, input.shopId));
          }
          if (bound.workspace.shopDomain !== input.shopDomain) {
            await tx.db.update(workspaces).set({ shopDomain: input.shopDomain }).where(eq(workspaces.id, bound.workspace.id));
          }
          if (bound.source.disabledAt) {
            // Drain all pages of orphaned facts and fallback links left behind by an interrupted deactivation cleanup before reactivating.
            for (;;) {
              const drained = await reconcileDeactivatedShopAttribution(tx, bound.workspace.id, bound.source.disabledAt);
              if (drained.facts === 0 && drained.links === 0) break;
            }
          }
          await tx.db.update(sources).set({ disabledAt: null }).where(eq(sources.id, bound.source.id));
          return answer(tx, "active", bound.shop);
        });
      }
      const workspace = await createWorkspaceRecord(outerTx.db, {
        slug: `shopify-${input.shopId}`,
        name: input.shopDomain,
        shopDomain: input.shopDomain,
      });
      if (!workspace) throw conflict();
      return withWorkspaceScope(outerTx.db, workspace.id, async (wsDb) => {
        const tx: Deps = { ...outerTx, db: wsDb as unknown as Db };
        const [source] = await tx.db.insert(sources).values({
          id: randomUUID(), workspaceId: workspace.id, kind: "engine", name: SHOPIFY_SHELL_SOURCE_NAME,
          // Never disclosed. A sealed secret makes this an active engine source, which pairs browser and server purchases.
          hmacSecretSealed: seal(randomBytes(32).toString("base64"), deps.secretKey),
          defaultConsentScope: "unknown", environment: "production", rateLimitPerMinute: DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE,
        }).returning();
        const [shopRow] = await tx.db.insert(shopifyShops)
          .values({ shopId: input.shopId, workspaceId: workspace.id, sourceId: source!.id, installationGeneration: generation }).returning();
        return answer(tx, "created", shopRow!);
      });
    });
  } catch (err) {
    const facts = errorFacts(err);
    if ((facts.code ?? facts.cause_code) === "23505") throw conflict();
    throw err;
  }
}

/**
 * Shopify signs the order body but not the shop header, and every store shares the app's secret. The status URL names
 * the shop id when it has Shopify's usual shape, and no body is taken for a second shop.
 */
async function assertBodyBelongsToShop(tx: Deps, bound: { workspace: { id: string } }, shopId: string, body: string, payload: Obj) {
  const mismatch = () => new Refusal(409, "order_shop_mismatch");
  const statusUrl = scalar(payload.order_status_url);
  const named = statusUrl ? /^https:\/\/[^/]+\/(\d+)\/orders\//.exec(statusUrl)?.[1] : undefined;
  if (named && named !== shopId) throw mismatch();
  const sha256 = createHash("sha256").update(body, "utf8").digest("hex");
  const inserted = await tx.db.insert(shopifyOrderBodies)
    .values({ sha256, shopId, shopWorkspaceId: bound.workspace.id })
    .onConflictDoNothing()
    .returning({ sha256: shopifyOrderBodies.sha256 });
  if (inserted.length > 0) return;
  const [first] = await tx.db.select().from(shopifyOrderBodies).where(eq(shopifyOrderBodies.sha256, sha256));
  if (!first || first.shopId !== shopId) throw mismatch();
}

/**
 * Money is counted from a settled refund transaction, never from the refund itself: Shopify creates a refund once,
 * possibly while its money is still pending, and announces a transaction when it is created or settles.
 */
function settledRefund(transaction: Obj): Obj | undefined {
  if (scalar(transaction.kind)?.toLowerCase() !== "refund" || scalar(transaction.status)?.toLowerCase() !== "success") return undefined;
  return {
    id: transaction.id, order_id: transaction.order_id, processed_at: transaction.processed_at,
    created_at: transaction.created_at, transactions: [transaction],
  };
}

function log(deps: Deps, line: Record<string, unknown>): void {
  if (deps.log) deps.log(line);
  else process.stderr.write(JSON.stringify(line) + "\n");
}

/** An order or refund that will not be stored as sent. Alert on it. It carries no buyer data. */
const logRejected = (deps: Deps, code: string, input?: { shopId: string; topic: string }): void =>
  log(deps, { level: "error", msg: "shopify_order_rejected", code, ...(input ? { shopId: input.shopId, topic: input.topic } : {}) });

async function orderEvent(deps: Deps, limiter: SourceRateLimiter, input: z.infer<typeof OrderEventBody>) {
  try {
    const answer = await storeOrder(deps, limiter, input);
    const result = "body" in answer ? (answer.body as { status: string; code?: string; issues?: { path: string }[] }) : undefined;
    if (result && !["accepted", "duplicate", "ignored"].includes(result.status)) {
      logRejected(deps, result.code ?? [result.status, ...(result.issues ?? []).map((i) => i.path)].join(":"), input);
    }
    return answer;
  } catch (err) {
    // A 404 or a 503 asks for the order to be sent again. A 400 or a 409 does not get better by itself.
    if (err instanceof Refusal && (err.status === 400 || err.status === 409)) logRejected(deps, err.code, input);
    throw err;
  }
}

async function storeOrder(deps: Deps, limiter: SourceRateLimiter, input: z.infer<typeof OrderEventBody>) {
  const bound = await bindingForShop(deps, input.shopId);
  // A changed domain or a newer installation also answers this: the caller provisions, which records it, and sends again.
  if (!bound || bound.workspace.shopDomain !== input.shopDomain || bound.shop.installationGeneration < input.installationGeneration) {
    if (bound?.shop.erasingAt) throw erasing();
    throw new Refusal(404, "shop_not_provisioned");
  }
  const reconcileDeactivatedRetry = async (parsedBody: Record<string, unknown>) => {
    if (input.topic !== "orders/paid") return;
    await inTransaction(deps, (tx) => assertBodyBelongsToShop(tx, bound, input.shopId, input.body, parsedBody));
    const targets = bridgeAttributionTargets(deps, bound.source, input.topic, input.body, nowOf(deps));
    if (targets.orderIds.length > 0 || targets.anchorHashes.length > 0) {
      await cleanupOrphanedBridgeAttribution(deps, bound.workspace.id, targets.orderIds, targets.anchorHashes);
    }
  };
  if (bound.shop.erasingAt) {
    const parsedErasing = parsedObject(input.body);
    if (parsedErasing) {
      await runWithWorkspaceScope(bound.workspace.id, () => reconcileDeactivatedRetry(parsedErasing)).catch(() => {});
    }
    throw erasing();
  }
  return runWithWorkspaceScope(bound.workspace.id, async () => {
    const slot = await limiter.take(deps.db, bound.source.id, bound.source.rateLimitPerMinute, nowOf(deps));
    if (!slot.disabled && !slot.ok) return { limited: slot.retryAfterSec };
    const parsedPrecheck = parsedObject(input.body);
    if (!parsedPrecheck) throw new Refusal(400, "invalid_order_body");
    let attributionPending: Error | undefined;
    let createdAttributionOrders: string[] = [];
    let createdAnchorHashes: string[] = [];
    if (input.topic === "orders/paid") {
      // 1. Hold shared shop/source locks + verify shop ownership INSIDE the attribution transaction so an active
      //    uninstall/erasure cannot race mid-attribution, while committing refusals, links, and facts BEFORE the
      //    purchase enters `events` (eliminating any pre-refusal creator-credit window with zero lock contention
      //    against customer redactions).
      try {
        const attrRes = await attributeBridgeOrderBeforeIngest(
          deps,
          bound.source,
          input.topic,
          input.body,
          nowOf(deps),
          Infinity,
          async (tx) => {
            const [shopRow] = await tx.db.select().from(shopifyShops).where(eq(shopifyShops.shopId, input.shopId)).for("share");
            if (shopRow?.erasingAt) throw erasing();
            const [source] = await tx.db.select().from(sources).where(eq(sources.id, bound.source.id)).for("share");
            if (!source || source.disabledAt) throw new Refusal(409, "source_disabled");
            await assertBodyBelongsToShop(tx, bound, input.shopId, input.body, parsedPrecheck);
          },
        );
        attributionPending = attrRes.pending;
        createdAttributionOrders = attrRes.insertedOrderIds;
        createdAnchorHashes = attrRes.anchorHashes;
      } catch (err) {
        if (err instanceof AttributionPending) {
          const checkPayload = parsedObject(input.body)!;
          delete checkPayload.order_status_url;
          delete checkPayload.archway;
          delete checkPayload.consent_scope;
          await recordEnginePayloadRejectionIfInvalid(deps, bound.source, input.topic, checkPayload, nowOf(deps));
        } else if (err instanceof Refusal && (err.code === "source_disabled" || err.code === "shop_erasing")) {
          // If an earlier deactivation cleanup was interrupted and this disabled/erasing order retries, reconcile any
          // unaccepted orphaned fact/links for this verified shop body before returning 409/503.
          await reconcileDeactivatedRetry(parsedPrecheck);
        }
        throw err;
      }
    }
    // 2. Orders of one shop and a redaction can lock the same rows in opposite order.
    let answer: { body: unknown };
    try {
      answer = await retryDeadlock(deps, () => inTransaction(deps, async (tx) => {
        // Parsed for each attempt: the fields removed below are needed again if the transaction runs a second time.
        const payload = parsedObject(input.body)!;
        // Shared locks: an uninstall or a redaction waits for this event, and an event after either one sees it.
        const [shopRow] = await tx.db.select().from(shopifyShops).where(eq(shopifyShops.shopId, input.shopId)).for("share");
        if (shopRow?.erasingAt) throw erasing();
        const [source] = await tx.db.select().from(sources).where(eq(sources.id, bound.source.id)).for("share");
        if (!source || source.disabledAt) throw new Refusal(409, "source_disabled");
        await assertBodyBelongsToShop(tx, bound, input.shopId, input.body, payload);
        // The status URL carries the order's access key, and neither block below is part of a Shopify payload.
        delete payload.order_status_url;
        delete payload.archway;
        delete payload.consent_scope;
        const refund = input.topic === "order_transactions/create";
        const mapped = refund ? settledRefund(payload) : payload;
        if (!mapped) return { body: { status: "ignored" } };
        const outcome = await ingestEnginePayload(tx, source, refund ? "refunds/create" : input.topic, mapped, nowOf(tx));
        // An erased identity is dropped from an order before it is stored. If one is refused all the same, the money must not be: ask to be sent it again.
        if (outcome.accepted && "issues" in outcome.result && outcome.result.issues?.some((issue: { message: string }) => issue.message === "person_erased")) {
          log(deps, { level: "error", msg: "shopify_order_not_stored", shopId: input.shopId, topic: input.topic });
          throw new Refusal(503, "order_not_stored");
        }
        return { body: outcome.accepted ? outcome.result : outcome.rejection };
      }));
    } catch (err) {
      // If the shop became disabled or erasing between the attribution commit and purchase ingestion, reconcile any
      // newly written unaccepted `order_attribution` row and fallback links so no orphaned attribution survives.
      if (
        (createdAttributionOrders.length > 0 || createdAnchorHashes.length > 0) &&
        err instanceof Refusal &&
        (err.code === "source_disabled" || err.code === "shop_erasing")
      ) {
        await cleanupOrphanedBridgeAttribution(deps, bound.workspace.id, createdAttributionOrders, createdAnchorHashes);
      }
      throw err;
    }
    // 3. If only the `order_attribution` insert failed inside its savepoint, the refusals, links, and order event
    //    committed cleanly above; reply 503 now so the app retries and records the fact idempotently.
    if (attributionPending) throw attributionPending;
    return answer;
  });
}

async function uninstall(deps: Deps, input: z.infer<typeof InstallationBody>) {
  return inTransaction(deps, async (outerTx) => {
    await lockShop(outerTx, input.shopId);
    const wsId = await lookupShopifyShopWorkspace(outerTx.db, input.shopId);
    if (!wsId) return { status: "skipped_unknown_shop" };
    return withWorkspaceScope(outerTx.db, wsId, async (wsDb) => {
      const tx: Deps = { ...outerTx, db: wsDb as unknown as Db };
      const bound = await bindingFor(tx, input.shopId);
      if (!bound) return { status: "skipped_unknown_shop" };
      if (input.installationGeneration < bound.shop.installationGeneration) throw new Refusal(409, "stale_installation");
      // The uninstalled installation may be one no provision announced: record it, so it cannot enable the source later.
      await tx.db.update(shopifyShops).set({ installationGeneration: input.installationGeneration }).where(eq(shopifyShops.shopId, input.shopId));
      await disableSources(tx, bound.shop);
      return { status: "uninstalled" };
    });
  });
}

/** The owner turned tracking off in the app. The pixel key stops working until the next provision. Orders are not sent. */
async function disablePixel(deps: Deps, input: z.infer<typeof InstallationBody>) {
  return inTransaction(deps, async (outerTx) => {
    await lockShop(outerTx, input.shopId);
    const wsId = await lookupShopifyShopWorkspace(outerTx.db, input.shopId);
    if (!wsId) return { status: "skipped_unknown_shop" };
    return withWorkspaceScope(outerTx.db, wsId, async (wsDb) => {
      const tx: Deps = { ...outerTx, db: wsDb as unknown as Db };
      const bound = await bindingFor(tx, input.shopId);
      if (!bound) return { status: "skipped_unknown_shop" };
      if (input.installationGeneration < bound.shop.installationGeneration) throw new Refusal(409, "stale_installation");
      if (bound.shop.pixelSourceId) {
        await tx.db.update(sources).set({ disabledAt: nowOf(tx) }).where(and(eq(sources.id, bound.shop.pixelSourceId), isNull(sources.disabledAt)));
      }
      return { status: "pixel_disabled" };
    });
  });
}

/** Commits the erasing state and the request together, before anything is deleted. The runner does the deleting. */
async function redactShop(deps: Deps, input: z.infer<typeof InstallationBody>) {
  return inTransaction(deps, async (outerTx) => {
    await lockShop(outerTx, input.shopId);
    const wsId = await lookupShopifyShopWorkspace(outerTx.db, input.shopId);
    if (!wsId) return { status: "skipped_unknown_shop" };
    return withWorkspaceScope(outerTx.db, wsId, async (wsDb) => {
      const tx: Deps = { ...outerTx, db: wsDb as unknown as Db };
      const bound = await bindingFor(tx, input.shopId);
      if (!bound) return { status: "skipped_unknown_shop" };
      if (bound.shop.erasingAt) return { status: "accepted" };
      // A delayed shop/redact must never purge a shop that has since been installed again.
      if (input.installationGeneration < bound.shop.installationGeneration) throw new Refusal(409, "stale_installation");
      await tx.db.update(shopifyShops).set({ erasingAt: nowOf(tx) }).where(eq(shopifyShops.shopId, input.shopId));
      await disableSources(tx, bound.shop);
      // Queued deliveries must not copy events out again while the erasure runs.
      await tx.db.update(destinations).set({ enabled: false }).where(eq(destinations.workspaceId, bound.workspace.id));
      await tx.db.insert(shopifyErasures).values({ shopId: input.shopId, shopWorkspaceId: bound.workspace.id, kind: "shop", runAfter: nowOf(tx) });
      return { status: "accepted" };
    });
  });
}

/** Stores the request, sealed because it names a buyer, and answers. A large history outlasts the caller's time limit. */
async function redactCustomer(deps: Deps, input: z.infer<typeof RedactCustomerBody>) {
  const payload = parsedObject(input.body);
  if (!payload) throw new Refusal(400, "invalid_redaction_body");
  const customer = record(payload.customer);
  const request: CustomerRedaction = {
    subject: { user_id: scalar(customer?.id), email: scalar(customer?.email), phone: scalar(customer?.phone) },
    orderIds: (Array.isArray(payload.orders_to_redact) ? payload.orders_to_redact : []).flatMap((id) => scalar(id) ?? []),
  };
  if (request.orderIds.length > 10_000) throw new Refusal(400, "invalid_redaction_body");
  const bound = await bindingForShop(deps, input.shopId);
  if (!bound) return { status: "skipped_unknown_shop" };
  await runWithWorkspaceScope(bound.workspace.id, () =>
    deps.db.insert(shopifyErasures).values({
      shopId: input.shopId, shopWorkspaceId: bound.workspace.id, kind: "customer",
      payloadSealed: seal(JSON.stringify(request), deps.secretKey), runAfter: nowOf(deps),
    }),
  );
  return { status: "accepted" };
}

/** Returns this shop's stored events for the requested Shopify customer without crossing workspaces. */
async function dataRequest(deps: Deps, input: z.infer<typeof DataRequestBody>) {
  const payload = parsedObject(input.body);
  if (!payload) throw new Refusal(400, "invalid_data_request_body");
  const customer = record(payload.customer);
  const subject = {
    user_id: scalar(customer?.id),
    email: scalar(customer?.email),
    phone: scalar(customer?.phone),
  };
  const orderIds = (Array.isArray(payload.orders_requested) ? payload.orders_requested : []).flatMap((id) => scalar(id) ?? []);
  if (orderIds.length > 10_000) throw new Refusal(400, "invalid_data_request_body");
  const bound = await bindingForShop(deps, input.shopId);
  if (!bound) return { status: "skipped_unknown_shop", events: [], truncated: false };
  const exported = await runWithWorkspaceScope(bound.workspace.id, () =>
    exportCustomerData(deps, bound.workspace.id, subject, orderIds),
  );
  return { status: "ok", workspaceId: bound.workspace.id, ...exported };
}

export function mountShopifyShellBridge<E extends Env>(app: Hono<E>, deps: Deps, sourceLimiter: SourceRateLimiter): void {
  const bridge = new Hono();
  const secret = deps.shopifyShellSecret;
  const shopLimiter = new MemoryRateLimiter();
  /** Signatures already used, with the time each stops being fresh. Only correctly signed requests get in. */
  const used = new Map<string, number>();

  const fail = (c: Context, status: 400 | 401 | 404 | 409 | 413 | 415 | 429 | 503, error: string, headers?: Record<string, string>) =>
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
    if (!raw) {
      if (c.req.path.endsWith("/order-event")) logRejected(deps, "payload_too_large");
      return fail(c, 413, "payload_too_large");
    }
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
      if (!input.success) {
        if (path === "/order-event") logRejected(deps, "invalid_request");
        return fail(c, 400, "invalid_request");
      }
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
    action("/provision", InstallationBody, async (c, input) => c.json(await provision(deps, input)));
    action("/order-event", OrderEventBody, async (c, input) => {
      const outcome = await orderEvent(deps, sourceLimiter, input);
      return "limited" in outcome ? fail(c, 429, "rate_limited", { "retry-after": String(outcome.limited) }) : c.json(outcome.body);
    });
    action("/uninstall", InstallationBody, async (c, input) => c.json(await uninstall(deps, input)));
    action("/disable-pixel", InstallationBody, async (c, input) => c.json(await disablePixel(deps, input)));
    action("/redact-shop", InstallationBody, async (c, input) => c.json(await redactShop(deps, input)));
    action("/redact-customer", RedactCustomerBody, async (c, input) => c.json(await redactCustomer(deps, input)));
    action("/data-request", DataRequestBody, async (c, input) => c.json(await dataRequest(deps, input)));
  }
  bridge.all("*", (c) => c.json({ error: "not_found" }, 404));
  app.route(SHOPIFY_SHELL_BRIDGE_PREFIX, bridge);
}
