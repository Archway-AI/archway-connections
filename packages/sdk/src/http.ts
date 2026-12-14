// One HTTP request, recorded for the delivery log. Secrets leave the URL and headers before anything is recorded.
import type { DeliveryError, HttpRecord } from "./types.ts";

const SECRET_QUERY_KEYS = new Set(["api_secret", "access_token", "token", "key", "api_key", "client_secret", "refresh_token", "private_key", "apikey"]);

export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    for (const k of [...u.searchParams.keys()]) if (SECRET_QUERY_KEYS.has(k.toLowerCase())) u.searchParams.set(k, "REDACTED");
    return u.toString();
  } catch {
    return "invalid-url";
  }
}

/** Replaces every occurrence of a secret or raw personal value in a string. Values shorter than 4 characters are left (they would shred ordinary text). */
export function makeScrubber(values: Iterable<string | undefined | null>): (text: string) => string {
  const list = [...new Set([...values].filter((v): v is string => !!v && v.length >= 4))].sort((a, b) => b.length - a.length);
  return (text) => list.reduce((acc, v) => acc.split(v).join("[redacted]"), text);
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
    const text = await res.text().catch(() => "");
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
