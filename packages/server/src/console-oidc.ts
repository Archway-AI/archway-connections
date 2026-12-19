import {
  createPublicKey,
  verify as verifySignature,
  type KeyObject,
  type webcrypto,
} from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import {
  createPinnedLookup,
  isBlockedIpAddress,
  normalizeUuidLower,
  parseStrictCanonicalHttpsUrl,
  type HostResolver,
  type ResolvedAddress,
} from "./console-http.ts";
import {
  CONNECTIONS_CONSOLE_ACTOR_KINDS,
  CONNECTIONS_CONSOLE_ALLOWED_ROLES,
  CONNECTIONS_CONSOLE_ROLE_MAP,
  CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS,
  CONSOLE_ACTOR_KINDS,
  CONSOLE_ORG_ROLES,
  CONSOLE_STORE_SCOPES,
  type ConsoleActorKind,
  type ConsoleOrgRole,
  type ConsoleStoreScope,
} from "./console-app-manifest.ts";

export { CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS };

export const MAX_OIDC_TOKEN_BYTES = 8_192;
export const JWKS_MAX_BYTES = 256 * 1024;
export const JWKS_MAX_KEYS = 100;
export const JWKS_TIMEOUT_MS = 5_000;
export const JWKS_MAX_AGE_MS = 10 * 60_000;
export const JWKS_REFRESH_COOLDOWN_MS = 30_000;
export const DEFAULT_CLOCK_TOLERANCE_SECONDS = 30;
export const MIN_TOKEN_TTL_SECONDS = 60;
export const DEFAULT_MAX_TOKEN_TTL_SECONDS = 3_600;

export const S2S_HEADER_SIGNATURE = "x-archway-s2s-signature" as const;
export const S2S_HEADER_TIMESTAMP = "x-archway-s2s-timestamp" as const;
export const S2S_HEADER_NONCE = "x-archway-s2s-nonce" as const;

export const CONFLICTING_ADMIN_CREDENTIAL_HEADERS = [
  S2S_HEADER_SIGNATURE,
  S2S_HEADER_TIMESTAMP,
  S2S_HEADER_NONCE,
  "x-archway-signature",
  "x-archway-timestamp",
  "x-api-key",
  "x-admin-key",
  "x-admin-token",
  "x-archway-admin-key",
  "x-connections-admin-key",
  "x-console-signature",
  "x-shopify-hmac-sha256",
  "x-hub-signature",
  "x-hub-signature-256",
] as const;

const MIN_RSA_MODULUS_BITS = 2_048;
const MAX_RSA_MODULUS_BITS = 8_192;
const MIN_RSA_SIGNATURE_BYTES = MIN_RSA_MODULUS_BITS / 8;
const MIN_RSA_PUBLIC_EXPONENT = 65_537;

const IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SUBJECT_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const LOCAL_ROLE_RE = /^[a-z][a-z0-9_:-]{0,63}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const STRICT_BEARER_RE = /^Bearer ([^\s,]+)$/;
const SECOND_AUTH_SCHEME_RE = /\s(?:bearer|basic|digest|hmac|token)\s/i;
const PRIVATE_JWK_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] as const;
const ALLOWED_JWT_HEADER_KEYS = new Set(["alg", "kid", "typ"]);
const ALLOWED_JWT_TYPES = new Set(["jwt", "at+jwt", "application/jwt", "application/at+jwt"]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const ACTOR_KIND_SET = new Set<string>(CONSOLE_ACTOR_KINDS);
const ORG_ROLE_SET = new Set<string>(CONSOLE_ORG_ROLES);
const STORE_SCOPE_SET = new Set<string>(CONSOLE_STORE_SCOPES);
const RESERVED_PROTO_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
]);

export type EnvRecord = Readonly<Record<string, string | undefined>>;
export type HeaderMap = Headers | Readonly<Record<string, string | string[] | undefined>>;

export interface ConsoleJwksDocument {
  readonly keys: readonly Record<string, unknown>[];
}

export interface ConsoleOidcConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
  readonly jwksUrl?: string | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly storeScope?: ConsoleStoreScope | undefined;
  readonly allowedActorKinds?: readonly ConsoleActorKind[] | undefined;
  readonly allowedRoles?: readonly ConsoleOrgRole[] | undefined;
  readonly roleMap?: Readonly<Partial<Record<ConsoleOrgRole, string>>> | undefined;
  readonly maxTokenTtlSeconds?: number | undefined;
  readonly clockToleranceSeconds?: number | undefined;
  /** `${orgId}\0${canonicalStoreId}` -> lowercase tenant/workspace UUID. */
  readonly bindings: ReadonlyMap<string, string>;
  /** Optional `orgId` -> canonical lowercase workspace UUIDs for `storeScope: "optional"` org grants. */
  readonly orgGrants?: ReadonlyMap<string, readonly string[]> | undefined;
}

export type ConsoleOidcConfigResult =
  | { readonly ok: true; readonly config: ConsoleOidcConfig }
  | { readonly ok: false; readonly error: "console_oidc_unconfigured" };

export interface ValidateConsoleOidcConfigOptions {
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly requireStaticBindings?: boolean | undefined;
  readonly storeScope?: ConsoleStoreScope | undefined;
  readonly allowedActorKinds?: readonly ConsoleActorKind[] | undefined;
  readonly allowedRoles?: readonly ConsoleOrgRole[] | undefined;
  readonly roleMap?: Readonly<Partial<Record<ConsoleOrgRole, string>>> | undefined;
  readonly maxTokenTtlSeconds?: number | undefined;
  readonly clockToleranceSeconds?: number | undefined;
}

export interface ConsoleStoreBindingLookup {
  readonly orgId: string;
  readonly storeId: string;
  readonly subject: string;
  readonly orgRole: ConsoleOrgRole;
  readonly actorKind: ConsoleActorKind;
}

export type ConsoleStoreBindingResolver = (
  lookup: ConsoleStoreBindingLookup,
) => Promise<string | null> | string | null;

export interface ConsoleOrgScopeGrant {
  readonly allowed: boolean;
  readonly allowedTenantIds?: readonly string[] | undefined;
}

export interface ConsoleOrgScopeLookup {
  readonly orgId: string;
  readonly subject: string;
  readonly orgRole: ConsoleOrgRole;
  readonly actorKind: ConsoleActorKind;
}

export type ConsoleOrgScopeAuthorizer = (
  lookup: ConsoleOrgScopeLookup,
) => Promise<ConsoleOrgScopeGrant> | ConsoleOrgScopeGrant;

/** The slice of `https.request` used by `pinnedJwksFetch`; injectable for socket-free tests. */
export type HttpsTransport = (
  options: RequestOptions,
  onResponse: (response: IncomingMessage) => void,
) => ClientRequest;

export interface ConsoleOidcVerifierOptions {
  /** Static JWKS document for offline verification or tests (runs full RS256 JWK hardening). */
  readonly jwks?: ConsoleJwksDocument | undefined;
  /** Replaces the JWKS transport entirely (tests or custom egress). */
  readonly fetchJwks?: typeof fetch | undefined;
  /** DNS resolver for the pinned HTTPS JWKS client. Ignored when `fetchJwks` or `jwks` is set. */
  readonly resolveHost?: HostResolver | undefined;
  /** Optional DB-backed store binding resolver overriding static `config.bindings`. */
  readonly resolveBinding?: ConsoleStoreBindingResolver | undefined;
  /** Required to allow org-scoped requests on `storeScope: "optional"` apps when `store_id` is absent. */
  readonly authorizeOrgScope?: ConsoleOrgScopeAuthorizer | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly cacheTtlMs?: number | undefined;
  readonly refreshCooldownMs?: number | undefined;
  readonly fetchTimeoutMs?: number | undefined;
}

export interface VerifyConsoleOidcOptions {
  /** Optional tenant UUID hint; may only narrow an already-authorized scope, never widen it. */
  readonly requestedTenantId?: string | undefined;
  /** Must be `true` on `storeScope: "optional"` routes that explicitly accept org-wide tokens. */
  readonly allowOrgScope?: boolean | undefined;
}

export interface OperatorPrincipal {
  readonly authSource: "console_oidc";
  readonly actor: string;
  readonly subject: string;
  readonly actorKind: ConsoleActorKind;
  readonly orgId: string;
  readonly orgRole: ConsoleOrgRole;
  readonly localRole: string;
  readonly scope: "store" | "org";
  readonly storeId: string | null;
  readonly storeRole: string | null;
  readonly commerceOrgId: string | null;
  readonly tenantId: string | null;
  readonly allowedTenantIds: readonly string[];
  readonly jti: string | null;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export type ConsoleOidcErrorCode =
  | "unauthorized"
  | "dual_credentials_rejected"
  | "forbidden"
  | "store_selection_required"
  | "org_scope_unconfigured"
  | "console_oidc_unavailable";

export type VerifyConsoleOidcResult =
  | { readonly ok: true; readonly principal: OperatorPrincipal }
  | { readonly ok: false; readonly status: 401 | 403 | 503; readonly error: ConsoleOidcErrorCode };

export interface ConsoleOidcVerifier {
  readonly storeScope?: ConsoleStoreScope | undefined;
  verify(token: string, options?: VerifyConsoleOidcOptions): Promise<VerifyConsoleOidcResult>;
}

/** Normalized Connections admin caller principal across static key and Console OIDC. */
export interface ConnectionsAdminPrincipal {
  readonly authSource: "static_key" | "console_oidc";
  readonly actor: string;
  readonly localRole: "operator" | "read_only";
  readonly scope: "all" | "store" | "org";
  readonly allowedTenantIds: "all" | readonly string[];
  readonly tenantId: string | null;
  readonly orgId?: string | undefined;
  readonly orgRole?: ConsoleOrgRole | undefined;
  readonly storeId?: string | null | undefined;
  readonly storeRole?: string | null | undefined;
  readonly actorKind?: ConsoleActorKind | undefined;
}

/** Structured fail-closed denial mapped directly to its HTTP status and error code. */
export interface ConnectionsAdminDenial {
  readonly kind: "denied";
  readonly status: 401 | 403 | 503;
  readonly error: string;
}

export type ConnectionsAdminSessionResult = ConnectionsAdminPrincipal | ConnectionsAdminDenial | null;

export type ConnectionsAdminSessionResolver = (
  token: string,
) => Promise<ConnectionsAdminSessionResult> | ConnectionsAdminSessionResult;

class JwksUnavailableError extends Error {}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalStoreKeyPart(storeId: string): string {
  return normalizeUuidLower(storeId) ?? storeId;
}

function validateRoleMap(
  roleMap: Readonly<Partial<Record<ConsoleOrgRole, string>>>,
  allowedRoles: readonly ConsoleOrgRole[],
): Readonly<Partial<Record<ConsoleOrgRole, string>>> | null {
  if (!isPlainRecord(roleMap)) return null;
  const allowedSet = new Set<string>(allowedRoles);
  const out: Partial<Record<ConsoleOrgRole, string>> = {};
  for (const [role, localRole] of Object.entries(roleMap)) {
    if (!ORG_ROLE_SET.has(role) || !allowedSet.has(role)) return null;
    if (typeof localRole !== "string" || !LOCAL_ROLE_RE.test(localRole)) return null;
    out[role as ConsoleOrgRole] = localRole;
  }
  for (const role of allowedRoles) {
    if (!Object.prototype.hasOwnProperty.call(out, role)) return null;
  }
  return Object.freeze(out);
}

function headerIsPresent(headers: HeaderMap, name: string): boolean {
  if (headers instanceof Headers) {
    return headers.has(name);
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target || value === undefined) continue;
    if (typeof value === "string") return true;
    if (Array.isArray(value) && value.length > 0) return true;
  }
  return false;
}

function inspectAuthorizationHeader(headers: HeaderMap): {
  readonly present: boolean;
  readonly duplicate: boolean;
} {
  if (headers instanceof Headers) {
    const val = headers.get("authorization");
    if (val === null) return { present: false, duplicate: false };
    const trimmed = val.trim();
    const duplicate = trimmed.includes(",") || SECOND_AUTH_SCHEME_RE.test(trimmed);
    return { present: trimmed.length > 0, duplicate };
  }
  let count = 0;
  let hasNonEmpty = false;
  let duplicate = false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "authorization" || value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      count += value.length;
      if (value.length > 1) duplicate = true;
      for (const item of value) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (trimmed.length > 0) hasNonEmpty = true;
        if (trimmed.includes(",") || SECOND_AUTH_SCHEME_RE.test(trimmed)) duplicate = true;
      }
    } else if (typeof value === "string") {
      count += 1;
      const trimmed = value.trim();
      if (trimmed.length > 0) hasNonEmpty = true;
      if (trimmed.includes(",") || SECOND_AUTH_SCHEME_RE.test(trimmed)) duplicate = true;
    }
  }
  if (count > 1) duplicate = true;
  return { present: hasNonEmpty, duplicate };
}

/**
 * Parses `CONSOLE_OIDC_ENABLED` fail-closed (`"off" | "on" | "invalid"`).
 */
export function consoleOidcMode(env: EnvRecord): "off" | "on" | "invalid" {
  const flag = Object.prototype.hasOwnProperty.call(env, "CONSOLE_OIDC_ENABLED")
    ? env["CONSOLE_OIDC_ENABLED"]
    : undefined;
  if (flag === undefined || flag === "" || flag === "false") return "off";
  return flag === "true" ? "on" : "invalid";
}

/**
 * Refuses ambiguous admin authentication startup where both Console OIDC and static admin secret
 * environment variables are active simultaneously on the same surface.
 */
export function assertUnambiguousAdminAuthMode(
  env: EnvRecord,
  staticSecretEnvKeys: readonly string[] = CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS,
): { readonly mode: "oidc" | "static" | "none"; readonly activeStaticKeys: readonly string[] } {
  const oidcMode = consoleOidcMode(env);
  if (oidcMode === "invalid") {
    throw new Error('Invalid CONSOLE_OIDC_ENABLED value; expected "true" or "false".');
  }
  const activeStaticKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const key of staticSecretEnvKeys) {
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (!Object.prototype.hasOwnProperty.call(env, key)) continue;
    const val = env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      activeStaticKeys.push(key);
    }
  }
  if (oidcMode === "on" && activeStaticKeys.length > 0) {
    throw new Error(
      `Ambiguous admin auth configuration: CONSOLE_OIDC_ENABLED=true cannot coexist with static secret keys (${activeStaticKeys.join(", ")}).`,
    );
  }
  if (oidcMode === "on") {
    return { mode: "oidc", activeStaticKeys: Object.freeze([]) };
  }
  if (activeStaticKeys.length > 0) {
    return { mode: "static", activeStaticKeys: Object.freeze(activeStaticKeys) };
  }
  return { mode: "none", activeStaticKeys: Object.freeze([]) };
}

/**
 * Rejects requests presenting duplicate/multi-scheme `Authorization` headers or both an
 * `Authorization` header and conflicting credential/HMAC headers with
 * `401 dual_credentials_rejected`.
 */
export function rejectDualCredentials(
  headers: HeaderMap,
  conflictingHeaders: readonly string[] = CONFLICTING_ADMIN_CREDENTIAL_HEADERS,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 401; readonly error: "dual_credentials_rejected" } {
  const auth = inspectAuthorizationHeader(headers);
  if (auth.duplicate) {
    return { ok: false, status: 401, error: "dual_credentials_rejected" };
  }
  if (!auth.present) return { ok: true };
  if (conflictingHeaders.some((name) => headerIsPresent(headers, name))) {
    return { ok: false, status: 401, error: "dual_credentials_rejected" };
  }
  return { ok: true };
}

/**
 * Extracts a single strict `Bearer <token>` credential from HTTP headers, returning `null` on
 * missing, duplicated, non-Bearer, or malformed values.
 */
export function extractBearerToken(headers: HeaderMap): string | null {
  let raw: string | null = null;
  if (headers instanceof Headers) {
    raw = headers.get("authorization");
  } else {
    let seen = false;
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== "authorization" || value === undefined) continue;
      if (seen) return null;
      seen = true;
      if (typeof value === "string") {
        raw = value;
      } else if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") {
        raw = value[0];
      } else {
        return null;
      }
    }
  }
  if (!raw) return null;
  const match = STRICT_BEARER_RE.exec(raw);
  if (!match || !match[1]) return null;
  return match[1];
}

/**
 * Maps a Console org role (`owner | admin | member | viewer`) through an app's allowlist and
 * optional local role map. Fails closed (`null`) for any unallowed or unmapped role.
 */
export function mapConsoleRole(
  orgRole: unknown,
  allowedRoles: readonly ConsoleOrgRole[],
  roleMap?: Readonly<Partial<Record<ConsoleOrgRole, string>>>,
): string | null {
  if (typeof orgRole !== "string" || !ORG_ROLE_SET.has(orgRole)) return null;
  const role = orgRole as ConsoleOrgRole;
  if (!allowedRoles.includes(role)) return null;
  if (roleMap !== undefined) {
    const mapped = Object.prototype.hasOwnProperty.call(roleMap, role) ? roleMap[role] : undefined;
    if (typeof mapped !== "string" || !LOCAL_ROLE_RE.test(mapped)) return null;
    return mapped;
  }
  return role;
}

/**
 * Parses `CONSOLE_STORE_BINDINGS_JSON` / `CONSOLE_OIDC_STORE_BINDINGS_JSON` into a map of
 * `${orgId}\0${canonicalStoreId}` to canonical lowercase tenant UUID. Rejects unknown keys,
 * invalid UUIDs, and duplicate bindings (including case-colliding UUID store IDs).
 */
export function parseConsoleStoreBindingsJson(
  raw: string | undefined,
): ReadonlyMap<string, string> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 10_000) return null;
  const bindings = new Map<string, string>();
  for (const entry of parsed) {
    if (!isPlainRecord(entry)) return null;
    const keys = Object.keys(entry);
    if (keys.length !== 3) return null;
    const orgId = entry["orgId"];
    const storeId = entry["storeId"];
    const tenantId = entry["tenantId"];
    if (
      typeof orgId !== "string" ||
      typeof storeId !== "string" ||
      typeof tenantId !== "string" ||
      !IDENTIFIER_RE.test(orgId) ||
      !IDENTIFIER_RE.test(storeId)
    ) {
      return null;
    }
    const lowerTenant = normalizeUuidLower(tenantId);
    if (!lowerTenant) return null;
    const key = `${orgId}\0${canonicalStoreKeyPart(storeId)}`;
    if (bindings.has(key)) return null;
    bindings.set(key, lowerTenant);
  }
  return bindings;
}

/**
 * Parses `CONSOLE_ORG_GRANTS_JSON` — a strict plain JSON object mapping `org_id -> string[]` of
 * canonical lowercase workspace UUIDs. Prototype-pollution-safe; fails closed on non-plain objects,
 * reserved prototype keys, non-array values, empty arrays, non-string items, or invalid UUIDs.
 */
export function parseConsoleOrgGrantsJson(
  raw: string | undefined,
): ReadonlyMap<string, readonly string[]> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  const ownKeys = Object.getOwnPropertyNames(parsed);
  if (ownKeys.length === 0 || ownKeys.length > 10_000) return null;
  const grants = new Map<string, readonly string[]>();
  for (const orgId of ownKeys) {
    if (RESERVED_PROTO_KEYS.has(orgId) || !IDENTIFIER_RE.test(orgId)) {
      return null;
    }
    const rawTenants = parsed[orgId];
    if (!Array.isArray(rawTenants) || rawTenants.length === 0 || rawTenants.length > 10_000) {
      return null;
    }
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const item of rawTenants) {
      if (typeof item !== "string") return null;
      const lower = normalizeUuidLower(item);
      if (!lower) return null;
      if (!seen.has(lower)) {
        seen.add(lower);
        normalized.push(lower);
      }
    }
    grants.set(orgId, Object.freeze(normalized));
  }
  return grants;
}

function canonicalizeBindingsMap(raw: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const [key, tenantId] of raw) {
    const parts = key.split("\0");
    if (parts.length !== 2) {
      throw new Error("Invalid Console OIDC store binding key format.");
    }
    const [orgId, storeId] = parts as [string, string];
    if (!IDENTIFIER_RE.test(orgId) || !IDENTIFIER_RE.test(storeId)) {
      throw new Error("Invalid Console OIDC store binding identifier.");
    }
    const lowerTenant = normalizeUuidLower(tenantId);
    if (!lowerTenant) {
      throw new Error("Console OIDC store binding tenantId must be a valid UUID.");
    }
    const canonicalKey = `${orgId}\0${canonicalStoreKeyPart(storeId)}`;
    if (out.has(canonicalKey)) {
      throw new Error("Duplicate Console OIDC store binding after UUID canonicalization.");
    }
    out.set(canonicalKey, lowerTenant);
  }
  return out;
}

function canonicalizeOrgGrantsMap(
  raw: ReadonlyMap<string, readonly string[]>,
): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  for (const [orgId, tenantIds] of raw) {
    if (RESERVED_PROTO_KEYS.has(orgId) || !IDENTIFIER_RE.test(orgId)) {
      throw new Error("Invalid Console OIDC org grant orgId.");
    }
    if (!Array.isArray(tenantIds) || tenantIds.length === 0) {
      throw new Error("Console OIDC org grant tenant list must be a non-empty array of UUIDs.");
    }
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const tenantId of tenantIds) {
      const lower = normalizeUuidLower(tenantId);
      if (!lower) {
        throw new Error("Console OIDC org grant tenantId must be a valid UUID.");
      }
      if (!seen.has(lower)) {
        seen.add(lower);
        normalized.push(lower);
      }
    }
    out.set(orgId, Object.freeze(normalized));
  }
  return out;
}

/**
 * Builds a fail-closed `ConsoleOrgScopeAuthorizer` backed by a validated static `orgId -> tenantIds[]` map.
 */
export function createStaticOrgScopeAuthorizer(
  orgGrants: ReadonlyMap<string, readonly string[]>,
): ConsoleOrgScopeAuthorizer {
  const canonical = canonicalizeOrgGrantsMap(orgGrants);
  return (lookup) => {
    const allowedTenantIds = canonical.get(lookup.orgId);
    if (!allowedTenantIds || allowedTenantIds.length === 0) {
      return { allowed: false };
    }
    return { allowed: true, allowedTenantIds };
  };
}

function validateEndpointOriginOrPath(
  value: string | undefined,
  allowLoopbackHttp: boolean,
): URL | null {
  if (!value) return null;
  return parseStrictCanonicalHttpsUrl(value, { maxLength: 512, allowLoopbackHttp });
}

function resolveCompatEnvValue(
  env: EnvRecord,
  primaryKey: string,
  aliasKey: string,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } {
  const a = Object.prototype.hasOwnProperty.call(env, primaryKey) ? env[primaryKey] : undefined;
  const b = Object.prototype.hasOwnProperty.call(env, aliasKey) ? env[aliasKey] : undefined;
  const hasA = typeof a === "string" && a.length > 0;
  const hasB = typeof b === "string" && b.length > 0;
  if (hasA && hasB && a !== b) return { ok: false };
  return { ok: true, value: hasA ? a : hasB ? b : undefined };
}

/**
 * Validates Console OIDC environment configuration (`CONSOLE_OIDC_ISSUER`, `CONSOLE_OIDC_AUDIENCE`,
 * `CONSOLE_OIDC_CLIENT_ID`, optional `CONSOLE_OIDC_JWKS_URL`, `CONSOLE_STORE_BINDINGS_JSON` /
 * `CONSOLE_OIDC_STORE_BINDINGS_JSON`, and `CONSOLE_ORG_GRANTS_JSON`) with Connections' canonical
 * defaults (`storeScope: "optional"`, `actorKinds: ["person"]`, and
 * `roleMap: owner/admin -> operator, member/viewer -> read_only`).
 */
export function validateConsoleOidcConfig(
  env: EnvRecord,
  options: ValidateConsoleOidcConfigOptions = {},
): ConsoleOidcConfigResult {
  const bad = { ok: false, error: "console_oidc_unconfigured" } as const;
  const allowLoopbackHttp =
    options.allowLoopbackHttp ?? env["CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP"] === "true";

  const issuerValue = env["CONSOLE_OIDC_ISSUER"];
  const issuer = validateEndpointOriginOrPath(issuerValue, allowLoopbackHttp);
  if (!issuer || !issuerValue || issuer.origin !== issuerValue) return bad;

  const audienceValue = env["CONSOLE_OIDC_AUDIENCE"];
  const audience = validateEndpointOriginOrPath(audienceValue, allowLoopbackHttp);
  if (!audience || !audienceValue) return bad;
  const canonicalAudience =
    audience.pathname === "/" ? audience.origin : `${audience.origin}${audience.pathname}`;
  if (
    audienceValue !== canonicalAudience ||
    audience.pathname.includes("//") ||
    (audience.pathname !== "/" && audience.pathname.endsWith("/"))
  ) {
    return bad;
  }

  const clientId = env["CONSOLE_OIDC_CLIENT_ID"];
  if (typeof clientId !== "string" || !IDENTIFIER_RE.test(clientId)) return bad;

  let jwksUrl: string | undefined;
  const rawJwksUrl = env["CONSOLE_OIDC_JWKS_URL"];
  if (rawJwksUrl !== undefined && rawJwksUrl !== "") {
    const parsedJwks = validateEndpointOriginOrPath(rawJwksUrl, allowLoopbackHttp);
    if (!parsedJwks || parsedJwks.origin !== issuer.origin) return bad;
    jwksUrl = parsedJwks.href;
  }

  const storeScope: ConsoleStoreScope = options.storeScope ?? "optional";
  if (!STORE_SCOPE_SET.has(storeScope)) return bad;

  const rawBindingsRes = resolveCompatEnvValue(
    env,
    "CONSOLE_STORE_BINDINGS_JSON",
    "CONSOLE_OIDC_STORE_BINDINGS_JSON",
  );
  if (!rawBindingsRes.ok) return bad;

  let bindings: ReadonlyMap<string, string>;
  if (rawBindingsRes.value !== undefined) {
    const parsedBindings = parseConsoleStoreBindingsJson(rawBindingsRes.value);
    if (!parsedBindings) return bad;
    bindings = parsedBindings;
  } else {
    bindings = new Map<string, string>();
  }

  const rawOrgGrantsRes = resolveCompatEnvValue(
    env,
    "CONSOLE_ORG_GRANTS_JSON",
    "CONSOLE_OIDC_ORG_GRANTS_JSON",
  );
  if (!rawOrgGrantsRes.ok) return bad;

  let orgGrants: ReadonlyMap<string, readonly string[]> | undefined;
  if (rawOrgGrantsRes.value !== undefined) {
    const parsedOrgGrants = parseConsoleOrgGrantsJson(rawOrgGrantsRes.value);
    if (!parsedOrgGrants) return bad;
    orgGrants = parsedOrgGrants;
  }

  const requireStaticBindings =
    options.requireStaticBindings ?? (storeScope === "required" || storeScope === "optional");
  if (requireStaticBindings) {
    if (storeScope === "required" && bindings.size === 0) {
      return bad;
    }
    if (storeScope === "optional" && bindings.size === 0 && (!orgGrants || orgGrants.size === 0)) {
      return bad;
    }
  }

  const allowedActorKinds = options.allowedActorKinds ?? CONNECTIONS_CONSOLE_ACTOR_KINDS;
  if (
    allowedActorKinds.length === 0 ||
    allowedActorKinds.some((k) => typeof k !== "string" || !ACTOR_KIND_SET.has(k))
  ) {
    return bad;
  }

  const allowedRoles = options.allowedRoles ?? CONNECTIONS_CONSOLE_ALLOWED_ROLES;
  if (
    allowedRoles.length === 0 ||
    allowedRoles.some((r) => typeof r !== "string" || !ORG_ROLE_SET.has(r))
  ) {
    return bad;
  }

  const effectiveRoleMap =
    options.roleMap !== undefined
      ? options.roleMap
      : options.allowedRoles === undefined
        ? CONNECTIONS_CONSOLE_ROLE_MAP
        : undefined;

  let validatedRoleMap: Readonly<Partial<Record<ConsoleOrgRole, string>>> | undefined;
  if (effectiveRoleMap !== undefined) {
    const checked = validateRoleMap(effectiveRoleMap, allowedRoles);
    if (!checked) return bad;
    validatedRoleMap = checked;
  }

  const maxTokenTtlSeconds = options.maxTokenTtlSeconds ?? DEFAULT_MAX_TOKEN_TTL_SECONDS;
  if (
    !Number.isSafeInteger(maxTokenTtlSeconds) ||
    maxTokenTtlSeconds < MIN_TOKEN_TTL_SECONDS ||
    maxTokenTtlSeconds > DEFAULT_MAX_TOKEN_TTL_SECONDS
  ) {
    return bad;
  }

  const clockToleranceSeconds = options.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS;
  if (
    !Number.isSafeInteger(clockToleranceSeconds) ||
    clockToleranceSeconds < 0 ||
    clockToleranceSeconds > 120
  ) {
    return bad;
  }

  return {
    ok: true,
    config: Object.freeze({
      issuer: issuerValue,
      audience: audienceValue,
      clientId,
      ...(jwksUrl !== undefined ? { jwksUrl } : {}),
      allowLoopbackHttp,
      storeScope,
      allowedActorKinds: Object.freeze([...allowedActorKinds]),
      allowedRoles: Object.freeze([...allowedRoles]),
      ...(validatedRoleMap !== undefined ? { roleMap: validatedRoleMap } : {}),
      maxTokenTtlSeconds,
      clockToleranceSeconds,
      bindings,
      ...(orgGrants !== undefined ? { orgGrants } : {}),
    }),
  };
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
  if (signal.aborted) return Promise.reject(new JwksUnavailableError("Aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new JwksUnavailableError("Aborted"));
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
        controller.error(new JwksUnavailableError("JWKS response body exceeded limit"));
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

/**
 * DNS-pinned SSRF-safe `fetch` replacement for public `https:` JWKS endpoints.
 * Resolves DNS once, rejects if any resolved address is non-public-unicast or has a mismatched
 * IP family (failing closed), pins the TLS socket strictly to those validated addresses, enforces
 * TLS certificate verification and SNI, rejects redirects, aborts early on `>= 300` or oversized
 * `content-length`, and enforces a streaming 256 KiB cap on chunked bodies.
 */
export function pinnedJwksFetch(
  resolveHost: HostResolver = defaultResolveHost,
  transport: HttpsTransport = httpsRequest,
): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = parseStrictCanonicalHttpsUrl(rawUrl, { maxLength: 1024, allowLoopbackHttp: false });
    if (!url || url.protocol !== "https:") {
      throw new JwksUnavailableError("Invalid HTTPS JWKS URL");
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const literal = isIP(host);
    const addresses: readonly ResolvedAddress[] =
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
      throw new JwksUnavailableError("Blocked or empty JWKS address");
    }

    return new Promise<Response>((resolve, reject) => {
      const req = transport(
        {
          method: "GET",
          protocol: "https:",
          host,
          port: 443,
          path: url.pathname,
          agent: false,
          rejectUnauthorized: true,
          ...(literal === 0 ? { servername: host } : {}),
          lookup: createPinnedLookup(addresses),
          ...(signal ? { signal } : {}),
          headers: { accept: "application/json", "user-agent": "archway-connections-console-oidc" },
        },
        (res) => {
          const teardown = (): void => {
            res.on("error", () => {});
            res.destroy();
            req.destroy();
          };
          if (signal?.aborted) {
            teardown();
            reject(new JwksUnavailableError("Aborted"));
            return;
          }
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 599 || NULL_BODY_STATUSES.has(status)) {
            teardown();
            resolve(new Response(null, { status: status >= 200 && status <= 599 ? status : 502 }));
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
              Number(rawContentLength) > JWKS_MAX_BYTES
            ) {
              teardown();
              resolve(new Response(null, { status: 413, headers }));
              return;
            }
            headers.set("content-length", rawContentLength);
          }
          if (status >= 300) {
            teardown();
            resolve(new Response(null, { status, headers }));
            return;
          }
          if (signal && !res.destroyed) {
            const onAbort = (): void => {
              teardown();
            };
            const cleanup = (): void => {
              signal.removeEventListener("abort", onAbort);
            };
            signal.addEventListener("abort", onAbort, { once: true });
            res.once("close", cleanup);
            res.once("end", cleanup);
          }
          resolve(
            new Response(createByteCappedStream(res, req, JWKS_MAX_BYTES), {
              status,
              headers,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  };
}

function decodeBase64UrlStrict(segment: string): Buffer | null {
  if (!BASE64URL_RE.test(segment)) return null;
  const decoded = Buffer.from(segment, "base64url");
  return decoded.toString("base64url") === segment ? decoded : null;
}

function decodeBase64UrlUInt(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const decoded = decodeBase64UrlStrict(value);
  if (!decoded || decoded.byteLength === 0 || decoded[0] === 0) return null;
  return decoded;
}

function decodeJwtObjectSegment(segment: string): Record<string, unknown> | null {
  const bytes = decodeBase64UrlStrict(segment);
  if (!bytes) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function compileRsaSigJwk(jwk: Record<string, unknown>): KeyObject | null {
  if (jwk["kty"] !== "RSA") return null;
  if (jwk["alg"] !== undefined && jwk["alg"] !== "RS256") return null;
  if (jwk["use"] !== undefined && jwk["use"] !== "sig") return null;
  if (PRIVATE_JWK_FIELDS.some((field) => jwk[field] !== undefined)) return null;
  if (jwk["key_ops"] !== undefined) {
    const ops = jwk["key_ops"];
    if (!Array.isArray(ops) || ops.length !== 1 || ops[0] !== "verify") {
      return null;
    }
  }
  const nBuf = decodeBase64UrlUInt(jwk["n"]);
  const eBuf = decodeBase64UrlUInt(jwk["e"]);
  if (!nBuf || !eBuf) return null;
  if (nBuf.byteLength < MIN_RSA_MODULUS_BITS / 8 || nBuf.byteLength > MAX_RSA_MODULUS_BITS / 8) {
    return null;
  }
  if (eBuf.byteLength < 1 || eBuf.byteLength > 4) return null;
  let exponent = 0;
  for (const byte of eBuf) {
    exponent = exponent * 256 + byte;
  }
  if (exponent < MIN_RSA_PUBLIC_EXPONENT || exponent % 2 !== 1) return null;

  try {
    const sanitizedJwk: webcrypto.JsonWebKey = {
      kty: "RSA",
      n: jwk["n"] as string,
      e: jwk["e"] as string,
    };
    const key = createPublicKey({ key: sanitizedJwk, format: "jwk" });
    if (key.asymmetricKeyType !== "rsa") return null;
    const modBits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    if (modBits < MIN_RSA_MODULUS_BITS || modBits > MAX_RSA_MODULUS_BITS) return null;
    return key;
  } catch {
    return null;
  }
}

interface CompiledJwks {
  readonly knownKids: ReadonlySet<string>;
  readonly keys: ReadonlyMap<string, KeyObject>;
  readonly fetchedAt: number;
}

function compileJwksDocument(document: unknown, fetchedAt: number): CompiledJwks {
  if (!isPlainRecord(document) || !Array.isArray(document["keys"])) {
    throw new JwksUnavailableError("Invalid JWKS document");
  }
  const rawKeys = document["keys"];
  if (rawKeys.length === 0 || rawKeys.length > JWKS_MAX_KEYS) {
    throw new JwksUnavailableError("Invalid JWKS key count");
  }
  const knownKids = new Set<string>();
  const byKid = new Map<string, Record<string, unknown> | null>();
  for (const item of rawKeys) {
    if (!isPlainRecord(item)) {
      throw new JwksUnavailableError("Invalid JWK entry");
    }
    const kid = item["kid"];
    if (typeof kid !== "string" || !kid.trim() || kid.trim() !== kid || kid.length > 256) {
      continue;
    }
    knownKids.add(kid);
    // Duplicate `kid` fails closed by poisoning the slot to `null`.
    byKid.set(kid, byKid.has(kid) ? null : item);
  }
  const keys = new Map<string, KeyObject>();
  for (const [kid, jwk] of byKid) {
    if (!jwk) continue;
    const compiled = compileRsaSigJwk(jwk);
    if (compiled) keys.set(kid, compiled);
  }
  return { knownKids, keys, fetchedAt };
}

async function readCappedJsonBody(response: Response, limit: number): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    await response.body?.cancel().catch(() => {});
    throw new JwksUnavailableError("JWKS content-length exceeded");
  }
  if (!response.body) {
    throw new JwksUnavailableError("Empty JWKS response body");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new JwksUnavailableError("JWKS body size exceeded");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  return JSON.parse(decoded);
}

function clientBound(payload: Record<string, unknown>, clientId: string): boolean {
  const claims = [payload["azp"], payload["client_id"]].filter((value) => value !== undefined);
  return (
    claims.length > 0 && claims.every((value) => typeof value === "string" && value === clientId)
  );
}

function validateBoundedMs(
  name: string,
  value: number | undefined,
  defaultMs: number,
  minMs: number,
  maxMs: number,
): number {
  const resolved = value ?? defaultMs;
  if (!Number.isFinite(resolved) || resolved < minMs || resolved > maxMs) {
    throw new Error(`Invalid ${name} (must be finite ${minMs}..${maxMs}).`);
  }
  return resolved;
}

/**
 * Creates a zero-dependency Node 24 RS256-only Console OIDC JWT verifier with DNS-pinned SSRF
 * protection, single-flight JWKS refresh with cooldown, strict `iss`/`aud`/`azp`/`client_id`
 * and `actor_kind` checks, bounded token TTL across `iat`, `nbf`, and `exp - now`, lowercase UUID
 * canonicalization, and strict `store` / `org` tenant isolation (`storeScope: "optional"` default).
 */
export function createConsoleOidcVerifier(
  config: ConsoleOidcConfig,
  options: ConsoleOidcVerifierOptions = {},
): ConsoleOidcVerifier {
  const allowLoopbackHttp = config.allowLoopbackHttp === true;
  const parsedIssuer = validateEndpointOriginOrPath(config.issuer, allowLoopbackHttp);
  if (!parsedIssuer || parsedIssuer.origin !== config.issuer) {
    throw new Error("Invalid Console OIDC issuer URL.");
  }
  const parsedAudience = validateEndpointOriginOrPath(config.audience, allowLoopbackHttp);
  if (!parsedAudience) {
    throw new Error("Invalid Console OIDC audience URL.");
  }
  const canonicalAudience =
    parsedAudience.pathname === "/"
      ? parsedAudience.origin
      : `${parsedAudience.origin}${parsedAudience.pathname}`;
  if (
    config.audience !== canonicalAudience ||
    parsedAudience.pathname.includes("//") ||
    (parsedAudience.pathname !== "/" && parsedAudience.pathname.endsWith("/"))
  ) {
    throw new Error("Invalid canonical Console OIDC audience URL.");
  }
  if (!IDENTIFIER_RE.test(config.clientId)) {
    throw new Error("Invalid Console OIDC clientId.");
  }
  const jwksEndpoint = config.jwksUrl ?? `${config.issuer}/.well-known/jwks.json`;
  const parsedJwksUrl = validateEndpointOriginOrPath(jwksEndpoint, allowLoopbackHttp);
  if (!parsedJwksUrl || parsedJwksUrl.origin !== parsedIssuer.origin) {
    throw new Error("Console OIDC jwksUrl must share the exact issuer origin.");
  }

  const storeScope: ConsoleStoreScope = config.storeScope ?? "optional";
  if (!STORE_SCOPE_SET.has(storeScope)) {
    throw new Error("Invalid storeScope.");
  }
  const allowedActorKinds = config.allowedActorKinds ?? CONNECTIONS_CONSOLE_ACTOR_KINDS;
  if (allowedActorKinds.length === 0 || allowedActorKinds.some((k) => !ACTOR_KIND_SET.has(k))) {
    throw new Error("Invalid allowedActorKinds.");
  }
  const allowedRoles = config.allowedRoles ?? CONNECTIONS_CONSOLE_ALLOWED_ROLES;
  if (allowedRoles.length === 0 || allowedRoles.some((r) => !ORG_ROLE_SET.has(r))) {
    throw new Error("Invalid allowedRoles.");
  }
  const rawRoleMap =
    config.roleMap !== undefined
      ? config.roleMap
      : config.allowedRoles === undefined
        ? CONNECTIONS_CONSOLE_ROLE_MAP
        : undefined;
  let checkedRoleMap: Readonly<Partial<Record<ConsoleOrgRole, string>>> | undefined;
  if (rawRoleMap !== undefined) {
    const validated = validateRoleMap(rawRoleMap, allowedRoles);
    if (!validated) {
      throw new Error("Invalid Console OIDC roleMap (must cover every allowedRole cleanly).");
    }
    checkedRoleMap = validated;
  }
  const maxTokenTtlSeconds = config.maxTokenTtlSeconds ?? DEFAULT_MAX_TOKEN_TTL_SECONDS;
  if (
    !Number.isSafeInteger(maxTokenTtlSeconds) ||
    maxTokenTtlSeconds < MIN_TOKEN_TTL_SECONDS ||
    maxTokenTtlSeconds > DEFAULT_MAX_TOKEN_TTL_SECONDS
  ) {
    throw new Error(
      `Invalid maxTokenTtlSeconds (must be integer ${MIN_TOKEN_TTL_SECONDS}..${DEFAULT_MAX_TOKEN_TTL_SECONDS}).`,
    );
  }
  const clockToleranceSeconds = config.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS;
  if (
    !Number.isSafeInteger(clockToleranceSeconds) ||
    clockToleranceSeconds < 0 ||
    clockToleranceSeconds > 120
  ) {
    throw new Error("Invalid clockToleranceSeconds (must be integer 0..120).");
  }

  const canonicalBindings = canonicalizeBindingsMap(config.bindings);
  const effectiveAuthorizeOrgScope: ConsoleOrgScopeAuthorizer | undefined =
    options.authorizeOrgScope ??
    (config.orgGrants && config.orgGrants.size > 0
      ? createStaticOrgScopeAuthorizer(config.orgGrants)
      : undefined);

  const nowMs = options.nowMs ?? Date.now;
  const cacheTtlMs = validateBoundedMs(
    "cacheTtlMs",
    options.cacheTtlMs,
    JWKS_MAX_AGE_MS,
    0,
    3_600_000,
  );
  const refreshCooldownMs = validateBoundedMs(
    "refreshCooldownMs",
    options.refreshCooldownMs,
    JWKS_REFRESH_COOLDOWN_MS,
    0,
    300_000,
  );
  const fetchTimeoutMs = validateBoundedMs(
    "fetchTimeoutMs",
    options.fetchTimeoutMs,
    JWKS_TIMEOUT_MS,
    100,
    30_000,
  );

  const staticCompiledJwks = options.jwks ? compileJwksDocument(options.jwks, 0) : undefined;
  const doFetch: typeof fetch =
    options.fetchJwks ??
    (parsedJwksUrl.protocol === "https:"
      ? pinnedJwksFetch(options.resolveHost ?? defaultResolveHost)
      : fetch);

  let cached: CompiledJwks | undefined;
  let inflight: Promise<CompiledJwks> | undefined;
  let lastAttemptMs = Number.NEGATIVE_INFINITY;

  async function fetchRemoteJwks(): Promise<CompiledJwks> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new JwksUnavailableError("JWKS fetch timeout"));
      }, fetchTimeoutMs);
    });
    const run = async (): Promise<CompiledJwks> => {
      const response = await doFetch(jwksEndpoint, {
        method: "GET",
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new JwksUnavailableError(`JWKS HTTP ${response.status}`);
      }
      const doc = await readCappedJsonBody(response, JWKS_MAX_BYTES);
      return compileJwksDocument(doc, nowMs());
    };
    try {
      return await Promise.race([run(), deadline]);
    } catch (error) {
      if (error instanceof JwksUnavailableError) throw error;
      throw new JwksUnavailableError("JWKS unavailable");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      controller.abort();
    }
  }

  function refreshAllowed(): boolean {
    if (inflight !== undefined) return true;
    const current = nowMs();
    if (!Number.isFinite(current)) return false;
    return current < lastAttemptMs || current - lastAttemptMs >= refreshCooldownMs;
  }

  function refresh(): Promise<CompiledJwks> {
    if (inflight) return inflight;
    lastAttemptMs = nowMs();
    const pending = fetchRemoteJwks()
      .then((entry) => {
        cached = entry;
        return entry;
      })
      .finally(() => {
        if (inflight === pending) inflight = undefined;
      });
    inflight = pending;
    return pending;
  }

  async function resolveKey(kid: string): Promise<KeyObject | null> {
    if (staticCompiledJwks) {
      return staticCompiledJwks.keys.get(kid) ?? null;
    }
    const current = nowMs();
    let entry = cached;
    let refreshedNow = false;
    const cacheExpired =
      !entry ||
      !Number.isFinite(current) ||
      current < entry.fetchedAt ||
      current - entry.fetchedAt > cacheTtlMs;
    if (cacheExpired) {
      if (!refreshAllowed()) {
        throw new JwksUnavailableError("JWKS refresh cooling down");
      }
      entry = await refresh();
      refreshedNow = true;
    }
    let key = entry!.keys.get(kid) ?? null;
    if (!key && !refreshedNow && !entry!.knownKids.has(kid) && refreshAllowed()) {
      entry = await refresh();
      key = entry.keys.get(kid) ?? null;
    }
    return key;
  }

  return {
    storeScope,
    async verify(
      token: string,
      verifyOptions: VerifyConsoleOidcOptions = {},
    ): Promise<VerifyConsoleOidcResult> {
      if (typeof token !== "string" || Buffer.byteLength(token, "utf8") > MAX_OIDC_TOKEN_BYTES) {
        return { ok: false, status: 401, error: "unauthorized" };
      }
      const parts = token.split(".");
      if (parts.length !== 3) {
        return { ok: false, status: 401, error: "unauthorized" };
      }
      const [encodedHeader, encodedClaims, encodedSignature] = parts as [string, string, string];
      const header = decodeJwtObjectSegment(encodedHeader);
      const claims = decodeJwtObjectSegment(encodedClaims);
      const signature = decodeBase64UrlStrict(encodedSignature);
      if (
        !header ||
        !claims ||
        !signature ||
        signature.byteLength < MIN_RSA_SIGNATURE_BYTES ||
        !Object.keys(header).every((k) => ALLOWED_JWT_HEADER_KEYS.has(k)) ||
        header["alg"] !== "RS256" ||
        typeof header["kid"] !== "string" ||
        !header["kid"].trim() ||
        header["kid"].trim() !== header["kid"] ||
        header["kid"].length > 256
      ) {
        return { ok: false, status: 401, error: "unauthorized" };
      }
      const typ = header["typ"];
      if (
        typ !== undefined &&
        (typeof typ !== "string" || !ALLOWED_JWT_TYPES.has(typ.toLowerCase()))
      ) {
        return { ok: false, status: 401, error: "unauthorized" };
      }

      let key: KeyObject | null;
      try {
        key = await resolveKey(header["kid"]);
      } catch (error) {
        if (error instanceof JwksUnavailableError) {
          return { ok: false, status: 503, error: "console_oidc_unavailable" };
        }
        return { ok: false, status: 401, error: "unauthorized" };
      }
      if (!key) {
        return { ok: false, status: 401, error: "unauthorized" };
      }

      const signedInput = Buffer.from(`${encodedHeader}.${encodedClaims}`, "ascii");
      let validSig: boolean;
      try {
        validSig = verifySignature("RSA-SHA256", signedInput, key, signature);
      } catch {
        validSig = false;
      }
      if (!validSig) {
        return { ok: false, status: 401, error: "unauthorized" };
      }

      const nowSec = nowMs() / 1000;
      const iss = claims["iss"];
      const aud = claims["aud"];
      const exp = claims["exp"];
      const iat = claims["iat"];
      const nbf = claims["nbf"];
      const sub = claims["sub"];
      const jti = claims["jti"];

      if (
        !Number.isFinite(nowSec) ||
        iss !== config.issuer ||
        !(
          aud === config.audience ||
          (Array.isArray(aud) &&
            aud.length > 0 &&
            aud.every((item): item is string => typeof item === "string" && item.length > 0) &&
            aud.includes(config.audience))
        ) ||
        typeof exp !== "number" ||
        !Number.isSafeInteger(exp) ||
        exp <= nowSec - clockToleranceSeconds ||
        exp - nowSec > maxTokenTtlSeconds + clockToleranceSeconds ||
        typeof iat !== "number" ||
        !Number.isSafeInteger(iat) ||
        iat > nowSec + clockToleranceSeconds ||
        exp <= iat ||
        exp - iat > maxTokenTtlSeconds ||
        (nbf !== undefined &&
          (typeof nbf !== "number" ||
            !Number.isSafeInteger(nbf) ||
            nbf > nowSec + clockToleranceSeconds ||
            exp <= nbf ||
            exp - nbf > maxTokenTtlSeconds)) ||
        typeof sub !== "string" ||
        !SUBJECT_RE.test(sub) ||
        (jti !== undefined && (typeof jti !== "string" || !IDENTIFIER_RE.test(jti)))
      ) {
        return { ok: false, status: 401, error: "unauthorized" };
      }

      // Single-store JWT invariant: plural `store_ids` claim (array, string, or null) is forbidden.
      if (Object.prototype.hasOwnProperty.call(claims, "store_ids") && claims["store_ids"] !== undefined) {
        return { ok: false, status: 403, error: "forbidden" };
      }

      if (!clientBound(claims, config.clientId)) {
        return { ok: false, status: 403, error: "forbidden" };
      }

      const actorKind = claims["actor_kind"];
      if (
        typeof actorKind !== "string" ||
        !ACTOR_KIND_SET.has(actorKind) ||
        !allowedActorKinds.includes(actorKind as ConsoleActorKind)
      ) {
        return { ok: false, status: 403, error: "forbidden" };
      }

      const orgId = claims["org_id"];
      if (typeof orgId !== "string" || !IDENTIFIER_RE.test(orgId)) {
        return { ok: false, status: 403, error: "forbidden" };
      }

      const orgRole = claims["org_role"];
      const localRole = mapConsoleRole(orgRole, allowedRoles, checkedRoleMap);
      if (!localRole) {
        return { ok: false, status: 403, error: "forbidden" };
      }

      const rawStoreRole = claims["store_role"];
      let storeRole: string | null = null;
      if (rawStoreRole !== undefined) {
        if (typeof rawStoreRole !== "string" || !LOCAL_ROLE_RE.test(rawStoreRole)) {
          return { ok: false, status: 403, error: "forbidden" };
        }
        storeRole = rawStoreRole;
      }

      const rawCommerceOrgId = claims["commerce_org_id"];
      let commerceOrgId: string | null = null;
      if (rawCommerceOrgId !== undefined) {
        const lowerCommerceOrg = normalizeUuidLower(rawCommerceOrgId);
        if (!lowerCommerceOrg) {
          return { ok: false, status: 403, error: "forbidden" };
        }
        commerceOrgId = lowerCommerceOrg;
      }

      const rawStoreId = claims["store_id"];
      let storeId: string | null = null;
      if (rawStoreId !== undefined) {
        if (typeof rawStoreId !== "string" || !IDENTIFIER_RE.test(rawStoreId)) {
          return { ok: false, status: 403, error: "forbidden" };
        }
        storeId = canonicalStoreKeyPart(rawStoreId);
      }

      // `store_role` without a verified `store_id` is malformed.
      if (storeId === null && storeRole !== null) {
        return { ok: false, status: 403, error: "forbidden" };
      }

      let requestedTenantLower: string | null = null;
      if (verifyOptions.requestedTenantId !== undefined) {
        requestedTenantLower = normalizeUuidLower(verifyOptions.requestedTenantId);
        if (!requestedTenantLower) {
          return { ok: false, status: 403, error: "forbidden" };
        }
      }

      const actor = `console:${sub}`;

      if (storeScope === "none") {
        if (storeId !== null || storeRole !== null || requestedTenantLower !== null) {
          return { ok: false, status: 403, error: "forbidden" };
        }
        return {
          ok: true,
          principal: Object.freeze({
            authSource: "console_oidc" as const,
            actor,
            subject: sub,
            actorKind: actorKind as ConsoleActorKind,
            orgId,
            orgRole: orgRole as ConsoleOrgRole,
            localRole,
            scope: "org" as const,
            storeId: null,
            storeRole: null,
            commerceOrgId,
            tenantId: null,
            allowedTenantIds: Object.freeze([]),
            jti: typeof jti === "string" ? jti : null,
            issuedAt: iat,
            expiresAt: exp,
          }),
        };
      }

      if (storeId !== null) {
        let resolvedTenant: string | null;
        try {
          resolvedTenant = options.resolveBinding
            ? await options.resolveBinding({
                orgId,
                storeId,
                subject: sub,
                orgRole: orgRole as ConsoleOrgRole,
                actorKind: actorKind as ConsoleActorKind,
              })
            : (canonicalBindings.get(`${orgId}\0${storeId}`) ?? null);
        } catch {
          return { ok: false, status: 503, error: "console_oidc_unavailable" };
        }
        const canonicalTenantId = normalizeUuidLower(resolvedTenant);
        if (!canonicalTenantId) {
          return { ok: false, status: 403, error: "forbidden" };
        }
        if (requestedTenantLower !== null && requestedTenantLower !== canonicalTenantId) {
          return { ok: false, status: 403, error: "forbidden" };
        }
        return {
          ok: true,
          principal: Object.freeze({
            authSource: "console_oidc" as const,
            actor,
            subject: sub,
            actorKind: actorKind as ConsoleActorKind,
            orgId,
            orgRole: orgRole as ConsoleOrgRole,
            localRole,
            scope: "store" as const,
            storeId,
            storeRole,
            commerceOrgId,
            tenantId: canonicalTenantId,
            allowedTenantIds: Object.freeze([canonicalTenantId]),
            jti: typeof jti === "string" ? jti : null,
            issuedAt: iat,
            expiresAt: exp,
          }),
        };
      }

      // `store_id` is absent on a `required` or `optional` storeScope surface.
      if (storeScope === "required" || verifyOptions.allowOrgScope !== true) {
        return { ok: false, status: 403, error: "store_selection_required" };
      }
      if (!effectiveAuthorizeOrgScope) {
        return { ok: false, status: 403, error: "org_scope_unconfigured" };
      }
      let grant: ConsoleOrgScopeGrant;
      try {
        grant = await effectiveAuthorizeOrgScope({
          orgId,
          subject: sub,
          orgRole: orgRole as ConsoleOrgRole,
          actorKind: actorKind as ConsoleActorKind,
        });
      } catch {
        return { ok: false, status: 503, error: "console_oidc_unavailable" };
      }
      if (!grant || grant.allowed !== true) {
        return { ok: false, status: 403, error: "forbidden" };
      }
      if (grant.allowedTenantIds !== undefined && !Array.isArray(grant.allowedTenantIds)) {
        return { ok: false, status: 403, error: "forbidden" };
      }
      const normalizedTenants: string[] = [];
      const seenTenants = new Set<string>();
      for (const rawId of grant.allowedTenantIds ?? []) {
        const lower = normalizeUuidLower(rawId);
        if (!lower) {
          return { ok: false, status: 403, error: "forbidden" };
        }
        if (!seenTenants.has(lower)) {
          seenTenants.add(lower);
          normalizedTenants.push(lower);
        }
      }
      let finalTenants: readonly string[] = normalizedTenants;
      if (requestedTenantLower !== null) {
        if (!seenTenants.has(requestedTenantLower)) {
          return { ok: false, status: 403, error: "forbidden" };
        }
        finalTenants = [requestedTenantLower];
      }
      return {
        ok: true,
        principal: Object.freeze({
          authSource: "console_oidc" as const,
          actor,
          subject: sub,
          actorKind: actorKind as ConsoleActorKind,
          orgId,
          orgRole: orgRole as ConsoleOrgRole,
          localRole,
          scope: "org" as const,
          storeId: null,
          storeRole: null,
          commerceOrgId,
          tenantId: finalTenants.length === 1 ? (finalTenants[0] ?? null) : null,
          allowedTenantIds: Object.freeze([...finalTenants]),
          jti: typeof jti === "string" ? jti : null,
          issuedAt: iat,
          expiresAt: exp,
        }),
      };
    },
  };
}

/**
 * Adapts a `ConsoleOidcVerifier` (or `ConsoleOidcConfig`) into a Connections admin session resolver
 * supporting `storeScope: "optional"`:
 * - Enforces defense-in-depth `actorKind === "person"` and strict `"operator" | "read_only"` local roles.
 * - For store-scoped tokens (`scope === "store"`), requires a single canonical lowercase UUID `tenantId`.
 * - For org-scoped tokens (`store_id` absent), fails closed with `403 store_selection_required` unless
 *   `authorizeOrgScope` (or static `orgGrants`) explicitly authorizes the org with canonical lowercase
 *   UUID `allowedTenantIds` (never unrestricted `"all"`).
 */
export function createConnectionsConsoleOidcResolver(
  configOrVerifier: ConsoleOidcConfig | ConsoleOidcVerifier,
  options?: ConsoleOidcVerifierOptions,
): ConnectionsAdminSessionResolver {
  if (configOrVerifier.storeScope === "none") {
    throw new Error('Connections Console OIDC does not support storeScope "none".');
  }
  const verifier: ConsoleOidcVerifier =
    "verify" in configOrVerifier
      ? configOrVerifier
      : createConsoleOidcVerifier(configOrVerifier, options);
  if (verifier.storeScope === "none") {
    throw new Error('Connections Console OIDC does not support storeScope "none".');
  }

  return async (token: string): Promise<ConnectionsAdminSessionResult> => {
    const result = await verifier.verify(token, { allowOrgScope: true });
    if (!result.ok) {
      if (result.error === "org_scope_unconfigured") {
        return { kind: "denied", status: 403, error: "store_selection_required" };
      }
      return { kind: "denied", status: result.status, error: result.error };
    }
    const { principal } = result;
    if (principal.actorKind !== "person") {
      return { kind: "denied", status: 403, error: "forbidden" };
    }
    if (principal.localRole !== "operator" && principal.localRole !== "read_only") {
      return { kind: "denied", status: 403, error: "forbidden" };
    }
    if (principal.scope === "store") {
      const canonicalTenant = normalizeUuidLower(principal.tenantId);
      if (
        !canonicalTenant ||
        principal.allowedTenantIds.length !== 1 ||
        normalizeUuidLower(principal.allowedTenantIds[0]) !== canonicalTenant
      ) {
        return { kind: "denied", status: 403, error: "store_selection_required" };
      }
      return Object.freeze({
        authSource: "console_oidc" as const,
        actor: principal.actor,
        localRole: principal.localRole,
        scope: "store" as const,
        allowedTenantIds: Object.freeze([canonicalTenant]),
        tenantId: canonicalTenant,
        orgId: principal.orgId,
        orgRole: principal.orgRole,
        storeId: principal.storeId,
        storeRole: principal.storeRole,
        actorKind: principal.actorKind,
      });
    }
    const canonicalTenants: string[] = [];
    const seen = new Set<string>();
    for (const rawId of principal.allowedTenantIds) {
      const lower = normalizeUuidLower(rawId);
      if (!lower) {
        return { kind: "denied", status: 403, error: "forbidden" };
      }
      if (!seen.has(lower)) {
        seen.add(lower);
        canonicalTenants.push(lower);
      }
    }
    if (canonicalTenants.length === 0) {
      return { kind: "denied", status: 403, error: "store_selection_required" };
    }
    return Object.freeze({
      authSource: "console_oidc" as const,
      actor: principal.actor,
      localRole: principal.localRole,
      scope: "org" as const,
      allowedTenantIds: Object.freeze(canonicalTenants),
      tenantId: canonicalTenants.length === 1 ? (canonicalTenants[0] ?? null) : null,
      orgId: principal.orgId,
      orgRole: principal.orgRole,
      storeId: null,
      storeRole: null,
      actorKind: principal.actorKind,
    });
  };
}

export function isConnectionsAdminDenial(
  value: ConnectionsAdminPrincipal | ConnectionsAdminDenial,
): value is ConnectionsAdminDenial {
  return (
    !("actor" in value) &&
    "kind" in value &&
    value.kind === "denied" &&
    (value.status === 401 || value.status === 403 || value.status === 503) &&
    typeof value.error === "string"
  );
}

export function canAccessConnectionsWorkspace(
  principal: ConnectionsAdminPrincipal,
  workspaceId: string,
): boolean {
  const lower = normalizeUuidLower(workspaceId);
  if (!lower) return false;
  return (
    principal.allowedTenantIds === "all" ||
    principal.allowedTenantIds.some((id) => id.toLowerCase() === lower)
  );
}
