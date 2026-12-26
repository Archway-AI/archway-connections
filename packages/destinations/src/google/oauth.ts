// Google OAuth for the Google Ads family of adapters: the refresh-token grant against the token endpoint.
// https://developers.google.com/google-ads/api/rest/auth (token URL, form-encoded refresh-token grant)
import { createHash } from "node:crypto";
import { makeScrubber, request, retryAfterMs } from "@archwayai/connections-sdk";
import type { DeliveryError, HttpRecord } from "@archwayai/connections-sdk";

export const TOKEN_URL = "https://www.googleapis.com/oauth2/v3/token";

const MAX_TOKEN_CACHE_ENTRIES = 512;
const REFRESH_SKEW_MS = 60_000;
const MAX_TTL_MS = 3_540_000;

type CachedToken = { token: string; issuedAtMs: number; expiresAtMs: number };
type AccessTokenResult = { record: HttpRecord; token?: string; error?: DeliveryError; cached?: boolean };

// Scoped per `fetch` implementation via WeakMap so tests with fresh mock fetches stay isolated and GC cleanly,
// while production's shared `fetch` reuses valid Google access tokens across batches.
const tokenCaches = new WeakMap<typeof fetch, Map<string, CachedToken>>();
const inFlightRefreshes = new WeakMap<typeof fetch, Map<string, Promise<AccessTokenResult>>>();

function credentialCacheKey(credentials: Record<string, string>): string {
  const { client_id = "", client_secret = "", refresh_token = "" } = credentials;
  return createHash("sha256").update(JSON.stringify([client_id, client_secret, refresh_token]), "utf8").digest("hex");
}

function cacheFor(fetchImpl: typeof fetch): Map<string, CachedToken> {
  let cache = tokenCaches.get(fetchImpl);
  if (!cache) {
    cache = new Map();
    tokenCaches.set(fetchImpl, cache);
  }
  return cache;
}

function inFlightFor(fetchImpl: typeof fetch): Map<string, Promise<AccessTokenResult>> {
  let map = inFlightRefreshes.get(fetchImpl);
  if (!map) {
    map = new Map();
    inFlightRefreshes.set(fetchImpl, map);
  }
  return map;
}

function writeCache(cache: Map<string, CachedToken>, key: string, entry: CachedToken, nowMs: number): void {
  cache.delete(key);
  if (cache.size >= MAX_TOKEN_CACHE_ENTRIES) {
    for (const [k, v] of cache) {
      if (nowMs >= v.expiresAtMs || nowMs < v.issuedAtMs) cache.delete(k);
    }
    while (cache.size >= MAX_TOKEN_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(key, entry);
}

/** Evicts any cached access token for this credential set (optionally CAS-guarded against `staleToken` so concurrent 401s never evict a freshly rotated token). */
export function invalidateAccessToken(ctx: { credentials: Record<string, string>; fetch: typeof fetch }, staleToken?: string): void {
  const cache = tokenCaches.get(ctx.fetch);
  if (!cache) return;
  const key = credentialCacheKey(ctx.credentials);
  if (staleToken !== undefined && cache.get(key)?.token !== staleToken) return;
  cache.delete(key);
}

function parseExpiresInSec(raw: unknown): number {
  if (raw === undefined) return 3600;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function waitWithSignal(promise: Promise<AccessTokenResult>, signal: AbortSignal | undefined): Promise<AccessTokenResult> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.resolve({
      record: { method: "POST", url: TOKEN_URL, durationMs: 0, request: { grant_type: "refresh_token" } },
      error: { message: "AbortError: request aborted", network: true, ambiguous: false },
    });
  }
  return new Promise<AccessTokenResult>((resolve, reject) => {
    const onAbort = () => {
      resolve({
        record: { method: "POST", url: TOKEN_URL, durationMs: 0, request: { grant_type: "refresh_token" } },
        error: { message: "AbortError: request aborted", network: true, ambiguous: true },
      });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (res) => { signal.removeEventListener("abort", onAbort); resolve(res); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

export const parseJson = (text: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/** One refresh-token grant (cached per credential hash and fetch instance until 60 s before expiry). Never logs the token or the secrets: the request summary names only the grant type and the excerpt is the OAuth error code. */
export async function accessToken(ctx: { credentials: Record<string, string>; fetch: typeof fetch; signal?: AbortSignal; now?: Date; forceRefresh?: boolean; staleToken?: string }): Promise<AccessTokenResult> {
  const nowMs = ctx.now ? ctx.now.getTime() : Date.now();
  const key = credentialCacheKey(ctx.credentials);
  const cache = cacheFor(ctx.fetch);
  const hit = cache.get(key);
  if (hit && nowMs >= hit.issuedAtMs && nowMs < hit.expiresAtMs) {
    // Reuse a valid token unless force-refreshing; if a concurrent caller already rotated past `staleToken`, reuse that fresh token instead of stampeding.
    if (!ctx.forceRefresh || (ctx.staleToken !== undefined && hit.token !== ctx.staleToken)) {
      return {
        record: { method: "POST", url: TOKEN_URL, status: 200, durationMs: 0, request: { grant_type: "refresh_token", cached: true }, responseExcerpt: "" },
        token: hit.token,
        cached: true,
      };
    }
    cache.delete(key);
  }

  if (ctx.signal?.aborted) {
    return {
      record: { method: "POST", url: TOKEN_URL, durationMs: 0, request: { grant_type: "refresh_token" } },
      error: { message: "AbortError: request aborted", network: true, ambiguous: false },
    };
  }

  const inFlight = inFlightFor(ctx.fetch);
  const existing = inFlight.get(key);
  if (existing) return waitWithSignal(existing, ctx.signal);

  const { client_id = "", client_secret = "", refresh_token = "" } = ctx.credentials;
  const run = (async (): Promise<AccessTokenResult> => {
    const r = await request({
      fetch: ctx.fetch, method: "POST", url: TOKEN_URL,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      rawBody: new URLSearchParams({ grant_type: "refresh_token", client_id, client_secret, refresh_token }).toString(),
      summary: { grant_type: "refresh_token" },
      excerptChars: 0,
    });
    const scrub = makeScrubber([client_id, client_secret, refresh_token, ctx.staleToken]);
    if (r.error) return { record: r.record, error: { ...r.error, message: scrub(r.error.message) } };
    const body = parseJson(r.text);
    const token = typeof body?.access_token === "string" ? body.access_token : undefined;
    if (r.status === 200 && token) {
      const expiresInSec = parseExpiresInSec(body?.expires_in);
      const ttlMs = Math.min(MAX_TTL_MS, Math.max(0, Math.floor(expiresInSec * 1000) - REFRESH_SKEW_MS));
      if (ttlMs > 0) writeCache(cache, key, { token, issuedAtMs: nowMs, expiresAtMs: nowMs + ttlMs }, nowMs);
      return { record: r.record, token, cached: false };
    }
    cache.delete(key);
    const code = typeof body?.error === "string" ? scrub(body.error).slice(0, 128) : undefined;
    r.record.responseExcerpt = code ?? "";
    return { record: r.record, error: { message: `token endpoint HTTP ${r.status}${code ? `: ${code}` : ""}`, status: r.status, code, retryAfterMs: retryAfterMs(r.headers) } };
  })();

  inFlight.set(key, run);
  const cleanup = () => {
    if (inFlight.get(key) === run) inFlight.delete(key);
  };
  void run.then(cleanup, cleanup);
  return waitWithSignal(run, ctx.signal);
}
