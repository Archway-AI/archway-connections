import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  normalizeUuidLower,
  type ConsoleOidcVerifier,
  type EnvRecord,
  type OperatorPrincipal,
} from "@archwayai/connections-server";
import {
  buildMetricsCatalog,
  MAX_AUDIT_REASON_CHARS,
  STUDIO_AUDIT_REASON_HEADER,
  STUDIO_CSRF_HEADER,
  STUDIO_IDEMPOTENCY_HEADER,
  type CohortSyncsResponse,
  type KlaviyoMembership,
  type LiftSummary,
  type MetricSampleEvent,
  type ObjectTypesResponse,
  type StudioCsrfResponse,
} from "./cdp-types.ts";
import { BodyTooLargeError, readBoundedText, validateSameOriginPostRequest } from "./oidc-server.ts";
import {
  authorizeStudioRequest,
  fetchConnectionsBackendJson,
  MAX_BACKEND_RESPONSE_BYTES,
  STUDIO_NO_STORE_HEADERS,
  studioErrorResponse,
  studioJsonResponse,
  type AuthorizedStudioContext,
} from "./studio-backend.ts";

// ---- Route registry -------------------------------------------------------------------------------------------------

type HttpMethod = "POST" | "PATCH" | "DELETE";
type BodyKind = "none" | "json" | "csv" | "json_or_csv";
type ParamName = "audienceId" | "syncId" | "profileId" | "slug";

const OBJECT_SLUG_RE = /^[a-z][a-z0-9_]{0,62}$/;

const PARAM_VALIDATORS: Record<ParamName, (raw: string) => string | null> = {
  audienceId: normalizeUuidLower,
  syncId: normalizeUuidLower,
  profileId: normalizeUuidLower,
  slug: (raw) => (OBJECT_SLUG_RE.test(raw) ? raw : null),
};

const KIB = 1024;
const MIB = 1024 * KIB;

export interface CdpWriteSpec {
  readonly method: HttpMethod;
  readonly params: readonly ParamName[];
  readonly backendPath: (params: Readonly<Record<string, string>>) => string;
  readonly body: BodyKind;
  readonly maxBodyBytes: number;
  readonly requireOidc: boolean;
  readonly requireReason: boolean;
  readonly forwardReason: boolean;
  readonly query: readonly string[];
}

function spec(
  method: HttpMethod,
  backendPath: CdpWriteSpec["backendPath"],
  overrides: Partial<Omit<CdpWriteSpec, "method" | "backendPath">> = {},
): CdpWriteSpec {
  return {
    method,
    backendPath,
    params: [],
    body: "json",
    maxBodyBytes: 256 * KIB,
    requireOidc: false,
    requireReason: false,
    forwardReason: false,
    query: [],
    ...overrides,
  };
}

export const CDP_WRITE_ROUTES = {
  audienceUpdate: spec("PATCH", (p) => `/cdp/audiences/${p["audienceId"]}`, { params: ["audienceId"] }),
  syncCreate: spec("POST", () => "/cdp/audience-syncs"),
  syncUpdate: spec("PATCH", (p) => `/cdp/audience-syncs/${p["syncId"]}`, { params: ["syncId"] }),
  syncDelete: spec("DELETE", (p) => `/cdp/audience-syncs/${p["syncId"]}`, {
    params: ["syncId"],
    body: "none",
    requireReason: true,
  }),
  syncRun: spec("POST", (p) => `/cdp/audience-syncs/${p["syncId"]}/run`, {
    params: ["syncId"],
    body: "none",
  }),
  syncRunRemovals: spec("POST", (p) => `/cdp/audience-syncs/${p["syncId"]}/run-removals`, {
    params: ["syncId"],
    body: "none",
  }),
  warehouseRun: spec("POST", (p) => `/retl/syncs/${p["syncId"]}/run`, {
    params: ["syncId"],
    body: "none",
  }),
  objectTypeUpsert: spec("POST", () => "/cdp/objects/types"),
  objectRecordsUpsert: spec("POST", (p) => `/cdp/objects/${p["slug"]}/records`, {
    params: ["slug"],
    maxBodyBytes: 1 * MIB,
  }),
  profilePatch: spec("PATCH", (p) => `/cdp/profiles/${p["profileId"]}`, {
    params: ["profileId"],
    requireReason: true,
  }),
  profileMerge: spec("POST", () => "/cdp/profiles/merge", { requireReason: true }),
  profileSplit: spec("POST", (p) => `/cdp/profiles/${p["profileId"]}/split`, {
    params: ["profileId"],
    requireReason: true,
    forwardReason: true,
  }),
  klaviyoSubscriptionTest: spec("POST", (p) => `/cdp/profiles/${p["profileId"]}/klaviyo-subscriptions`, {
    params: ["profileId"],
    maxBodyBytes: KIB,
    requireOidc: true,
  }),
  profileImport: spec("POST", () => "/cdp/profiles/import-csv", {
    body: "csv",
    maxBodyBytes: 8 * MIB,
    query: ["source", "report", "default_email_consent", "default_sms_consent", "tcpa_sender_id", "tcpa_disclosure_hash"],
  }),
  suppressionsBulk: spec("POST", () => "/cdp/suppressions/bulk", {
    body: "json_or_csv",
    maxBodyBytes: 8 * MIB,
    requireReason: true,
    forwardReason: true,
    query: ["channel", "source"],
  }),
  suppressionsRemove: spec("DELETE", () => "/cdp/suppressions", {
    requireReason: true,
    forwardReason: true,
  }),
  metricSegment: spec("POST", () => "/cdp/audiences"),
} as const satisfies Record<string, CdpWriteSpec>;

export type CdpWriteAction = keyof typeof CDP_WRITE_ROUTES;

// ---- Roles, CSRF, audit ---------------------------------------------------------------------------------------------

export function canWriteStudio(
  principal: Pick<OperatorPrincipal, "actorKind" | "orgRole" | "localRole">,
): boolean {
  return (
    principal.localRole === "operator" &&
    principal.actorKind === "person" &&
    (principal.orgRole === "owner" || principal.orgRole === "admin")
  );
}

let processCsrfSecret: string | null = null;

function resolveCsrfSecret(env: EnvRecord): string | null {
  const configured = env["STUDIO_CSRF_SECRET"]?.trim() ?? "";
  if (configured.length >= 32) return configured;
  if (env["NODE_ENV"] === "production") return null;
  processCsrfSecret ??= randomBytes(32).toString("hex");
  return processCsrfSecret;
}

/** Null when no secret is configured in production. */
export function studioCsrfToken(bearerToken: string, env: EnvRecord = process.env): string | null {
  const secret = resolveCsrfSecret(env);
  if (!secret) return null;
  const tokenDigest = createHash("sha256").update(bearerToken).digest("hex");
  return createHmac("sha256", secret).update(`studio-csrf/v1\n${tokenDigest}`).digest("base64url");
}

function csrfMatches(presented: string | null, expected: string): boolean {
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface StudioAuditRecord {
  readonly at: string;
  readonly action: string;
  readonly actor: string;
  readonly org_id: string;
  readonly workspace_id: string;
  readonly method: string;
  readonly backend_path: string | null;
  readonly status: number;
  readonly reason: string | null;
}

export type StudioAuditSink = (record: StudioAuditRecord) => void;

const defaultAuditSink: StudioAuditSink = (record) => {
  process.stdout.write(`[studio-audit] ${JSON.stringify(record)}\n`);
};

export interface CdpHandlerOptions {
  readonly env?: EnvRecord | undefined;
  readonly verifier?: ConsoleOidcVerifier | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly auditSink?: StudioAuditSink | undefined;
}

// ---- Backend target -------------------------------------------------------------------------------------------------

const WRITE_TIMEOUT_MS = 30_000;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;

type BackendTarget =
  | { readonly ok: true; readonly mode: "oidc" | "static"; readonly baseUrl: string; readonly authorization: string }
  | { readonly ok: false; readonly error: string };

function resolveBackendTarget(env: EnvRecord, token: string): BackendTarget {
  const unconfigured = { ok: false, error: "connections_api_unconfigured" } as const;
  const rawBase = env["CONNECTIONS_API_URL"]?.trim() ?? "";
  if (!rawBase) return unconfigured;
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    return unconfigured;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return unconfigured;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return unconfigured;
  if (parsed.protocol === "http:" && env["NODE_ENV"] === "production") {
    const isLoopback =
      parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
    if (!isLoopback && env["CONNECTIONS_API_ALLOW_INSECURE_HTTP"]?.trim() !== "true") {
      return unconfigured;
    }
  }
  const baseUrl = rawBase.replace(/\/+$/, "");
  if (env["CONNECTIONS_BACKEND_AUTH_MODE"]?.trim().toLowerCase() === "oidc") {
    return { ok: true, mode: "oidc", baseUrl, authorization: `Bearer ${token}` };
  }
  const adminKey = env["CONNECTIONS_ADMIN_KEY"]?.trim();
  if (adminKey) return { ok: true, mode: "static", baseUrl, authorization: `Bearer ${adminKey}` };
  return { ok: false, error: "connections_backend_auth_unconfigured" };
}

function backendUrl(
  target: { readonly baseUrl: string },
  workspaceId: string,
  path: string,
  query: ReadonlyMap<string, string>,
): string {
  const url = new URL(`${target.baseUrl}/admin/v1/workspaces/${encodeURIComponent(workspaceId)}${path}`);
  for (const [key, value] of query) url.searchParams.set(key, value);
  return url.toString();
}

// ---- Request parsing ------------------------------------------------------------------------------------------------

function parseMediaType(header: string | null): { type: string; charset: string | null } | null {
  if (!header) return null;
  const [rawType, ...rawParams] = header.split(";");
  const type = rawType?.trim().toLowerCase() ?? "";
  if (!type) return null;
  let charset: string | null = null;
  for (const param of rawParams) {
    const [name, value] = param.split("=");
    if (name?.trim().toLowerCase() === "charset") {
      charset = (value ?? "").trim().replace(/^"|"$/g, "").toLowerCase();
    }
  }
  return { type, charset };
}

type ParsedBodyKind = "json" | "csv" | "none";

function resolveBodyKind(
  kind: BodyKind,
  contentType: string | null,
): { readonly ok: true; readonly kind: ParsedBodyKind } | { readonly ok: false } {
  if (kind === "none") return { ok: true, kind: "none" };
  const media = parseMediaType(contentType);
  if (!media) return { ok: false };
  const isJson = media.type === "application/json";
  const isCsv = media.type === "text/csv" && (media.charset === null || media.charset === "utf-8");
  if (isJson && (kind === "json" || kind === "json_or_csv")) return { ok: true, kind: "json" };
  if (isCsv && (kind === "csv" || kind === "json_or_csv")) return { ok: true, kind: "csv" };
  return { ok: false };
}

function decodeAuditReason(
  header: string | null,
): { readonly ok: true; readonly reason: string } | { readonly ok: false; readonly error: string } {
  if (header === null) return { ok: false, error: "audit_reason_required" };
  let decoded: string;
  try {
    decoded = decodeURIComponent(header);
  } catch {
    return { ok: false, error: "audit_reason_invalid" };
  }
  if ([...decoded].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
    return { ok: false, error: "audit_reason_invalid" };
  }
  const reason = decoded.trim();
  const length = [...reason].length;
  if (length < 1 || length > MAX_AUDIT_REASON_CHARS) return { ok: false, error: "audit_reason_required" };
  return { ok: true, reason };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---- Upstream response ----------------------------------------------------------------------------------------------

async function relayBackendResponse(upstream: Response): Promise<Response> {
  const declared = upstream.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared.trim()) || Number(declared.trim()) > MAX_BACKEND_RESPONSE_BYTES)) {
    void upstream.body?.cancel().catch(() => {});
    return studioErrorResponse("connections_backend_response_too_large", 502);
  }
  let text: string;
  try {
    text = await readBoundedText(upstream.body, MAX_BACKEND_RESPONSE_BYTES);
  } catch (err) {
    return studioErrorResponse(
      err instanceof BodyTooLargeError
        ? "connections_backend_response_too_large"
        : "connections_backend_invalid_response",
      502,
    );
  }
  let parsed: unknown = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }

  if (upstream.ok) {
    if (text.trim().length === 0) return studioJsonResponse({}, upstream.status === 204 ? 200 : upstream.status);
    if (!isPlainObject(parsed)) return studioErrorResponse("connections_backend_invalid_response", 502);
    return studioJsonResponse(parsed, upstream.status);
  }
  if (upstream.status < 500 && isPlainObject(parsed)) return studioJsonResponse(parsed, upstream.status);
  const code =
    isPlainObject(parsed) && typeof parsed["error"] === "string" ? parsed["error"] : "backend_request_failed";
  return studioErrorResponse(code, upstream.status);
}

// ---- Guarded write handler ------------------------------------------------------------------------------------------

export interface CdpRouteContext {
  readonly params?: Promise<Readonly<Record<string, string | undefined>>> | undefined;
}

export async function handleCdpWrite(
  action: CdpWriteAction,
  request: Request,
  routeContext: CdpRouteContext = {},
  options: CdpHandlerOptions = {},
): Promise<Response> {
  const route: CdpWriteSpec = CDP_WRITE_ROUTES[action];
  const env = options.env ?? process.env;
  const sink = options.auditSink ?? defaultAuditSink;

  const origin = validateSameOriginPostRequest(request, env);
  if (!origin.ok) return studioErrorResponse("cross_origin_rejected", 403);

  const auth = await authorizeStudioRequest(request, { env, verifier: options.verifier });
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);

  let reason: string | null = null;
  let backendPath: string | null = null;
  const finish = (response: Response): Response => {
    sink({
      at: new Date().toISOString(),
      action,
      actor: auth.principal.actor,
      org_id: auth.principal.orgId,
      workspace_id: auth.workspaceId,
      method: route.method,
      backend_path: backendPath,
      status: response.status,
      reason,
    });
    return response;
  };

  if (!canWriteStudio(auth.principal)) return finish(studioErrorResponse("insufficient_role", 403));

  const expectedCsrf = studioCsrfToken(auth.token, env);
  if (expectedCsrf === null) return finish(studioErrorResponse("csrf_unconfigured", 503));
  if (!csrfMatches(request.headers.get(STUDIO_CSRF_HEADER), expectedCsrf)) {
    return finish(studioErrorResponse("csrf_invalid", 403));
  }

  if (route.requireReason) {
    const decoded = decodeAuditReason(request.headers.get(STUDIO_AUDIT_REASON_HEADER));
    if (!decoded.ok) return finish(studioErrorResponse(decoded.error, 400));
    reason = decoded.reason;
  }

  const rawParams = (await routeContext.params) ?? {};
  const params: Record<string, string> = {};
  for (const name of route.params) {
    const value = rawParams[name];
    const valid = typeof value === "string" ? PARAM_VALIDATORS[name](value) : null;
    if (valid === null) return finish(studioErrorResponse("invalid_path", 400));
    params[name] = valid;
  }
  backendPath = route.backendPath(params);

  const bodyKind = resolveBodyKind(route.body, request.headers.get("content-type"));
  if (!bodyKind.ok) return finish(studioErrorResponse("unsupported_media_type", 415));

  let payload: string | undefined;
  const query = new Map<string, string>();
  if (bodyKind.kind !== "none") {
    const declared = request.headers.get("content-length");
    if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > route.maxBodyBytes) {
      return finish(studioErrorResponse("body_too_large", 413));
    }
    let text: string;
    try {
      text = await readBoundedText(request.body, route.maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) return finish(studioErrorResponse("body_too_large", 413));
      return finish(studioErrorResponse("invalid_body", 400));
    }
    if (text.trim().length === 0) return finish(studioErrorResponse("invalid_body", 400));

    if (bodyKind.kind === "json") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return finish(studioErrorResponse("invalid_body", 400));
      }
      if (!isPlainObject(parsed)) return finish(studioErrorResponse("invalid_body", 400));
      if (action === "audienceUpdate") payload = JSON.stringify({ ...parsed, editor: "single_rule" });
      else payload = route.forwardReason && reason !== null ? JSON.stringify({ ...parsed, reason }) : text;
    } else {
      payload = text;
      if (route.forwardReason && reason !== null) query.set("reason", reason);
    }
  } else if (route.method !== "DELETE") {
    payload = "{}";
  }

  const incoming = new URL(request.url).searchParams;
  for (const key of route.query) {
    const value = incoming.get(key)?.trim();
    if (value) query.set(key, value);
  }

  const target = resolveBackendTarget(env, auth.token);
  if (!target.ok) return finish(studioErrorResponse(target.error, 503));
  if (route.requireOidc && target.mode !== "oidc") return finish(studioErrorResponse("operator_token_required", 403));

  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: target.authorization,
    "X-Workspace-Id": auth.workspaceId,
  };
  if (payload !== undefined) {
    headers["Content-Type"] = bodyKind.kind === "csv" ? "text/csv; charset=utf-8" : "application/json";
  }
  const idempotencyKey = request.headers.get(STUDIO_IDEMPOTENCY_HEADER)?.trim();
  if (idempotencyKey && IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    headers["Idempotency-Key"] = idempotencyKey;
  }
  const warrant = request.headers.get("x-archway-warrant")?.trim();
  if (warrant && warrant.length <= 4096 && !/[\r\n]/.test(warrant)) {
    headers["x-archway-warrant"] = warrant;
  }

  let upstream: Response;
  try {
    upstream = await (options.fetchImpl ?? fetch)(backendUrl(target, auth.workspaceId, backendPath, query), {
      method: route.method,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    });
  } catch {
    return finish(studioErrorResponse("connections_backend_unreachable", 502));
  }
  return finish(await relayBackendResponse(upstream));
}

// ---- Operator-only CSV export ---------------------------------------------------------------------------------------

export interface CdpCsvExportOptions extends CdpHandlerOptions {
  readonly filename?: string | undefined;
}

export function sanitizeCsvFilename(raw: string): string {
  const base = raw.replace(/\.csv$/i, "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80);
  return `${base || "export"}.csv`;
}

export async function handleCdpCsvExport(
  request: Request,
  pathOrResolver: string | ((request: Request) => { path: string; filename: string } | null),
  query: Readonly<Record<string, string | null | undefined>>,
  options: CdpCsvExportOptions = {},
): Promise<Response> {
  const env = options.env ?? process.env;
  const sink = options.auditSink ?? defaultAuditSink;

  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return studioErrorResponse("cross_origin_rejected", 403);
  }
  const auth = await authorizeStudioRequest(request, { env, verifier: options.verifier });
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);

  const resolved =
    typeof pathOrResolver === "string"
      ? { path: pathOrResolver, filename: options.filename ?? pathOrResolver.split("/").pop() ?? "" }
      : pathOrResolver(request);
  const backendPath = resolved?.path ?? null;
  const finish = (response: Response): Response => {
    sink({
      at: new Date().toISOString(),
      action: "csvExport",
      actor: auth.principal.actor,
      org_id: auth.principal.orgId,
      workspace_id: auth.workspaceId,
      method: "GET",
      backend_path: backendPath,
      status: response.status,
      reason: null,
    });
    return response;
  };

  if (!canWriteStudio(auth.principal)) return finish(studioErrorResponse("insufficient_role", 403));
  if (!resolved) return finish(studioErrorResponse("invalid_query", 400));

  const target = resolveBackendTarget(env, auth.token);
  if (!target.ok) return finish(studioErrorResponse(target.error, 503));

  const forwarded = new Map<string, string>();
  for (const [key, value] of Object.entries(query)) {
    const trimmed = value?.trim();
    if (trimmed) forwarded.set(key, trimmed);
  }

  let upstream: Response;
  try {
    upstream = await (options.fetchImpl ?? fetch)(backendUrl(target, auth.workspaceId, resolved.path, forwarded), {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
      headers: {
        Accept: "text/csv",
        Authorization: target.authorization,
        "X-Workspace-Id": auth.workspaceId,
      },
    });
  } catch {
    return finish(studioErrorResponse("connections_backend_unreachable", 502));
  }

  if (!upstream.ok) return finish(await relayBackendResponse(upstream));
  if (parseMediaType(upstream.headers.get("content-type"))?.type !== "text/csv") {
    void upstream.body?.cancel().catch(() => {});
    return finish(studioErrorResponse("connections_backend_invalid_response", 502));
  }

  return finish(
    new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${sanitizeCsvFilename(resolved.filename)}"`,
        ...STUDIO_NO_STORE_HEADERS,
      },
    }),
  );
}

export function resolveProfileExportTarget(request: Request): { path: string; filename: string } | null {
  const params = new URL(request.url).searchParams;
  const audienceId = params.get("audience_id");
  const listId = params.get("list_id");
  if ((audienceId === null) === (listId === null)) return null;
  const id = normalizeUuidLower((audienceId ?? listId) as string);
  if (!id) return null;
  return audienceId !== null
    ? { path: `/cdp/audiences/${id}/export.csv`, filename: `audience-${id}.csv` }
    : { path: `/cdp/lists/${id}/export.csv`, filename: `list-${id}.csv` };
}

// ---- Plain read handlers --------------------------------------------------------------------------------------------

type ReadOptions = Pick<CdpHandlerOptions, "env" | "verifier" | "fetchImpl">;

async function authorizeRead(
  request: Request,
  options: ReadOptions,
): Promise<{ readonly auth: AuthorizedStudioContext } | { readonly denied: Response }> {
  const auth = await authorizeStudioRequest(request, { env: options.env, verifier: options.verifier });
  return auth.ok ? { auth } : { denied: studioErrorResponse(auth.error, auth.status) };
}

function queryFrom(request: Request, keys: readonly string[]): Record<string, string> {
  const incoming = new URL(request.url).searchParams;
  const query: Record<string, string> = {};
  for (const key of keys) {
    const value = incoming.get(key)?.trim();
    if (value) query[key] = value;
  }
  return query;
}

function backendOptions(options: ReadOptions, query?: Record<string, string>) {
  return { env: options.env, fetchImpl: options.fetchImpl, ...(query ? { query } : {}) };
}

export async function handleCsrfGet(request: Request, options: ReadOptions = {}): Promise<Response> {
  const env = options.env ?? process.env;
  const gate = await authorizeRead(request, options);
  if ("denied" in gate) return gate.denied;
  const { auth } = gate;
  const csrfToken = studioCsrfToken(auth.token, env);
  if (csrfToken === null) return studioErrorResponse("csrf_unconfigured", 503);
  const body: StudioCsrfResponse = {
    csrfToken,
    canWrite: canWriteStudio(auth.principal),
    role: {
      org_role: auth.principal.orgRole,
      local_role: auth.principal.localRole,
      actor_kind: auth.principal.actorKind,
    },
  };
  return studioJsonResponse(body, 200);
}

export async function handleSyncsGet(request: Request, options: ReadOptions = {}): Promise<Response> {
  const gate = await authorizeRead(request, options);
  if ("denied" in gate) return gate.denied;
  const { auth } = gate;
  const syncsOnly = new URL(request.url).searchParams.get("view") === "syncs";
  const [syncsRes, outboxRes, audiencesRes] = await Promise.all([
    fetchConnectionsBackendJson<unknown>(auth, "/cdp/audience-syncs", backendOptions(options)),
    fetchConnectionsBackendJson<CohortSyncsResponse["outbox"]>(auth, "/cdp/cohort-outbox", backendOptions(options)),
    syncsOnly ? null : fetchConnectionsBackendJson<{ readonly audiences?: CohortSyncsResponse["audiences"] }>(
      auth,
      "/cdp/audiences",
      backendOptions(options),
    ),
  ]);
  const results = audiencesRes ? [syncsRes, outboxRes, audiencesRes] : [syncsRes, outboxRes];
  if (results.every((res) => !res.ok && res.status === 404)) {
    const disabled = { cdpDisabled: true, syncs: [], outbox: null };
    return studioJsonResponse(syncsOnly ? disabled : { ...disabled, audiences: [] }, 200);
  }
  for (const res of results) {
    if (!res.ok && res.status !== 404) return studioErrorResponse(res.error, res.status);
  }
  const rawSyncs = syncsRes.ok ? syncsRes.data : [];
  const syncs = Array.isArray(rawSyncs)
    ? rawSyncs
    : isPlainObject(rawSyncs) && Array.isArray(rawSyncs["syncs"])
      ? rawSyncs["syncs"]
      : [];
  const body: Omit<CohortSyncsResponse, "audiences"> = {
    cdpDisabled: false,
    syncs,
    outbox: outboxRes.ok ? outboxRes.data : null,
  };
  if (!audiencesRes) return studioJsonResponse(body, 200);
  const audiences = audiencesRes.ok
    ? (audiencesRes.data.audiences ?? []).map(({ audience_id, name }) => ({ audience_id, name }))
    : [];
  return studioJsonResponse({ ...body, audiences }, 200);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isMembership(value: unknown, syncId: string): value is KlaviyoMembership {
  if (!isPlainObject(value) || Object.keys(value).length !== 10) return false;
  const { sync_id, checked_at, expected, observed, matched, missing, other, pages, pending, dead_letter } = value;
  return sync_id === syncId && typeof checked_at === "string" && Number.isFinite(Date.parse(checked_at))
    && new Date(checked_at).toISOString() === checked_at
    && isCount(expected) && isCount(observed) && isCount(matched) && isCount(missing) && isCount(other)
    && expected === matched + missing && observed === matched + other
    && isCount(pages) && pages > 0 && isCount(pending) && isCount(dead_letter);
}

export async function handleKlaviyoMembershipGet(
  request: Request,
  routeContext: CdpRouteContext,
  options: ReadOptions = {},
): Promise<Response> {
  const gate = await authorizeRead(request, options);
  if ("denied" in gate) return gate.denied;
  const id = normalizeUuidLower((await routeContext.params)?.["syncId"] ?? "");
  if (!id || request.method !== "GET" || new URL(request.url).search || request.body) {
    return studioErrorResponse("invalid_request", 400);
  }
  const env = options.env ?? process.env;
  if (env["CONNECTIONS_BACKEND_AUTH_MODE"]?.trim().toLowerCase() !== "oidc") {
    return studioErrorResponse("operator_token_required", 403);
  }
  const res = await fetchConnectionsBackendJson<unknown>(
    gate.auth,
    `/cdp/audience-syncs/${id}/klaviyo-membership`,
    { ...backendOptions(options), timeoutMs: 20_000, signal: request.signal },
  );
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) return studioErrorResponse("forbidden", res.status);
    if (res.status === 404) return studioErrorResponse("not_found", 404);
    if (res.status === 409 && (res.error === "membership_changed" || res.error === "membership_unavailable")) {
      return studioErrorResponse(res.error, 409);
    }
    if (res.status === 422 && res.error === "membership_limit") return studioErrorResponse(res.error, 422);
  }
  return res.ok && res.status === 200 && isMembership(res.data, id)
    ? studioJsonResponse(res.data)
    : studioErrorResponse("membership_read_failed", 502);
}

export async function handleObjectTypesGet(request: Request, options: ReadOptions = {}): Promise<Response> {
  const gate = await authorizeRead(request, options);
  if ("denied" in gate) return gate.denied;
  const res = await fetchConnectionsBackendJson<unknown>(gate.auth, "/cdp/objects/types", backendOptions(options));
  if (!res.ok) {
    if (res.status === 404) {
      const disabled: ObjectTypesResponse = { cdpDisabled: true, types: [] };
      return studioJsonResponse(disabled, 200);
    }
    return studioErrorResponse(res.error, res.status);
  }
  const data = res.data;
  const types = Array.isArray(data) ? data : isPlainObject(data) && Array.isArray(data["types"]) ? data["types"] : [];
  const body: ObjectTypesResponse = { cdpDisabled: false, types };
  return studioJsonResponse(body, 200);
}

export async function handleObjectRecordsGet(
  request: Request,
  routeContext: CdpRouteContext,
  options: ReadOptions = {},
): Promise<Response> {
  const gate = await authorizeRead(request, options);
  if ("denied" in gate) return gate.denied;
  const slug = (await routeContext.params)?.["slug"];
  if (typeof slug !== "string" || !OBJECT_SLUG_RE.test(slug)) return studioErrorResponse("invalid_path", 400);
  const res = await fetchConnectionsBackendJson<unknown>(
    gate.auth,
    `/cdp/objects/${slug}/records`,
    backendOptions(options, queryFrom(request, ["limit", "cursor", "profile_id"])),
  );
  return res.ok ? studioJsonResponse(res.data, 200) : studioErrorResponse(res.error, res.status);
}

function maskContactEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 1) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

function maskContactPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return "***";
  return `***${digits.slice(-4)}`;
}

export async function handleSuppressionsGet(request: Request, options: ReadOptions = {}): Promise<Response> {
  const gate = await authorizeRead(request, options);
  if ("denied" in gate) return gate.denied;
  const res = await fetchConnectionsBackendJson<unknown>(
    gate.auth,
    "/cdp/suppressions",
    backendOptions(options, queryFrom(request, ["channel", "reason", "source", "since", "until", "limit", "cursor"])),
  );
  if (!res.ok) {
    if (res.status === 404) {
      return studioJsonResponse({ cdpDisabled: true, suppressions: [], next_cursor: null }, 200);
    }
    return studioErrorResponse(res.error, res.status);
  }
  if (!canWriteStudio(gate.auth.principal) && isPlainObject(res.data) && Array.isArray(res.data["suppressions"])) {
    const masked = (res.data["suppressions"] as unknown[]).map((row) => {
      if (!isPlainObject(row)) return row;
      return {
        ...row,
        email: typeof row["email"] === "string" ? maskContactEmail(row["email"]) : row["email"],
        phone: typeof row["phone"] === "string" ? maskContactPhone(row["phone"]) : row["phone"],
      };
    });
    return studioJsonResponse({ ...res.data, suppressions: masked }, 200);
  }
  return studioJsonResponse(res.data, 200);
}

export async function handleLiftGet(request: Request, options: ReadOptions = {}): Promise<Response> {
  const gate = await authorizeRead(request, options);
  if ("denied" in gate) return gate.denied;
  const params = new URL(request.url).searchParams;
  if (!params.has("journeyId")) {
    const list = await fetchConnectionsBackendJson<{ journeys: { journey_id: string; name: string }[] }>(
      gate.auth, "/cdp/journeys", backendOptions(options),
    );
    if (!list.ok) {
      if (list.status === 404) return studioJsonResponse({ journeys: [] }, 200);
      return studioErrorResponse(list.error, list.status);
    }
    return studioJsonResponse({ journeys: list.data.journeys.map(({ journey_id, name }) => ({ journey_id, name })) }, 200);
  }
  const id = normalizeUuidLower(params.get("journeyId") ?? "");
  const query = queryFrom(request, ["currency", "journeyVersionId", "splitNodeId"]);
  if (!id || !/^[A-Z]{3}$/.test(query.currency ?? "")) return studioErrorResponse("invalid_lift_options", 400);
  const res = await fetchConnectionsBackendJson<LiftSummary>(
    gate.auth, `/cdp/journeys/${id}/lift`, backendOptions(options, query),
  );
  if (!res.ok) {
    if (res.status === 409 && isPlainObject(res.body)) {
      for (const key of ["journey_version_ids", "split_node_ids"]) {
        const ids = res.body[key];
        if (Array.isArray(ids) && ids.length && ids.every(id => typeof id === "string" && id.length <= 128)) {
          return studioJsonResponse({ choose: key, ids }, 200);
        }
      }
    }
    return studioErrorResponse(res.error, res.status);
  }
  const { arms, experiment, net_revenue_per_user, conversion, currency, window_days, split_node_id } = res.data;
  const { status, recommendation, journey_version_id, incomplete_profiles, assigned_profiles } = experiment;
  const { absolute_lift_minor, ci95_minor } = net_revenue_per_user;
  const { suppressed, erased } = res.data.excluded_profiles;
  const armSummary = (arm: LiftSummary["arms"]["treatment"]) => ({
    profiles: arm.profiles,
    converters: arm.converters,
    conversion_rate: arm.conversion_rate,
    gross_revenue_minor: arm.gross_revenue_minor,
    refunds_minor: arm.refunds_minor,
    net_revenue_minor: arm.net_revenue_minor,
    net_revenue_per_user_minor: arm.net_revenue_per_user_minor,
  });
  return studioJsonResponse({
    as_of: res.data.as_of, journey_id: id,
    currency, window_days, split_node_id,
    excluded_profiles: { suppressed, erased },
    arms: { treatment: armSummary(arms.treatment), holdout: armSummary(arms.holdout) },
    experiment: { status, recommendation, journey_version_id, incomplete_profiles, assigned_profiles },
    conversion: { absolute_lift: conversion.absolute_lift, ci95: conversion.ci95 },
    net_revenue_per_user: { absolute_lift_minor, ci95_minor },
  }, 200);
}

export async function handleMetricsGet(request: Request, options: ReadOptions = {}): Promise<Response> {
  const gate = await authorizeRead(request, options);
  if ("denied" in gate) return gate.denied;
  const [overviewRes, eventsRes] = await Promise.all([
    fetchConnectionsBackendJson<{ readonly top_event_names?: readonly { event_name: string; count: number }[] }>(
      gate.auth,
      "/studio/overview",
      backendOptions(options),
    ),
    fetchConnectionsBackendJson<unknown>(gate.auth, "/events", backendOptions(options, { limit: "200" })),
  ]);
  if (!eventsRes.ok) return studioErrorResponse(eventsRes.error, eventsRes.status);
  const rawEvents = Array.isArray(eventsRes.data)
    ? eventsRes.data
    : isPlainObject(eventsRes.data) && Array.isArray(eventsRes.data["events"])
      ? eventsRes.data["events"]
      : [];
  const topEventNames = overviewRes.ok ? (overviewRes.data.top_event_names ?? []) : [];
  const catalog = buildMetricsCatalog({
    events: rawEvents as readonly MetricSampleEvent[],
    topEventNames,
    now: new Date(),
  });
  return studioJsonResponse(catalog, 200);
}
