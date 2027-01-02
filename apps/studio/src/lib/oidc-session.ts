export const OIDC_ATTEMPT_KEY = "archway_connections_oidc_attempt";
export const OIDC_SESSION_KEY = "archway_connections_oidc_session";
export const OIDC_LAUNCH_GUARD_KEY = "archway_connections_oidc_launch_guard";
export const OIDC_SIGNED_OUT_KEY = "archway_connections_oidc_signed_out";
export const SELECTED_WORKSPACE_KEY = "archway_connections_selected_workspace";

export const AUTO_LAUNCH_COOLDOWN_MS = 60_000;

export interface ClientOidcConfig {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly resource?: string | undefined;
  readonly scopes?: string | undefined;
}

export interface ConsoleLaunchHint {
  readonly launchedFromConsole: boolean;
  readonly orgId: string | null;
  readonly storeId: string | null;
  readonly invalidStoreId: boolean;
}

export interface OidcSession {
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly claims: {
    readonly sub: string | null;
    readonly orgId: string | null;
    readonly email: string | null;
    readonly name?: string | null | undefined;
  };
  readonly storeId: string | null;
  readonly tenantId: string | null;
}

export type ConsoleLaunchReason = "signed_out" | "auth_error" | "cooldown" | "organization_mismatch" | null;

const ORG_RETURN = "connections_org_return";

export type ConsoleLaunchPlan =
  | { readonly action: "none" }
  | { readonly action: "unconfigured"; readonly storeId: string | null }
  | { readonly action: "reuse_session"; readonly cleanUrl: string }
  | { readonly action: "invalid_store_id"; readonly message: string }
  | {
      readonly action: "auto_sign_in";
      readonly storeId: string | undefined;
      readonly targetKey: string;
      readonly returnTo: string;
    }
  | {
      readonly action: "sign_in_required";
      readonly storeId: string | null;
      readonly reason?: Exclude<ConsoleLaunchReason, null> | undefined;
      readonly message?: string | undefined;
    };

let sessionEpoch = 0;

export function getOidcSessionEpoch(): number {
  return sessionEpoch;
}

export function bumpOidcSessionEpoch(): number {
  return ++sessionEpoch;
}

export function isStandaloneOidcContext(): boolean {
  return typeof window !== "undefined" && window.self === window.top;
}

export function standaloneWindow(): Window {
  if (!isStandaloneOidcContext()) {
    throw new Error("Console sign-in is available in standalone Connections Studio.");
  }
  return window;
}

function isLoopbackHttpAllowedInContext(options?: {
  readonly allowLoopbackHttp?: boolean | undefined;
}): boolean {
  if (options?.allowLoopbackHttp !== undefined) return options.allowLoopbackHttp;
  if (typeof process !== "undefined" && process.env) {
    if (process.env["CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP"] === "true") return true;
    if (process.env.NODE_ENV === "production") return false;
  }
  return true;
}

export function validHttpUrl(
  raw: string,
  options?: { readonly allowLoopbackHttp?: boolean | undefined },
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid Console SSO URL.");
  }
  const loopback =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  const allowLoopback = isLoopbackHttpAllowedInContext(options);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback && allowLoopback)) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error(
      allowLoopback
        ? "Console SSO requires HTTPS or a local loopback URL."
        : "Console SSO requires HTTPS.",
    );
  }
  return url;
}

export function consoleAppsUrl(issuerUrl: string | undefined): string | null {
  if (!issuerUrl) return null;
  try {
    return new URL("/apps", validHttpUrl(issuerUrl)).href;
  } catch {
    return null;
  }
}

export function asOidcRecord(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function readStoredOidc(storage: Storage, key: string): Record<string, unknown> {
  try {
    return asOidcRecord(JSON.parse(storage.getItem(key) ?? "null"));
  } catch {
    return {};
  }
}

export function validOidcAccessToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9._~+/-]+={0,2}$/.test(value) &&
    value.length <= 8192 &&
    value === value.trim()
  );
}

export function oidcDisplayString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 320 ? trimmed : null;
}

/**
 * Extracts a human display name from one or more OIDC claim sets (ID token, access token, or
 * userinfo profile), prioritizing full name, then given + family name, then preferred username.
 */
export function extractOidcDisplayName(
  ...claimSets: readonly (Record<string, unknown> | null | undefined)[]
): string | null {
  const validSets = claimSets.filter(
    (entry): entry is Record<string, unknown> => entry !== null && entry !== undefined,
  );
  for (const claims of validSets) {
    for (const key of ["name", "full_name", "fullName", "display_name", "displayName"]) {
      const candidate = oidcDisplayString(claims[key]);
      if (candidate) return candidate;
    }
  }
  for (const claims of validSets) {
    const given = oidcDisplayString(claims["given_name"] ?? claims["givenName"]);
    const family = oidcDisplayString(claims["family_name"] ?? claims["familyName"]);
    const combined = [given, family].filter(Boolean).join(" ").trim();
    if (combined) return combined;
  }
  for (const claims of validSets) {
    for (const key of ["preferred_username", "nickname"]) {
      const candidate = oidcDisplayString(claims[key]);
      if (candidate) return candidate;
    }
  }
  return null;
}

export function normalizeWorkspaceUuid(id: string): string | null {
  const cleaned = id.trim().toLowerCase();
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(cleaned) ? cleaned : null;
}

export function readSelectedWorkspace(): string | null {
  const stored = standaloneWindow().sessionStorage.getItem(SELECTED_WORKSPACE_KEY);
  if (stored === null) return null;
  const id = normalizeWorkspaceUuid(stored);
  if (!id) throw new Error("The saved workspace selection is invalid.");
  return id;
}

export function saveSelectedWorkspace(id: string | null): boolean {
  try {
    const storage = standaloneWindow().sessionStorage;
    if (id === null) storage.removeItem(SELECTED_WORKSPACE_KEY);
    else storage.setItem(SELECTED_WORKSPACE_KEY, id);
    return storage.getItem(SELECTED_WORKSPACE_KEY) === id;
  } catch {
    return false;
  }
}

export function readJwtDisplayClaims(token: string): Record<string, unknown> {
  const parts = token.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || !payload || !/^[A-Za-z0-9_-]+$/.test(payload)) return {};
  try {
    const data = atob(payload.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(data, (char) => char.charCodeAt(0));
    return asOidcRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    return {};
  }
}

const STORE_UUID =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

export function oidcStoreId(value: unknown): string | null {
  if (value === undefined) return null;
  const id = typeof value === "string" ? value.toLowerCase() : "";
  if (id.length !== 36 || !STORE_UUID.test(id)) {
    throw new Error("Console requires a valid store UUID.");
  }
  return id;
}

export function isExplicitSignOutParam(search: string): boolean {
  const value = new URLSearchParams(search).get("signed_out")?.trim().toLowerCase() ?? "";
  return value === "1" || value === "true";
}

export function readAuthErrorParam(search: string): string | null {
  const params = new URLSearchParams(search);
  const authError = params.get("auth_error")?.trim() ?? "";
  const oauthError = params.get("error")?.trim() ?? "";
  if (!authError && !oauthError) return null;
  if (oauthError === "access_denied") {
    return "Console sign-in was cancelled or access was denied. Sign in again to continue.";
  }
  return "Console sign-in could not be completed. Sign in again to continue.";
}

export function parseConsoleLaunchHint(search: string): ConsoleLaunchHint {
  const params = new URLSearchParams(search);
  const hasOrg = params.has("org_id");
  const hasStore = params.has("store_id");
  if (!hasOrg && !hasStore) {
    return { launchedFromConsole: false, orgId: null, storeId: null, invalidStoreId: false };
  }
  const orgId = hasOrg ? oidcDisplayString(params.get("org_id")?.trim()) : null;
  if (!hasStore) {
    return { launchedFromConsole: true, orgId, storeId: null, invalidStoreId: false };
  }
  const storeValues = params.getAll("store_id");
  if (storeValues.length !== 1) {
    return { launchedFromConsole: true, orgId, storeId: null, invalidStoreId: true };
  }
  const rawStore = storeValues[0]?.trim() ?? "";
  try {
    const storeId = oidcStoreId(rawStore);
    return { launchedFromConsole: true, orgId, storeId, invalidStoreId: false };
  } catch {
    return { launchedFromConsole: true, orgId, storeId: null, invalidStoreId: true };
  }
}

export function stripConsoleAuthParams(pathname: string, search: string): string {
  const cleanPath = pathname.startsWith("/") && !pathname.startsWith("//") ? pathname : "/";
  const params = new URLSearchParams(search);
  params.delete(ORG_RETURN);
  params.delete("org_id");
  params.delete("store_id");
  params.delete("signed_out");
  params.delete("auth_error");
  params.delete("error");
  params.delete("error_description");
  const remaining = params.toString();
  return remaining ? `${cleanPath}?${remaining}` : cleanPath;
}

// The callback clears the cooldown. Keep the requested destination for one comparison
// after sign-in, including when the operator starts it manually.
export function consoleSignInReturnTo(pathname: string, search: string): string {
  const cleanUrl = stripConsoleAuthParams(pathname, search);
  const hint = parseConsoleLaunchHint(search);
  if (!hint.orgId || hint.invalidStoreId) return cleanUrl;
  const destination = new URLSearchParams({ org_id: hint.orgId });
  if (hint.storeId) destination.set("store_id", hint.storeId);
  destination.set(ORG_RETURN, "1");
  return cleanUrl + (cleanUrl.includes("?") ? "&" : "?") + destination.toString();
}

export function withSignedOutParam(pathname: string, search: string): string {
  const cleanPath = pathname.startsWith("/") && !pathname.startsWith("//") ? pathname : "/";
  const params = new URLSearchParams(search);
  params.delete(ORG_RETURN);
  params.delete("org_id");
  params.delete("store_id");
  params.delete("auth_error");
  params.delete("error");
  params.delete("error_description");
  params.set("signed_out", "1");
  return `${cleanPath}?${params.toString()}`;
}

export function getActiveOidcSession(): OidcSession | null {
  if (!isStandaloneOidcContext()) return null;
  try {
    const storage = window.sessionStorage;
    const {
      accessToken,
      expiresAt,
      claims: rawClaims,
      tenantId,
    } = readStoredOidc(storage, OIDC_SESSION_KEY);
    if (
      !validOidcAccessToken(accessToken) ||
      typeof expiresAt !== "number" ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now()
    ) {
      storage.removeItem(OIDC_SESSION_KEY);
      storage.removeItem(SELECTED_WORKSPACE_KEY);
      return null;
    }
    const claims = asOidcRecord(rawClaims);
    const accessClaims = readJwtDisplayClaims(accessToken);
    const storeId = oidcStoreId(accessClaims["store_id"]);
    const name = extractOidcDisplayName(claims, accessClaims);
    return {
      accessToken,
      expiresAt,
      claims: {
        sub: oidcDisplayString(claims["sub"] ?? accessClaims["sub"]),
        orgId: oidcDisplayString(claims["orgId"] ?? accessClaims["org_id"]),
        email: oidcDisplayString(claims["email"] ?? accessClaims["email"]),
        name,
      },
      storeId,
      tenantId:
        storeId ?? (typeof tenantId === "string" ? normalizeWorkspaceUuid(tenantId) : null),
    };
  } catch {
    saveSelectedWorkspace(null);
    return null;
  }
}

export function clearOidcSession(): void {
  if (!isStandaloneOidcContext()) return;
  bumpOidcSessionEpoch();
  try {
    window.sessionStorage.removeItem(OIDC_ATTEMPT_KEY);
    window.sessionStorage.removeItem(OIDC_SESSION_KEY);
    window.sessionStorage.removeItem(SELECTED_WORKSPACE_KEY);
    window.sessionStorage.removeItem(OIDC_LAUNCH_GUARD_KEY);
  } catch {
    // Ignore storage clear errors.
  }
}

export function isOidcSignedOut(): boolean {
  if (!isStandaloneOidcContext()) return false;
  try {
    return window.sessionStorage.getItem(OIDC_SIGNED_OUT_KEY) === "1";
  } catch {
    return false;
  }
}

export function markOidcSignedOut(): void {
  if (!isStandaloneOidcContext()) return;
  try {
    window.sessionStorage.setItem(OIDC_SIGNED_OUT_KEY, "1");
  } catch {
    // Ignore storage clear errors.
  }
}

export function clearOidcSignedOut(): void {
  if (!isStandaloneOidcContext()) return;
  try {
    window.sessionStorage.removeItem(OIDC_SIGNED_OUT_KEY);
  } catch {
    // Ignore storage clear errors.
  }
}

export function canAutoStartConsoleLaunch(targetKey: string, now: number = Date.now()): boolean {
  if (!isStandaloneOidcContext()) return false;
  try {
    const guard = readStoredOidc(window.sessionStorage, OIDC_LAUNCH_GUARD_KEY);
    const lastKey = typeof guard["key"] === "string" ? guard["key"] : null;
    const lastAt = typeof guard["at"] === "number" ? guard["at"] : null;
    if (
      lastKey === targetKey &&
      lastAt !== null &&
      now >= lastAt &&
      now - lastAt < AUTO_LAUNCH_COOLDOWN_MS
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function markAutoStartConsoleLaunch(targetKey: string, now: number = Date.now()): void {
  if (!isStandaloneOidcContext()) return;
  try {
    window.sessionStorage.setItem(
      OIDC_LAUNCH_GUARD_KEY,
      JSON.stringify({ key: targetKey, at: now }),
    );
  } catch {
    // Ignore storage clear errors.
  }
}

export function clearAutoStartConsoleLaunch(): void {
  if (!isStandaloneOidcContext()) return;
  try {
    window.sessionStorage.removeItem(OIDC_LAUNCH_GUARD_KEY);
  } catch {
    // Ignore storage clear errors.
  }
}

/**
 * Pure launch planner implementing Archway's Wave 12 silent Console OIDC passthrough:
 * - Auto-redirects on unauthenticated visit when OIDC is configured and neither signed out nor errored.
 * - Preserves `store_id` & `returnTo`.
 * - Respects the 60s anti-loop cooldown guard.
 */
export function planConsoleLaunch({
  pathname,
  search,
  consoleSsoEnabled,
  activeSession,
  signedOut = false,
  canAutoStart,
}: {
  readonly pathname: string;
  readonly search: string;
  readonly consoleSsoEnabled: boolean;
  readonly activeSession: OidcSession | null;
  readonly signedOut?: boolean | undefined;
  readonly canAutoStart: (targetKey: string) => boolean;
}): ConsoleLaunchPlan {
  const hint = parseConsoleLaunchHint(search);
  const signedOutParam = isExplicitSignOutParam(search);
  const authErrorMessage = readAuthErrorParam(search);

  if (hint.launchedFromConsole) {
    if (!consoleSsoEnabled) {
      return { action: "unconfigured", storeId: hint.storeId };
    }
    if (hint.invalidStoreId) {
      return {
        action: "invalid_store_id",
        message: "The store link from Archway Console is invalid. Sign in to choose a store.",
      };
    }
    const cleanUrl = stripConsoleAuthParams(pathname, search);
    if (activeSession) {
      const storeMatches = hint.storeId ? activeSession.storeId === hint.storeId : true;
      const orgMatches = hint.orgId ? activeSession.claims.orgId === hint.orgId : true;
      if (storeMatches && orgMatches) {
        return { action: "reuse_session", cleanUrl };
      }
    }
    if (signedOutParam) {
      return { action: "sign_in_required", storeId: hint.storeId, reason: "signed_out" };
    }
    if (authErrorMessage) {
      return {
        action: "sign_in_required",
        storeId: hint.storeId,
        reason: "auth_error",
        message: authErrorMessage,
      };
    }
    if (hint.orgId && new URLSearchParams(search).get(ORG_RETURN) === "1") {
      if (!activeSession) {
        return {
          action: "sign_in_required",
          storeId: hint.storeId,
          reason: "auth_error",
          message: "Connections could not confirm your session. Try signing in again.",
        };
      }
      return {
        action: "sign_in_required",
        storeId: hint.storeId,
        reason: "organization_mismatch",
        message: hint.storeId
          ? "Choose the organization and store for this link in Console, then open Connections again."
          : "Choose the organization for this link in Console, then open Connections again.",
      };
    }
    const targetStoreId = hint.storeId ?? undefined;
    const targetKey = targetStoreId ?? (hint.orgId ? `org:${hint.orgId}` : "console");
    if (canAutoStart(targetKey)) {
      return {
        action: "auto_sign_in",
        storeId: targetStoreId,
        targetKey,
        returnTo: consoleSignInReturnTo(pathname, search),
      };
    }
    return { action: "sign_in_required", storeId: hint.storeId, reason: "cooldown" };
  }

  if (!consoleSsoEnabled) {
    return { action: "unconfigured", storeId: null };
  }

  if (activeSession) {
    return { action: "none" };
  }

  if (signedOutParam || signedOut) {
    return { action: "sign_in_required", storeId: null, reason: "signed_out" };
  }

  if (authErrorMessage) {
    return {
      action: "sign_in_required",
      storeId: null,
      reason: "auth_error",
      message: authErrorMessage,
    };
  }

  const returnTo = stripConsoleAuthParams(pathname, search);
  const targetKey = "console:passthrough";
  if (canAutoStart(targetKey)) {
    return {
      action: "auto_sign_in",
      storeId: undefined,
      targetKey,
      returnTo,
    };
  }
  return { action: "sign_in_required", storeId: null, reason: "cooldown" };
}
