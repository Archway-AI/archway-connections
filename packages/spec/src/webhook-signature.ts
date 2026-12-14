// Replay-resistant HMAC-SHA256 webhook signature signing & constant-time verification (`t=<unixSec>,v1=<hex>`).
// Shared by @archwayai/connections-destinations (sender), @archwayai/connections-node (receiver), and @archwayai/connections-mcp (CLI/MCP).
import { createHmac, timingSafeEqual } from "node:crypto";

/** Computes a replay-resistant HMAC-SHA256 signature header (`t=<unixSec>,v1=<hex>`). */
export function signWebhookBody(rawBody: string, secret: string, timestampSec: number): string {
  const mac = createHmac("sha256", secret).update(`${timestampSec}.${rawBody}`).digest("hex");
  return `t=${timestampSec},v1=${mac}`;
}

export type WebhookVerifyResult = { ok: true; timestampSec: number } | { ok: false; reason: string };

/** Verifies an Archway webhook signature header (`t=<unixSec>,v1=<hex>`) using constant-time comparison and a timestamp tolerance window. */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string,
  opts: { nowSec?: number; toleranceSec?: number } = {},
): WebhookVerifyResult {
  if (!signatureHeader) return { ok: false, reason: "missing signature header" };
  if (!secret) return { ok: false, reason: "missing signing secret" };
  let timestampSec: number | undefined;
  const sigs: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "t" && /^\d+$/.test(val)) timestampSec = Number(val);
    if (key === "v1" && /^[0-9a-f]{64}$/i.test(val)) sigs.push(val.toLowerCase());
  }
  if (timestampSec === undefined || !Number.isSafeInteger(timestampSec)) return { ok: false, reason: "missing or invalid timestamp" };
  if (sigs.length === 0) return { ok: false, reason: "missing v1 signature" };
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = opts.toleranceSec ?? 300;
  if (Math.abs(nowSec - timestampSec) > toleranceSec) return { ok: false, reason: "signature timestamp outside tolerance window" };
  const expected = Buffer.from(createHmac("sha256", secret).update(`${timestampSec}.${rawBody}`).digest("hex"), "hex");
  for (const hex of sigs) {
    const actual = Buffer.from(hex, "hex");
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return { ok: true, timestampSec };
  }
  return { ok: false, reason: "signature mismatch" };
}
