// One HTTP request, recorded for the delivery log. Secrets leave the URL and headers before anything is recorded.
import type { DeliveryError, HttpRecord } from "./types.ts";

const SECRET_QUERY_KEYS = new Set([
  "api_secret",
  "access_token",
  "token",
  "key",
  "api_key",
  "apikey",
  "client_secret",
  "refresh_token",
  "private_key",
  "password",
  "passwd",
  "pass",
  "secret",
  "auth",
  "authorization",
  "sig",
  "signature",
  "x-clickhouse-key",
  "jwt",
  "code",
]);

const SECRET_QUERY_RE = /(?:^|[_-])(?:secret|token|key|pass(?:word)?|auth(?:orization)?|sig(?:nature)?|jwt)(?:$|[_-])/i;

export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB

export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
    }
    for (const k of [...u.searchParams.keys()]) {
      const lower = k.toLowerCase();
      if (SECRET_QUERY_KEYS.has(lower) || SECRET_QUERY_RE.test(lower)) {
        u.searchParams.set(k, "REDACTED");
      }
    }
    return u.toString();
  } catch {
    return "invalid-url";
  }
}

/** Replaces every occurrence of a secret or raw personal value (plus URL-encoded variants) in a string. Values shorter than 4 characters are left. */
export function makeScrubber(values: Iterable<string | undefined | null>): (text: string) => string {
  const expanded = new Set<string>();
  for (const raw of values) {
    if (!raw || raw.length < 4) continue;
    expanded.add(raw);
    const encoded = encodeURIComponent(raw);
    if (encoded !== raw && encoded.length >= 4) expanded.add(encoded);
  }
  if (expanded.size === 0) return (text) => text;
  const list = [...expanded].sort((a, b) => b.length - a.length);
  const minLen = list[list.length - 1]!.length;

  if (list.length <= 8) {
    return (text) => {
      if (text.length < minLen) return text;
      let acc = text;
      for (const v of list) {
        if (acc.includes(v)) acc = acc.replaceAll(v, "[redacted]");
      }
      return acc;
    };
  }

  // Every needle has length >= 4: index an 8 KiB 2-char L1 prefilter bitset (masked to the low byte so all UTF-16
  // code units stay sound with zero false negatives) plus an exact 4-char prefix map. Non-matching strings scan in
  // O(text.length) with zero allocations and no RegExp compilation; matched needles run longest-first for exact
  // overlapping-needle parity.
  const pairBits = new Uint8Array(8192);
  const byPrefix4 = new Map<string, string[]>();
  for (const v of list) {
    const pair = ((v.charCodeAt(0) & 0xff) << 8) | (v.charCodeAt(1) & 0xff);
    pairBits[pair >> 3]! |= 1 << (pair & 7);
    const p4 = v.slice(0, 4);
    let bucket = byPrefix4.get(p4);
    if (!bucket) { bucket = []; byPrefix4.set(p4, bucket); }
    bucket.push(v);
  }

  return (text) => {
    const n = text.length;
    if (n < minLen) return text;
    let hits: Set<string> | undefined;
    const limit = n - 3;
    for (let i = 0; i < limit; i++) {
      const pair = ((text.charCodeAt(i) & 0xff) << 8) | (text.charCodeAt(i + 1) & 0xff);
      if ((pairBits[pair >> 3]! & (1 << (pair & 7))) === 0) continue;
      const bucket = byPrefix4.get(text.slice(i, i + 4));
      if (!bucket) continue;
      for (const v of bucket) {
        if (i + v.length <= n && text.startsWith(v, i)) {
          if (!hits) hits = new Set();
          hits.add(v);
        }
      }
    }
    if (!hits) return text;
    const ordered = hits.size > 1 ? [...hits].sort((a, b) => b.length - a.length) : [...hits];
    let acc = text;
    for (const v of ordered) {
      if (acc.includes(v)) acc = acc.replaceAll(v, "[redacted]");
    }
    return acc;
  };
}

/** Recursively scrubs string values (and object keys) without corrupting JSON structure when secrets contain quotes or braces. */
export function scrubDeep<T>(value: T, scrub: (text: string) => string): T {
  if (typeof value === "string") return scrub(value) as T;
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, scrub)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[scrub(k)] = scrubDeep(v, scrub);
    }
    return out as T;
  }
  return value;
}

/**
 * Reads an HTTP Response body as UTF-8 text capped strictly at `maxBytes` (cancelling the stream immediately if exceeded)
 * so an oversized or hostile upstream response can never OOM-crash the process.
 */
export async function readBoundedText(
  res: Response,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
  options: { throwOnOverflow?: boolean } = {},
): Promise<{ text: string; truncated: boolean }> {
  const limit = Math.max(1, Math.trunc(maxBytes));
  if (!res.body || typeof res.body.getReader !== "function") {
    const raw = await res.text();
    const buf = Buffer.from(raw, "utf8");
    if (buf.length > limit) {
      if (options.throwOnOverflow) throw new Error(`HTTP response exceeded ${limit} bytes`);
      return { text: buf.subarray(0, limit).toString("utf8"), truncated: true };
    }
    return { text: raw, truncated: false };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > limit) {
        if (options.throwOnOverflow) {
          await reader.cancel().catch(() => {});
          throw new Error(`HTTP response exceeded ${limit} bytes`);
        }
        const remaining = limit - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        total = limit;
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = Buffer.concat(chunks, total);
  return { text: merged.toString("utf8"), truncated };
}

export type RequestOptions = {
  fetch: typeof fetch;
  method: "GET" | "POST" | "PUT" | "PATCH";
  url: string;
  headers?: Record<string, string>;
  /** JSON body. Sent as application/json unless `rawBody` is given. */
  json?: unknown;
  rawBody?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Maximum response bytes buffered in memory (default 1 MiB). */
  maxResponseBytes?: number;
  /** What the log may keep about the request. Never the body itself unless it is secret-free by construction. */
  summary: Record<string, unknown>;
  excerptChars?: number;
};

/** Connection errors that happen before a request leaves this machine. */
const NEVER_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ERR_INVALID_URL"]);

export type HttpResult = { record: HttpRecord; status?: number; text: string; headers?: Headers; error?: DeliveryError };

/** Parses a Retry-After header (seconds or an HTTP date) to milliseconds. */
export function retryAfterMs(headers: Headers | undefined, now = Date.now()): number | undefined {
  const v = headers?.get("retry-after");
  if (!v) return undefined;
  const seconds = Number(v);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

export async function request(o: RequestOptions): Promise<HttpResult> {
  const started = performance.now();
  const body = o.rawBody ?? (o.json === undefined ? undefined : JSON.stringify(o.json));
  const headers = { ...(body !== undefined && !o.rawBody ? { "content-type": "application/json" } : {}), ...o.headers };
  const record: HttpRecord = { method: o.method, url: redactUrl(o.url), durationMs: 0, request: o.summary };
  try {
    const signals = [AbortSignal.timeout(o.timeoutMs ?? 15_000), ...(o.signal ? [o.signal] : [])];
    const res = await o.fetch(o.url, { method: o.method, headers, body, redirect: "manual", signal: AbortSignal.any(signals) });
    const { text } = await readBoundedText(res, o.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES).catch(() => ({ text: "" }));
    record.status = res.status;
    record.responseExcerpt = text.slice(0, o.excerptChars ?? 500);
    record.durationMs = Math.round(performance.now() - started);
    return { record, status: res.status, text, headers: res.headers };
  } catch (e) {
    record.durationMs = Math.round(performance.now() - started);
    const err = e as Error & { cause?: { code?: string } };
    // A name that did not resolve and a refused connection cannot have reached the vendor. A timeout, a reset or an abort may have.
    const neverSent = err.cause?.code !== undefined && NEVER_SENT.has(err.cause.code);
    return { record, text: "", error: { message: `${err.name}: ${err.message}`.slice(0, 300), network: true, ambiguous: !neverSent } };
  }
}

/** The error to report for a non-2xx answer. */
export function httpError(result: HttpResult, code?: string): DeliveryError {
  return { message: `HTTP ${result.status}`, status: result.status, code, retryAfterMs: retryAfterMs(result.headers) };
}

/** The usual classification by status: 401 and 403 reauth, 408 and 429 and 5xx retry, other 4xx drop, network errors retry. */
export function classifyByStatus(error: DeliveryError): "retry" | "drop" | "reauth" {
  if (error.network || error.status === undefined) return "retry";
  if (error.status === 401 || error.status === 403) return "reauth";
  if (error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500) return "retry";
  return "drop";
}

/** Every item failed the same way (a request that never completed). */
export const failAll = (count: number, error: DeliveryError): { ok: false; error: DeliveryError }[] => Array.from({ length: count }, () => ({ ok: false as const, error }));
export const okAll = (count: number): { ok: true }[] => Array.from({ length: count }, () => ({ ok: true as const }));
