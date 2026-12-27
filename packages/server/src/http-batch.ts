import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { BatchBody } from "@archwayai/connections-spec";
import { readWebhookBytes } from "./sources/webhook-auth.ts";

const decompress = promisify(gunzip);
const limits = {
  segment: { bytes: 500_000, events: 2_500 },
  rudderstack: { bytes: 4_000_000, events: 2_500 },
} as const;
export type HttpBatchProfile = keyof typeof limits;
const eventBytes = 32_000;

export function httpBatchProfiles(config?: ReadonlyMap<string, HttpBatchProfile>) {
  const profiles = new Map(config);
  for (const profile of profiles.values()) {
    if (!Object.hasOwn(limits, profile)) throw new Error("Unknown HTTP batch profile");
  }
  return profiles;
}

/**
 * JSON.parse has already checked the syntax. Count each original element, including escapes
 * and internal whitespace. Stringifying parsed objects can shrink both escapes and numbers.
 * Only the root keys and immediate batch members matter. Never recurse into a producer's data.
 */
function checkWireSizes(json: string) {
  const keys = new Set<string>();
  let ambiguous = false;
  let depth = 0;
  let keyStart = -1;
  let expectingKey = false;
  let batchKey = false;
  let memberStart = -1;
  let index = 0;
  for (let i = 0; i < json.length; i++) {
    const ch = json[i];
    if (keyStart >= 0) {
      if (ch === "\\") i++;
      else if (ch === '"') {
        if (expectingKey) {
          const key = JSON.parse(json.slice(keyStart, i + 1)) as string;
          if (keys.has(key)) ambiguous = true;
          keys.add(key);
          batchKey = key === "batch";
          expectingKey = false;
        }
        keyStart = -1;
      }
    } else if (ch === '"') {
      keyStart = i;
    } else if (ch === "[" || ch === "{") {
      if (depth === 0) expectingKey = true;
      if (depth === 1 && batchKey && ch === "[") memberStart = i + 1;
      depth++;
    } else {
      if (depth === 2 && memberStart >= 0 && (ch === "," || ch === "]")) {
        if (Buffer.byteLength(json.slice(memberStart, i).trim()) > eventBytes) {
          return { error: "event_too_large", index, max_bytes: eventBytes } as const;
        }
        index++;
        memberStart = ch === "]" ? -1 : i + 1;
      }
      if (ch === "}" || ch === "]") depth--;
      if (depth === 1 && ch === ",") expectingKey = true;
    }
  }
  if (ambiguous) return { error: "ambiguous_batch" } as const;
}

type Envelope = { parts: Record<string, unknown>[]; rejection?: { error: string; max_events?: number } };
type Preflight =
  | { ok: false; status: 400 | 413; body: { error: string; max_bytes?: number; max_events?: number; index?: number } }
  | { ok: true; envelope: Envelope }
  | { ok: true; native: unknown };

export async function readProfiledBatch(
  request: Request, profile: HttpBatchProfile, gzip: boolean, nativeBytes: number, chunkSize: number,
): Promise<Preflight> {
  const limit = limits[profile];
  const maximum = Math.max(nativeBytes, limit.bytes);
  const tooLarge = (max_bytes: number): Preflight => ({ ok: false, status: 413, body: { error: "payload_too_large", max_bytes } });
  const invalid: Preflight = { ok: false, status: 400, body: { error: "invalid_batch" } };
  // Read a modest overrun up to the first excess chunk. Closing the connection
  // mid-upload can conceal the 413 behind EPIPE for a pooled HTTP/1 client.
  if (Number(request.headers.get("content-length")) > maximum + nativeBytes) return tooLarge(maximum);
  const bytes = await readWebhookBytes(request.body, maximum);
  if (!bytes) return tooLarge(maximum);
  let json: string;
  let raw: Record<string, unknown>;
  let size: number;
  try {
    const decoded = gzip ? await decompress(bytes, { maxOutputLength: maximum }) : bytes;
    size = Math.max(bytes.length, decoded.length);
    json = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
    raw = JSON.parse(json);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE") return tooLarge(maximum);
    return invalid;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid;
  if (!Object.hasOwn(raw, "batch")) return size > nativeBytes ? tooLarge(nativeBytes) : { ok: true, native: raw };
  if (size > limit.bytes) return tooLarge(limit.bytes);
  const problem = checkWireSizes(json);
  if (problem?.error === "event_too_large") return { ok: false, status: 413, body: problem };

  // Preserve native readBatch precedence (events before batch) on mixed envelopes.
  // Attribution reads at most one native chunk for these invalid shapes.
  if (Object.hasOwn(raw, "events") || !Array.isArray(raw.batch) || !raw.batch.length) {
    return { ok: true, envelope: { parts: [raw], rejection: invalid.body } };
  }
  const parts: Record<string, unknown>[] = [];
  const count = Math.min(raw.batch.length, limit.events);
  for (let i = 0; i < count; i += chunkSize) {
    parts.push({
      batch: raw.batch.slice(i, Math.min(i + chunkSize, count)), consent: raw.consent,
      integrations: raw.integrations, sentAt: raw.sentAt, sent_at: raw.sent_at,
    });
  }
  const rejection = raw.batch.length > limit.events ? { error: "invalid_batch", max_events: limit.events } : problem;
  return { ok: true, envelope: { parts, rejection } };
}

/** Run only after recording the bounded raw messages and checking the rate slot. */
export function validateProfiledBatch({ parts, rejection }: Envelope) {
  if (rejection) return { ok: false, body: rejection } as const;
  const chunks: Array<typeof BatchBody._output> = [];
  let index = 0;
  for (const part of parts) {
    const body = BatchBody.safeParse(part);
    if (!body.success) return { ok: false, body: { error: "invalid_batch" } } as const;
    for (const event of body.data.events) {
      if (event && typeof event === "object" && "messageId" in event && "event_id" in event
        && event.event_id !== event.messageId) {
        return { ok: false, body: { error: "conflicting_event_id", index } } as const;
      }
      index++;
    }
    chunks.push(body.data);
  }
  return { ok: true, chunks } as const;
}
