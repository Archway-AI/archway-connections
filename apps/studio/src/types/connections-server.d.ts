import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import type { LookupFunction } from "node:net";

export type EnvRecord = Readonly<Record<string, string | undefined>>;
export type HeaderMap = Headers | Readonly<Record<string, string | string[] | undefined>>;
export type ConsoleActorKind = "person" | "agent" | "service";
export type ConsoleOrgRole = "owner" | "admin" | "member" | "viewer";
export type ConsoleStoreScope = "required" | "optional" | "none";

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type HostResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface CanonicalUrlOptions {
  readonly maxLength?: number | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
}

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
  readonly bindings: ReadonlyMap<string, string>;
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

export type HttpsTransport = (
  options: RequestOptions,
  onResponse: (response: IncomingMessage) => void,
) => ClientRequest;

export interface ConsoleOidcVerifierOptions {
  readonly jwks?: ConsoleJwksDocument | undefined;
  readonly fetchJwks?: typeof fetch | undefined;
  readonly resolveHost?: HostResolver | undefined;
  readonly resolveBinding?: ConsoleStoreBindingResolver | undefined;
  readonly authorizeOrgScope?: ConsoleOrgScopeAuthorizer | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly cacheTtlMs?: number | undefined;
  readonly refreshCooldownMs?: number | undefined;
  readonly fetchTimeoutMs?: number | undefined;
}

export interface VerifyConsoleOidcOptions {
  readonly requestedTenantId?: string | undefined;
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

export declare function normalizeUuidLower(value: unknown): string | null;

export declare function isBlockedIpAddress(rawIp: string): boolean;

export declare function parseStrictCanonicalHttpsUrl(
  rawUrl: string,
  options?: CanonicalUrlOptions,
): URL | null;

export declare function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction;

export declare function rejectDualCredentials(
  headers: HeaderMap,
  conflictingHeaders?: readonly string[],
):
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 401; readonly error: "dual_credentials_rejected" };

export declare function extractBearerToken(headers: HeaderMap): string | null;

export declare function createStaticOrgScopeAuthorizer(
  orgGrants: ReadonlyMap<string, readonly string[]>,
): ConsoleOrgScopeAuthorizer;

export declare function validateConsoleOidcConfig(
  env: EnvRecord,
  options?: ValidateConsoleOidcConfigOptions,
): ConsoleOidcConfigResult;

export declare function createConsoleOidcVerifier(
  config: ConsoleOidcConfig,
  options?: ConsoleOidcVerifierOptions,
): ConsoleOidcVerifier;

export type Db = Record<string, unknown>;

export interface StartConnectionsServerOptions {
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly env?: EnvRecord | undefined;
  readonly deps?: {
    readonly db: Db;
    readonly adapters: Record<string, unknown>;
    readonly credentials: { readonly get: (ref: string) => Promise<Record<string, string> | null> };
    readonly fetch: typeof fetch;
    readonly secretKey: string;
    readonly consoleOidcVerifier?: ConsoleOidcVerifier | undefined;
  } | undefined;
}

export interface StartedConnectionsServer {
  readonly host: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

export declare function startConnectionsServer(
  options?: StartConnectionsServerOptions,
): Promise<StartedConnectionsServer>;
