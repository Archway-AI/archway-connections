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
export const MAX_TOKEN_REQUEST_BYTES = 16 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const USERINFO_TIMEOUT_MS = 2000;
const DISCOVERY_CACHE_TTL_MS = 5 * 60_000;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const AUTH_CODE_RE = /^[\x21-\x7e]{1,8192}$/;
const HOST_HEADER_RE = /^(?:[a-z0-9.-]+|\[::1\])(?::\d{1,5})?$/i;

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

export function resolveServerOidcConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ServerOidcConfig | null {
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

export function resolveExternalRequestOrigin(request: Request): string | null {
  const rawHost = request.headers.get("host")?.trim().toLowerCase() ?? "";
  let host = rawHost;
  let fallbackProto = "https:";
  if (!host) {
    try {
      const parsed = new URL(request.url);
      host = parsed.host.toLowerCase();
      fallbackProto = parsed.protocol;
    } catch {
      return null;
    }
  }
  if (!host || !HOST_HEADER_RE.test(host)) return null;
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  let proto: "http:" | "https:" = "https:";
  if (isLoopbackHost(host)) {
    if (forwardedProto === "http") proto = "http:";
    else if (forwardedProto === "https") proto = "https:";
    else proto = fallbackProto === "http:" ? "http:" : "https:";
  }
  return `${proto}//${host}`;
}

export function validateSameOriginPostRequest(
  request: Request,
):
  | { readonly ok: true; readonly origin: string }
  | { readonly ok: false; readonly reason: string } {
  const requestOrigin = resolveExternalRequestOrigin(request);
  if (!requestOrigin) return { ok: false, reason: "Invalid request host." };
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
    parsedOrigin = validHttpUrl(rawOrigin);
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
      if (size > maxBytes) throw new Error("Response exceeded maximum size.");
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  }
}

function validateSameOriginEndpoint(issuerOrigin: string, raw: unknown): string {
  if (typeof raw !== "string") throw new Error("Missing Console SSO endpoint.");
  const parsed = validHttpUrl(raw);
  if (parsed.origin !== issuerOrigin) {
    throw new Error("Console SSO endpoints must match the issuer origin.");
  }
  return parsed.toString();
}

export async function discoverServerOidcEndpoints(
  issuerUrl: string,
  options: {
    readonly fetchImpl?: typeof fetch | undefined;
    readonly now?: (() => number) | undefined;
  } = {},
): Promise<DiscoveredOidcMetadata> {
  const issuer = validHttpUrl(issuerUrl);
  if (issuer.search) throw new Error("Console SSO issuer cannot contain a query.");
  const now = options.now ?? Date.now;
  const cached = discoveryCache.get(issuerUrl);
  if (cached && cached.expiresAt > now()) return cached.value;

  const fetcher = options.fetchImpl ?? fetch;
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
        ),
        token_endpoint: validateSameOriginEndpoint(issuer.origin, metadata["token_endpoint"]),
        ...(userinfoEndpoint ? { userinfo_endpoint: userinfoEndpoint } : {}),
      };
      discoveryCache.set(issuerUrl, {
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
):
  | { readonly ok: true; readonly input: ValidatedTokenExchangeInput }
  | { readonly ok: false; readonly reason: string } {
  const code = typeof rawBody["code"] === "string" ? rawBody["code"] : "";
  const codeVerifier = typeof rawBody["code_verifier"] === "string" ? rawBody["code_verifier"] : "";
  const redirectUri = typeof rawBody["redirect_uri"] === "string" ? rawBody["redirect_uri"] : "";
  const clientId = rawBody["client_id"];
  const resource = rawBody["resource"];

  if (!AUTH_CODE_RE.test(code)) return { ok: false, reason: "Invalid authorization code." };
  if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
    return { ok: false, reason: "Invalid PKCE code_verifier." };
  }
  const expectedRedirect = `${requestOrigin}/auth/callback`;
  if (redirectUri !== expectedRedirect) {
    return { ok: false, reason: "redirect_uri must match this origin's /auth/callback." };
  }
  if (clientId !== undefined && clientId !== config.clientId) {
    return { ok: false, reason: "client_id does not match configured Console client." };
  }
  let resolvedResource: string | undefined;
  if (resource !== undefined && resource !== "") {
    if (typeof resource !== "string") return { ok: false, reason: "Invalid resource." };
    const expectedResource = config.resource || requestOrigin;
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
  const fetcher = options.fetchImpl ?? fetch;
  let endpoints: DiscoveredOidcMetadata;
  try {
    endpoints = await discoverServerOidcEndpoints(config.issuerUrl, options);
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
