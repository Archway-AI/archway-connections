import {
  OIDC_ATTEMPT_KEY,
  OIDC_SESSION_KEY,
  SELECTED_WORKSPACE_KEY,
  asOidcRecord,
  bumpOidcSessionEpoch,
  consoleSignInReturnTo,
  extractOidcDisplayName,
  getOidcSessionEpoch,
  oidcDisplayString,
  oidcStoreId,
  parseConsoleLaunchHint,
  readJwtDisplayClaims,
  readStoredOidc,
  standaloneWindow,
  validHttpUrl,
  validOidcAccessToken,
  type ClientOidcConfig,
  type OidcSession,
} from "./oidc-session.ts";

export {
  clearOidcSession,
  getActiveOidcSession,
  isStandaloneOidcContext,
  type OidcSession,
} from "./oidc-session.ts";

const ATTEMPT_TTL_MS = 10 * 60_000;
const MAX_SESSION_TTL_MS = 24 * 60 * 60_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
// Without `openid`: prevents adding a second audience that blocks the Console shared menu.
const DEFAULT_SCOPES = "profile";

export interface OidcLoginOptions {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly storeId?: string | undefined;
  readonly resource?: string | undefined;
  readonly scopes?: string | readonly string[] | undefined;
  readonly returnTo?: string | undefined;
  readonly expectedEpoch?: number | undefined;
  readonly discoveryProxyPath?: string | undefined;
}

interface PendingOidcLogin {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly storeId?: string;
  readonly resource?: string;
  readonly returnTo: string;
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly tokenEndpoint: string;
  readonly startedAt: number;
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export async function generatePkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(hash)) };
}

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok || !response.body) {
    throw new Error("Console SSO returned an unsuccessful response.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error("Console SSO response is too large.");
      text += decoder.decode(value, { stream: true });
    }
    return asOidcRecord(JSON.parse(text + decoder.decode()));
  } catch {
    void reader.cancel().catch(() => {});
    throw new Error("Console SSO returned an invalid response.");
  }
}

function discoveryEndpoint(origin: string, value: unknown): string {
  if (typeof value !== "string") throw new Error("Missing Console SSO endpoint.");
  const url = validHttpUrl(value);
  if (url.origin !== origin) throw new Error("Console SSO endpoints must match the issuer origin.");
  return url.toString();
}

function safeSameOriginProxyUrl(origin: string, proxyPath: string): string {
  if (!proxyPath.startsWith("/") || proxyPath.startsWith("//") || /[\s\\?#]/.test(proxyPath)) {
    throw new Error("Invalid Console SSO proxy path.");
  }
  const url = new URL(proxyPath, origin);
  if (url.origin !== origin) throw new Error("Console SSO proxy must stay same-origin.");
  return url.toString();
}

export async function discoverOidcEndpoints(
  issuerUrl: string,
  options?: { readonly proxyUrl?: string | undefined },
): Promise<{ authorizationEndpoint: string; tokenEndpoint: string }> {
  const issuer = validHttpUrl(issuerUrl);
  if (issuer.search) throw new Error("Console SSO issuer cannot contain a query.");
  if (options?.proxyUrl) {
    try {
      const metadata = await responseJson(
        await fetch(options.proxyUrl, {
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        }),
      );
      if (metadata["issuer"] !== issuerUrl) {
        throw new Error("Console SSO discovery issuer mismatch.");
      }
      return {
        authorizationEndpoint: discoveryEndpoint(issuer.origin, metadata["authorization_endpoint"]),
        tokenEndpoint: discoveryEndpoint(issuer.origin, metadata["token_endpoint"]),
      };
    } catch {
      throw new Error("Could not discover valid Console SSO endpoints.");
    }
  }
  const issuerPath = issuer.pathname.replace(/\/+$/, "");
  const urls = new Set([
    `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
    `${issuer.origin}${issuerPath}/.well-known/oauth-authorization-server`,
    `${issuer.origin}${issuerPath}/.well-known/openid-configuration`,
  ]);
  for (const url of urls) {
    try {
      const metadata = await responseJson(
        await fetch(url, {
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        }),
      );
      if (metadata["issuer"] !== issuerUrl) continue;
      return {
        authorizationEndpoint: discoveryEndpoint(issuer.origin, metadata["authorization_endpoint"]),
        tokenEndpoint: discoveryEndpoint(issuer.origin, metadata["token_endpoint"]),
      };
    } catch {
      // Try the next OIDC discovery candidate URL.
    }
  }
  throw new Error("Could not discover valid Console SSO endpoints.");
}

export function safeReturnTo(value: string | undefined, origin: string): string {
  if (!value?.startsWith("/") || value.startsWith("//") || /[\\\s]/.test(value)) return "/";
  const target = new URL(value, origin);
  return target.origin === origin &&
    !target.pathname.startsWith("//") &&
    target.pathname !== "/auth/callback" &&
    target.pathname !== "/auth/store"
    ? target.pathname + target.search + target.hash
    : "/";
}

export class StoreRefusedError extends Error {
  constructor() {
    super(
      "Console did not open this store. Connections must be enabled for it, and you must have workspace access.",
    );
    this.name = "StoreRefusedError";
  }
}

export async function startOidcLogin(options: OidcLoginOptions): Promise<string> {
  const browser = standaloneWindow();
  let epoch: number;
  if (options.expectedEpoch !== undefined) {
    if (options.expectedEpoch !== getOidcSessionEpoch()) {
      throw new Error("Console sign-in was cancelled.");
    }
    epoch = options.expectedEpoch;
  } else {
    epoch = bumpOidcSessionEpoch();
  }
  const redirect = validHttpUrl(options.redirectUri);
  if (redirect.origin !== browser.location.origin || redirect.search || !options.clientId.trim()) {
    throw new Error("Invalid Console SSO client or callback URL.");
  }
  const issuerUrl = options.issuerUrl.trim();
  const resource = options.resource?.trim();
  const scopes = (
    typeof options.scopes === "string" ? options.scopes : options.scopes?.join(" ")
  )?.trim();
  const storeId = oidcStoreId(options.storeId);
  const scope = scopes || DEFAULT_SCOPES;
  const discoveryProxyUrl = options.discoveryProxyPath
    ? safeSameOriginProxyUrl(browser.location.origin, options.discoveryProxyPath)
    : undefined;
  const [endpoints, pkce] = await Promise.all([
    discoverOidcEndpoints(
      issuerUrl,
      discoveryProxyUrl ? { proxyUrl: discoveryProxyUrl } : undefined,
    ),
    generatePkcePair(),
  ]);
  if (epoch !== getOidcSessionEpoch()) throw new Error("Console sign-in was cancelled.");
  const state = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const nonce = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const pending: PendingOidcLogin = {
    issuerUrl,
    clientId: options.clientId,
    redirectUri: redirect.toString(),
    ...(resource ? { resource } : {}),
    ...(storeId ? { storeId } : {}),
    returnTo: safeReturnTo(options.returnTo, browser.location.origin),
    state,
    nonce,
    verifier: pkce.verifier,
    tokenEndpoint: endpoints.tokenEndpoint,
    startedAt: Date.now(),
  };
  browser.sessionStorage.setItem(OIDC_ATTEMPT_KEY, JSON.stringify(pending));
  const login = new URL(endpoints.authorizationEndpoint);
  login.searchParams.set("client_id", pending.clientId);
  login.searchParams.set("redirect_uri", pending.redirectUri);
  login.searchParams.set("response_type", "code");
  login.searchParams.set("code_challenge", pkce.challenge);
  login.searchParams.set("code_challenge_method", "S256");
  login.searchParams.set("state", state);
  login.searchParams.set("nonce", nonce);
  login.searchParams.set("scope", scope);
  if (storeId) login.searchParams.set("store_id", storeId);
  if (resource) login.searchParams.set("resource", resource);
  return login.toString();
}

export async function buildConsoleSignInUrl(options: {
  readonly oidcConfig: ClientOidcConfig | null | undefined;
  readonly storeId?: string | undefined;
  readonly returnTo?: string | undefined;
}): Promise<string> {
  if (!options.oidcConfig?.issuerUrl?.trim() || !options.oidcConfig?.clientId?.trim()) {
    throw new Error("Console sign-in is not configured for this environment.");
  }
  const browser = standaloneWindow();
  const epoch = bumpOidcSessionEpoch();
  const resource = options.oidcConfig.resource?.trim() || browser.location.origin;
  const scopes = options.oidcConfig.scopes?.trim() || undefined;
  return startOidcLogin({
    issuerUrl: options.oidcConfig.issuerUrl.trim(),
    clientId: options.oidcConfig.clientId.trim(),
    redirectUri: new URL("/auth/callback", browser.location.origin).toString(),
    resource,
    ...(scopes ? { scopes } : {}),
    discoveryProxyPath: "/api/auth/oidc-discovery",
    ...(options.storeId !== undefined ? { storeId: options.storeId } : {}),
    ...(options.returnTo !== undefined ? { returnTo: options.returnTo } : {}),
    expectedEpoch: epoch,
  });
}

/** Keep only the original workspace choice for a manual return. Never follow a callback URL or start sign-in here. */
export function cancelledLaunchHref(url: URL, client: ClientOidcConfig): string | null {
  const errors = url.searchParams.getAll("error");
  const states = url.searchParams.getAll("state");
  if (
    errors.length !== 1 ||
    (errors[0] !== "cancelled" && errors[0] !== "access_denied") ||
    states.length !== 1 ||
    !states[0] ||
    url.searchParams.has("code")
  ) return null;

  try {
    const browser = standaloneWindow();
    const pending = readStoredOidc(browser.sessionStorage, OIDC_ATTEMPT_KEY);
    const startedAt = pending["startedAt"];
    const now = Date.now();
    const origin = browser.location.origin;
    if (
      pending["state"] !== states[0] ||
      !client.issuerUrl || client.issuerUrl !== pending["issuerUrl"] ||
      !client.clientId || client.clientId !== pending["clientId"] ||
      pending["redirectUri"] !== new URL("/auth/callback", origin).href ||
      typeof startedAt !== "number" || !Number.isFinite(startedAt) ||
      startedAt > now || now - startedAt >= ATTEMPT_TTL_MS
    ) return null;

    const original = pending["returnTo"];
    if (typeof original !== "string" || safeReturnTo(original, origin) !== original) return null;
    const target = new URL(original, origin);
    const hint = parseConsoleLaunchHint(target.search);
    const store = oidcStoreId(pending["storeId"]);
    // Only the Studio launch planner writes organization hints. A store-only launch
    // keeps its store in the pending request, outside the return path.
    if (hint.launchedFromConsole && (
      !hint.orgId || hint.invalidStoreId || hint.storeId !== store ||
      consoleSignInReturnTo(target.pathname, target.search) !== original
    )) return null;
    if (!hint.orgId && !store) return null;

    const params = new URLSearchParams({ auth_error: "1" });
    if (hint.orgId) params.set("org_id", hint.orgId);
    if (store) params.set("store_id", store);
    return `/?${params.toString()}`;
  } catch {
    // Storage can be unavailable. Keep the ordinary return to Connections.
    return null;
  }
}

export async function completeOidcCallback({
  code,
  state,
  expectedClient,
  tokenProxyPath,
}: {
  readonly expectedClient?: Pick<OidcLoginOptions, "issuerUrl" | "clientId">;
  readonly code: string;
  readonly state: string;
  readonly tokenProxyPath?: string;
}): Promise<{ session: OidcSession; returnTo: string }> {
  const browser = standaloneWindow();
  const storage = browser.sessionStorage;
  const pending = readStoredOidc(storage, OIDC_ATTEMPT_KEY);
  if (!state || pending["state"] !== state) {
    throw new Error("Console sign-in state did not match.");
  }
  storage.removeItem(OIDC_ATTEMPT_KEY);
  storage.removeItem(OIDC_SESSION_KEY);
  storage.removeItem(SELECTED_WORKSPACE_KEY);
  const epoch = bumpOidcSessionEpoch();
  const {
    verifier,
    nonce,
    issuerUrl,
    clientId,
    redirectUri,
    tokenEndpoint,
    resource,
    returnTo,
    startedAt,
  } = pending;
  const now = Date.now();
  if (
    (expectedClient &&
      (!expectedClient.issuerUrl ||
        !expectedClient.clientId ||
        expectedClient.issuerUrl !== issuerUrl ||
        expectedClient.clientId !== clientId)) ||
    !code ||
    code.length > 8192 ||
    typeof startedAt !== "number" ||
    startedAt > now ||
    now - startedAt >= ATTEMPT_TTL_MS ||
    typeof verifier !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(verifier) ||
    typeof nonce !== "string" ||
    typeof issuerUrl !== "string" ||
    typeof clientId !== "string" ||
    typeof redirectUri !== "string" ||
    validHttpUrl(redirectUri).origin !== browser.location.origin
  ) {
    throw new Error("Console sign-in has expired or is incomplete.");
  }

  let body: Record<string, unknown>;
  try {
    if (tokenProxyPath) {
      const proxyUrl = safeSameOriginProxyUrl(browser.location.origin, tokenProxyPath);
      body = await responseJson(
        await fetch(proxyUrl, {
          method: "POST",
          body: JSON.stringify({
            code,
            code_verifier: verifier,
            redirect_uri: redirectUri,
            client_id: clientId,
            ...(typeof resource === "string" && resource ? { resource } : {}),
          }),
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
        }),
      );
    } else {
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        client_id: clientId,
      });
      if (typeof resource === "string" && resource) form.set("resource", resource);
      const url = discoveryEndpoint(validHttpUrl(issuerUrl).origin, tokenEndpoint);
      body = await responseJson(
        await fetch(url, {
          method: "POST",
          body: form,
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
          headers: { Accept: "application/json" },
        }),
      );
    }
  } catch {
    throw new Error("Could not complete the Console token exchange.");
  }
  if (epoch !== getOidcSessionEpoch()) throw new Error("Console sign-in was cancelled.");
  const {
    access_token: accessToken,
    expires_in: expiresIn,
    token_type: tokenType,
    id_token: idToken,
  } = body;
  if (
    !validOidcAccessToken(accessToken) ||
    typeof expiresIn !== "number" ||
    !Number.isSafeInteger(expiresIn) ||
    expiresIn <= 0 ||
    (tokenType !== undefined &&
      (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer"))
  ) {
    throw new Error("Console did not return a valid access token.");
  }
  const idClaims = typeof idToken === "string" ? readJwtDisplayClaims(idToken) : {};
  if (idToken !== undefined && idClaims["nonce"] !== nonce) {
    throw new Error("Console sign-in nonce did not match.");
  }
  const accessClaims = readJwtDisplayClaims(accessToken);
  const storeId = oidcStoreId(accessClaims["store_id"]);
  if (pending["storeId"] !== undefined && storeId !== pending["storeId"]) {
    throw new StoreRefusedError();
  }
  const reportedExpiry = now + Math.min(expiresIn * 1000, MAX_SESSION_TTL_MS);
  const claimExpiry = accessClaims["exp"];
  const expiresAt =
    typeof claimExpiry === "number" && Number.isSafeInteger(claimExpiry)
      ? Math.min(reportedExpiry, claimExpiry * 1000)
      : reportedExpiry;
  if (expiresAt <= Date.now()) throw new Error("The Console access token has expired.");

  const profile = asOidcRecord(body["profile"]);
  const session: OidcSession = {
    accessToken,
    expiresAt,
    claims: {
      sub: oidcDisplayString(accessClaims["sub"] ?? idClaims["sub"]),
      orgId: oidcDisplayString(accessClaims["org_id"] ?? idClaims["org_id"]),
      email: oidcDisplayString(idClaims["email"] ?? accessClaims["email"] ?? profile["email"]),
      name: extractOidcDisplayName(idClaims, accessClaims, profile),
    },
    storeId,
    tenantId: storeId,
  };
  storage.setItem(OIDC_SESSION_KEY, JSON.stringify(session));
  return {
    session,
    returnTo: safeReturnTo(
      typeof returnTo === "string" ? returnTo : undefined,
      browser.location.origin,
    ),
  };
}
