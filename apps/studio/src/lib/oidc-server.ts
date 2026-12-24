import { lookup as dnsLookup } from "node:dns/promises";
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions as HttpRequestOptions,
} from "node:http";
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import {
  createPinnedLookup,
  isBlockedIpAddress,
  parseStrictCanonicalHttpsUrl,
  type HostResolver,
  type ResolvedAddress,
} from "@archwayai/connections-server";
import {
  asOidcRecord,
  extractOidcDisplayName,
  oidcDisplayString,
  readJwtDisplayClaims,
  validHttpUrl,
} from "./oidc-session.ts";

const MAX_DISCOVERY_BYTES = 256 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_USERINFO_RESPONSE_BYTES = 16 * 1024;
const DEFAULT_PINNED_FETCH_MAX_BYTES = 512 * 1024;
export const MAX_TOKEN_REQUEST_BYTES = 16 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const USERINFO_TIMEOUT_MS = 2000;
const DISCOVERY_CACHE_TTL_MS = 5 * 60_000;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const AUTH_CODE_RE = /^[\x21-\x7e]{1,8192}$/;
const HOST_HEADER_RE = /^(?:[a-z0-9.-]+|\[::1\])(?::\d{1,5})?$/i;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export type OidcEnvRecord = Readonly<Record<string, string | undefined>>;

export class BodyTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Payload exceeded maximum size of ${maxBytes} bytes.`);
    this.name = "BodyTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export interface ServerOidcConfig {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly resource?: string | undefined;
  readonly scopes?: string | undefined;
}

export interface DiscoveredOidcMetadata {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly userinfo_endpoint?: string | undefined;
}

interface CachedDiscovery {
  readonly value: DiscoveredOidcMetadata;
  readonly expiresAt: number;
}

const discoveryCache = new Map<string, CachedDiscovery>();

export function clearServerOidcDiscoveryCache(): void {
  discoveryCache.clear();
}

export function isLoopbackHttpAllowed(env: OidcEnvRecord = process.env): boolean {
  if (env["CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP"]?.trim() === "true") return true;
  return env["NODE_ENV"] !== "production";
}

export function resolveServerOidcConfig(env: OidcEnvRecord = process.env): ServerOidcConfig | null {
  const issuerUrl =
    env["CONSOLE_OIDC_ISSUER"]?.trim() ||
    env["OIDC_ISSUER_URL"]?.trim() ||
    env["NEXT_PUBLIC_OIDC_ISSUER_URL"]?.trim() ||
    "";
  const clientId =
    env["CONSOLE_OIDC_CLIENT_ID"]?.trim() ||
    env["OIDC_CLIENT_ID"]?.trim() ||
    env["NEXT_PUBLIC_OIDC_CLIENT_ID"]?.trim() ||
    "";
  if (!issuerUrl || !clientId) return null;
  const resource =
    env["CONSOLE_OIDC_AUDIENCE"]?.trim() ||
    env["OIDC_AUDIENCE"]?.trim() ||
    env["APP_ORIGIN"]?.trim() ||
    env["NEXT_PUBLIC_OIDC_RESOURCE"]?.trim() ||
    "";
  const scopes = env["OIDC_SCOPES"]?.trim() || env["NEXT_PUBLIC_OIDC_SCOPES"]?.trim() || "";
  return {
    issuerUrl,
    clientId,
    ...(resource ? { resource } : {}),
    ...(scopes ? { scopes } : {}),
  };
}

function isLoopbackHost(host: string): boolean {
  const withoutPort = host.startsWith("[")
    ? host.slice(0, host.indexOf("]") + 1)
    : (host.split(":")[0] ?? "");
  return withoutPort === "localhost" || withoutPort === "127.0.0.1" || withoutPort === "[::1]";
}

function isStrictLoopbackAddress(address: string, family: 4 | 6): boolean {
  if (isIP(address) !== family) return false;
  if (family === 4) return address.startsWith("127.");
  return address.toLowerCase() === "::1";
}

export function resolveConfiguredAppOrigin(
  env: OidcEnvRecord = process.env,
): { readonly configured: false } | { readonly configured: true; readonly origin: string | null } {
  const raw = env["APP_ORIGIN"]?.trim();
  if (!raw) return { configured: false };
  try {
    const parsed = validHttpUrl(raw, { allowLoopbackHttp: isLoopbackHttpAllowed(env) });
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return { configured: true, origin: null };
    }
    return { configured: true, origin: parsed.origin.toLowerCase() };
  } catch {
    return { configured: true, origin: null };
  }
}

export function resolveExternalRequestOrigin(
  request: Request,
  env: OidcEnvRecord = process.env,
): string | null {
  const configured = resolveConfiguredAppOrigin(env);
  if (configured.configured) {
    return configured.origin;
  }
  if (env["NODE_ENV"] === "production") {
    return null;
  }

  let parsedUrl: URL | null;
  try {
    parsedUrl = new URL(request.url);
  } catch {
    parsedUrl = null;
  }
  const rawHost = request.headers.get("host")?.trim().toLowerCase() ?? "";
  const host = rawHost || parsedUrl?.host.toLowerCase() || "";
  const fallbackProto = parsedUrl?.protocol ?? "https:";
  if (!host || !HOST_HEADER_RE.test(host)) return null;
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  let proto: "http:" | "https:" = "https:";
  if (isLoopbackHost(host) && isLoopbackHttpAllowed(env)) {
    if (forwardedProto === "http") proto = "http:";
    else if (forwardedProto === "https") proto = "https:";
    else proto = fallbackProto === "http:" ? "http:" : "https:";
  }
  return `${proto}//${host}`;
}

export function validateSameOriginPostRequest(
  request: Request,
  env: OidcEnvRecord = process.env,
):
  | { readonly ok: true; readonly origin: string }
  | { readonly ok: false; readonly reason: string } {
  const requestOrigin = resolveExternalRequestOrigin(request, env);
  if (!requestOrigin) {
    return {
      ok: false,
      reason:
        env["NODE_ENV"] === "production"
          ? "APP_ORIGIN must be configured with a valid origin in production."
          : "Invalid request host.",
    };
  }
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return { ok: false, reason: "Cross-site token exchange is not allowed." };
  }
  const rawOrigin = request.headers.get("origin")?.trim() ?? "";
  if (!rawOrigin) {
    return { ok: false, reason: "Missing Origin header." };
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = validHttpUrl(rawOrigin, { allowLoopbackHttp: isLoopbackHttpAllowed(env) });
  } catch {
    return { ok: false, reason: "Invalid Origin header." };
  }
  if (parsedOrigin.origin.toLowerCase() !== requestOrigin.toLowerCase()) {
    return { ok: false, reason: "Origin mismatch." };
  }
  return { ok: true, origin: requestOrigin };
}

export async function readBoundedText(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new BodyTooLargeError(maxBytes);
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  }
}

function hasPathDotSegment(rawUrl: string): boolean {
  const schemeIdx = rawUrl.indexOf("://");
  if (schemeIdx === -1) return true;
  const pathStart = rawUrl.indexOf("/", schemeIdx + 3);
  if (pathStart === -1) return false;
  const endIdx = rawUrl.search(/[?#]/);
  const rawPath = endIdx === -1 ? rawUrl.slice(pathStart) : rawUrl.slice(pathStart, endIdx);
  return rawPath.split("/").some((segment) => {
    const lower = segment.toLowerCase();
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

export function validateSameOriginEndpoint(
  issuerOrigin: string,
  raw: unknown,
  options: { readonly allowLoopbackHttp?: boolean | undefined } = {},
): string {
  if (typeof raw !== "string") throw new Error("Missing Console SSO endpoint.");
  if (raw.includes("?") || raw.includes("#") || raw.includes("\\") || hasPathDotSegment(raw)) {
    throw new Error("Console SSO endpoint contains disallowed query, fragment, or path segments.");
  }
  const allowLoopbackHttp = options.allowLoopbackHttp ?? isLoopbackHttpAllowed();
  const parsed = parseStrictCanonicalHttpsUrl(raw, {
    maxLength: 1024,
    allowLoopbackHttp,
  });
  if (!parsed || parsed.search || parsed.hash) {
    throw new Error("Console SSO endpoint must be a canonical HTTPS URL without query or fragment.");
  }
  if (parsed.origin !== issuerOrigin) {
    throw new Error("Console SSO endpoints must match the issuer origin.");
  }
  return parsed.toString();
}

const defaultResolveHost: HostResolver = async (hostname) => {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.flatMap((record) =>
    record.family === 4 || record.family === 6
      ? [{ address: record.address, family: record.family } as const]
      : [],
  );
};

function resolveWithin(
  resolveHost: HostResolver,
  host: string,
  signal: AbortSignal | undefined,
): Promise<readonly ResolvedAddress[]> {
  if (!signal) return Promise.resolve().then(() => resolveHost(host));
  if (signal.aborted) return Promise.reject(new Error("OIDC request aborted."));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new Error("OIDC request aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => resolveHost(host))
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function createByteCappedStream(
  res: IncomingMessage,
  req: ClientRequest,
  limit: number,
): ReadableStream<Uint8Array> {
  const source = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
  const reader = source.getReader();
  let totalBytes = 0;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read();
      if (next.done) {
        controller.close();
        return;
      }
      totalBytes += next.value.byteLength;
      if (totalBytes > limit) {
        res.on("error", () => {});
        res.destroy();
        req.destroy();
        await reader.cancel().catch(() => {});
        controller.error(new BodyTooLargeError(limit));
        return;
      }
      controller.enqueue(next.value);
    },
    async cancel() {
      res.on("error", () => {});
      res.destroy();
      req.destroy();
      await reader.cancel().catch(() => {});
    },
  });
}

function normalizeRequestHeaders(
  inputHeaders: RequestInit["headers"],
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!inputHeaders) return out;
  if (inputHeaders instanceof Headers) {
    inputHeaders.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(inputHeaders)) {
    for (const [key, value] of inputHeaders) {
      out[key.toLowerCase()] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(inputHeaders)) {
    if (value !== undefined) {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}

function serializeRequestBody(body: RequestInit["body"]): {
  readonly buffer: Buffer | null;
  readonly defaultContentType?: string | undefined;
} {
  if (body === undefined || body === null) return { buffer: null };
  if (body instanceof URLSearchParams) {
    return {
      buffer: Buffer.from(body.toString(), "utf8"),
      defaultContentType: "application/x-www-form-urlencoded;charset=UTF-8",
    };
  }
  if (typeof body === "string") {
    return { buffer: Buffer.from(body, "utf8") };
  }
  if (body instanceof Uint8Array) {
    return { buffer: Buffer.from(body) };
  }
  if (body instanceof ArrayBuffer) {
    return { buffer: Buffer.from(new Uint8Array(body)) };
  }
  throw new Error("Unsupported OIDC request body.");
}

export type PinnedHttpsTransport = (
  options: HttpsRequestOptions,
  onResponse: (response: IncomingMessage) => void,
) => ClientRequest;

export type PinnedHttpTransport = (
  options: HttpRequestOptions,
  onResponse: (response: IncomingMessage) => void,
) => ClientRequest;

export interface PinnedOidcFetchOptions {
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly resolveHost?: HostResolver | undefined;
  readonly maxResponseBytes?: number | undefined;
  readonly httpsTransport?: PinnedHttpsTransport | undefined;
  readonly httpTransport?: PinnedHttpTransport | undefined;
}

/**
 * DNS-pinned SSRF-safe `fetch` replacement for server-side OIDC discovery, token exchange,
 * userinfo, and Console frame fetches. Enforces strict canonical URL validation, resolves DNS
 * once, rejects any private/link-local/IMDS/CGNAT/ULA/reserved/mismatched IP, pins the socket
 * lookup to the validated addresses, rejects all redirects (`redirect: "error"`), enforces TLS
 * verification + SNI on `https:`, and caps response body reads.
 */
export function createPinnedOidcFetch(options: PinnedOidcFetchOptions = {}): typeof fetch {
  const allowLoopbackHttp = options.allowLoopbackHttp ?? isLoopbackHttpAllowed();
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_PINNED_FETCH_MAX_BYTES;
  const httpsTransport = options.httpsTransport ?? httpsRequest;
  const httpTransport = options.httpTransport ?? httpRequest;

  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = parseStrictCanonicalHttpsUrl(rawUrl, {
      maxLength: 1024,
      allowLoopbackHttp,
    });
    if (!url || url.search || url.hash) {
      throw new Error("Blocked or non-canonical OIDC URL.");
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : "GET"))
      .trim()
      .toUpperCase();
    if (method !== "GET" && method !== "POST") {
      throw new Error("Unsupported OIDC HTTP method.");
    }

    const host = url.hostname.replace(/^\[|\]$/g, "");
    const literal = isIP(host);
    let addresses: readonly ResolvedAddress[];

    if (url.protocol === "http:") {
      if (!allowLoopbackHttp || (host !== "localhost" && host !== "127.0.0.1" && host !== "::1")) {
        throw new Error("Loopback HTTP is not allowed for OIDC requests.");
      }
      addresses =
        literal === 4 || literal === 6
          ? [{ address: host, family: literal }]
          : await resolveWithin(resolveHost, host, signal);
      if (
        signal?.aborted ||
        addresses.length === 0 ||
        addresses.some((entry) => !isStrictLoopbackAddress(entry.address, entry.family))
      ) {
        throw new Error("Loopback OIDC host resolved to non-loopback address.");
      }
    } else if (url.protocol === "https:") {
      addresses =
        literal === 4 || literal === 6
          ? [{ address: host, family: literal }]
          : await resolveWithin(resolveHost, host, signal);
      if (
        signal?.aborted ||
        addresses.length === 0 ||
        addresses.some(
          (entry) =>
            (entry.family !== 4 && entry.family !== 6) ||
            isIP(entry.address) !== entry.family ||
            isBlockedIpAddress(entry.address),
        )
      ) {
        throw new Error("Blocked or empty OIDC endpoint address.");
      }
    } else {
      throw new Error("Unsupported OIDC URL protocol.");
    }

    const reqHeaders = normalizeRequestHeaders(init?.headers);
    if (!reqHeaders["accept"]) reqHeaders["accept"] = "application/json";
    if (!reqHeaders["user-agent"]) reqHeaders["user-agent"] = "archway-connections-studio-oidc";
    const serialized = serializeRequestBody(init?.body);
    if (serialized.buffer !== null) {
      if (!reqHeaders["content-type"] && serialized.defaultContentType) {
        reqHeaders["content-type"] = serialized.defaultContentType;
      }
      reqHeaders["content-length"] = String(serialized.buffer.byteLength);
    }

    return new Promise<Response>((resolve, reject) => {
      const onResponse = (res: IncomingMessage): void => {
        const teardown = (): void => {
          res.on("error", () => {});
          res.destroy();
          req.destroy();
        };
        if (signal?.aborted) {
          teardown();
          reject(new Error("OIDC request aborted."));
          return;
        }
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          teardown();
          reject(new Error("Redirects are not allowed for OIDC requests."));
          return;
        }
        if (status < 200 || status > 599) {
          teardown();
          reject(new Error("Invalid upstream OIDC HTTP status."));
          return;
        }
        const headers = new Headers();
        const rawContentType = res.headers["content-type"];
        if (typeof rawContentType === "string") {
          headers.set("content-type", rawContentType);
        }
        const rawContentLength = res.headers["content-length"];
        if (rawContentLength !== undefined) {
          if (
            typeof rawContentLength !== "string" ||
            !/^\d+$/.test(rawContentLength) ||
            Number(rawContentLength) > maxResponseBytes
          ) {
            teardown();
            reject(new BodyTooLargeError(maxResponseBytes));
            return;
          }
          headers.set("content-length", rawContentLength);
        }
        if (NULL_BODY_STATUSES.has(status)) {
          teardown();
          resolve(new Response(null, { status, headers }));
          return;
        }
        if (signal && !res.destroyed) {
          const onAbort = (): void => teardown();
          const cleanup = (): void => {
            signal.removeEventListener("abort", onAbort);
          };
          signal.addEventListener("abort", onAbort, { once: true });
          res.once("close", cleanup);
          res.once("end", cleanup);
        }
        resolve(
          new Response(createByteCappedStream(res, req, maxResponseBytes), {
            status,
            headers,
          }),
        );
      };

      const req =
        url.protocol === "https:"
          ? httpsTransport(
              {
                method,
                protocol: "https:",
                host,
                port: 443,
                path: url.pathname,
                agent: false,
                rejectUnauthorized: true,
                ...(literal === 0 ? { servername: host } : {}),
                lookup: createPinnedLookup(addresses),
                ...(signal ? { signal } : {}),
                headers: reqHeaders,
              },
              onResponse,
            )
          : httpTransport(
              {
                method,
                protocol: "http:",
                host,
                port: Number(url.port),
                path: url.pathname,
                agent: false,
                lookup: createPinnedLookup(addresses),
                ...(signal ? { signal } : {}),
                headers: reqHeaders,
              },
              onResponse,
            );

      req.on("error", reject);
      if (serialized.buffer !== null) {
        req.end(serialized.buffer);
      } else {
        req.end();
      }
    });
  };
}

export async function discoverServerOidcEndpoints(
  issuerUrl: string,
  options: {
    readonly fetchImpl?: typeof fetch | undefined;
    readonly resolveHost?: HostResolver | undefined;
    readonly allowLoopbackHttp?: boolean | undefined;
    readonly env?: OidcEnvRecord | undefined;
    readonly now?: (() => number) | undefined;
  } = {},
): Promise<DiscoveredOidcMetadata> {
  const allowLoopbackHttp =
    options.allowLoopbackHttp ?? isLoopbackHttpAllowed(options.env ?? process.env);
  const issuer = parseStrictCanonicalHttpsUrl(issuerUrl, {
    maxLength: 512,
    allowLoopbackHttp,
  });
  if (!issuer || issuer.search || issuer.hash) {
    throw new Error("Console SSO issuer must be a canonical HTTPS URL without query or fragment.");
  }
  const now = options.now ?? Date.now;
  const cacheKey = `${allowLoopbackHttp ? "loopback" : "strict"}:${issuerUrl}`;
  const cached = discoveryCache.get(cacheKey);
  if (cached && cached.expiresAt > now()) return cached.value;

  const fetcher =
    options.fetchImpl ??
    createPinnedOidcFetch({
      allowLoopbackHttp,
      resolveHost: options.resolveHost,
      maxResponseBytes: MAX_DISCOVERY_BYTES,
    });
  const issuerPath = issuer.pathname.replace(/\/+$/, "");
  const urls = new Set([
    `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
    `${issuer.origin}${issuerPath}/.well-known/oauth-authorization-server`,
    `${issuer.origin}${issuerPath}/.well-known/openid-configuration`,
  ]);

  for (const url of urls) {
    try {
      const response = await fetcher(url, {
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { Accept: "application/json" },
      });
      if (!response.ok || !response.body) continue;
      const metadata = asOidcRecord(
        JSON.parse(await readBoundedText(response.body, MAX_DISCOVERY_BYTES)),
      );
      if (metadata["issuer"] !== issuerUrl) continue;
      let userinfoEndpoint: string | undefined;
      if (typeof metadata["userinfo_endpoint"] === "string") {
        try {
          userinfoEndpoint = validateSameOriginEndpoint(
            issuer.origin,
            metadata["userinfo_endpoint"],
            { allowLoopbackHttp },
          );
        } catch {
          userinfoEndpoint = undefined;
        }
      }
      const discovered: DiscoveredOidcMetadata = {
        issuer: issuerUrl,
        authorization_endpoint: validateSameOriginEndpoint(
          issuer.origin,
          metadata["authorization_endpoint"],
          { allowLoopbackHttp },
        ),
        token_endpoint: validateSameOriginEndpoint(
          issuer.origin,
          metadata["token_endpoint"],
          { allowLoopbackHttp },
        ),
        ...(userinfoEndpoint ? { userinfo_endpoint: userinfoEndpoint } : {}),
      };
      discoveryCache.set(cacheKey, {
        value: discovered,
        expiresAt: now() + DISCOVERY_CACHE_TTL_MS,
      });
      return discovered;
    } catch {
      // Try the next OIDC discovery candidate URL.
    }
  }

  throw new Error("Could not discover valid Console SSO endpoints.");
}

export interface ValidatedTokenExchangeInput {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly resource?: string | undefined;
}

export function validateTokenExchangeInput(
  rawBody: Record<string, unknown>,
  requestOrigin: string,
  config: ServerOidcConfig,
  env: OidcEnvRecord = process.env,
):
  | { readonly ok: true; readonly input: ValidatedTokenExchangeInput }
  | { readonly ok: false; readonly reason: string } {
  const allowLoopbackHttp = isLoopbackHttpAllowed(env);
  const configured = resolveConfiguredAppOrigin(env);
  let effectiveOrigin: string;
  if (configured.configured) {
    if (!configured.origin) {
      return { ok: false, reason: "APP_ORIGIN is configured with an invalid origin." };
    }
    if (requestOrigin.trim().toLowerCase() !== configured.origin) {
      return { ok: false, reason: "Request origin does not match configured APP_ORIGIN." };
    }
    effectiveOrigin = configured.origin;
  } else {
    if (env["NODE_ENV"] === "production") {
      return { ok: false, reason: "APP_ORIGIN must be configured in production." };
    }
    try {
      effectiveOrigin = validHttpUrl(requestOrigin, { allowLoopbackHttp }).origin.toLowerCase();
    } catch {
      return { ok: false, reason: "Invalid request origin." };
    }
  }

  const code = typeof rawBody["code"] === "string" ? rawBody["code"] : "";
  const codeVerifier = typeof rawBody["code_verifier"] === "string" ? rawBody["code_verifier"] : "";
  const redirectUri = typeof rawBody["redirect_uri"] === "string" ? rawBody["redirect_uri"] : "";
  const clientId = rawBody["client_id"];
  const resource = rawBody["resource"];

  if (!AUTH_CODE_RE.test(code)) return { ok: false, reason: "Invalid authorization code." };
  if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
    return { ok: false, reason: "Invalid PKCE code_verifier." };
  }
  const expectedRedirect = `${effectiveOrigin}/auth/callback`;
  if (redirectUri !== expectedRedirect) {
    return { ok: false, reason: "redirect_uri must match this origin's /auth/callback." };
  }
  if (clientId !== undefined && clientId !== config.clientId) {
    return { ok: false, reason: "client_id does not match configured Console client." };
  }
  let resolvedResource: string | undefined;
  if (resource !== undefined && resource !== "") {
    if (typeof resource !== "string") return { ok: false, reason: "Invalid resource." };
    const expectedResource = config.resource || effectiveOrigin;
    if (resource !== expectedResource) {
      return { ok: false, reason: "resource does not match configured API audience." };
    }
    resolvedResource = resource;
  } else if (config.resource) {
    resolvedResource = config.resource;
  }
  return {
    ok: true,
    input: {
      code,
      codeVerifier,
      redirectUri: expectedRedirect,
      ...(resolvedResource ? { resource: resolvedResource } : {}),
    },
  };
}

export async function exchangeOidcCodeServerSide(
  config: ServerOidcConfig,
  input: ValidatedTokenExchangeInput,
  options: {
    readonly fetchImpl?: typeof fetch | undefined;
    readonly resolveHost?: HostResolver | undefined;
    readonly allowLoopbackHttp?: boolean | undefined;
    readonly env?: OidcEnvRecord | undefined;
    readonly now?: (() => number) | undefined;
  } = {},
): Promise<
  | {
      readonly ok: true;
      readonly token: {
        readonly access_token: string;
        readonly expires_in: number;
        readonly token_type: string;
        readonly id_token?: string | undefined;
        readonly profile?:
          | {
              readonly name?: string | undefined;
              readonly email?: string | undefined;
            }
          | undefined;
      };
    }
  | { readonly ok: false; readonly status: number; readonly error: string }
> {
  const allowLoopbackHttp =
    options.allowLoopbackHttp ?? isLoopbackHttpAllowed(options.env ?? process.env);
  const fetcher =
    options.fetchImpl ??
    createPinnedOidcFetch({
      allowLoopbackHttp,
      resolveHost: options.resolveHost,
      maxResponseBytes: MAX_DISCOVERY_BYTES,
    });
  let endpoints: DiscoveredOidcMetadata;
  try {
    endpoints = await discoverServerOidcEndpoints(config.issuerUrl, {
      ...options,
      allowLoopbackHttp,
      fetchImpl: fetcher,
    });
  } catch {
    return { ok: false, status: 502, error: "Could not discover Console SSO token endpoint." };
  }

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    client_id: config.clientId,
  });
  if (input.resource) form.set("resource", input.resource);

  let upstream: Response;
  try {
    upstream = await fetcher(endpoints.token_endpoint, {
      method: "POST",
      body: form,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
    });
  } catch {
    return { ok: false, status: 502, error: "Could not reach Console SSO token endpoint." };
  }

  if (!upstream.ok || !upstream.body) {
    return {
      ok: false,
      status: upstream.status >= 400 && upstream.status < 500 ? 400 : 502,
      error: "Console SSO rejected the authorization code exchange.",
    };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = asOidcRecord(
      JSON.parse(await readBoundedText(upstream.body, MAX_TOKEN_RESPONSE_BYTES)),
    );
  } catch {
    return { ok: false, status: 502, error: "Console SSO returned an invalid token payload." };
  }

  const accessToken = parsed["access_token"];
  const expiresIn = parsed["expires_in"];
  const tokenType = parsed["token_type"];
  const idToken = parsed["id_token"];
  if (
    typeof accessToken !== "string" ||
    !accessToken ||
    typeof expiresIn !== "number" ||
    !Number.isSafeInteger(expiresIn) ||
    expiresIn <= 0
  ) {
    return { ok: false, status: 502, error: "Console SSO returned an incomplete token response." };
  }

  const accessClaims = readJwtDisplayClaims(accessToken);
  const idClaims = typeof idToken === "string" ? readJwtDisplayClaims(idToken) : {};
  const existingName = extractOidcDisplayName(idClaims, accessClaims);
  let profile:
    | { readonly name?: string | undefined; readonly email?: string | undefined }
    | undefined;
  if (!existingName && endpoints.userinfo_endpoint) {
    try {
      const userinfoRes = await fetcher(endpoints.userinfo_endpoint, {
        method: "GET",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(USERINFO_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
      });
      if (userinfoRes.ok && userinfoRes.body) {
        const userinfo = asOidcRecord(
          JSON.parse(await readBoundedText(userinfoRes.body, MAX_USERINFO_RESPONSE_BYTES)),
        );
        const resolvedName = extractOidcDisplayName(userinfo);
        const resolvedEmail = oidcDisplayString(userinfo["email"]);
        if (resolvedName || resolvedEmail) {
          profile = {
            ...(resolvedName ? { name: resolvedName } : {}),
            ...(resolvedEmail ? { email: resolvedEmail } : {}),
          };
        }
      }
    } catch {
      // Best-effort profile lookup must never block sign-in completion.
    }
  }

  return {
    ok: true,
    token: {
      access_token: accessToken,
      expires_in: expiresIn,
      token_type: typeof tokenType === "string" && tokenType ? tokenType : "Bearer",
      ...(typeof idToken === "string" && idToken ? { id_token: idToken } : {}),
      ...(profile ? { profile } : {}),
    },
  };
}
