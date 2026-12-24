import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { runWithSystemScope } from "../db/client.ts";
import { sources } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { unseal } from "../secrets.ts";
import { webhookAad } from "./providers.ts";
import type { WebhookProvider } from "./providers.ts";

const FRESH_MS = 300_000;
const iso = z.iso.datetime({ offset: true });
const fresh = (at: number, now: Date) => Math.abs(now.getTime() - at) <= FRESH_MS;

function matches(mac: string, header: string | null) {
  // Compare the encoded bytes too. Node's base64 decoder otherwise silently skips invalid characters.
  if (!header) return false;
  const supplied = Buffer.from(header);
  return supplied.length === mac.length && timingSafeEqual(Buffer.from(mac), supplied);
}

function validSignature(
  kind: WebhookProvider, key: string, headers: Headers, raw: Uint8Array, now: Date,
) {
  const hmac = (prefix = "") => createHmac("sha256", key).update(prefix).update(raw);
  switch (kind) {
    case "shopify":
      return matches(hmac().digest("base64"), headers.get("x-shopify-hmac-sha256"));
    case "stripe": {
      const fields = headers.get("stripe-signature")?.split(",").map(s => s.trim()) ?? [];
      const dates = fields.filter(s => s.startsWith("t="));
      if (dates.length !== 1 || !/^t=\d{1,12}$/.test(dates[0]!)) return false;
      const timestamp = dates[0]!.slice(2);
      if (!fresh(Number(timestamp) * 1000, now)) return false;
      const expected = hmac(timestamp + ".").digest("hex");
      return fields.some(s => s.startsWith("v1=") && matches(expected, s.slice(3)));
    }
    case "zendesk": {
      const date = headers.get("x-zendesk-webhook-signature-timestamp");
      return !!date && iso.safeParse(date).success && fresh(Date.parse(date), now)
        && matches(hmac(date).digest("base64"), headers.get("x-zendesk-webhook-signature"));
    }
    default:
      return matches(hmac().digest("hex"), headers.get(`x-${kind}-signature`));
  }
}

/** Read once, with the same bound for declared and streamed uploads. Do not buffer the excess. */
export async function readWebhookBytes(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > limit) return;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

// Node 24 supplies the original numeric lexeme to the reviver. Preserve opaque IDs before
// JS rounds a 64-bit integer. Leave amounts, quantities and timestamps numeric.
function preserveIds(name: string, value: unknown, context?: { source?: string }) {
  if ((name === "id" || name.endsWith("_id")) && typeof value === "number" &&
      context?.source && /^\d+$/.test(context.source)) return context.source;
  return value;
}

export async function authenticateWebhook(
  deps: Deps, kind: WebhookProvider, sourceId: string, headers: Headers, raw: Uint8Array, now: Date,
) {
  const [source] = await runWithSystemScope(() =>
    deps.db.select().from(sources).where(and(
      eq(sources.id, sourceId), eq(sources.kind, kind), isNull(sources.disabledAt),
    )),
  );
  if (!source?.hmacSecretSealed?.startsWith("v2.")) return;
  let key: string;
  try {
    key = unseal(source.hmacSecretSealed, deps.secretKey, {
      previousSecretKeys: deps.previousSecretKeys, aad: webhookAad(source.workspaceId, source.id, kind),
    });
  } catch {
    return;
  }
  if (!validSignature(kind, key, headers, raw, now)) return;

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw), preserveIds);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  } catch {
    return;
  }
  // Signed delivery time for Stripe and Zendesk, signed resource revision for body-only contracts.
  // Never extend the replay window from a caller-controlled header or receipt time.
  let occurredAt: string;
  if (kind === "stripe") {
    const created = payload.created;
    if (typeof created !== "number" || !Number.isSafeInteger(created) || created < 1 || created > 253402300799) return;
    occurredAt = new Date(created * 1000).toISOString();
  } else if (kind === "zendesk") {
    occurredAt = headers.get("x-zendesk-webhook-signature-timestamp")!;
  } else {
    const date = iso.safeParse(kind === "shopify"
      ? payload.updated_at ?? payload.processed_at ?? payload.created_at
      : payload.timestamp);
    if (!date.success || !fresh(Date.parse(date.data), now)) return;
    occurredAt = date.data;
  }
  return { source, payload, occurredAt };
}
