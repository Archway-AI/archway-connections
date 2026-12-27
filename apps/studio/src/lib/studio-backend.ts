import { parseUniqueJson } from "@archwayai/connections-spec/unique-json";
import {
  createConsoleOidcVerifier,
  createStaticOrgScopeAuthorizer,
  extractBearerToken,
  normalizeUuidLower,
  rejectDualCredentials,
  validateConsoleOidcConfig,
  type ConsoleOidcVerifier,
  type EnvRecord,
  type OperatorPrincipal,
} from "@archwayai/connections-server";
import {
  BodyTooLargeError,
  readBoundedText,
  validateSameOriginPostRequest,
} from "./oidc-server.ts";
import type { StudioSessionContext } from "./types.ts";

export const STUDIO_NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  Vary: "Authorization",
  "X-Content-Type-Options": "nosniff",
} as const;

export const MAX_BACKEND_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_MUTATION_REQUEST_BYTES = 256 * 1024;

export type StudioHttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export function isOperatorWriteRole(localRole: string | null | undefined): boolean {
  return localRole === "operator";
}

const WORKSPACE_HEADER_NAMES = [
  "x-archway-workspace",
  "x-archway-workspace-id",
  "x-workspace-id",
] as const;

interface CachedVerifierEntry {
  readonly fingerprint: string;
  readonly verifier: ConsoleOidcVerifier;
}

let cachedVerifier: CachedVerifierEntry | null = null;

export function clearCachedStudioVerifier(): void {
  cachedVerifier = null;
}

export function buildStudioOidcEnv(env: EnvRecord = process.env): EnvRecord {
  const issuer = env["CONSOLE_OIDC_ISSUER"]?.trim() || env["OIDC_ISSUER_URL"]?.trim() || undefined;
  const audience =
    env["CONSOLE_OIDC_AUDIENCE"]?.trim() ||
    env["OIDC_AUDIENCE"]?.trim() ||
    env["APP_ORIGIN"]?.trim() ||
    undefined;
  const clientId =
    env["CONSOLE_OIDC_CLIENT_ID"]?.trim() || env["OIDC_CLIENT_ID"]?.trim() || undefined;
  const jwksUrl = env["CONSOLE_OIDC_JWKS_URL"]?.trim() || undefined;
  const storeBindings =
    env["CONSOLE_STORE_BINDINGS_JSON"]?.trim() ||
    env["CONSOLE_OIDC_STORE_BINDINGS_JSON"]?.trim() ||
    undefined;
  const orgGrants =
    env["CONSOLE_ORG_GRANTS_JSON"]?.trim() ||
    env["CONSOLE_OIDC_ORG_GRANTS_JSON"]?.trim() ||
    undefined;
  const allowLoopback =
    env["CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP"]?.trim() ||
    (env["NODE_ENV"] !== "production" ? "true" : undefined);

  return {
    ...(issuer ? { CONSOLE_OIDC_ISSUER: issuer } : {}),
    ...(audience ? { CONSOLE_OIDC_AUDIENCE: audience } : {}),
    ...(clientId ? { CONSOLE_OIDC_CLIENT_ID: clientId } : {}),
    ...(jwksUrl ? { CONSOLE_OIDC_JWKS_URL: jwksUrl } : {}),
    ...(storeBindings ? { CONSOLE_STORE_BINDINGS_JSON: storeBindings } : {}),
    ...(orgGrants ? { CONSOLE_ORG_GRANTS_JSON: orgGrants } : {}),
    ...(allowLoopback ? { CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: allowLoopback } : {}),
  };
}

export function getOrCreateStudioVerifier(env: EnvRecord = process.env): ConsoleOidcVerifier | null {
  const normalized = buildStudioOidcEnv(env);
  const fingerprint = JSON.stringify([
    normalized["CONSOLE_OIDC_ISSUER"] ?? "",
    normalized["CONSOLE_OIDC_AUDIENCE"] ?? "",
    normalized["CONSOLE_OIDC_CLIENT_ID"] ?? "",
    normalized["CONSOLE_OIDC_JWKS_URL"] ?? "",
    normalized["CONSOLE_STORE_BINDINGS_JSON"] ?? "",
    normalized["CONSOLE_ORG_GRANTS_JSON"] ?? "",
    normalized["CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP"] ?? "",
  ]);
  if (cachedVerifier && cachedVerifier.fingerprint === fingerprint) {
    return cachedVerifier.verifier;
  }

  const parsed = validateConsoleOidcConfig(normalized, {
    allowLoopbackHttp: normalized["CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP"] === "true",
    storeScope: "optional",
  });
  if (!parsed.ok) {
    return null;
  }

  const authorizeOrgScope =
    parsed.config.orgGrants && parsed.config.orgGrants.size > 0
      ? createStaticOrgScopeAuthorizer(parsed.config.orgGrants)
      : undefined;

  const verifier = createConsoleOidcVerifier(parsed.config, {
    ...(authorizeOrgScope ? { authorizeOrgScope } : {}),
  });
  cachedVerifier = { fingerprint, verifier };
  return verifier;
}

export type VerifiedStudioBearerResult =
  | { readonly ok: true; readonly principal: OperatorPrincipal; readonly token: string }
  | { readonly ok: false; readonly status: 401 | 403 | 503; readonly error: string };

/**
 * Rejects dual credentials, extracts a strict single Bearer token, and locally verifies the
 * Console OIDC JWT signature/claims via Studio's cached verifier.
 */
export async function verifyStudioBearerRequest(
  request: Request,
  options: {
    readonly env?: EnvRecord | undefined;
    readonly verifier?: ConsoleOidcVerifier | undefined;
  } = {},
): Promise<VerifiedStudioBearerResult> {
  const dual = rejectDualCredentials(request.headers);
  if (!dual.ok) {
    return { ok: false, status: dual.status, error: dual.error };
  }

  const token = extractBearerToken(request.headers);
  if (!token) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const verifier = options.verifier ?? getOrCreateStudioVerifier(options.env ?? process.env);
  if (!verifier) {
    return { ok: false, status: 503, error: "console_oidc_unconfigured" };
  }

  const verified = await verifier.verify(token, { allowOrgScope: true });
  if (!verified.ok) {
    const errCode =
      verified.error === "org_scope_unconfigured" ? "store_selection_required" : verified.error;
    return { ok: false, status: verified.status, error: errCode };
  }

  return { ok: true, principal: verified.principal, token };
}

export type WorkspaceResolutionResult =
  | { readonly ok: true; readonly workspaceId: string }
  | { readonly ok: false; readonly status: 403; readonly error: string };

/**
 * Resolves the authorized target workspace UUID for a verified Console OIDC principal.
 * Fails closed (`403`) on any cross-workspace request, malformed UUID, duplicate distinct
 * `?workspace=` params, or conflicting workspace/store headers.
 */
export function resolveAuthorizedWorkspaceId(
  principal: Pick<OperatorPrincipal, "scope" | "tenantId" | "allowedTenantIds"> & {
    readonly storeId?: string | null | undefined;
  },
  requested: {
    readonly queryWorkspace?: string | null | undefined;
    readonly queryWorkspaces?: readonly string[] | undefined;
    readonly headerWorkspace?: string | null | undefined;
    readonly headerWorkspaces?: readonly (string | null | undefined)[] | undefined;
    readonly storeIdHeader?: string | null | undefined;
  } = {},
): WorkspaceResolutionResult {
  if (requested.storeIdHeader !== undefined && requested.storeIdHeader !== null) {
    const trimmedStore = requested.storeIdHeader.trim();
    if (!trimmedStore) {
      return { ok: false, status: 403, error: "forbidden" };
    }
    const normalizedHeaderStore = normalizeUuidLower(trimmedStore) ?? trimmedStore;
    const principalStore = principal.storeId
      ? (normalizeUuidLower(principal.storeId) ?? principal.storeId)
      : null;
    if (!principalStore || normalizedHeaderStore !== principalStore) {
      return { ok: false, status: 403, error: "forbidden" };
    }
  }

  let requestedUuid: string | null = null;
  const recordWorkspaceHint = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    const lower = normalizeUuidLower(trimmed);
    if (!lower) return false;
    if (requestedUuid !== null && requestedUuid !== lower) return false;
    requestedUuid = lower;
    return true;
  };

  if (requested.queryWorkspaces !== undefined) {
    for (const val of requested.queryWorkspaces) {
      if (!recordWorkspaceHint(val)) {
        return { ok: false, status: 403, error: "forbidden" };
      }
    }
  } else if (requested.queryWorkspace !== undefined && requested.queryWorkspace !== null) {
    if (!recordWorkspaceHint(requested.queryWorkspace)) {
      return { ok: false, status: 403, error: "forbidden" };
    }
  }

  if (requested.headerWorkspaces !== undefined) {
    for (const val of requested.headerWorkspaces) {
      if (val === undefined || val === null) continue;
      if (!recordWorkspaceHint(val)) {
        return { ok: false, status: 403, error: "forbidden" };
      }
    }
  }
  if (requested.headerWorkspace !== undefined && requested.headerWorkspace !== null) {
    if (!recordWorkspaceHint(requested.headerWorkspace)) {
      return { ok: false, status: 403, error: "forbidden" };
    }
  }

  if (principal.scope === "store") {
    const bound = normalizeUuidLower(principal.tenantId);
    if (!bound) {
      return { ok: false, status: 403, error: "store_selection_required" };
    }
    if (requestedUuid !== null && requestedUuid !== bound) {
      return { ok: false, status: 403, error: "forbidden" };
    }
    return { ok: true, workspaceId: bound };
  }

  // Org-scoped principal: strictly bounded to `allowedTenantIds`.
  const allowed = principal.allowedTenantIds
    .map((id) => normalizeUuidLower(id))
    .filter((id): id is string => id !== null);
  if (allowed.length === 0) {
    return { ok: false, status: 403, error: "store_selection_required" };
  }

  if (requestedUuid !== null) {
    if (!allowed.includes(requestedUuid)) {
      return { ok: false, status: 403, error: "forbidden" };
    }
    return { ok: true, workspaceId: requestedUuid };
  }

  const firstAllowed = allowed[0];
  if (!firstAllowed) {
    return { ok: false, status: 403, error: "store_selection_required" };
  }
  return { ok: true, workspaceId: firstAllowed };
}

export interface AuthorizedStudioContext {
  readonly ok: true;
  readonly principal: OperatorPrincipal;
  readonly token: string;
  readonly workspaceId: string;
  readonly sessionContext: StudioSessionContext;
}

export interface DeniedStudioContext {
  readonly ok: false;
  readonly status: 401 | 403 | 503;
  readonly error: string;
}

export type StudioAuthResult = AuthorizedStudioContext | DeniedStudioContext;

export async function authorizeStudioRequest(
  request: Request,
  options: {
    readonly env?: EnvRecord | undefined;
    readonly verifier?: ConsoleOidcVerifier | undefined;
  } = {},
): Promise<StudioAuthResult> {
  const verified = await verifyStudioBearerRequest(request, options);
  if (!verified.ok) {
    return verified;
  }

  let queryWorkspaces: readonly string[];
  try {
    queryWorkspaces = new URL(request.url).searchParams.getAll("workspace");
  } catch {
    return { ok: false, status: 403, error: "forbidden" };
  }
  const headerWorkspaces = WORKSPACE_HEADER_NAMES.map((name) => request.headers.get(name));
  const storeIdHeader = request.headers.get("x-store-id");

  const resolvedWs = resolveAuthorizedWorkspaceId(verified.principal, {
    queryWorkspaces,
    headerWorkspaces,
    storeIdHeader,
  });
  if (!resolvedWs.ok) {
    return resolvedWs;
  }

  const sessionContext: StudioSessionContext = {
    actor: verified.principal.actor,
    org_id: verified.principal.orgId,
    store_id: verified.principal.storeId,
    local_role: verified.principal.localRole,
    workspace_id: resolvedWs.workspaceId,
    allowed_workspace_ids: verified.principal.allowedTenantIds,
  };

  return {
    ok: true,
    principal: verified.principal,
    token: verified.token,
    workspaceId: resolvedWs.workspaceId,
    sessionContext,
  };
}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export function studioJsonResponse(body: unknown, status = 200): Response {
  if (NULL_BODY_STATUSES.has(status)) {
    return new Response(null, {
      status,
      headers: STUDIO_NO_STORE_HEADERS,
    });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...STUDIO_NO_STORE_HEADERS,
    },
  });
}

export function studioErrorResponse(error: string, status: number, detail?: string): Response {
  return studioJsonResponse(detail ? { error, detail } : { error }, status);
}

function resolveBackendTarget(
  env: EnvRecord,
  auth: AuthorizedStudioContext,
):
  | { readonly ok: true; readonly baseUrl: string; readonly authorization: string }
  | { readonly ok: false; readonly status: 503; readonly error: string } {
  const rawBase = env["CONNECTIONS_API_URL"]?.trim() ?? "";
  if (!rawBase) {
    return { ok: false, status: 503, error: "connections_api_unconfigured" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    return { ok: false, status: 503, error: "connections_api_unconfigured" };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, status: 503, error: "connections_api_unconfigured" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, status: 503, error: "connections_api_unconfigured" };
  }
  if (parsed.protocol === "http:" && env["NODE_ENV"] === "production") {
    const isLoopback =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]";
    const allowInternalHttp = env["CONNECTIONS_API_ALLOW_INSECURE_HTTP"]?.trim() === "true";
    if (!isLoopback && !allowInternalHttp) {
      return { ok: false, status: 503, error: "connections_api_unconfigured" };
    }
  }
  const baseUrl = rawBase.replace(/\/+$/, "");

  const authMode = env["CONNECTIONS_BACKEND_AUTH_MODE"]?.trim().toLowerCase();
  if (authMode === "oidc") {
    return { ok: true, baseUrl, authorization: `Bearer ${auth.token}` };
  }
  const adminKey = env["CONNECTIONS_ADMIN_KEY"]?.trim();
  if (adminKey) {
    return { ok: true, baseUrl, authorization: `Bearer ${adminKey}` };
  }
  return { ok: false, status: 503, error: "connections_backend_auth_unconfigured" };
}

export type BackendJsonResult<T = unknown> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly body?: unknown };

export interface BackendRequestOptions {
  readonly method?: StudioHttpMethod | undefined;
  readonly workspaceScoped?: boolean | undefined;
  readonly query?: Readonly<Record<string, string | null | undefined>> | undefined;
  readonly body?: unknown;
  readonly env?: EnvRecord | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
}

function extractUpstreamErrorCode(body: unknown): string {
  if (!body || typeof body !== "object") return "backend_request_failed";
  const rec = body as Record<string, unknown>;
  if (typeof rec["error"] === "string" && rec["error"].trim().length > 0) {
    return rec["error"];
  }
  if (rec["error"] && typeof rec["error"] === "object") {
    const nested = rec["error"] as Record<string, unknown>;
    if (typeof nested["code"] === "string" && nested["code"].trim().length > 0) {
      return nested["code"];
    }
  }
  return "backend_request_failed";
}

export async function fetchConnectionsBackendRequest<T = unknown>(
  auth: AuthorizedStudioContext,
  relativePath: string,
  options: BackendRequestOptions = {},
): Promise<BackendJsonResult<T>> {
  const target = resolveBackendTarget(options.env ?? process.env, auth);
  if (!target.ok) {
    return target;
  }

  const method: StudioHttpMethod = options.method ?? "GET";
  const workspaceScoped = options.workspaceScoped !== false;
  const normalizedRel = relativePath.startsWith("/") ? relativePath : `/${relativePath}`;
  const pathPrefix = workspaceScoped
    ? `/admin/v1/workspaces/${encodeURIComponent(auth.workspaceId)}`
    : "/admin/v1";
  const url = new URL(`${target.baseUrl}${pathPrefix}${normalizedRel}`);
  if (options.query) {
    for (const [key, val] of Object.entries(options.query)) {
      if (typeof val === "string" && val.trim().length > 0) {
        url.searchParams.set(key, val.trim());
      }
    }
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: target.authorization,
  };
  if (workspaceScoped) {
    headers["X-Workspace-Id"] = auth.workspaceId;
  }
  let serializedBody: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(options.body);
  }

  const maxBytes = options.maxResponseBytes ?? MAX_BACKEND_RESPONSE_BYTES;
  const fetcher = options.fetchImpl ?? fetch;
  let upstream: Response;
  try {
    upstream = await fetcher(url.toString(), {
      method,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 12_000),
      headers,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
    });
  } catch {
    return { ok: false, status: 502, error: "connections_backend_unreachable" };
  }

  const contentLength = upstream.headers.get("content-length");
  if (
    contentLength !== null &&
    (!/^\d+$/.test(contentLength.trim()) || Number(contentLength.trim()) > maxBytes)
  ) {
    void upstream.body?.cancel().catch(() => {});
    return { ok: false, status: 502, error: "connections_backend_response_too_large" };
  }

  let text = "";
  try {
    text = await readBoundedText(upstream.body, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return { ok: false, status: 502, error: "connections_backend_response_too_large" };
    }
    if (upstream.ok) {
      return { ok: false, status: 502, error: "connections_backend_invalid_response" };
    }
  }

  let body: unknown = null;
  if (text.trim().length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 200) };
    }
  }

  if (!upstream.ok) {
    return {
      ok: false,
      status: upstream.status,
      error: extractUpstreamErrorCode(body),
      body,
    };
  }

  return { ok: true, status: upstream.status, data: body as T };
}

export async function fetchConnectionsBackendJson<T = unknown>(
  auth: AuthorizedStudioContext,
  relativePath: string,
  options: {
    readonly query?: Readonly<Record<string, string | null | undefined>> | undefined;
    readonly env?: EnvRecord | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly timeoutMs?: number | undefined;
    readonly maxResponseBytes?: number | undefined;
  } = {},
): Promise<BackendJsonResult<T>> {
  return fetchConnectionsBackendRequest<T>(auth, relativePath, {
    ...options,
    method: "GET",
    workspaceScoped: true,
  });
}

function formatUpstreamErrorResponse(
  res: Extract<BackendJsonResult<unknown>, { readonly ok: false }>,
): Response {
  const payload: Record<string, unknown> = { error: res.error };
  if (res.body && typeof res.body === "object" && !Array.isArray(res.body)) {
    const rec = res.body as Record<string, unknown>;
    if (typeof rec["detail"] === "string" && rec["detail"].trim().length > 0) {
      payload["detail"] = rec["detail"].slice(0, 400);
    } else if (
      rec["error"] &&
      typeof rec["error"] === "object" &&
      typeof (rec["error"] as Record<string, unknown>)["message"] === "string"
    ) {
      payload["detail"] = String((rec["error"] as Record<string, unknown>)["message"]).slice(
        0,
        400,
      );
    }
    if (Array.isArray(rec["issues"])) {
      payload["issues"] = rec["issues"].slice(0, 50);
    }
    if (Array.isArray(rec["warnings"])) {
      payload["warnings"] = rec["warnings"].slice(0, 50);
    }
    if (rec["validation"] && typeof rec["validation"] === "object" && !Array.isArray(rec["validation"])) {
      payload["validation"] = rec["validation"];
    }
    if (rec["decision"] && typeof rec["decision"] === "object" && !Array.isArray(rec["decision"])) {
      payload["decision"] = rec["decision"];
    }
    if (typeof rec["current_updated_at"] === "string" && rec["current_updated_at"].trim().length > 0) {
      payload["current_updated_at"] = rec["current_updated_at"].slice(0, 64);
    }
  }
  return studioJsonResponse(payload, res.status);
}

export async function proxyAuthorizedConnectionsGet(
  auth: AuthorizedStudioContext,
  request: Request,
  relativePath: string,
  allowedQueryKeys: readonly string[] = [],
  options: {
    readonly workspaceScoped?: boolean | undefined;
    readonly env?: EnvRecord | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
  } = {},
): Promise<Response> {
  const incomingUrl = new URL(request.url);
  const query: Record<string, string | null> = {};
  for (const key of allowedQueryKeys) {
    const val = incomingUrl.searchParams.get(key);
    if (val !== null && val.trim().length > 0) {
      query[key] = val.trim();
    }
  }
  const res = await fetchConnectionsBackendRequest(auth, relativePath, {
    method: "GET",
    workspaceScoped: options.workspaceScoped ?? true,
    query,
    env: options.env,
    fetchImpl: options.fetchImpl,
  });
  if (!res.ok) {
    return formatUpstreamErrorResponse(res);
  }
  return studioJsonResponse(res.data, 200);
}

export async function proxyConnectionsGet(
  request: Request,
  relativePath: string,
  allowedQueryKeys: readonly string[] = [],
): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }
  return proxyAuthorizedConnectionsGet(auth, request, relativePath, allowedQueryKeys);
}

const MAX_SSE_ERROR_BODY_BYTES = 64 * 1024;
const SAFE_LAST_EVENT_ID_RE = /^[A-Za-z0-9.:|+_T-]{1,128}$/;

export async function proxyConnectionsSse(
  request: Request,
  relativePath: string,
  allowedQueryKeys: readonly string[] = [],
  options: {
    readonly env?: EnvRecord | undefined;
    readonly verifier?: ConsoleOidcVerifier | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
  } = {},
): Promise<Response> {
  const env = options.env ?? process.env;
  const auth = await authorizeStudioRequest(request, {
    env,
    verifier: options.verifier,
  });
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }

  const target = resolveBackendTarget(env, auth);
  if (!target.ok) {
    return studioErrorResponse(target.error, target.status);
  }

  const incomingUrl = new URL(request.url);
  const normalizedRel = relativePath.startsWith("/") ? relativePath : `/${relativePath}`;
  const upstreamUrl = new URL(
    `${target.baseUrl}/admin/v1/workspaces/${encodeURIComponent(auth.workspaceId)}${normalizedRel}`,
  );
  for (const key of allowedQueryKeys) {
    const val = incomingUrl.searchParams.get(key);
    if (val !== null && val.trim().length > 0) {
      upstreamUrl.searchParams.set(key, val.trim());
    }
  }

  const headers: Record<string, string> = {
    Accept: "text/event-stream",
    Authorization: target.authorization,
    "X-Workspace-Id": auth.workspaceId,
  };
  const lastEventId = request.headers.get("last-event-id")?.trim();
  if (lastEventId && SAFE_LAST_EVENT_ID_RE.test(lastEventId)) {
    headers["Last-Event-ID"] = lastEventId;
  }

  const fetcher = options.fetchImpl ?? fetch;
  let upstream: Response;
  try {
    upstream = await fetcher(upstreamUrl.toString(), {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: request.signal,
      headers,
    });
  } catch {
    return studioErrorResponse("connections_backend_unreachable", 502);
  }

  if (!upstream.ok) {
    let body: unknown = null;
    try {
      const text = await readBoundedText(upstream.body, MAX_SSE_ERROR_BODY_BYTES);
      if (text.trim().length > 0) {
        body = JSON.parse(text);
      }
    } catch {
      body = null;
    }
    return formatUpstreamErrorResponse({
      ok: false,
      status: upstream.status,
      error: extractUpstreamErrorCode(body),
      body,
    });
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      ...STUDIO_NO_STORE_HEADERS,
      "X-Accel-Buffering": "no",
    },
  });
}

export async function proxyConnectionsGlobalGet(
  request: Request,
  relativePath: string,
  allowedQueryKeys: readonly string[] = [],
  options: {
    readonly env?: EnvRecord | undefined;
    readonly verifier?: ConsoleOidcVerifier | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
  } = {},
): Promise<Response> {
  const auth = await authorizeStudioRequest(request, {
    env: options.env,
    verifier: options.verifier,
  });
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }
  return proxyAuthorizedConnectionsGet(auth, request, relativePath, allowedQueryKeys, {
    workspaceScoped: false,
    env: options.env,
    fetchImpl: options.fetchImpl,
  });
}

export type StudioMutationAuthResult =
  | AuthorizedStudioContext
  | { readonly ok: false; readonly status: 401 | 403 | 503; readonly error: string; readonly detail?: string | undefined };

export async function authorizeStudioMutationRequest(
  request: Request,
  options: {
    readonly env?: EnvRecord | undefined;
    readonly verifier?: ConsoleOidcVerifier | undefined;
    readonly requireWriteRole?: boolean | undefined;
  } = {},
): Promise<StudioMutationAuthResult> {
  const env = options.env ?? process.env;
  const originCheck = validateSameOriginPostRequest(request, env);
  if (!originCheck.ok) {
    return { ok: false, status: 403, error: "forbidden", detail: originCheck.reason };
  }

  const auth = await authorizeStudioRequest(request, {
    env,
    verifier: options.verifier,
  });
  if (!auth.ok) {
    return auth;
  }

  if (options.requireWriteRole !== false && !isOperatorWriteRole(auth.principal.localRole)) {
    return {
      ok: false,
      status: 403,
      error: "forbidden",
      detail: "Operator write role is required for this action.",
    };
  }

  return auth;
}

export async function readStudioMutationJsonBody(
  request: Request,
  options: {
    readonly rejectDuplicateKeys?: boolean | undefined;
    readonly maxBytes?: number | undefined;
    readonly allowEmpty?: boolean | undefined;
  } = {},
): Promise<
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string }
> {
  const maxBytes = options.maxBytes ?? MAX_MUTATION_REQUEST_BYTES;
  const contentLength = request.headers.get("content-length");
  if (
    contentLength !== null &&
    (!/^\d+$/.test(contentLength.trim()) || Number(contentLength.trim()) > maxBytes)
  ) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }

  let rawText: string;
  try {
    rawText = await readBoundedText(request.body, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return { ok: false, status: 413, error: "payload_too_large" };
    }
    return { ok: false, status: 400, error: "invalid_json" };
  }

  if (rawText.trim().length === 0) {
    if (options.allowEmpty) {
      return { ok: true, body: {} };
    }
    return { ok: false, status: 400, error: "invalid_json" };
  }

  let parsed: unknown;
  try {
    parsed = options.rejectDuplicateKeys ? parseUniqueJson(rawText) : JSON.parse(rawText);
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "invalid_body" };
  }

  return { ok: true, body: parsed as Record<string, unknown> };
}

export async function proxyAuthorizedConnectionsMutation(
  auth: AuthorizedStudioContext,
  request: Request,
  method: Exclude<StudioHttpMethod, "GET">,
  relativePath: string,
  options: {
    readonly allowEmptyBody?: boolean | undefined;
    readonly rejectDuplicateKeys?: boolean | undefined;
    readonly maxRequestBytes?: number | undefined;
    readonly env?: EnvRecord | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<Response> {
  const parsed = await readStudioMutationJsonBody(request, {
    maxBytes: options.maxRequestBytes,
    allowEmpty: options.allowEmptyBody,
    rejectDuplicateKeys: options.rejectDuplicateKeys,
  });
  if (!parsed.ok) {
    return studioErrorResponse(parsed.error, parsed.status);
  }

  const res = await fetchConnectionsBackendRequest(auth, relativePath, {
    method,
    workspaceScoped: true,
    body: parsed.body,
    env: options.env,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
  if (!res.ok) {
    return formatUpstreamErrorResponse(res);
  }
  return studioJsonResponse(res.data, res.status);
}

export async function proxyConnectionsMutation(
  request: Request,
  method: Exclude<StudioHttpMethod, "GET">,
  relativePath: string,
  options: {
    readonly requireWriteRole?: boolean | undefined;
    readonly allowEmptyBody?: boolean | undefined;
    readonly maxRequestBytes?: number | undefined;
    readonly env?: EnvRecord | undefined;
    readonly verifier?: ConsoleOidcVerifier | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<Response> {
  const auth = await authorizeStudioMutationRequest(request, {
    env: options.env,
    verifier: options.verifier,
    requireWriteRole: options.requireWriteRole,
  });
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status, auth.detail);
  }
  return proxyAuthorizedConnectionsMutation(auth, request, method, relativePath, {
    allowEmptyBody: options.allowEmptyBody,
    maxRequestBytes: options.maxRequestBytes,
    env: options.env,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
}
