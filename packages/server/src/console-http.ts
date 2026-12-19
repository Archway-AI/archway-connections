import { createHash } from "node:crypto";
import type { LookupAddress } from "node:dns";
import type { Server as HttpServer } from "node:http";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";

const STRICT_ASCII_URL_RE = /^[\x21-\x7e]+$/;
const STRICT_HTTPS_AUTHORITY_RE = /^https:\/\/[^/:@]+(?:\/|$)/;
const STRICT_LOOPBACK_HTTP_RE =
  /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/|$)/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
] as const;

export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const DEFAULT_HEADERS_TIMEOUT_MS = 66_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export const PROBE_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
});

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type HostResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface CanonicalUrlOptions {
  readonly maxLength?: number | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
}

export interface NodeServerHardeningOptions {
  readonly keepAliveTimeoutMs?: number | undefined;
  readonly headersTimeoutMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
}

export interface ResolvedServerTimeouts {
  readonly keepAliveTimeout: number;
  readonly headersTimeout: number;
  readonly requestTimeout: number;
}

/**
 * Normalizes a canonical UUID string to lowercase.
 * Prevents PG18 RLS and HKDF/AAD keyring divergence across uppercase vs lowercase UUID inputs.
 */
export function normalizeUuidLower(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (!UUID_RE.test(value)) return null;
  return value.toLowerCase();
}

function hasWhatwgDotSegment(rawUrl: string): boolean {
  const schemeIdx = rawUrl.indexOf("://");
  if (schemeIdx === -1) return true;
  const pathStart = rawUrl.indexOf("/", schemeIdx + 3);
  if (pathStart === -1) return false;
  return rawUrl
    .slice(pathStart)
    .split("/")
    .some((seg) => {
      const lower = seg.toLowerCase();
      return (
        lower === "." ||
        lower === ".." ||
        lower === "%2e" ||
        lower === ".%2e" ||
        lower === "%2e." ||
        lower === "%2e%2e"
      );
    });
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function parseIpv6Side(side: string): number[] | null {
  if (side === "") return [];
  const tokens = side.split(":");
  const out: number[] = [];
  for (const token of tokens) {
    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    out.push(Number.parseInt(token, 16));
  }
  return out;
}

function expandIpv6Groups(raw: string): readonly number[] | null {
  let input = raw.toLowerCase();
  const lastColon = input.lastIndexOf(":");
  if (lastColon !== -1 && input.includes(".")) {
    const v4Part = input.slice(lastColon + 1);
    const octets = parseIpv4Octets(v4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = input.split("::");
  if (halves.length > 2) return null;
  const left = parseIpv6Side(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseIpv6Side(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

/**
 * Returns `true` for every non-public-unicast IPv4 or IPv6 address (loopback, RFC 1918,
 * link-local/IMDS, CGNAT, ULA, IPv4-mapped/SIIT IPv6, NAT64 including RFC 8215 local-use,
 * Teredo, 6to4, multicast, documentation, zoned/scoped addresses, or malformed inputs).
 *
 * For IPv6, enforces a strict Global Unicast (`2000::/3`) allowlist with explicit checks for
 * IPv4-mapped (`::ffff:0:0/96`) and well-known NAT64 (`64:ff9b::/96`) public IPv4 targets.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  if (typeof rawIp !== "string" || rawIp.length === 0 || rawIp.trim() !== rawIp) {
    return true;
  }
  if (rawIp.includes("%")) {
    return true;
  }
  let candidate = rawIp;
  if (rawIp.startsWith("[") || rawIp.endsWith("]")) {
    if (!rawIp.startsWith("[") || !rawIp.endsWith("]")) return true;
    const inner = rawIp.slice(1, -1);
    if (isIP(inner) !== 6) return true;
    candidate = inner;
  }
  const kind = isIP(candidate);
  if (kind === 4) return isBlockedIpv4(candidate);
  if (kind !== 6) return true;

  const groups = expandIpv6Groups(candidate);
  if (!groups || groups.length !== 8) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const v4FromLow32 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;

  // IPv4-mapped IPv6 (::ffff:0:0/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isBlockedIpv4(v4FromLow32);
  }
  // Well-known NAT64 prefix (64:ff9b::/96); local-use 64:ff9b:1::/48 falls outside 2000::/3 and is blocked.
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIpv4(v4FromLow32);
  }
  // Strict Global Unicast allowlist (2000::/3)
  if ((g0 & 0xe000) !== 0x2000) {
    return true;
  }
  // IETF Protocol Assignments 2001:0000::/23 (Teredo, benchmarking, AMT, ORCHID, etc.)
  if (g0 === 0x2001 && (g1 & 0xfe00) === 0x0000) return true;
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  if (g0 === 0x2002) return true; // 2002::/16 6to4
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return true; // 3fff::/20 RFC 9637 documentation
  return false;
}

/**
 * Strictly parses a canonical lowercase ASCII HTTPS URL (or explicitly opted-in loopback HTTP URL
 * with a non-zero-padded port for local dev/tests). Rejects non-canonical forms (hex/octal/shorthand
 * IPv4, uppercase scheme/host, explicit HTTPS ports `:443`/`:0443`/`:`), single-label internal hosts,
 * leading/trailing dots, query strings, fragments, userinfo, backslashes, punycode `xn--`,
 * private/blocked hosts, and all six WHATWG dot-segment forms.
 */
export function parseStrictCanonicalHttpsUrl(
  rawUrl: string,
  options: CanonicalUrlOptions = {},
): URL | null {
  const maxLength = options.maxLength ?? 512;
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  if (
    typeof rawUrl !== "string" ||
    !rawUrl ||
    rawUrl.length > maxLength ||
    !STRICT_ASCII_URL_RE.test(rawUrl) ||
    rawUrl.includes("\\") ||
    rawUrl.includes("?") ||
    rawUrl.includes("#") ||
    hasWhatwgDotSegment(rawUrl)
  ) {
    return null;
  }

  const isHttps = STRICT_HTTPS_AUTHORITY_RE.test(rawUrl);
  const loopbackMatch = allowLoopbackHttp ? STRICT_LOOPBACK_HTTP_RE.exec(rawUrl) : null;
  if (!isHttps && !loopbackMatch) {
    return null;
  }
  if (loopbackMatch) {
    const portNum = Number(loopbackMatch[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  if (parsed.pathname.includes("//")) {
    return null;
  }
  const canonical = rawUrl.endsWith("/") || parsed.pathname !== "/" ? parsed.href : parsed.origin;
  if (rawUrl !== canonical) {
    return null;
  }

  if (isHttps) {
    if (parsed.protocol !== "https:" || parsed.port !== "") return null;
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
    if (
      !bareHost ||
      bareHost.startsWith(".") ||
      bareHost.endsWith(".") ||
      bareHost.includes("..")
    ) {
      return null;
    }
    if (bareHost === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => bareHost.endsWith(s))) {
      return null;
    }
    const ipKind = isIP(bareHost);
    if (ipKind !== 0) {
      return isBlockedIpAddress(bareHost) ? null : parsed;
    }
    const labels = bareHost.split(".");
    if (labels.length < 2) return null;
    for (const label of labels) {
      if (label.startsWith("xn--") || !DNS_LABEL_RE.test(label)) {
        return null;
      }
    }
    return parsed;
  }
  if (parsed.protocol !== "http:" || parsed.port === "") return null;
  return parsed;
}

function normalizeLookupFamily(family: unknown): 4 | 6 | undefined {
  if (family === 4 || family === "IPv4") return 4;
  if (family === 6 || family === "IPv6") return 6;
  return undefined;
}

/**
 * Builds a Node `net.Socket` / `https.request` `lookup` callback pinned to already-validated
 * IP addresses, eliminating DNS rebinding between validation and connect.
 */
export function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  if (addresses.length === 0) {
    throw new Error("createPinnedLookup requires at least one resolved address");
  }
  const pinned: LookupAddress[] = addresses.map((entry) => {
    if (
      typeof entry.address !== "string" ||
      (entry.family !== 4 && entry.family !== 6) ||
      isIP(entry.address) !== entry.family
    ) {
      throw new Error(
        "createPinnedLookup received an address with invalid syntax or mismatched family",
      );
    }
    return {
      address: entry.address,
      family: entry.family,
    };
  });
  return ((_hostname, options, callback) => {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "object" && options !== null ? options : undefined;
    const wantAll = opts?.all === true;
    const familyFilter = normalizeLookupFamily(
      typeof options === "number" || typeof options === "string" ? options : opts?.family,
    );
    const candidates =
      familyFilter !== undefined ? pinned.filter((entry) => entry.family === familyFilter) : pinned;
    if (candidates.length === 0) {
      const err = Object.assign(new Error("No pinned address matches requested IP family"), {
        code: "ENOTFOUND",
      });
      if (wantAll) {
        (cb as (e: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(err, []);
      } else {
        (cb as (e: NodeJS.ErrnoException | null, address: string, family: number) => void)(
          err,
          "",
          0,
        );
      }
      return;
    }
    if (wantAll) {
      (cb as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(
        null,
        candidates.map((entry) => ({ address: entry.address, family: entry.family })),
      );
      return;
    }
    const first = candidates[0]!;
    (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
      null,
      first.address,
      first.family,
    );
  }) as LookupFunction;
}

function mergeVaryAuthorization(existingValues: readonly string[]): string {
  const tokens: string[] = [];
  const seenLower = new Set<string>();
  for (const raw of existingValues) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed === "*") return "*";
      const lower = trimmed.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        tokens.push(trimmed);
      }
    }
  }
  if (!seenLower.has("authorization")) {
    tokens.push("Authorization");
  }
  return tokens.join(", ");
}

/**
 * Applies standard Archway Console admin security headers (`Cache-Control: private, no-store`,
 * `Vary: Authorization`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`)
 * to either a `Headers` instance or a plain response header dictionary.
 */
export function applyAdminResponseHeaders(headers: Headers): Headers;
export function applyAdminResponseHeaders(headers: Record<string, string>): Record<string, string>;
export function applyAdminResponseHeaders(
  headers: Headers | Record<string, string>,
): Headers | Record<string, string> {
  if (headers instanceof Headers) {
    headers.set("cache-control", "private, no-store");
    const existingVary = headers.get("vary");
    headers.set("vary", mergeVaryAuthorization(existingVary ? [existingVary] : []));
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "no-referrer");
    return headers;
  }
  const existingVaryValues: string[] = [];
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === "cache-control" && key !== "Cache-Control") delete headers[key];
    if (lower === "x-content-type-options" && key !== "X-Content-Type-Options") delete headers[key];
    if (lower === "referrer-policy" && key !== "Referrer-Policy") delete headers[key];
    if (lower === "vary") {
      const val = headers[key];
      if (typeof val === "string") existingVaryValues.push(val);
      if (key !== "Vary") delete headers[key];
    }
  }
  headers["Cache-Control"] = "private, no-store";
  headers["Vary"] = mergeVaryAuthorization(existingVaryValues);
  headers["X-Content-Type-Options"] = "nosniff";
  headers["Referrer-Policy"] = "no-referrer";
  return headers;
}

/**
 * Applies admin security headers onto a Fetch `Response`, rebuilding cleanly if headers are immutable.
 */
export function applyAdminSecurityHeadersToResponse(response: Response): Response {
  try {
    applyAdminResponseHeaders(response.headers);
    return response;
  } catch {
    const headers = applyAdminResponseHeaders(new Headers(response.headers));
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

/**
 * Validates and resolves Node HTTP server timeout settings fail-closed before binding any socket.
 */
export function resolveServerTimeouts(
  options: NodeServerHardeningOptions = {},
): ResolvedServerTimeouts {
  const keepAliveTimeout = options.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  const headersTimeout =
    options.headersTimeoutMs ?? Math.max(keepAliveTimeout + 1_000, DEFAULT_HEADERS_TIMEOUT_MS);
  const requestTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (
    !Number.isInteger(keepAliveTimeout) ||
    keepAliveTimeout < 1_000 ||
    keepAliveTimeout > 300_000
  ) {
    throw new Error("Invalid keepAliveTimeoutMs");
  }
  if (
    !Number.isInteger(headersTimeout) ||
    headersTimeout <= keepAliveTimeout ||
    headersTimeout > 310_000
  ) {
    throw new Error("Invalid headersTimeoutMs");
  }
  if (
    !Number.isInteger(requestTimeout) ||
    requestTimeout < 1_000 ||
    requestTimeout > 300_000
  ) {
    throw new Error("Invalid requestTimeoutMs");
  }
  return { keepAliveTimeout, headersTimeout, requestTimeout };
}

/**
 * Applies load-tested Node HTTP server keep-alive and header timeout defaults
 * (`keepAliveTimeout = 65_000`, `headersTimeout = 66_000`, `requestTimeout = 30_000`) to avoid
 * upstream proxy / ALB 502 races.
 */
export function hardenNodeHttpServer<
  T extends Pick<HttpServer, "keepAliveTimeout" | "headersTimeout" | "requestTimeout">,
>(server: T, options: NodeServerHardeningOptions = {}): T {
  const timeouts = resolveServerTimeouts(options);
  server.keepAliveTimeout = timeouts.keepAliveTimeout;
  server.headersTimeout = timeouts.headersTimeout;
  server.requestTimeout = timeouts.requestTimeout;
  return server;
}

/**
 * Fail-closed cross-origin guard for mutating browser admin requests.
 * Returns `true` when the request appears to be a cross-site browser mutation that should be
 * rejected with HTTP 403.
 */
export function isCrossOriginBrowserMutation(input: {
  readonly method: string;
  readonly origin?: string | null | undefined;
  readonly secFetchSite?: string | null | undefined;
  readonly expectedOrigin: string;
  readonly requireOriginOrSameOriginFetch?: boolean | undefined;
}): boolean {
  const method = input.method.trim().toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  let expected = input.expectedOrigin.trim().toLowerCase();
  if (expected.endsWith("/")) {
    expected = expected.slice(0, -1);
  }
  if (!expected || expected.endsWith("/")) return true;
  const sfs = input.secFetchSite?.trim().toLowerCase();
  if (sfs && sfs !== "same-origin" && sfs !== "none") {
    return true;
  }
  const origin = input.origin?.trim();
  if (origin !== undefined && origin !== "") {
    return origin.toLowerCase() !== expected;
  }
  if (input.requireOriginOrSameOriginFetch === true) {
    return sfs !== "same-origin";
  }
  return false;
}

/**
 * Computes a Content-Security-Policy `'sha256-...'` source expression for a deterministic inline
 * script (such as the pre-paint dark-mode theme initializer used alongside `@archwayai/ui`).
 */
export function computeInlineScriptCspHash(scriptSource: string): string {
  const digest = createHash("sha256").update(scriptSource, "utf8").digest("base64");
  return `'sha256-${digest}'`;
}
