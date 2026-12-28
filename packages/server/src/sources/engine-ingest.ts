// What happens to an authenticated engine-shaped payload: map it, validate it, store it, or record why not. The engine
// route and the Shopify app bridge both end here, after each has done its own authentication and freshness check.
import { fitShopifyOrder } from "./shopify-order-fit.ts";
import { SHOPIFY_SHELL_SOURCE_NAME } from "./shopify-source-names.ts";
import { parseEvent } from "@archwayai/connections-spec";
import { runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { engineRejections } from "../db/schema.ts";
import { collectionReceipt, defaultsFor, storeEngineEvent } from "../ingest.ts";
import type { IngestResult, SourceRow } from "../ingest.ts";
import { engineEventFrom, extractEngineIds, sanitizeEngineId } from "./engine.ts";
import type { EngineMapped } from "./engine.ts";

export type EngineRejection = { status: "rejected"; code: string; error: string; issues?: { path: string; message: string }[] };

export async function recordEngineRejection(
  deps: Deps, source: SourceRow, topic: string, now: Date, code: string, error: string,
  ids?: { orderId?: string; refundId?: string }, issues?: { path: string; message: string }[],
): Promise<EngineRejection> {
  await runWithWorkspaceScope(source.workspaceId, () =>
    deps.db.insert(engineRejections).values({
      workspaceId: source.workspaceId,
      sourceId: source.id,
      topic,
      code,
      error: error.slice(0, 300),
      orderId: sanitizeEngineId(ids?.orderId) ?? null,
      refundId: sanitizeEngineId(ids?.refundId) ?? null,
      createdAt: now,
    }),
  );
  return { status: "rejected", code, error, ...(issues ? { issues } : {}) };
}

/** The event of a payload as its source stores it. A store's own order or refund is made to fit, not refused. */
export function mapEnginePayload(source: Pick<SourceRow, "name">, topic: string, payload: unknown, now: Date): EngineMapped {
  const mapped = engineEventFrom(topic, payload, now);
  return mapped && "event" in mapped && source.name === SHOPIFY_SHELL_SOURCE_NAME ? { ...mapped, event: fitShopifyOrder(mapped.event) } : mapped;
}

/**
 * Checks whether an engine payload would be rejected before storage (unmapped, domain-rejected, or invalid schema)
 * and, if so, records the `engine_rejections` row without ever writing to `events`. Returns `true` if rejected.
 */
export async function recordEnginePayloadRejectionIfInvalid(
  deps: Deps, source: SourceRow, topic: string, payload: unknown, now: Date,
): Promise<boolean> {
  return runWithWorkspaceScope(source.workspaceId, async () => {
    const reject = async (...args: [code: string, error: string, ids?: { orderId?: string; refundId?: string }, issues?: { path: string; message: string }[]]) => {
      await recordEngineRejection(deps, source, topic, now, ...args);
      return true;
    };
    const mapped = mapEnginePayload(source, topic, payload, now);
    if (!mapped) return reject("unmapped_payload", "payload does not map to an event", extractEngineIds(topic, payload));
    if ("rejected" in mapped) return reject(mapped.code, mapped.rejected, { orderId: mapped.orderId, refundId: mapped.refundId });
    const parsed = parseEvent(mapped.event, defaultsFor(source, {}, deps));
    if (!parsed.ok) {
      const safePaths = [...new Set(parsed.issues.map((i) => i.path).filter((p) => p && /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/i.test(p)))].slice(0, 6);
      const safeMsg = safePaths.length > 0 ? `invalid event payload (${safePaths.join(", ")})` : "invalid event payload";
      return reject("invalid_event", safeMsg, { orderId: mapped.orderId, refundId: mapped.refundId }, parsed.issues);
    }
    return false;
  });
}

/** A rejection is final: the same payload would not map next time either, so callers answer it with a 2xx. */
export async function ingestEnginePayload(
  deps: Deps, source: SourceRow, topic: string, payload: unknown, now: Date,
): Promise<{ accepted: true; result: IngestResult } | { accepted: false; rejection: EngineRejection }> {
  return runWithWorkspaceScope(source.workspaceId, async () => {
    const reject = async (...args: [code: string, error: string, ids?: { orderId?: string; refundId?: string }, issues?: { path: string; message: string }[]]) =>
      ({ accepted: false as const, rejection: await recordEngineRejection(deps, source, topic, now, ...args) });
    const mapped = mapEnginePayload(source, topic, payload, now);
    if (!mapped) return reject("unmapped_payload", "payload does not map to an event", extractEngineIds(topic, payload));
    if ("rejected" in mapped) return reject(mapped.code, mapped.rejected, { orderId: mapped.orderId, refundId: mapped.refundId });
    const parsed = parseEvent(mapped.event, defaultsFor(source, {}, deps));
    if (!parsed.ok) {
      const safePaths = [...new Set(parsed.issues.map((i) => i.path).filter((p) => p && /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/i.test(p)))].slice(0, 6);
      const safeMsg = safePaths.length > 0 ? `invalid event payload (${safePaths.join(", ")})` : "invalid event payload";
      return reject("invalid_event", safeMsg, { orderId: mapped.orderId, refundId: mapped.refundId }, parsed.issues);
    }
    const result = await storeEngineEvent(deps, source, parsed.event, mapped.ownConsent);
    return { accepted: true, result: collectionReceipt(result) };
  });
}
