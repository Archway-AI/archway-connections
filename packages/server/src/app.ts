import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { klaviyoAdapter, klaviyoPreviewSkip, previewKlaviyoRequest, type KlaviyoItem } from "@archwayai/connections-destinations";
import { handleWorkspaceMcp } from "@archwayai/connections-mcp";
import { applyBatchIntegrations, applyConsentGate, BatchBody, parseEvent, personKeysOf } from "@archwayai/connections-spec";
import { buildConnectionsMcpManifest, canonicalJsonV1, compileTransformPipeline, CONFIG_V1_REVISION_PATTERN, DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE, describeAdapter, FilterInputSchema, getConnectionsConfigJsonSchema, makeScrubber, MAX_SOURCE_RATE_LIMIT_PER_MINUTE, MissingCredentials, parseTransformSpec, runTransformPipeline, scrubDeep, TransformSpecError } from "@archwayai/connections-sdk";
import type { ActionDestinationAdapter, CompiledTransformPipeline } from "@archwayai/connections-sdk";
import { createStudioRouter } from "@archwayai/connections-studio";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import { MoneyRequest, destinationMoney, listMoneyDestinations, preserveMoney, supportsMoney } from "./admin/destination-money.ts";
import { moneyPage } from "./admin/money-page.ts";
import { checkWebsiteSourceChange, WebsiteMigration, websiteMigration } from "./admin/website-migration.ts";
import { changeDestinations, checkPatch, destinationFilter, Handoff, segmentHandoff, SettleAmbiguousRequest, settleAmbiguousDeliveries } from "./admin/segment-bridge.ts";
import { destinationHealth, formatEventStreamCursor, listEngineRejections, listEvents, listEventsSince, listLog, parseEventStreamCursor, sourceMetrics, traceOrder } from "./admin/inspect.ts";
import { getStudioOverview, listDeliveries, parseDeliveryStatusFilter } from "./admin/studio-overview.ts";
import { getWorkspaceGrowthOverview, GROWTH_ENVIRONMENTS, type GrowthEnvironment } from "./admin/growth-analytics.ts";
import type { Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import { runWithSystemScope, runWithWorkspaceScope } from "./db/client.ts";
import { destinations, retlSyncRetirements, retlSyncs, sources, trackingPlans, workspaces } from "./db/schema.ts";
import { diagnoseRetlSync, RetlCancelled, RetlSafeError, RetlSyncInputSchema, RetlSyncPatchSchema, runRetlSync, validateRetlSql } from "./retl/runner.ts";
import { checkDependency, dependencyConflict, guardRetlEdit, lockDependencies, RetlBlocked } from "./retl/dependencies.ts";
import { cancelRetlRun, findRetlSyncs, getRetlRun, listRetlRuns } from "./retl/history.ts";
import { runDueRetlSyncs } from "./retl/scheduler.ts";
import { mountKlaviyoSubscriptionTest } from "./cdp/klaviyo-subscriptions.ts";
import { registerRetlRetirementRoutes } from "./retl/retirement.ts";
import { registerRetlTriggerRoutes } from "./retl/triggers.ts";
import { registerRetlDraftRoutes } from "./retl/drafts.ts";
import { KlaviyoSyncAction, manageKlaviyoSync, syncRevision, testProfileSync } from "./retl/klaviyo.ts";
import type { RetlSyncRow } from "./retl/runner.ts";
import { ingestRaw } from "./ingest.ts";
import { MetricHistoryBusy } from "./cdp/metric-history.ts";
import { metricAttributionInputs, parseMetricRequest } from "./metric-ingest.ts";
import type { PreloadedTrackingPlan, SourceRow } from "./ingest.ts";
import { AttributionPending, attributeEnginePost, attributeRequest, attributeWebhook, listOrderAttribution, readBatch } from "./order-attribution.ts";
import { proxyClientIp, rateLimitIp } from "./client-ip.ts";
import { MemoryRateLimiter, SourceRateLimiter } from "./ratelimit.ts";
import { erasePerson, listErasures, pruneOnce, retentionFromEnv } from "./lifecycle.ts";
import { replayRange } from "./replay.ts";
import { isPlainRecord } from "./plain-record.ts";
import { decide } from "./router.ts";
import type { DestinationRow } from "./router.ts";
import { errorFacts } from "./safe-error.ts";
import { newWriteKey, safeEqual, seal, sha256Hex, unseal } from "./secrets.ts";
import { buildDryRunHttpRecord, isDestinationFenced, resolveShadowFence, sendShadowSinkSummary } from "./shadow-fence.ts";
import { DEFAULT_REPLAY_WINDOW_MS, ENGINE_TOPICS, extractEngineIds, replayWindowProblem, verifyShopifyHmac } from "./sources/engine.ts";
import { ingestEnginePayload, recordEngineRejection } from "./sources/engine-ingest.ts";
import { mountShopifyShellBridge } from "./sources/shopify-shell-bridge.ts";
import { SHOPIFY_PIXEL_MAX_BATCH_EVENTS, SHOPIFY_PIXEL_SOURCE_NAME } from "./sources/shopify-source-names.ts";
import { CONNECTOR_SOURCE_KINDS, connectorProviderOfKind, isWebhookProvider, WEBHOOK_PROVIDERS, webhookAad } from "./sources/providers.ts";
import { connectorAad } from "./sources/connector-runtime.ts";
import { mountAdminSourceConnectorRoutes, mountSourceConnectorWebhookRoute } from "./sources/connector-routes.ts";
import { httpBatchProfiles, readProfiledBatch, validateProfiledBatch, type HttpBatchProfile } from "./http-batch.ts";
import { authenticateWebhook, readWebhookBytes } from "./sources/webhook-auth.ts";
import { mapWebhook } from "./sources/webhook-events.ts";
import { drain } from "./worker.ts";
import { Metrics, renderMetrics } from "./metrics.ts";
import { runDueCohortSyncs } from "./cdp/cohort-sync.ts";
import { mountAdminCdpRoutes, mountShopperInAppRoutes } from "./cdp/routes.ts";
import { mountLiftRoutes } from "./cdp/lift-routes.ts";
import { mountPublicProfileDecisionRoute } from "./cdp/decision-routes.ts";
import { mountAdminLinkRoutes, mountPubLinkRoutes, mountPublicLinkRoutes } from "./links/routes.ts";
import { mountLinkAttributionRoutes } from "./links/attribution-loop-routes.ts";
import { mountCreatorRoutes } from "./creators/routes.ts";
import { mountReconciliationRoutes } from "./admin/reconciliation-routes.ts";
import { mountComplianceRoutes } from "./compliance/routes.ts";
import { getRequestGovernanceBridge, governAdminMutation, mountGovernanceRoutes, resolveGovernanceBridge, setRequestGovernanceActor, setRequestGovernanceBridge } from "./governance/routes.ts";
import type { GovernanceActor } from "./governance/routes.ts";
import type { ActionLedgerBridge } from "./governance/action-ledger-bridge.ts";
import { mountWarehouseScaleRoutes } from "./warehouses/scale-routes.ts";
import { evaluateIngressGuard } from "./ingress-guard.ts";
import { reviewQuarantine } from "./contracts/review.ts";
import { listTrackingPlans, listTrackingViolations, MAX_TRACKING_VIOLATIONS, putTrackingPlan, TrackingPlanVersionConflict } from "./contracts/plans.ts";
import { parseTrackingPlan } from "./contracts/rules.ts";
import {
  applyAdminSecurityHeadersToResponse,
  normalizeUuidLower,
  PROBE_SECURITY_HEADERS,
} from "./console-http.ts";
import {
  canAccessConnectionsWorkspace,
  createConnectionsConsoleOidcResolver,
  createConsoleOidcVerifier,
  extractBearerToken,
  isConnectionsAdminDenial,
  rejectDualCredentials,
  type ConnectionsAdminPrincipal,
  type ConnectionsAdminSessionResolver,
  type ConsoleOidcVerifier,
} from "./console-oidc.ts";
import {
  applyWorkspaceConfig,
  applyWorkspaceConfigV1,
  classifyConfigV1ValidationError,
  ConfigExportSecretError,
  ConfigV1ApplyError,
  diffWorkspaceConfig,
  diffWorkspaceConfigV1,
  exportWorkspaceConfig,
  exportWorkspaceConfigV1,
  validateWorkspaceConfigV1,
  type ConfigAuditActor,
} from "./config-as-code.ts";
import {
  importCanonicalItems,
  MAX_CANONICAL_IMPORT_BODY_BYTES,
  parseCanonicalImportRequestBody,
} from "./canonical-import.ts";

export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_ADMIN_BODY_BYTES = 1024 * 1024;
/** The CSV profile import and bulk suppression take up to 10,000 rows, which outgrows the general admin limit. */
export const MAX_ADMIN_BULK_BODY_BYTES = 8 * 1024 * 1024;
const ADMIN_BULK_BODY_PATH = /\/workspaces\/[^/]+\/cdp\/(?:profiles\/import-csv|suppressions\/bulk)$/;
export const MAX_BATCH_EVENTS = 100;
export const DEFAULT_READINESS_TIMEOUT_MS = 1_500;
const READY_STATEMENT_TIMEOUT_MS = 1_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READ_ONLY_ADMIN_POST_RE = /^\/admin\/v1\/workspaces\/[^/]+\/config\/(?:validate|diff)$/;
const WORKSPACE_MCP_RE = /^\/admin\/v1\/workspaces\/[^/]+\/mcp$/;
const ANALYTICS_OVERVIEW_PATH_RE = /^\/admin\/v1\/workspaces\/[^/]+\/analytics\/overview$/;
const STATIC_ADMIN_PRINCIPAL: ConnectionsAdminPrincipal = Object.freeze({
  authSource: "static_key",
  actor: "admin_api",
  localRole: "operator",
  scope: "all",
  allowedTenantIds: "all",
  tenantId: null,
});
const REPORT_ONLY_PRINCIPAL: ConnectionsAdminPrincipal = Object.freeze({
  authSource: "static_key",
  actor: "report_api",
  localRole: "read_only",
  scope: "all",
  allowedTenantIds: "all",
  tenantId: null,
});

function normalizePathNoTrailingSlash(rawPath: string): string {
  return rawPath.length > 1 ? rawPath.replace(/\/+$/, "") || "/" : rawPath;
}

export function isProbeSurfacePath(rawPath: string): boolean {
  const path = normalizePathNoTrailingSlash(rawPath);
  return (
    path === "/healthz" ||
    path === "/readyz" ||
    path === "/v1/config/schema.json" ||
    path === "/mcp/manifest"
  );
}

export function isAdminSurfacePath(rawPath: string): boolean {
  const path = normalizePathNoTrailingSlash(rawPath);
  return (
    path === "/admin/v1" ||
    path.startsWith("/admin/v1/") ||
    path === "/metrics" ||
    path === "/v1/config" ||
    (path.startsWith("/v1/config/") && path !== "/v1/config/schema.json") ||
    path === "/v1/import" ||
    path.startsWith("/v1/import/")
  );
}

function applyProbeSecurityHeadersToResponse(response: Response): Response {
  try {
    for (const [k, v] of Object.entries(PROBE_SECURITY_HEADERS)) {
      response.headers.set(k, v);
    }
    return response;
  } catch {
    const headers = new Headers(response.headers);
    for (const [k, v] of Object.entries(PROBE_SECURITY_HEADERS)) {
      headers.set(k, v);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function decorateSurfaceResponse(path: string, response: Response): Response {
  if (isAdminSurfacePath(path)) return applyAdminSecurityHeadersToResponse(response);
  if (isProbeSurfacePath(path)) return applyProbeSecurityHeadersToResponse(response);
  return response;
}

function auditActorOf(principal: ConnectionsAdminPrincipal): ConfigAuditActor | undefined {
  if (principal.authSource === "console_oidc") {
    return {
      actorKind: principal.actorKind === "person" ? "person" : "system",
      actorId: principal.actor,
    };
  }
  return undefined;
}
const decompress = promisify(gunzip);
const ENGINE_RATE_LIMIT_PER_MIN = 600;
const ENGINE_PREAUTH_RATE_LIMIT_PER_MIN = 1200;

type Env = { Variables: { source: SourceRow; batchProfile?: HttpBatchProfile; preloadedPlan?: PreloadedTrackingPlan; parsedBody?: unknown; hasParsedBody?: boolean; /** The slot that the middleware took for a POST to a collection route, which answers 429 after the step (see `admit`). */ slot?: { ok: boolean; retryAfterSec: number } } };

const tooLarge = (c: Context) => c.json({ error: "payload_too_large", max_bytes: MAX_BODY_BYTES }, 413);
const adminTooLarge = (c: Context) => c.json({ error: "payload_too_large", max_bytes: MAX_ADMIN_BODY_BYTES }, 413);
const adminBulkTooLarge = (c: Context) => c.json({ error: "payload_too_large", max_bytes: MAX_ADMIN_BULK_BODY_BYTES }, 413);

function parseQueryInt(raw: string | undefined, opts: { min: number; max: number }): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined || raw === "") return { ok: true, value: undefined };
  if (!/^-?\d+$/.test(raw.trim())) return { ok: false };
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < opts.min || n > opts.max) return { ok: false };
  return { ok: true, value: n };
}

function writeKeyOf(c: Context): string | undefined {
  const auth = c.req.header("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  if (auth?.toLowerCase().startsWith("basic ")) return Buffer.from(auth.slice(6), "base64").toString("utf8").split(":")[0];
  return c.req.header("x-write-key");
}

function parseIfMatchHeader(
  raw: string | undefined,
):
  | { readonly present: false }
  | { readonly present: true; readonly ok: true; readonly revision: string }
  | { readonly present: true; readonly ok: false } {
  if (raw === undefined) return { present: false };
  const trimmed = raw.trim();
  if (!trimmed) return { present: true, ok: false };
  const noWeak = trimmed.replace(/^W\//i, "");
  const unwrapped =
    noWeak.startsWith('"') && noWeak.endsWith('"') && noWeak.length >= 2
      ? noWeak.slice(1, -1).trim()
      : noWeak;
  if (!CONFIG_V1_REVISION_PATTERN.test(unwrapped)) {
    return { present: true, ok: false };
  }
  return { present: true, ok: true, revision: unwrapped };
}

const RequiredConfigPayload = z.unknown().refine((v) => v !== undefined, "config is required");
const StrictRevisionToken = z
  .string()
  .transform((s) => s.trim())
  .refine((s) => CONFIG_V1_REVISION_PATTERN.test(s), "must match sha256:<64-hex>");
const StrictIdempotencyKey = z
  .string()
  .transform((s) => s.trim())
  .refine((s) => s.length >= 1 && s.length <= 256, "must be a non-empty string (max 256 chars)");

const V1DiffWrapperSchema = z.strictObject({
  config: RequiredConfigPayload,
  overlay: z.unknown().optional(),
  prune: z.boolean().optional(),
});

const V1ValidateWrapperSchema = z.strictObject({
  config: RequiredConfigPayload,
  overlay: z.unknown().optional(),
});

const V1ApplyWrapperSchema = z.strictObject({
  config: RequiredConfigPayload,
  overlay: z.unknown().optional(),
  dry_run: z.boolean().optional(),
  prune: z.boolean().optional(),
  authorize_destructive: z.boolean().optional(),
  plan_hash: StrictRevisionToken.optional(),
  expected_plan_hash: StrictRevisionToken.optional(),
  expected_revision: StrictRevisionToken.optional(),
  idempotency_key: StrictIdempotencyKey.optional(),
});

function hasV1DiffSignals(body: unknown): boolean {
  if (!isPlainRecord(body)) return false;
  if ("overlay" in body || "prune" in body) return true;
  const inner = "config" in body ? body.config : body;
  return isPlainRecord(inner) && "schema" in inner;
}

function hasV1ApplySignals(c: Context, body: unknown): boolean {
  if (c.req.header("if-match") !== undefined || c.req.header("idempotency-key") !== undefined) return true;
  if (!isPlainRecord(body)) return false;
  if (
    "overlay" in body ||
    "prune" in body ||
    "authorize_destructive" in body ||
    "plan_hash" in body ||
    "expected_plan_hash" in body ||
    "expected_revision" in body ||
    "idempotency_key" in body
  ) {
    return true;
  }
  const inner = "config" in body ? body.config : body;
  return isPlainRecord(inner) && "schema" in inner;
}

async function resolveWorkspaceById(deps: Deps, idLower: string) {
  const normalized = normalizeUuidLower(idLower);
  if (!normalized) return undefined;
  const [ws] = await runWithSystemScope(() =>
    deps.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, normalized))
      .limit(1),
  );
  return ws && ws.id.toLowerCase() === normalized ? ws : undefined;
}

async function resolveWorkspaceByRef(
  deps: Deps,
  ref: string,
  options?: { readonly strictUuidIdOnly?: boolean },
) {
  const isUuid = UUID_RE.test(ref);
  const normalizedRef = isUuid ? ref.toLowerCase() : ref;
  if (isUuid) {
    if (options?.strictUuidIdOnly) {
      return resolveWorkspaceById(deps, normalizedRef);
    }
    // Preserve 404 on ambiguous UUID/slug collision in static admin-key mode,
    // while never falling back to a slug-only row whose id !== normalizedRef.
    const matches = await runWithSystemScope(() =>
      deps.db
        .select()
        .from(workspaces)
        .where(or(eq(workspaces.id, normalizedRef), eq(workspaces.slug, normalizedRef)))
        .limit(2),
    );
    return matches.length === 1 && matches[0]!.id.toLowerCase() === normalizedRef
      ? matches[0]
      : undefined;
  }
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(normalizedRef)) return undefined;
  const matches = await runWithSystemScope(() =>
    deps.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.slug, normalizedRef))
      .limit(2),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

async function handleConfigV1Export(c: Context, deps: Deps, workspaceId: string) {
  try {
    const exported = await exportWorkspaceConfigV1(deps, workspaceId);
    c.header("etag", `"${exported.revision}"`);
    c.header("x-archway-config-sha256", exported.content_sha256);
    c.header("cache-control", "no-store");
    return c.json(exported);
  } catch (err) {
    if (err instanceof ConfigExportSecretError) {
      return c.json({ error: { code: "EXPORT_BLOCKED_RAW_SECRET", message: err.message }, path: err.fieldPath }, 409);
    }
    throw err;
  }
}

async function handleConfigV1Validate(c: Context, deps: Deps, workspaceId?: string) {
  const body = await c.req.json().catch(() => null);
  if (!isPlainRecord(body)) {
    return c.json({ error: { code: "INVALID_BODY", message: "Request body must be a JSON object" } }, 400);
  }
  let config: unknown;
  let overlay: unknown;
  if ("config" in body || "overlay" in body) {
    const parsed = V1ValidateWrapperSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: "INVALID_BODY", message: "Invalid validate request envelope" }, issues: parsed.error.issues }, 400);
    }
    config = parsed.data.config;
    overlay = parsed.data.overlay;
  } else {
    config = body;
  }
  const res = await validateWorkspaceConfigV1(deps, config, { overlay, workspaceId });
  c.header("cache-control", "no-store");
  if (!res.ok) {
    if (res.cdpDisabled) return c.json({ error: { code: "CDP_DISABLED", message: "CDP is disabled on this server" } }, 404);
    return c.json({
      valid: false,
      schema: res.schema,
      schema_version: res.schema_version,
      content_sha256: null,
      revision: null,
      ...(res.adapted_from ? { adapted_from: res.adapted_from } : {}),
      issues: res.issues,
      warnings: res.warnings,
    });
  }
  return c.json({
    valid: true,
    schema: res.schema,
    schema_version: res.schema_version,
    content_sha256: res.content_sha256,
    revision: res.revision,
    ...(res.adapted_from ? { adapted_from: res.adapted_from } : {}),
    issues: res.issues,
    warnings: res.warnings,
  });
}

async function handleConfigV1Diff(c: Context, deps: Deps, workspaceId: string, preParsedBody?: unknown) {
  const body = preParsedBody !== undefined ? preParsedBody : await c.req.json().catch(() => null);
  if (!isPlainRecord(body)) {
    return c.json({ error: { code: "INVALID_BODY", message: "Request body must be a JSON object" } }, 400);
  }
  let config: unknown;
  let overlay: unknown;
  let prune = false;
  if ("config" in body || "overlay" in body || "prune" in body) {
    const parsed = V1DiffWrapperSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: "INVALID_BODY", message: "Invalid diff request envelope" }, issues: parsed.error.issues }, 400);
    }
    config = parsed.data.config;
    overlay = parsed.data.overlay;
    prune = parsed.data.prune === true;
  } else {
    config = body;
  }
  c.header("cache-control", "no-store");
  try {
    const res = await diffWorkspaceConfigV1(deps, workspaceId, config, { overlay, prune });
    if (!res.ok) {
      if (res.cdpDisabled) return c.json({ error: { code: "CDP_DISABLED", message: "CDP is disabled on this server" } }, 404);
      const failureSource =
        overlay !== undefined && res.issues.some((i) => i.path.startsWith("overlay"))
          ? overlay
          : config;
      const errCode = classifyConfigV1ValidationError(failureSource, res.issues);
      return c.json(
        {
          error: { code: errCode, message: "Desired config failed validation" },
          issues: res.issues,
          warnings: res.warnings,
          ...(res.adapted_from ? { adapted_from: res.adapted_from } : {}),
        },
        400,
      );
    }
    return c.json({
      ok: true,
      ...res.plan,
      ...(res.adapted_from ? { adapted_from: res.adapted_from } : {}),
    });
  } catch (err) {
    if (err instanceof ConfigExportSecretError) {
      return c.json({ error: { code: "EXPORT_BLOCKED_RAW_SECRET", message: err.message }, path: err.fieldPath }, 409);
    }
    if (err instanceof ConfigV1ApplyError) {
      return c.json({ error: { code: err.code, message: err.message }, code: err.code }, err.status);
    }
    throw err;
  }
}

async function handleConfigV1Apply(
  c: Context,
  deps: Deps,
  workspaceId: string,
  preParsedBody?: unknown,
  auditActor?: ConfigAuditActor,
  principal?: ConnectionsAdminPrincipal,
) {
  const body = preParsedBody !== undefined ? preParsedBody : await c.req.json().catch(() => null);
  if (!isPlainRecord(body)) {
    return c.json({ error: { code: "INVALID_BODY", message: "Request body must be a JSON object" } }, 400);
  }
  let config: unknown;
  let overlay: unknown;
  let dryRun = true;
  let prune = false;
  let bodyAuthorizeDestructive: boolean | undefined;
  let bodyExpectedRevision: string | undefined;
  let bodyPlanHash: string | undefined;
  let bodyExpectedPlanHash: string | undefined;
  let bodyIdempotencyKey: string | undefined;

  if (
    "config" in body ||
    "overlay" in body ||
    "dry_run" in body ||
    "prune" in body ||
    "authorize_destructive" in body ||
    "plan_hash" in body ||
    "expected_plan_hash" in body ||
    "expected_revision" in body ||
    "idempotency_key" in body
  ) {
    const parsed = V1ApplyWrapperSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: "INVALID_BODY", message: "Invalid apply request envelope" }, issues: parsed.error.issues }, 400);
    }
    config = parsed.data.config;
    overlay = parsed.data.overlay;
    dryRun = parsed.data.dry_run !== false;
    prune = parsed.data.prune === true;
    bodyAuthorizeDestructive = parsed.data.authorize_destructive;
    bodyExpectedRevision = parsed.data.expected_revision;
    bodyPlanHash = parsed.data.plan_hash;
    bodyExpectedPlanHash = parsed.data.expected_plan_hash;
    bodyIdempotencyKey = parsed.data.idempotency_key;
  } else {
    config = body;
  }

  const ifMatch = parseIfMatchHeader(c.req.header("if-match"));
  if (ifMatch.present && !ifMatch.ok) {
    return c.json(
      {
        error: { code: "INVALID_BODY", message: "If-Match header must be a valid revision token matching sha256:<64-hex>" },
      },
      400,
    );
  }
  const headerIfMatch = ifMatch.present ? ifMatch.revision : undefined;
  if (headerIfMatch !== undefined && bodyExpectedRevision !== undefined && headerIfMatch !== bodyExpectedRevision) {
    return c.json(
      {
        error: { code: "REVISION_MISMATCH", message: "If-Match header disagrees with expected_revision" },
        code: "REVISION_MISMATCH",
      },
      409,
    );
  }
  const expectedRevision = bodyExpectedRevision ?? headerIfMatch;

  if (bodyPlanHash !== undefined && bodyExpectedPlanHash !== undefined && bodyPlanHash !== bodyExpectedPlanHash) {
    return c.json(
      {
        error: { code: "PLAN_HASH_MISMATCH", message: "plan_hash disagrees with expected_plan_hash" },
        code: "PLAN_HASH_MISMATCH",
      },
      409,
    );
  }
  const expectedPlanHash = bodyPlanHash ?? bodyExpectedPlanHash;

  const rawHeaderIdem = c.req.header("idempotency-key");
  let headerIdem: string | undefined;
  if (rawHeaderIdem !== undefined) {
    const trimmed = rawHeaderIdem.trim();
    if (!trimmed || trimmed.length > 256) {
      return c.json(
        {
          error: { code: "INVALID_BODY", message: "Idempotency-Key header must be a non-empty string (max 256 chars)" },
        },
        400,
      );
    }
    headerIdem = trimmed;
  }
  if (headerIdem !== undefined && bodyIdempotencyKey !== undefined && headerIdem !== bodyIdempotencyKey) {
    return c.json(
      {
        error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency-Key header disagrees with body idempotency_key" },
        code: "IDEMPOTENCY_CONFLICT",
      },
      409,
    );
  }
  const idempotencyKey = headerIdem ?? bodyIdempotencyKey;

  const destructiveAuthorization = (() => {
    if (dryRun) return undefined;
    if (principal?.authSource === "console_oidc") {
      const isAuthorizedPerson =
        principal.actorKind === "person" &&
        (principal.orgRole === "owner" || principal.orgRole === "admin");
      return { authorized: isAuthorizedPerson && bodyAuthorizeDestructive === true };
    }
    if (principal?.authSource === "static_key") {
      return { authorized: principal.localRole === "operator" && bodyAuthorizeDestructive === true };
    }
    return { authorized: false };
  })();

  c.header("cache-control", "no-store");
  const independentReview = !dryRun && getRequestGovernanceBridge(c)?.independentConfigReview === true;
  const runApply = async (preview = dryRun) => {
    try {
      const res = await applyWorkspaceConfigV1(deps, workspaceId, config, {
        overlay,
        dryRun: preview,
        independentReview,
        prune,
        expectedRevision,
        expectedPlanHash,
        idempotencyKey,
        ...(auditActor ? { auditActor } : {}),
        ...(destructiveAuthorization ? { destructiveAuthorization } : {}),
      });
      if (!res.ok) {
        if (res.cdpDisabled) return c.json({ error: { code: "CDP_DISABLED", message: "CDP is disabled on this server" } }, 404);
        return c.json(
          {
            error: { code: "CONFIG_INVALID", message: "Desired config failed validation" },
            issues: res.issues,
            warnings: res.warnings,
            ...(res.adapted_from ? { adapted_from: res.adapted_from } : {}),
          },
          400,
        );
      }
      if (preview && !dryRun && !res.receipt.idempotent_replay) return c.body(null, 204);
      c.header("etag", `"${res.receipt.revision}"`);
      c.header("x-archway-config-sha256", res.receipt.content_sha256);
      return c.json({ ok: true, ...res.receipt });
    } catch (err) {
      if (err instanceof ConfigExportSecretError) {
        return c.json({ error: { code: "EXPORT_BLOCKED_RAW_SECRET", message: err.message }, path: err.fieldPath }, 409);
      }
      if (err instanceof ConfigV1ApplyError) {
        return c.json({ error: { code: err.code, message: err.message }, code: err.code }, err.status);
      }
      throw err;
    }
  };
  if (!dryRun) {
    let configReview;
    if (independentReview) {
      if (auditActor?.actorKind !== "person") return c.json({ error: "independent_review_required" }, 403);
      if (!expectedRevision || !expectedPlanHash || !idempotencyKey) return c.json({ error: "config_review_incomplete" }, 400);
      // Check before consuming the warrant. The writer repeats the checks under its transaction lock.
      const preview = await runApply(true);
      if (preview.status !== 204) return preview;
      configReview = {
        expected_revision: expectedRevision,
        plan_hash: expectedPlanHash,
        request_sha256: sha256Hex(canonicalJsonV1({
          workspaceId, actor: auditActor.actorId, config, overlay, prune, expectedRevision, expectedPlanHash, idempotencyKey,
          ...(destructiveAuthorization?.authorized && { authorizeDestructive: true }),
        })),
      };
    }
    return governAdminMutation(
      c,
      deps,
      {
        workspaceId,
        actionType: "connections.config.apply",
        riskTier: "high",
        summary: `Apply workspace config v1 (prune=${prune})`,
        impactPreview: { dry_run: false, prune, authorize_destructive: destructiveAuthorization?.authorized === true, has_expected_plan_hash: expectedPlanHash !== undefined },
        configReview,
        idempotencyKey: configReview ? `cfg_${configReview.request_sha256}` : idempotencyKey,
        ...(auditActor ? { actor: { kind: auditActor.actorKind === "person" ? "person" as const : "agent" as const, id: auditActor.actorId } } : {}),
      },
      runApply,
    );
  }
  return runApply();
}

export function createApp(deps: Deps) {
  const governanceBridge = deps.actionLedgerBridge ?? resolveGovernanceBridge(deps);
  const hasStaticAdminKey = typeof deps.adminKey === "string" && deps.adminKey.trim().length > 0;
  const hasStaticReportKey =
    !deps.consoleOidc &&
    !deps.consoleOidcVerifier &&
    typeof deps.reportKey === "string" &&
    deps.reportKey.trim().length > 0;
  if (deps.consoleOidc && deps.consoleOidcVerifier) {
    throw new Error("Ambiguous admin auth configuration: set consoleOidc or consoleOidcVerifier, not both.");
  }
  if ((deps.consoleOidc || deps.consoleOidcVerifier) && hasStaticAdminKey) {
    throw new Error("Ambiguous admin auth configuration: Console OIDC cannot coexist with static adminKey.");
  }
  if (deps.consoleOidc?.storeScope === "none" || deps.consoleOidcVerifier?.storeScope === "none") {
    throw new Error('Connections Console OIDC does not support storeScope "none".');
  }

  const readinessTimeoutMs = deps.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
  if (!Number.isInteger(readinessTimeoutMs) || readinessTimeoutMs < 100 || readinessTimeoutMs > 15_000) {
    throw new Error("Invalid readinessTimeoutMs (must be integer 100..15000).");
  }

  const sharedOidcVerifier: ConsoleOidcVerifier | null = deps.consoleOidcVerifier
    ? deps.consoleOidcVerifier
    : deps.consoleOidc
      ? createConsoleOidcVerifier(deps.consoleOidc, deps.consoleOidcOptions)
      : null;
  const oidcResolver: ConnectionsAdminSessionResolver | null = sharedOidcVerifier
    ? createConnectionsConsoleOidcResolver(sharedOidcVerifier)
    : null;

  let inflightReadinessProbe: Promise<boolean> | undefined;

  async function probeDatabaseReadiness(): Promise<boolean> {
    if (deps.readinessCheck) {
      return Boolean(await deps.readinessCheck());
    }
    const pgPool =
      deps.pool ??
      (deps.db as unknown as {
        $client?: {
          connect?: () => Promise<{
            query(q: string, p?: readonly unknown[]): Promise<unknown>;
            release(destroy?: boolean): void;
          }>;
        };
      }).$client;
    if (pgPool && typeof pgPool.connect === "function") {
      const client = await pgPool.connect();
      let broken = false;
      try {
        await client.query("BEGIN READ ONLY");
        await client.query("SELECT set_config('statement_timeout', $1, true)", [
          String(READY_STATEMENT_TIMEOUT_MS),
        ]);
        await client.query("SELECT 1");
        await client.query("COMMIT");
        return true;
      } catch {
        broken = true;
        return false;
      } finally {
        client.release(broken);
      }
    }
    await deps.db.execute(sql`SELECT 1`);
    return true;
  }

  function startOrReuseReadinessProbe(): Promise<boolean> {
    if (inflightReadinessProbe) return inflightReadinessProbe;
    const probe = Promise.resolve()
      .then(() => probeDatabaseReadiness())
      .then(
        (ok) => ok === true,
        () => false,
      )
      .finally(() => {
        if (inflightReadinessProbe === probe) inflightReadinessProbe = undefined;
      });
    inflightReadinessProbe = probe;
    return probe;
  }

  async function checkReadinessSingleFlight(): Promise<boolean> {
    const probe = startOrReuseReadinessProbe();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), readinessTimeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([probe, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  type AdminAuthOutcome =
    | { readonly ok: true; readonly principal: ConnectionsAdminPrincipal }
    | { readonly ok: false; readonly response: Response };

  const resolveAdminCaller = async (c: Context): Promise<AdminAuthOutcome> => {
    const dual = rejectDualCredentials(c.req.raw.headers);
    if (!dual.ok) {
      return { ok: false, response: c.json({ error: dual.error }, dual.status) };
    }
    const token = extractBearerToken(c.req.raw.headers);
    if (!token) {
      return { ok: false, response: c.json({ error: "unauthorized" }, 401) };
    }
    if (oidcResolver) {
      const resolved = await oidcResolver(token);
      if (resolved === null) {
        return { ok: false, response: c.json({ error: "unauthorized" }, 401) };
      }
      if (isConnectionsAdminDenial(resolved)) {
        return { ok: false, response: c.json({ error: resolved.error }, resolved.status) };
      }
      return { ok: true, principal: resolved };
    }
    if (hasStaticAdminKey && deps.adminKey && safeEqual(token, deps.adminKey)) {
      return { ok: true, principal: STATIC_ADMIN_PRINCIPAL };
    }
    return { ok: false, response: c.json({ error: "unauthorized" }, 401) };
  };

  const resolveReportCaller = (c: Context): ConnectionsAdminPrincipal | null => {
    if (oidcResolver || !hasStaticReportKey || !deps.reportKey) return null;
    if (c.req.method.toUpperCase() !== "GET") return null;
    if (!ANALYTICS_OVERVIEW_PATH_RE.test(normalizePathNoTrailingSlash(c.req.path))) return null;
    if (!rejectDualCredentials(c.req.raw.headers).ok) return null;
    const token = extractBearerToken(c.req.raw.headers);
    if (!token || !safeEqual(token, deps.reportKey)) return null;
    return REPORT_ONLY_PRINCIPAL;
  };

  const rejectConflictingStoreHeader = (
    c: Context,
    principal: ConnectionsAdminPrincipal,
  ): Response | null => {
    if (principal.allowedTenantIds === "all") return null;
    const rawStoreId = c.req.header("x-store-id");
    if (rawStoreId !== undefined) {
      const trimmed = rawStoreId.trim();
      const normalized = normalizeUuidLower(trimmed) ?? trimmed;
      if (!principal.storeId || normalized !== principal.storeId) {
        return c.json({ error: "forbidden" }, 403);
      }
    }
    return null;
  };

  const rejectConflictingWorkspaceHeaders = (
    c: Context,
    principal: ConnectionsAdminPrincipal,
    target: { readonly id: string; readonly slug?: string },
  ): Response | null => {
    if (principal.allowedTenantIds === "all") return null;
    const targetIdLower = normalizeUuidLower(target.id);
    if (!targetIdLower) return c.json({ error: "forbidden" }, 403);
    for (const headerName of ["x-archway-workspace", "x-archway-workspace-id", "x-workspace-id"] as const) {
      const rawVal = c.req.header(headerName);
      if (rawVal === undefined) continue;
      const trimmed = rawVal.trim();
      if (!trimmed) return c.json({ error: "forbidden" }, 403);
      const asUuid = normalizeUuidLower(trimmed);
      if (asUuid !== null) {
        if (asUuid !== targetIdLower) return c.json({ error: "forbidden" }, 403);
      } else if (!target.slug || trimmed !== target.slug) {
        return c.json({ error: "forbidden" }, 403);
      }
    }
    return rejectConflictingStoreHeader(c, principal);
  };

  const rejectConflictingUuidOnlyHeadersBeforeDb = (
    c: Context,
    principal: ConnectionsAdminPrincipal,
    targetIdLower: string,
  ): Response | null => {
    if (principal.allowedTenantIds === "all") return null;
    for (const headerName of ["x-archway-workspace", "x-archway-workspace-id", "x-workspace-id"] as const) {
      const rawVal = c.req.header(headerName);
      if (rawVal === undefined) continue;
      const trimmed = rawVal.trim();
      if (!trimmed) return c.json({ error: "forbidden" }, 403);
      const asUuid = normalizeUuidLower(trimmed);
      if (asUuid !== null && asUuid !== targetIdLower) {
        return c.json({ error: "forbidden" }, 403);
      }
    }
    return rejectConflictingStoreHeader(c, principal);
  };

  const app = new Hono<Env>();

  app.use("*", async (c, next) => {
    setRequestGovernanceBridge(c, governanceBridge);
    await next();
    if (c.res) {
      c.res = decorateSurfaceResponse(c.req.path, c.res);
    }
  });

  app.notFound((c) => decorateSurfaceResponse(c.req.path, c.json({ error: "not_found" }, 404)));

  // The one place an unexpected error ends. Hono's default prints the error, and a database error carries the failing statement with its parameters: a producer's raw email,
  // phone and name. This handler logs the class and code only, never the message, the request body, the query string or any parameter, and answers with no detail.
  app.onError((err, c) => {
    if (err instanceof TrackingPlanVersionConflict) {
      return decorateSurfaceResponse(c.req.path, c.json({ error: "tracking_plan_version_conflict" }, 409));
    }
    if (err instanceof HTTPException) {
      return decorateSurfaceResponse(c.req.path, err.getResponse());
    }
    // The step that records refusals and attribution facts failed and rolled back. Nothing of the request was stored, so the sender sends it again.
    if (err instanceof AttributionPending) return decorateSurfaceResponse(c.req.path, c.json({ error: "retry" }, 503, { "retry-after": "1" }));
    const line = { level: "error", msg: "request failed", method: c.req.method, path: c.req.path.startsWith("/v1/projects/") ? "/v1/projects/:key/settings" : c.req.path, ...errorFacts(err) };
    if (deps.log) deps.log(line); else process.stderr.write(JSON.stringify(line) + "\n");
    return decorateSurfaceResponse(c.req.path, c.json({ error: "internal_error" }, 500));
  });

  app.get("/healthz", (c) => {
    c.header("x-archway-cdp-enabled", deps.cdpEnabled ? "1" : "0");
    return c.json({ ok: true });
  });
  app.get("/readyz", async (c) => {
    const ready = await checkReadinessSingleFlight();
    return ready
      ? c.json({ ready: true }, 200)
      : c.json({ ready: false, error: "readiness_unavailable" }, 503);
  });
  app.get("/v1/config/schema.json", (c) => {
    c.header("cache-control", "no-store");
    return c.json(getConnectionsConfigJsonSchema());
  });
  app.get("/mcp/manifest", (c) => {
    c.header("cache-control", "no-store");
    return c.json(buildConnectionsMcpManifest());
  });

  const resolveV1WorkspaceHeaderOrQuery = async (
    c: Context,
    principal: ConnectionsAdminPrincipal,
    required: boolean,
  ): Promise<{ readonly ok: true; readonly workspaceId?: string } | { readonly ok: false; readonly res: Response }> => {
    const storeConflict = rejectConflictingStoreHeader(c, principal);
    if (storeConflict) return { ok: false, res: storeConflict };

    const headerWsRaw = c.req.header("x-archway-workspace");
    if (headerWsRaw !== undefined && !headerWsRaw.trim()) {
      return {
        ok: false,
        res:
          principal.allowedTenantIds !== "all"
            ? c.json({ error: "forbidden" }, 403)
            : c.json(
                { error: { code: "WORKSPACE_CONFLICT", message: "X-Archway-Workspace header must not be empty" } },
                400,
              ),
      };
    }
    const headerWs = headerWsRaw?.trim() || undefined;
    const rawQueryValues = c.req.queries("workspace") ?? [];
    const trimmedQueryValues: string[] = [];
    for (const val of rawQueryValues) {
      const trimmed = val.trim();
      if (!trimmed) {
        return {
          ok: false,
          res:
            principal.allowedTenantIds !== "all"
              ? c.json({ error: "forbidden" }, 403)
              : c.json(
                  { error: { code: "WORKSPACE_CONFLICT", message: "workspace query parameter must not be empty" } },
                  400,
                ),
        };
      }
      trimmedQueryValues.push(trimmed);
    }
    const distinctQueryValues = [...new Set(trimmedQueryValues)];
    if (distinctQueryValues.length > 1) {
      return {
        ok: false,
        res:
          principal.allowedTenantIds !== "all"
            ? c.json({ error: "forbidden" }, 403)
            : c.json(
                { error: { code: "WORKSPACE_CONFLICT", message: "Multiple distinct workspace query parameters are not allowed" } },
                400,
              ),
      };
    }
    const queryWs = distinctQueryValues[0];
    if (headerWs && queryWs) {
      const headerUuid = normalizeUuidLower(headerWs);
      const queryUuid = normalizeUuidLower(queryWs);
      const same = headerWs === queryWs || (headerUuid !== null && headerUuid === queryUuid);
      if (!same) {
        return {
          ok: false,
          res:
            principal.allowedTenantIds !== "all"
              ? c.json({ error: "forbidden" }, 403)
              : c.json(
                  { error: { code: "WORKSPACE_CONFLICT", message: "X-Archway-Workspace header and workspace query parameter must match" } },
                  400,
                ),
        };
      }
    }
    const ref = headerWs ?? queryWs;

    if (principal.allowedTenantIds !== "all") {
      if (!ref) {
        if (principal.scope === "store" && principal.tenantId) {
          const expectedIdLower = normalizeUuidLower(principal.tenantId);
          if (!expectedIdLower || !canAccessConnectionsWorkspace(principal, expectedIdLower)) {
            return { ok: false, res: c.json({ error: "forbidden" }, 403) };
          }
          const preConflict = rejectConflictingUuidOnlyHeadersBeforeDb(c, principal, expectedIdLower);
          if (preConflict) return { ok: false, res: preConflict };
          const ws = await resolveWorkspaceById(deps, expectedIdLower);
          if (!ws) return { ok: false, res: c.json({ error: "not_found" }, 404) };
          if (ws.id.toLowerCase() !== expectedIdLower || !canAccessConnectionsWorkspace(principal, ws.id)) {
            return { ok: false, res: c.json({ error: "forbidden" }, 403) };
          }
          const hdrConflict = rejectConflictingWorkspaceHeaders(c, principal, { id: ws.id, slug: ws.slug });
          if (hdrConflict) return { ok: false, res: hdrConflict };
          return { ok: true, workspaceId: ws.id };
        }
        // Org-scoped principal without explicit `X-Archway-Workspace` / `?workspace=`:
        // Resolve every present `x-archway-workspace-id` / `x-workspace-id` header to a canonical
        // workspace UUID, enforce `canAccessConnectionsWorkspace`, and reject any conflict (`403`).
        const observedWorkspaceIds = new Set<string>();
        for (const headerName of ["x-archway-workspace-id", "x-workspace-id"] as const) {
          const rawVal = c.req.header(headerName);
          if (rawVal === undefined) continue;
          const trimmed = rawVal.trim();
          if (!trimmed) return { ok: false, res: c.json({ error: "forbidden" }, 403) };
          if (UUID_RE.test(trimmed)) {
            const idLower = normalizeUuidLower(trimmed)!;
            if (!canAccessConnectionsWorkspace(principal, idLower)) {
              return { ok: false, res: c.json({ error: "forbidden" }, 403) };
            }
            const ws = await resolveWorkspaceById(deps, idLower);
            if (!ws || ws.id.toLowerCase() !== idLower || !canAccessConnectionsWorkspace(principal, ws.id)) {
              return { ok: false, res: c.json({ error: "forbidden" }, 403) };
            }
            observedWorkspaceIds.add(ws.id.toLowerCase());
          } else {
            const ws = await resolveWorkspaceByRef(deps, trimmed, { strictUuidIdOnly: true });
            if (!ws || !canAccessConnectionsWorkspace(principal, ws.id)) {
              return { ok: false, res: c.json({ error: "forbidden" }, 403) };
            }
            observedWorkspaceIds.add(ws.id.toLowerCase());
          }
          if (observedWorkspaceIds.size > 1) {
            return { ok: false, res: c.json({ error: "forbidden" }, 403) };
          }
        }
        if (required) {
          return {
            ok: false,
            res: c.json(
              { error: { code: "WORKSPACE_REQUIRED", message: "Provide target workspace via X-Archway-Workspace header or workspace query parameter" } },
              400,
            ),
          };
        }
        return { ok: true, workspaceId: undefined };
      }

      if (UUID_RE.test(ref)) {
        const refLower = normalizeUuidLower(ref)!;
        if (!canAccessConnectionsWorkspace(principal, refLower)) {
          return { ok: false, res: c.json({ error: "forbidden" }, 403) };
        }
        const preConflict = rejectConflictingUuidOnlyHeadersBeforeDb(c, principal, refLower);
        if (preConflict) return { ok: false, res: preConflict };
        const ws = await resolveWorkspaceById(deps, refLower);
        if (!ws) return { ok: false, res: c.json({ error: "not_found" }, 404) };
        if (ws.id.toLowerCase() !== refLower || !canAccessConnectionsWorkspace(principal, ws.id)) {
          return { ok: false, res: c.json({ error: "forbidden" }, 403) };
        }
        const hdrConflict = rejectConflictingWorkspaceHeaders(c, principal, { id: ws.id, slug: ws.slug });
        if (hdrConflict) return { ok: false, res: hdrConflict };
        return { ok: true, workspaceId: ws.id };
      }

      // Slug (or non-UUID) reference under Console OIDC: zero cross-tenant existence oracle (`403`).
      const ws = await resolveWorkspaceByRef(deps, ref, { strictUuidIdOnly: true });
      if (!ws || !canAccessConnectionsWorkspace(principal, ws.id)) {
        return { ok: false, res: c.json({ error: "forbidden" }, 403) };
      }
      const hdrConflict = rejectConflictingWorkspaceHeaders(c, principal, { id: ws.id, slug: ws.slug });
      if (hdrConflict) return { ok: false, res: hdrConflict };
      return { ok: true, workspaceId: ws.id };
    }

    if (!ref) {
      if (required) {
        return {
          ok: false,
          res: c.json(
            { error: { code: "WORKSPACE_REQUIRED", message: "Provide target workspace via X-Archway-Workspace header or workspace query parameter" } },
            400,
          ),
        };
      }
      return { ok: true, workspaceId: undefined };
    }
    const ws = await resolveWorkspaceByRef(deps, ref);
    if (!ws) return { ok: false, res: c.json({ error: "not_found" }, 404) };
    return { ok: true, workspaceId: ws.id };
  };

  app.get("/v1/config/export", async (c) => {
    const auth = await resolveAdminCaller(c);
    if (!auth.ok) return auth.response;
    const target = await resolveV1WorkspaceHeaderOrQuery(c, auth.principal, true);
    if (!target.ok) return target.res;
    return runWithWorkspaceScope(target.workspaceId!, () => handleConfigV1Export(c, deps, target.workspaceId!));
  });
  app.post("/v1/config/validate", bodyLimit({ maxSize: MAX_ADMIN_BODY_BYTES, onError: adminTooLarge }), async (c) => {
    const auth = await resolveAdminCaller(c);
    if (!auth.ok) return auth.response;
    const target = await resolveV1WorkspaceHeaderOrQuery(c, auth.principal, false);
    if (!target.ok) return target.res;
    return target.workspaceId
      ? runWithWorkspaceScope(target.workspaceId, () => handleConfigV1Validate(c, deps, target.workspaceId))
      : handleConfigV1Validate(c, deps, target.workspaceId);
  });
  app.post("/v1/config/diff", bodyLimit({ maxSize: MAX_ADMIN_BODY_BYTES, onError: adminTooLarge }), async (c) => {
    const auth = await resolveAdminCaller(c);
    if (!auth.ok) return auth.response;
    const target = await resolveV1WorkspaceHeaderOrQuery(c, auth.principal, true);
    if (!target.ok) return target.res;
    return runWithWorkspaceScope(target.workspaceId!, () => handleConfigV1Diff(c, deps, target.workspaceId!));
  });
  app.post("/v1/config/apply", bodyLimit({ maxSize: MAX_ADMIN_BODY_BYTES, onError: adminTooLarge }), async (c) => {
    const auth = await resolveAdminCaller(c);
    if (!auth.ok) return auth.response;
    if (auth.principal.localRole === "read_only") {
      return c.json({ error: "forbidden" }, 403);
    }
    const target = await resolveV1WorkspaceHeaderOrQuery(c, auth.principal, true);
    if (!target.ok) return target.res;
    setRequestGovernanceActor(
      c.req.raw,
      auth.principal.authSource === "console_oidc"
        ? { kind: "person", id: auth.principal.actor }
        : { kind: "agent", id: auth.principal.actor },
    );
    return runWithWorkspaceScope(target.workspaceId!, () =>
      handleConfigV1Apply(c, deps, target.workspaceId!, undefined, auditActorOf(auth.principal), auth.principal),
    );
  });
  // Keep non-GET /v1/config/schema.json and unmatched /v1/config/* routes from falling through into public write-key ingest auth.
  app.all("/v1/config/schema.json", (c) => c.json({ error: "not_found" }, 404));
  app.all("/v1/config", (c) => c.json({ error: "not_found" }, 404));
  app.all("/v1/config/*", (c) => c.json({ error: "not_found" }, 404));

  const importSourceLimiter = new SourceRateLimiter();

  const parseDryRunFlag = (c: Context): { readonly ok: true; readonly dryRun: boolean } | { readonly ok: false } => {
    const raw = c.req.query("dryRun") ?? c.req.query("dry_run");
    if (raw === undefined || raw === "") return { ok: true, dryRun: false };
    const norm = raw.trim().toLowerCase();
    if (norm === "1" || norm === "true") return { ok: true, dryRun: true };
    if (norm === "0" || norm === "false") return { ok: true, dryRun: false };
    return { ok: false };
  };

  const authenticateHttpWriteKeyForImport = async (
    c: Context,
    key: string,
  ): Promise<{ readonly ok: true; readonly workspaceId: string } | { readonly ok: false; readonly response: Response }> => {
    const [source] = await runWithSystemScope(() =>
      deps.db
        .select()
        .from(sources)
        .where(and(eq(sources.keyHash, sha256Hex(key)), isNull(sources.disabledAt)))
        .limit(1),
    );
    if (!source || source.kind !== "http") {
      return { ok: false, response: c.json({ error: "unauthorized" }, 401) };
    }
    // If the caller also provided a workspace header or query parameter, verify it matches the write key's tenant.
    const explicitRefs: string[] = [];
    for (const h of ["x-archway-workspace", "x-archway-workspace-id", "x-workspace-id"] as const) {
      const v = c.req.header(h);
      if (v !== undefined) {
        if (!v.trim()) return { ok: false, response: c.json({ error: "forbidden" }, 403) };
        explicitRefs.push(v.trim());
      }
    }
    for (const q of [...(c.req.queries("workspace") ?? []), ...(c.req.queries("workspace_id") ?? [])]) {
      if (!q.trim()) return { ok: false, response: c.json({ error: "forbidden" }, 403) };
      explicitRefs.push(q.trim());
    }
    if (explicitRefs.length > 0) {
      const targetWsIdLower = source.workspaceId.toLowerCase();
      for (const ref of explicitRefs) {
        if (UUID_RE.test(ref)) {
          if (ref.toLowerCase() !== targetWsIdLower) {
            return { ok: false, response: c.json({ error: "forbidden" }, 403) };
          }
        } else {
          const resolved = await resolveWorkspaceByRef(deps, ref);
          if (!resolved || resolved.id.toLowerCase() !== targetWsIdLower) {
            return { ok: false, response: c.json({ error: "forbidden" }, 403) };
          }
        }
      }
    }
    const gate = await runWithWorkspaceScope(source.workspaceId, () =>
      importSourceLimiter.take(deps.db, source.id, source.rateLimitPerMinute, nowOf(deps)),
    );
    if (gate.disabled) return { ok: false, response: c.json({ error: "unauthorized" }, 401) };
    if (!gate.ok) return { ok: false, response: c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) }) };
    return { ok: true, workspaceId: source.workspaceId };
  };

  const importTooLarge = (c: Context) =>
    c.json({ error: "payload_too_large", max_bytes: MAX_CANONICAL_IMPORT_BODY_BYTES }, 413);

  app.post(
    "/v1/import/canonical-ndjson",
    bodyLimit({ maxSize: MAX_CANONICAL_IMPORT_BODY_BYTES, onError: importTooLarge }),
    async (c) => {
      const dual = rejectDualCredentials(c.req.raw.headers);
      if (!dual.ok) return c.json({ error: dual.error }, dual.status);
      const rawAuthHeader = c.req.header("authorization");
      const rawWriteKeyHeader = c.req.header("x-write-key");
      if (rawAuthHeader !== undefined && rawWriteKeyHeader !== undefined) {
        return c.json({ error: "dual_credentials_rejected" }, 400);
      }

      let workspaceId: string | undefined;

      if (rawWriteKeyHeader !== undefined || rawAuthHeader?.toLowerCase().startsWith("basic ")) {
        const key = rawWriteKeyHeader !== undefined
          ? rawWriteKeyHeader.trim()
          : Buffer.from(rawAuthHeader!.slice(6), "base64").toString("utf8").split(":")[0]?.trim();
        if (!key) return c.json({ error: "unauthorized" }, 401);
        const keyAuth = await authenticateHttpWriteKeyForImport(c, key);
        if (!keyAuth.ok) return keyAuth.response;
        workspaceId = keyAuth.workspaceId;
      } else {
        const adminAuth = await resolveAdminCaller(c);
        if (adminAuth.ok) {
          if (adminAuth.principal.localRole === "read_only") {
            return c.json({ error: "forbidden" }, 403);
          }
          const resolveImportAdminWorkspace = async (): Promise<
            { readonly ok: true; readonly workspaceId: string } | { readonly ok: false; readonly res: Response }
          > => {
            if (adminAuth.principal.allowedTenantIds !== "all") {
              const target = await resolveV1WorkspaceHeaderOrQuery(c, adminAuth.principal, true);
              return target.ok ? { ok: true, workspaceId: target.workspaceId! } : target;
            }
            const extraRefs: string[] = [];
            for (const h of ["x-archway-workspace", "x-archway-workspace-id", "x-workspace-id"] as const) {
              const rawVal = c.req.header(h);
              if (rawVal === undefined) continue;
              if (!rawVal.trim()) {
                return {
                  ok: false,
                  res: c.json({ error: { code: "WORKSPACE_CONFLICT", message: `${h} header must not be empty` } }, 400),
                };
              }
              extraRefs.push(rawVal.trim());
            }
            for (const q of [...(c.req.queries("workspace") ?? []), ...(c.req.queries("workspace_id") ?? [])]) {
              if (!q.trim()) {
                return {
                  ok: false,
                  res: c.json({ error: { code: "WORKSPACE_CONFLICT", message: "workspace query parameter must not be empty" } }, 400),
                };
              }
              extraRefs.push(q.trim());
            }
            if (extraRefs.length === 0) {
              return {
                ok: false,
                res: c.json(
                  { error: { code: "WORKSPACE_REQUIRED", message: "Provide target workspace via X-Archway-Workspace header or workspace query parameter" } },
                  400,
                ),
              };
            }
            const normalizedRefs = extraRefs.map((r) => normalizeUuidLower(r) ?? r);
            if (new Set(normalizedRefs).size > 1) {
              return {
                ok: false,
                res: c.json(
                  { error: { code: "WORKSPACE_CONFLICT", message: "Workspace headers and query parameters must match" } },
                  400,
                ),
              };
            }
            const ws = await resolveWorkspaceByRef(deps, extraRefs[0]!);
            if (!ws) return { ok: false, res: c.json({ error: "not_found" }, 404) };
            return { ok: true, workspaceId: ws.id };
          };
          const target = await resolveImportAdminWorkspace();
          if (!target.ok) return target.res;
          workspaceId = target.workspaceId;
        } else if (adminAuth.response.status === 401) {
          const bearer = extractBearerToken(c.req.raw.headers);
          if (!bearer) return adminAuth.response;
          const keyAuth = await authenticateHttpWriteKeyForImport(c, bearer);
          if (!keyAuth.ok) return keyAuth.response;
          workspaceId = keyAuth.workspaceId;
        } else {
          return adminAuth.response;
        }
      }

      const dryRunParsed = parseDryRunFlag(c);
      if (!dryRunParsed.ok) {
        return c.json({ error: "invalid_query", message: "dryRun must be 1, 0, true, or false" }, 400);
      }

      const rawBody = await c.req.text();
      const parsedBody = parseCanonicalImportRequestBody(c.req.header("content-type"), rawBody);
      if (!parsedBody.ok) {
        return c.json(
          {
            error: parsedBody.error,
            message: parsedBody.message,
            ...(parsedBody.maxRecords !== undefined ? { max_records: parsedBody.maxRecords } : {}),
          },
          parsedBody.status,
        );
      }

      const summary = await importCanonicalItems(deps, parsedBody.items, {
        workspaceId,
        dryRun: dryRunParsed.dryRun,
      });
      return c.json(summary, 200);
    },
  );
  app.all("/v1/import/canonical-ndjson", (c) => c.json({ error: "method_not_allowed" }, 405));
  app.all("/v1/import", (c) => c.json({ error: "not_found" }, 404));
  app.all("/v1/import/*", (c) => c.json({ error: "not_found" }, 404));

  const { flushPendingLinkClicks } = mountPublicLinkRoutes(app, deps);
  app.get("/metrics", async (c) => {
    const auth = await resolveAdminCaller(c);
    if (!auth.ok) return auth.response;
    if (auth.principal.authSource === "console_oidc") {
      const storeConflict = rejectConflictingStoreHeader(c, auth.principal);
      if (storeConflict) return storeConflict;
      if (auth.principal.scope !== "org" || auth.principal.localRole !== "operator") {
        return c.json({ error: "forbidden" }, 403);
      }
    }
    return c.text(await renderMetrics(deps.db, deps.metrics ?? new Metrics(), nowOf(deps)), 200, { "content-type": "text/plain; version=0.0.4" });
  });

  const pub = new Hono<Env>();
  const readJson = async (c: Context<Env>): Promise<unknown | undefined> => {
    if (c.var.hasParsedBody) return c.var.parsedBody;
    try {
      const parsed = await c.req.json();
      c.set("parsedBody", parsed);
      c.set("hasParsedBody", true);
      return parsed;
    } catch {
      c.set("parsedBody", undefined);
      c.set("hasParsedBody", true);
      return undefined;
    }
  };
  /** The answer of the per-source allowance of the minute. An over-cap request is answered 429 and stores no event. */
  const refused = (c: Context<Env>, gate: { ok: boolean; retryAfterSec: number }): Response | undefined =>
    gate.ok ? undefined : c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
  /** The answer that a collection route gives after its step: the result of the slot that the middleware took when it found the source. */
  const admit = (c: Context<Env>): Response | undefined => {
    if (!c.var.slot) throw new Error("the middleware took no slot for a collection route");
    return refused(c, c.var.slot);
  };
  const batchProfiles = httpBatchProfiles(deps.httpBatchProfiles);
  const nativeLimit = bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge });
  // Only header authentication can identify a source before reading a larger upload.
  const deferBatchBody = (c: Context<Env>) => batchProfiles.size > 0 && c.req.method === "POST"
    && ["/v1/b", "/v1/batch"].includes(c.req.path) && !!writeKeyOf(c);
  pub.use("*", (c, next) => deferBatchBody(c) ? next() : nativeLimit(c, next));
  const sourceLimiter = new SourceRateLimiter();
  const readCompressed = async (c: Context<Env>) => {
    const encoding = c.req.header("content-encoding")?.toLowerCase();
    if (encoding && encoding !== "identity") {
      if (encoding !== "gzip" || !["/v1/b", "/v1/batch"].includes(c.req.path)) return c.json({ error: "unsupported_encoding" }, 415);
      const bytes = await readWebhookBytes(c.req.raw.body, MAX_BODY_BYTES);
      if (!bytes) return tooLarge(c);
      try {
        const decoded = await decompress(bytes, { maxOutputLength: MAX_BODY_BYTES });
        c.set("parsedBody", JSON.parse(decoded.toString("utf8")));
        c.set("hasParsedBody", true);
      } catch (err) {
        if (err instanceof Error && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE") return tooLarge(c);
        return c.json({ error: "invalid_batch" }, 400);
      }
    }
  };
  pub.use("*", async (c, next) => {
    const deferred = deferBatchBody(c);
    if (!deferred) {
      const problem = await readCompressed(c);
      if (problem) return problem;
    }
    let key = writeKeyOf(c);
    if (!key) {
      const body = await readJson(c);
      if (body && typeof body === "object" && typeof (body as { writeKey?: unknown }).writeKey === "string") {
        key = (body as { writeKey: string }).writeKey.trim();
      }
    }
    if (!key) return c.json({ error: "unauthorized" }, 401);
    let source: SourceRow | undefined;
    let preloadedPlan: PreloadedTrackingPlan | undefined;
    if (!deps.ingressGuard && c.req.method === "POST") {
      const [authRow] = await runWithSystemScope(() =>
        deps.db
          .select({
            source: sources,
            planId: trackingPlans.id,
            planVersion: trackingPlans.version,
            planMode: trackingPlans.enforcementMode,
            planRules: trackingPlans.rulesJson,
          })
          .from(sources)
          .leftJoin(
            trackingPlans,
            and(eq(trackingPlans.workspaceId, sources.workspaceId), sql`${trackingPlans.status} = 'active'`),
          )
          .where(and(eq(sources.keyHash, sha256Hex(key)), isNull(sources.disabledAt))),
      );
      source = authRow?.source;
      if (authRow) {
        preloadedPlan = {
          loaded: true,
          raw: authRow.planId && authRow.planMode && authRow.planVersion !== null
            ? { id: authRow.planId, version: authRow.planVersion, mode: authRow.planMode, rules: authRow.planRules }
            : undefined,
        };
      }
    } else {
      const [row] = await runWithSystemScope(() =>
        deps.db.select().from(sources).where(and(eq(sources.keyHash, sha256Hex(key)), isNull(sources.disabledAt))),
      );
      source = row;
    }
    if (!source || (source.kind !== "http" && source.kind !== "pixel")) return c.json({ error: "unauthorized" }, 401);
    if (source.name === SHOPIFY_PIXEL_SOURCE_NAME) {
      if (c.req.path !== "/v1/batch") return c.json({ error: "unauthorized" }, 401);
      // A Shopify web pixel runs in a sandbox on the store's own domain, so no list of origins fits. It sends a text/plain
      // body with the key in it and no credentials, which needs no preflight.
      c.header("access-control-allow-origin", "*");
    }
    if (deferred && source.kind === "http" && source.name !== SHOPIFY_PIXEL_SOURCE_NAME) {
      const profile = batchProfiles.get(source.id);
      if (profile) c.set("batchProfile", profile);
    }
    const resolvedSource = source;
    const takeSlot = () => runWithWorkspaceScope(resolvedSource.workspaceId, async () => {
      const gate = await sourceLimiter.take(deps.db, resolvedSource.id, resolvedSource.rateLimitPerMinute, nowOf(deps));
      if (gate.disabled) return c.json({ error: "unauthorized" }, 401);
      c.set("source", resolvedSource);
      if (preloadedPlan) c.set("preloadedPlan", preloadedPlan);
      if (c.req.method === "POST" && collectionPathSet.has(c.req.path)) {
        // A collection route keeps the result and answers after its step has recorded what the request states.
        c.set("slot", gate);
      } else {
        const limited = refused(c, gate);
        if (limited) return limited;
      }
      await next();
    });
    if (deferred && !c.var.batchProfile) {
      return nativeLimit(c, async () => {
        const response = await readCompressed(c) ?? await takeSlot();
        if (response) c.res = response;
      });
    }
    return takeSlot();
  });
  const trustProxy = deps.trustProxy === true;
  const enginePreAuthLimiter = new MemoryRateLimiter();
  const engineShopLimiter = new MemoryRateLimiter();
  const meta = (c: Context) => ({ ip: proxyClientIp(c, trustProxy), userAgent: c.req.header("user-agent"), origin: c.req.header("origin") });
  const summarize = (results: Awaited<ReturnType<typeof ingestRaw>>) => {
    const rejected = results.filter((r) => r.status === "rejected").length;
    const dropped = results.filter((r) => r.status === "dropped_contract").length;
    const quarantined = results.filter((r) => r.status === "quarantined_contract").length;
    const accepted = results.length - rejected - dropped - quarantined;
    return {
      status: rejected < results.length || results.length === 0 ? 202 : 400,
      body: { accepted, rejected, ...(dropped ? { dropped } : {}), ...(quarantined ? { quarantined } : {}), results },
    } as const;
  };
  const eventIdOf = (body: Record<string, unknown>, prefix: string): string =>
    typeof body.event_id === "string" && body.event_id ? body.event_id : typeof body.messageId === "string" && body.messageId ? body.messageId : `${prefix}_${randomUUID()}`;

  const TYPE_DEFAULT_EVENT_NAME: Readonly<Record<string, string>> = {
    page: "page_view",
    screen: "screen_view",
    identify: "identify",
    group: "group",
    alias: "alias",
    consent: "consent_updated",
  };

  const filterWithIngressGuard = (source: SourceRow, raws: unknown[], reqMeta: { userAgent?: string }) => {
    const droppedAt: number[] = [];
    if (!deps.ingressGuard) return { kept: raws, droppedAt, dropped: [] as Array<{ event_id: string | null; status: "dropped_guardrail"; reason: string }> };
    const kept: unknown[] = [];
    const dropped: Array<{ event_id: string | null; status: "dropped_guardrail"; reason: string }> = [];
    for (const [index, raw] of raws.entries()) {
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
      const evType = typeof rec?.type === "string" ? rec.type.trim().toLowerCase() : null;
      const explicitName = typeof rec?.event_name === "string" ? rec.event_name : typeof rec?.event === "string" ? rec.event : null;
      const evName = explicitName ?? (evType && Object.hasOwn(TYPE_DEFAULT_EVENT_NAME, evType) ? TYPE_DEFAULT_EVENT_NAME[evType]! : null);
      const evId = typeof rec?.event_id === "string" ? rec.event_id : typeof rec?.messageId === "string" ? rec.messageId : null;
      const verdict = evaluateIngressGuard(deps.ingressGuard, {
        sourceKind: source.kind,
        userAgent: reqMeta.userAgent,
        eventName: evName,
        eventType: evType,
        eventId: evId,
      });
      if (verdict.allow) kept.push(raw);
      else {
        droppedAt.push(index);
        dropped.push({ event_id: evId, status: "dropped_guardrail", reason: verdict.reason });
      }
    }
    return { kept, dropped, droppedAt };
  };

  // A collection route records what its messages state, then answers with the allowance of its source (the middleware took the slot when it found the source, as on main), then runs the code that it always ran:
  // an over-cap request answers 429 and stores no event, and the body is validated last. The step reads the body as received with its own guarded reads and never changes the answer (it can only fail with 503 when its database work fails). The code after `admit` is main's.
  const attribute = (c: Context<Env>, read: () => { events: unknown[]; consent?: unknown; sentAt?: string; timeBad?: boolean }, reqMeta: { ip?: string; userAgent?: string; origin?: string }) => {
    let found: ReturnType<typeof read> = { events: [] };
    try { found = read(); } catch { /* the step reads nothing of a body that cannot be read */ }
    return attributeRequest(deps, c.var.source, found.events, { ...reqMeta, ...(found.sentAt !== undefined ? { sentAt: found.sentAt } : {}) }, found.consent, found.timeBad);
  };
  const handleTrack = async (c: Context<Env>) => {
    const body = await readJson(c);
    const reqMeta = meta(c);
    await attribute(c, () => ({ events: !body || typeof body !== "object" ? [] : "event" in body && body.event !== null && typeof body.event === "object" ? [body.event] : [body] }), reqMeta);
    const limited = admit(c);
    if (limited) return limited;
    if (!body || typeof body !== "object") return c.json({ error: "invalid_json" }, 400);
    const messages = "event" in body && body.event !== null && typeof body.event === "object"
      ? applyBatchIntegrations([body.event], "integrations" in body ? body.integrations : undefined)
      : [body];
    const { kept, dropped } = filterWithIngressGuard(c.var.source, messages, reqMeta);
    if (kept.length === 0) return c.json({ accepted: 0, rejected: 0, dropped: dropped.length, results: dropped }, 202);
    const s = summarize(await ingestRaw(deps, c.var.source, kept, reqMeta, undefined, c.var.preloadedPlan));
    return c.json(s.body, s.status);
  };
  const handleBatch = async (c: Context<Env>) => {
    let raw: unknown;
    if (c.var.batchProfile) {
      const encoding = c.req.header("content-encoding")?.toLowerCase();
      if (encoding && encoding !== "identity" && encoding !== "gzip") return c.json({ error: "unsupported_encoding" }, 415);
      const upload = await readProfiledBatch(c.req.raw, c.var.batchProfile, encoding === "gzip", MAX_BODY_BYTES, MAX_BATCH_EVENTS);
      if (!upload.ok) return c.json(upload.body, upload.status);
      if ("envelope" in upload) {
        const reqMeta = meta(c);
        if (reqMeta.origin !== undefined && !deps.collectorOrigins?.includes(reqMeta.origin)) return c.json({ error: "forbidden" }, 403);
        for (const part of upload.envelope.parts) await attribute(c, () => readBatch(part), reqMeta);
        const limited = admit(c);
        if (limited) return limited;
        const validated = validateProfiledBatch(upload.envelope);
        if (!validated.ok) return c.json(validated.body, 400);

        const stored: Awaited<ReturnType<typeof ingestRaw>> = [];
        type GuardDrop = ReturnType<typeof filterWithIngressGuard>["dropped"][number];
        const results: Array<GuardDrop | typeof stored[number]> = [];
        for (const body of validated.chunks) {
          const { kept, dropped, droppedAt } = filterWithIngressGuard(c.var.source, body.events, reqMeta);
          const saved = kept.length
            ? await ingestRaw(deps, c.var.source, kept, { ...reqMeta, sentAt: body.sentAt }, body.consent, c.var.preloadedPlan)
            : [];
          stored.push(...saved);
          const ordered: typeof results = [...saved];
          dropped.forEach((drop, i) => ordered.splice(droppedAt[i]!, 0, drop));
          results.push(...ordered);
        }
        const summary = summarize(stored);
        const dropped = (summary.body.dropped ?? 0) + results.length - stored.length;
        return c.json({ ...summary.body, ...(dropped ? { dropped } : {}), results }, summary.status);
      }
      raw = upload.native;
    } else raw = await readJson(c);
    await attribute(c, () => readBatch(raw), meta(c));
    const limited = admit(c);
    if (limited) return limited;
    const body = BatchBody.safeParse(raw);
    if (!body.success) return c.json({ error: "invalid_batch", detail: `events must be an array of 1 to ${MAX_BATCH_EVENTS}` }, 400);
    if (c.var.source.name === SHOPIFY_PIXEL_SOURCE_NAME && body.data.events.length > SHOPIFY_PIXEL_MAX_BATCH_EVENTS) {
      return c.json({ error: "invalid_batch", detail: `events must be an array of 1 to ${SHOPIFY_PIXEL_MAX_BATCH_EVENTS}` }, 400);
    }
    const reqMeta = { ...meta(c), sentAt: body.data.sentAt };
    const { kept, dropped } = filterWithIngressGuard(c.var.source, body.data.events, reqMeta);
    if (kept.length === 0) return c.json({ accepted: 0, rejected: 0, dropped: dropped.length, results: dropped }, 202);
    const s = summarize(await ingestRaw(deps, c.var.source, kept, reqMeta, body.data.consent, c.var.preloadedPlan));
    return c.json({ ...s.body, ...(dropped.length > 0 ? { dropped: (s.body.dropped ?? 0) + dropped.length, results: [...s.body.results, ...dropped] } : {}) }, s.status);
  };
  const handleTyped = (type: "identify" | "page" | "screen" | "group" | "alias" | "consent", eventName: string, prefix: string) => async (c: Context<Env>) => {
    const body = (await readJson(c)) as Record<string, unknown> | undefined;
    const reqMeta = meta(c);
    await attribute(c, () => ({ events: !body || typeof body !== "object" ? [] : [{ ...body, type, event_name: eventName, event_id: eventIdOf(body, prefix) }] }), reqMeta);
    const limited = admit(c);
    if (limited) return limited;
    if (!body || typeof body !== "object") return c.json({ error: "invalid_json" }, 400);
    const raw = { ...body, type, event_name: eventName, event_id: eventIdOf(body, prefix) };
    const { kept, dropped } = filterWithIngressGuard(c.var.source, [raw], reqMeta);
    if (kept.length === 0) return c.json({ accepted: 0, rejected: 0, dropped: dropped.length, results: dropped }, 202);
    const s = summarize(await ingestRaw(deps, c.var.source, kept, reqMeta, undefined, c.var.preloadedPlan));
    return c.json(s.body, s.status);
  };

  const collectMetrics = async (c: Context, source: SourceRow, mode: "single" | "batch" | "backfill", plan?: PreloadedTrackingPlan) => {
    const parsed = parseMetricRequest(source, await readJson(c), mode, nowOf(deps));
    if (!parsed) return c.json({ error: "invalid_metrics" }, 400);
    const reqMeta = mode === "backfill" ? {} : meta(c);
    const { kept, dropped } = filterWithIngressGuard(source, parsed.messages, reqMeta);
    const results = await ingestRaw(deps, parsed.source, kept, reqMeta, undefined, plan);
    const summary = summarize(results);
    const duplicate = results.filter(r => r.status === "duplicate").length;
    return c.json({
      ...summary.body, accepted: summary.body.accepted - duplicate, duplicate,
      dropped: (summary.body.dropped ?? 0) + dropped.length, results: [...results, ...dropped],
    }, summary.status);
  };
  const handleMetrics = (mode: "single" | "batch") => async (c: Context<Env>) => {
    const raw = await readJson(c);
    await attribute(c, () => ({ events: metricAttributionInputs(raw, mode === "single") }), meta(c));
    return admit(c) ?? collectMetrics(c, c.var.source, mode, c.var.preloadedPlan);
  };
  pub.post("/metrics", handleMetrics("single"));
  pub.post("/metrics/batch", handleMetrics("batch"));

  // Canonical endpoints + Segment HTTP Tracking API 1-letter shorthands (/v1/t, /v1/b, /v1/i, /v1/p, /v1/s, /v1/g, /v1/a).
  pub.post("/track", handleTrack);
  pub.post("/t", handleTrack);
  pub.post("/batch", handleBatch);
  pub.post("/b", handleBatch);
  pub.post("/identify", handleTyped("identify", "identify", "identify"));
  pub.post("/i", handleTyped("identify", "identify", "identify"));
  pub.post("/page", handleTyped("page", "page_view", "page"));
  pub.post("/p", handleTyped("page", "page_view", "page"));
  pub.post("/screen", handleTyped("screen", "screen_view", "screen"));
  pub.post("/s", handleTyped("screen", "screen_view", "screen"));
  pub.post("/group", handleTyped("group", "group", "group"));
  pub.post("/g", handleTyped("group", "group", "group"));
  pub.post("/alias", handleTyped("alias", "alias", "alias"));
  pub.post("/a", handleTyped("alias", "alias", "alias"));
  pub.post("/consent", handleTyped("consent", "consent_updated", "consent"));
  const collectionPaths = pub.routes.filter((r) => r.method === "POST").map((r) => "/v1" + r.path);
  const collectionPathSet = new Set(collectionPaths);
  mountPubLinkRoutes(pub, deps);
  const webhookLimiter = new MemoryRateLimiter();
  app.post("/v1/sources/webhooks/:provider/:sourceId", async (c) => {
    const pre = webhookLimiter.take(rateLimitIp(c, trustProxy), ENGINE_PREAUTH_RATE_LIMIT_PER_MIN, nowOf(deps).getTime());
    if (!pre.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(pre.retryAfterSec) });
    const { provider, sourceId } = c.req.param();
    const unauthorized = () => c.json({ error: "unauthorized" }, 401);
    if (!isWebhookProvider(provider) || !UUID_RE.test(sourceId)) return unauthorized();
    const raw = await readWebhookBytes(c.req.raw.body, MAX_BODY_BYTES);
    if (!raw) return tooLarge(c);
    const now = nowOf(deps);
    const verified = await authenticateWebhook(deps, provider, sourceId, c.req.raw.headers, raw, now);
    if (!verified) return unauthorized();
    const { source, payload, occurredAt } = verified;
    return runWithWorkspaceScope(source.workspaceId, async () => {
      // The slot is taken here, directly after the authentication, as on main. What the webhook states is recorded before the answer: an over-cap webhook answers 429 and stores no event, and its statements stay.
      const slot = await sourceLimiter.take(deps.db, source.id, source.rateLimitPerMinute, nowOf(deps));
      if (slot.disabled) return unauthorized();
      // The mapper runs here in a guard of its own, and runs again below as it always did, after the answer of the slot.
      let read: ReturnType<typeof mapWebhook> | undefined;
      try { read = mapWebhook(provider, c.req.header("x-shopify-topic") ?? "", payload, occurredAt, source.id, source.defaultConsentScope); } catch { /* the step reads nothing of a body that the mapper cannot read */ }
      // The body is read as a post of the engine route is: the orders and checkouts that it names, every identity value, its own consent and the consent of its cart, besides the event that the mapper makes of it.
      await attributeWebhook(deps, source, { provider, topic: c.req.header("x-shopify-topic") ?? "", payload, raw, mapped: read && read !== "ignored" ? { event: read.event, scope: read.scope } : undefined, now, occurredAt });
      if (!slot.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(slot.retryAfterSec) });
      const mapped = mapWebhook(provider, c.req.header("x-shopify-topic") ?? "", payload, occurredAt, source.id, source.defaultConsentScope);
      if (!mapped) return c.json({ error: "invalid_webhook" }, 400);
      if (mapped === "ignored") return c.json({ status: "ignored" }, 202);
      const { kept, dropped } = filterWithIngressGuard(source, [mapped.event], meta(c));
      if (dropped.length) return c.json(dropped[0]!, 202);
      const [result] = await ingestRaw(deps, { ...source, defaultConsentScope: mapped.scope }, kept, {});
      if (!result || result.status === "rejected") return c.json({ error: "invalid_event" }, 400);
      return c.json(result.status === "duplicate" ? { ...result, status: "deduplicated" } : result, 202);
    });
  });

  app.post("/v1/sources/engine", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge }), async (c) => {
    const nowMs = nowOf(deps).getTime();
    const preAuthKey = `engine:pre:${rateLimitIp(c, trustProxy)}`;
    const preGate = enginePreAuthLimiter.take(preAuthKey, ENGINE_PREAUTH_RATE_LIMIT_PER_MIN, nowMs);
    if (!preGate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(preGate.retryAfterSec) });
    const shop = c.req.header("x-shopify-shop-domain")?.toLowerCase();
    const raw = await c.req.text();
    const topic = c.req.header("x-shopify-topic")?.toLowerCase() ?? "";
    const unauthorized = () => c.json({ error: "unauthorized" }, 401);
    if (!shop) return unauthorized();
    const [row] = await runWithSystemScope(() =>
      deps.db.select({ source: sources }).from(sources).innerJoin(workspaces, eq(workspaces.id, sources.workspaceId))
        .where(and(eq(workspaces.shopDomain, shop), eq(sources.kind, "engine"), isNull(sources.disabledAt), isNotNull(sources.hmacSecretSealed))).limit(1),
    );
    if (!row?.source.hmacSecretSealed || !verifyShopifyHmac(raw, c.req.header("x-shopify-hmac-sha256"), unseal(row.source.hmacSecretSealed, deps.secretKey, { previousSecretKeys: deps.previousSecretKeys }))) return unauthorized();
    const source = row.source;
    const now = nowOf(deps);
    return runWithWorkspaceScope(source.workspaceId, async () => {
      // The slot of the shop is taken here, directly after the authentication, where main takes it: two posts that overlap at the limit take their slots in the order in which they were authenticated, and the step
      // (which awaits the database) cannot change which of them is admitted. The result is kept and answered after the step.
      const shopGate = engineShopLimiter.take(`engine:shop:${source.workspaceId}:${shop}`, ENGINE_RATE_LIMIT_PER_MIN, nowMs);
      // The body is signed, so the step reads it here: what it states and names is recorded whatever the mapper makes of it (see attributeEnginePost). An over-limit post
      // still answers 429, and its statements stay. Everything below the limit is the code that always ran.
      await attributeEnginePost(deps, source, topic, raw, now);
      if (!shopGate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(shopGate.retryAfterSec) });
      if (!(ENGINE_TOPICS as readonly string[]).includes(topic)) return c.json({ status: "ignored", topic });
      let payload: unknown;
      try { payload = JSON.parse(raw); } catch { return c.json(await recordEngineRejection(deps, source, topic, now, "invalid_json", "invalid_json")); }
      const stale = replayWindowProblem(payload, now, deps.engineReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS);
      if (stale) return c.json(await recordEngineRejection(deps, source, topic, now, "replay_window", stale, extractEngineIds(topic, payload)));
      // Rejections answer 2xx on purpose: the engine retries every non-2xx for days, and a payload that does not map will not map next time either.
      const outcome = await ingestEnginePayload(deps, source, topic, payload, now);
      return outcome.accepted ? c.json(outcome.result, 202) : c.json(outcome.rejection);
    });
  });

  if (deps.cdpEnabled) {
    mountShopperInAppRoutes(app, deps);
    // Before `pub`: the Decision API takes server source keys only and refuses pixel keys.
    mountPublicProfileDecisionRoute(app, deps, sourceLimiter, writeKeyOf);
  } else {
    const cdpOff = (c: Context) => c.json({ error: "cdp_disabled" }, 404);
    app.all("/v1/in-app/eligible", cdpOff);
    app.all("/v1/profiles/decision", cdpOff);
    app.all("/v1/inbox", cdpOff);
    app.all("/v1/inbox/*", cdpOff);
  }

  // Before `pub`, whose write-key check covers every other /v1 path.
  mountSourceConnectorWebhookRoute(app, deps);
  mountShopifyShellBridge(app, deps, sourceLimiter);

  const settingsPath = "/v1/projects/:writeKey/settings";
  if (deps.collectorOrigins?.length) {
    const collectorCors = cors({
      origin: deps.collectorOrigins,
      allowMethods: ["POST"],
      allowHeaders: ["Content-Type", "Authorization", "X-Write-Key", "X-Retry-Count"],
      exposeHeaders: ["Retry-After"],
    });
    for (const path of collectionPaths) app.on(["OPTIONS", "POST"], path, collectorCors);
    app.on(["OPTIONS", "GET"], settingsPath, cors({ origin: deps.collectorOrigins, allowMethods: ["GET"] }));
  }
  app.get(settingsPath, async (c) => {
    c.header("cache-control", "no-store");
    const apiKey = c.req.param("writeKey");
    const [source] = await runWithSystemScope(() =>
      deps.db.select({ id: sources.id, workspaceId: sources.workspaceId, limit: sources.rateLimitPerMinute }).from(sources)
        .where(and(eq(sources.kind, "pixel"), eq(sources.keyHash, sha256Hex(apiKey)), isNull(sources.disabledAt))),
    );
    if (!source) return c.json({ error: "unauthorized" }, 401);
    const gate = await runWithWorkspaceScope(source.workspaceId, () =>
      sourceLimiter.take(deps.db, source.id, source.limit, nowOf(deps)),
    );
    if (gate.disabled) return c.json({ error: "unauthorized" }, 401);
    if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
    return c.json({ integrations: { "Segment.io": { apiKey } }, metrics: { sampleRate: 0 } });
  });
  app.route("/v1", pub);

  // ---- Cron: Vercel cron calls with GET and `Authorization: Bearer $CRON_SECRET`; POST serves other schedulers.
  const cron = async (c: Context) => {
    const auth = c.req.header("authorization") ?? "";
    if (!deps.cronSecret || !safeEqual(auth, `Bearer ${deps.cronSecret}`)) return c.json({ error: "unauthorized" }, 401);
    return c.json(await drain(deps, { maxMillis: 25_000 }));
  };
  app.get("/internal/cron/deliver", cron);
  app.post("/internal/cron/deliver", cron);

  const prune = async (c: Context) => {
    const auth = c.req.header("authorization") ?? "";
    if (!deps.cronSecret || !safeEqual(auth, `Bearer ${deps.cronSecret}`)) return c.json({ error: "unauthorized" }, 401);
    return c.json(await pruneOnce(deps, retentionFromEnv(), { maxBatches: 20 }));
  };
  app.get("/internal/cron/prune", prune);
  app.post("/internal/cron/prune", prune);

  const retlCron = async (c: Context) => {
    const auth = c.req.header("authorization") ?? "";
    if (!deps.cronSecret || !safeEqual(auth, `Bearer ${deps.cronSecret}`)) return c.json({ error: "unauthorized" }, 401);
    return c.json(await runDueRetlSyncs(deps));
  };
  app.get("/internal/cron/retl", retlCron);
  app.post("/internal/cron/retl", retlCron);
  if (deps.cdpEnabled) {
    const cohortCron = async (c: Context) => {
      const auth = c.req.header("authorization") ?? "";
      if (!deps.cronSecret || !safeEqual(auth, `Bearer ${deps.cronSecret}`)) return c.json({ error: "unauthorized" }, 401);
      return c.json(await runDueCohortSyncs(deps));
    };
    app.get("/internal/cron/cohorts", cohortCron);
    app.post("/internal/cron/cohorts", cohortCron);
  }

  const studio = createStudioRouter({ frameAncestors: deps.studioFrameAncestors });
  app.all("/studio", (c) => studio.fetch(c.req.raw));
  app.all("/studio/*", (c) => studio.fetch(c.req.raw));
  app.get("/admin/money", () => moneyPage());
  app.route("/admin/v1", adminApp(deps, {
    backfillMetrics: (c, source) => collectMetrics(c, source, "backfill"),
    resolveAdminCaller,
    resolveReportCaller,
    rejectConflictingStoreHeader,
    rejectConflictingWorkspaceHeaders,
    rejectConflictingUuidOnlyHeadersBeforeDb,
    strictUuidIdOnly: Boolean(oidcResolver),
    governanceBridge,
  }));
  return Object.assign(app, {
    flushLinks: flushPendingLinkClicks,
    flushPendingLinkClicks,
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------

const SourceId = z.uuid().toLowerCase();
const SourceIds = z.array(SourceId).min(1).transform((ids) => [...new Set(ids)]);
const EventFilter = z.strictObject({
  source_ids: SourceIds.optional(),
  include: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  when: FilterInputSchema.optional(),
});
const DestinationInput = z.object({
  type: z.string().min(1),
  name: z.string().min(1).max(128),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  event_filter: EventFilter.optional(),
  consent_category: z.enum(["marketing", "analytics"]).nullable().optional(),
  test_mode: z.boolean().optional(),
  credential_ref: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, "credential_ref must contain only letters, digits, underscores, or hyphens").nullable().optional(),
  retry_window_hours: z.number().int().min(1).max(24 * 14).optional(),
});

const FilterPatch = EventFilter.extend({ source_ids: SourceIds.nullish() });
const DestinationPatch = DestinationInput.partial().extend({
  event_filter: FilterPatch.optional(),
  expected_updated_at: z.string().datetime({ offset: true }).optional(),
});

const SAMPLE_PURCHASE = (now: Date) => ({
  event_id: `test_${randomUUID()}`, event_name: "purchase", occurred_at: now.toISOString(), source: "server", environment: "test",
  identity: { instance_id: "test-client", user_id: "test-customer" }, traits: { email: "test.shopper@example.com", phone: "+15555550123", first_name: "Test", last_name: "Shopper", country: "US", postal_code: "10001" },
  context: { page_url: "https://shop.example/thank-you", user_agent: "Mozilla/5.0 (test)", ip: "203.0.113.7", click_ids: { ga: "GA1.1.1000000001.1700000000" } },
  consent: { scope: "marketing" }, properties: { order_id: `test-${Date.now()}`, currency: "USD", value_minor: 1999, revenue_minor: 1999, order_total_minor: 2199, tax_minor: 200, items: [{ item_id: "sku-1", quantity: 1, price_minor: 1999, name: "Test item" }] },
});

type AdminAppHelpers = {
  readonly backfillMetrics: (c: Context, source: SourceRow) => Promise<Response>;
  readonly resolveAdminCaller: (c: Context) => Promise<
    | { readonly ok: true; readonly principal: ConnectionsAdminPrincipal }
    | { readonly ok: false; readonly response: Response }
  >;
  readonly resolveReportCaller: (c: Context) => ConnectionsAdminPrincipal | null;
  readonly rejectConflictingStoreHeader: (c: Context, principal: ConnectionsAdminPrincipal) => Response | null;
  readonly rejectConflictingWorkspaceHeaders: (
    c: Context,
    principal: ConnectionsAdminPrincipal,
    target: { readonly id: string; readonly slug?: string },
  ) => Response | null;
  readonly rejectConflictingUuidOnlyHeadersBeforeDb: (
    c: Context,
    principal: ConnectionsAdminPrincipal,
    targetIdLower: string,
  ) => Response | null;
  readonly strictUuidIdOnly: boolean;
  readonly governanceBridge: ActionLedgerBridge;
};

function adminApp(deps: Deps, helpers: AdminAppHelpers) {
  const admin = new Hono();
  const principalByRequest = new WeakMap<Request, ConnectionsAdminPrincipal>();
  const guardedWorkspaceRequests = new WeakSet<Request>();
  const getAuditActor = (c: Context): ConfigAuditActor | undefined => {
    const p = principalByRequest.get(c.req.raw);
    return p ? auditActorOf(p) : undefined;
  };

  const adminBodyLimit = bodyLimit({ maxSize: MAX_ADMIN_BODY_BYTES, onError: adminTooLarge });
  const adminBulkBodyLimit = bodyLimit({ maxSize: MAX_ADMIN_BULK_BODY_BYTES, onError: adminBulkTooLarge });
  admin.use("*", (c, next) => (ADMIN_BULK_BODY_PATH.test(c.req.path) ? adminBulkBodyLimit : adminBodyLimit)(c, next));
  admin.use("*", async (c, next) => {
    const auth = await helpers.resolveAdminCaller(c);
    if (!auth.ok) {
      const reportPrincipal = helpers.resolveReportCaller(c);
      if (!reportPrincipal) return auth.response;
      principalByRequest.set(c.req.raw, reportPrincipal);
      await next();
      return;
    }
    principalByRequest.set(c.req.raw, auth.principal);
    setRequestGovernanceActor(
      c.req.raw,
      auth.principal.authSource === "console_oidc"
        ? { kind: "person", id: auth.principal.actor }
        : { kind: "agent", id: auth.principal.actor },
    );
    if (auth.principal.allowedTenantIds !== "all") {
      const storeConflict = helpers.rejectConflictingStoreHeader(c, auth.principal);
      if (storeConflict) return storeConflict;
      const method = c.req.method.toUpperCase();
      const normPath = normalizePathNoTrailingSlash(c.req.path);
      if (
        auth.principal.localRole === "read_only" &&
        method !== "GET" &&
        method !== "HEAD" &&
        !(method === "POST" && READ_ONLY_ADMIN_POST_RE.test(normPath)) &&
        !(deps.workspaceMcpEnabled && method === "POST" && WORKSPACE_MCP_RE.test(normPath))
      ) {
        return c.json({ error: "forbidden" }, 403);
      }
    }
    await next();
  });

  const guardWorkspaceRequest = async (c: Context, next: () => Promise<void>) => {
    if (guardedWorkspaceRequests.has(c.req.raw)) {
      await next();
      return;
    }
    guardedWorkspaceRequests.add(c.req.raw);
    const principal = principalByRequest.get(c.req.raw);
    if (!principal) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const wsRef = c.req.param("ws");
    if (principal.allowedTenantIds === "all") {
      if (wsRef) {
        if (UUID_RE.test(wsRef)) {
          await runWithWorkspaceScope(normalizeUuidLower(wsRef)!, () => next());
          return;
        }
        const w = await workspaceOf(wsRef);
        if (w) {
          await runWithWorkspaceScope(w.id, () => next());
          return;
        }
      }
      await next();
      return;
    }
    if (!wsRef) return c.json({ error: "forbidden" }, 403);

    if (UUID_RE.test(wsRef)) {
      const wsLower = normalizeUuidLower(wsRef)!;
      if (!canAccessConnectionsWorkspace(principal, wsLower)) {
        return c.json({ error: "forbidden" }, 403);
      }
      const preConflict = helpers.rejectConflictingUuidOnlyHeadersBeforeDb(c, principal, wsLower);
      if (preConflict) return preConflict;
      const hasNonUuidWorkspaceHeader = (
        ["x-archway-workspace", "x-archway-workspace-id", "x-workspace-id"] as const
      ).some((headerName) => {
        const rawVal = c.req.header(headerName);
        return rawVal !== undefined && normalizeUuidLower(rawVal.trim()) === null;
      });
      if (hasNonUuidWorkspaceHeader) {
        const w = await resolveWorkspaceById(deps, wsLower);
        if (!w || w.id.toLowerCase() !== wsLower || !canAccessConnectionsWorkspace(principal, w.id)) {
          return c.json({ error: "forbidden" }, 403);
        }
        const conflict = helpers.rejectConflictingWorkspaceHeaders(c, principal, {
          id: w.id,
          slug: w.slug,
        });
        if (conflict) return conflict;
      }
      await runWithWorkspaceScope(wsLower, () => next());
      return;
    }

    // Slug (or non-UUID) workspace ref: resolve and verify against `allowedTenantIds` with zero existence oracle (`403`).
    const w = await resolveWorkspaceByRef(deps, wsRef, { strictUuidIdOnly: true });
    if (!w || !canAccessConnectionsWorkspace(principal, w.id)) {
      return c.json({ error: "forbidden" }, 403);
    }
    const conflict = helpers.rejectConflictingWorkspaceHeaders(c, principal, {
      id: w.id,
      slug: w.slug,
    });
    if (conflict) return conflict;
    await runWithWorkspaceScope(w.id, () => next());
  };

  const workspaceMcpPath = "/workspaces/:ws/mcp";
  if (deps.workspaceMcpEnabled) {
    // Reject keys and slugs before the normal guard can resolve a slug with system privileges.
    admin.use(workspaceMcpPath, async (c, next) => {
      const caller = principalByRequest.get(c.req.raw);
      if (caller?.authSource !== "console_oidc" || !UUID_RE.test(c.req.param("ws"))) {
        return c.json({ error: "forbidden" }, 403);
      }
      await next();
    });
  }
  admin.use("/workspaces/:ws", guardWorkspaceRequest);
  admin.use("/workspaces/:ws/*", guardWorkspaceRequest);

  // Bulk contact downloads require the same operator authority as Studio's export action.
  for (const resource of ["lists/:listId", "audiences/:audienceId", "suppressions"]) {
    admin.use(`/workspaces/:ws/cdp/${resource}/export.csv`, async (c, next) => {
      const caller = principalByRequest.get(c.req.raw);
      if (caller?.localRole !== "operator") return c.json({ error: "forbidden" }, 403);
      if (
        caller.authSource === "console_oidc" &&
        (caller.actorKind !== "person" || (caller.orgRole !== "owner" && caller.orgRole !== "admin"))
      ) {
        return c.json({ error: "forbidden" }, 403);
      }
      await next();
    });
  }

  const adapterOf = (type: string) => (Object.hasOwn(deps.adapters, type) ? deps.adapters[type] : undefined);
  const workspaceOf = async (ref: string) => {
    if (UUID_RE.test(ref)) {
      const expectedIdLower = normalizeUuidLower(ref)!;
      const ws = await resolveWorkspaceByRef(deps, expectedIdLower, {
        strictUuidIdOnly: helpers.strictUuidIdOnly,
      });
      return ws && ws.id.toLowerCase() === expectedIdLower ? ws : undefined;
    }
    return resolveWorkspaceByRef(deps, ref, { strictUuidIdOnly: helpers.strictUuidIdOnly });
  };
  const destOf = async (workspaceId: string, id: string): Promise<DestinationRow | undefined> => {
    if (!UUID_RE.test(id)) return undefined;
    const [d] = await deps.db.select().from(destinations).where(and(eq(destinations.id, id), eq(destinations.workspaceId, workspaceId)));
    return d;
  };
  const view = (d: DestinationRow) => ({ id: d.id, type: d.type, name: d.name, enabled: d.enabled, config: d.config, event_filter: d.eventFilter, consent_category: d.consentCategory, test_mode: d.testMode, credential_ref: d.credentialRef, needs_reauth: d.needsReauthAt !== null, paused_reason: d.pausedReason, retry_window_hours: d.retryWindowHours, updated_at: d.updatedAt });

  admin.get("/config/schema.json", (c) => {
    c.header("cache-control", "no-store");
    return c.json(getConnectionsConfigJsonSchema());
  });
  admin.get("/mcp/manifest", (c) => {
    c.header("cache-control", "no-store");
    return c.json(buildConnectionsMcpManifest());
  });
  admin.get("/destinations/catalog", (c) => c.json({ destinations: Object.values(deps.adapters).map((a) => describeAdapter(a)) }));

  admin.post("/workspaces", async (c) => {
    const principal = principalByRequest.get(c.req.raw);
    if (!principal) return c.json({ error: "unauthorized" }, 401);
    if (principal.authSource === "console_oidc") {
      return c.json({ error: "forbidden" }, 403);
    }
    const b = z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/), name: z.string().min(1), shop_domain: z.string().optional() }).safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues }, 400);
    const [w] = await runWithSystemScope(() =>
      deps.db.insert(workspaces).values({ slug: b.data.slug, name: b.data.name, shopDomain: b.data.shop_domain?.toLowerCase() ?? null }).onConflictDoNothing().returning(),
    );
    return w ? c.json(w, 201) : c.json({ error: "conflict" }, 409);
  });
  admin.get("/workspaces", async (c) => {
    const principal = principalByRequest.get(c.req.raw);
    if (!principal) return c.json({ error: "unauthorized" }, 401);
    if (principal.allowedTenantIds !== "all") {
      if (principal.allowedTenantIds.length === 0) return c.json([]);
      return c.json(
        await runWithSystemScope(() =>
          deps.db.select().from(workspaces).where(inArray(workspaces.id, [...principal.allowedTenantIds])),
        ),
      );
    }
    return c.json(await runWithSystemScope(() => deps.db.select().from(workspaces)));
  });

  admin.get("/workspaces/:ws/tracking-plans", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return c.json({ tracking_plans: await listTrackingPlans(deps, w.id) });
  });
  admin.put("/workspaces/:ws/tracking-plans", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const plan = parseTrackingPlan(await c.req.json().catch(() => null));
    if (!plan) return c.json({ error: "invalid_tracking_plan" }, 400);
    const auditActor = getAuditActor(c);
    return governAdminMutation(
      c,
      deps,
      {
        workspaceId: w.id,
        actionType: "connections.tracking_plan.put",
        riskTier: plan.enforcement_mode === "drop" || plan.rules.sources?.some((s) => s.enforcement_mode === "drop") ? "high" : "medium",
        summary: `Update tracking plan ${plan.name} (${plan.status})`,
        impactPreview: {
          name: plan.name, status: plan.status, event_rule_count: Object.keys(plan.rules.events).length,
          allow_unlisted_events: plan.rules.allow_unlisted_events,
          ...(plan.rules.versions && { version_count: Object.keys(plan.rules.versions).length, source_count: plan.rules.sources?.length ?? 0 }),
        },
        ...(auditActor ? { actor: { kind: auditActor.actorKind === "person" ? "person" as const : "agent" as const, id: auditActor.actorId } } : {}),
      },
      async () => {
        const saved = await putTrackingPlan(deps, w.id, plan);
        return saved ? c.json(saved) : c.json({ error: "tracking_plan_limit" }, 409);
      },
    );
  });
  admin.get("/workspaces/:ws/tracking-plans/violations", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const limit = parseQueryInt(c.req.query("limit"), { min: 1, max: MAX_TRACKING_VIOLATIONS });
    if (!limit.ok) return c.json({ error: "invalid_limit" }, 400);
    const review = c.req.query("review");
    if (review === "open") return c.json(await reviewQuarantine(deps, w.id, limit.value ?? 50));
    if (review !== undefined) return c.json({ error: "invalid_review" }, 400);
    return c.json({ violations: await listTrackingViolations(deps, w.id, limit.value ?? 50) });
  });

  admin.post("/workspaces/:ws/sources/:id/metrics/backfill", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("id");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const [source] = await deps.db.select().from(sources).where(and(
      eq(sources.workspaceId, w.id), eq(sources.id, id), eq(sources.kind, "http"), isNull(sources.disabledAt),
    ));
    if (!source) return c.json({ error: "not_found" }, 404);
    try {
      return await helpers.backfillMetrics(c, source);
    } catch (error) {
      if (error instanceof MetricHistoryBusy) return c.json({ error: "audiences_busy" }, 503, { "retry-after": "5" });
      throw error;
    }
  });

  admin.post("/workspaces/:ws/sources", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const b = z.object({
      kind: z.enum(["http", "engine", "pixel", ...WEBHOOK_PROVIDERS, ...CONNECTOR_SOURCE_KINDS]),
      name: z.string().min(1),
      default_consent_scope: z.enum(["marketing", "analytics", "denied", "unknown"]).optional(),
      environment: z.enum(["test", "preview", "production"]).optional(),
      rate_limit_per_minute: z.number().int().min(1).max(MAX_SOURCE_RATE_LIMIT_PER_MINUTE).optional(),
      hmac_secret: z.string().min(16).max(4096).optional(),
    }).safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues }, 400);
    const { kind, hmac_secret: supplied } = b.data;
    const id = randomUUID();
    const key = kind === "http" || kind === "pixel" ? newWriteKey() : null;
    const hmac = kind === "engine" ? supplied ?? newWriteKey().key : null;
    let sealed = hmac ? seal(hmac, deps.secretKey) : null;
    let keyHash = key?.hash ?? null;
    if (isWebhookProvider(kind)) {
      if (!supplied?.trim()) return c.json({ error: "hmac_secret_required" }, 400);
      sealed = seal(supplied, deps.secretKey, { aad: webhookAad(w.id, id, kind) });
      keyHash = `webhook:${sha256Hex(supplied)}`;
    }
    const connectorProvider = connectorProviderOfKind(kind);
    if (connectorProvider) {
      if (!supplied?.trim()) return c.json({ error: "hmac_secret_required" }, 400);
      if (connectorProvider === "meta_lead_ads" && supplied.includes("::")) {
        const sepAt = supplied.indexOf("::");
        if (sepAt === 0 || sepAt + 2 >= supplied.length) {
          return c.json({ error: "invalid_hmac_secret" }, 400);
        }
      }
      sealed = seal(supplied, deps.secretKey, { aad: connectorAad(w.id, id, connectorProvider) });
      keyHash = `connector:${connectorProvider}:${sha256Hex(`${w.id}:${id}:${supplied}`)}`;
    }
    const environment = b.data.environment ?? "production";
    const [s] = await deps.db.transaction(async tx => {
      await checkWebsiteSourceChange(tx, w.id, { environment });
      return tx.insert(sources).values({
        id, workspaceId: w.id, kind, name: b.data.name, keyPrefix: key?.prefix ?? null, keyHash, hmacSecretSealed: sealed,
        defaultConsentScope: b.data.default_consent_scope ?? "unknown", environment, rateLimitPerMinute: b.data.rate_limit_per_minute ?? DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE,
      }).onConflictDoNothing().returning();
    });
    if (!s) return c.json({ error: "conflict" }, 409);
    return c.json({ id: s.id, kind: s.kind, name: s.name, default_consent_scope: s.defaultConsentScope, ...(key ? { write_key: key.key } : {}), ...(hmac ? { hmac_secret: hmac } : {}) }, 201);
  });
  admin.get("/workspaces/:ws/sources", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rows = await deps.db.select().from(sources).where(eq(sources.workspaceId, w.id));
    return c.json(rows.map((s) => ({ id: s.id, kind: s.kind, name: s.name, key_prefix: s.keyPrefix, default_consent_scope: s.defaultConsentScope, environment: s.environment, rate_limit_per_minute: s.rateLimitPerMinute, disabled: s.disabledAt !== null })));
  });
  admin.patch("/workspaces/:ws/sources/:id", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const sourceId = c.req.param("id");
    if (!w || !UUID_RE.test(sourceId)) return c.json({ error: "not_found" }, 404);
    const [existing] = await deps.db.select().from(sources).where(and(eq(sources.id, sourceId), eq(sources.workspaceId, w.id))).limit(1);
    if (!existing) return c.json({ error: "not_found" }, 404);
    if (existing.kind === "reverse_etl" || existing.name.startsWith("__archway_")) return c.json({ error: "system_source_not_mutable" }, 400);
    const b = z.strictObject({
      rate_limit_per_minute: z.number().int().min(1).max(MAX_SOURCE_RATE_LIMIT_PER_MINUTE).optional(),
      default_consent_scope: z.enum(["marketing", "analytics", "denied", "unknown"]).optional(),
      environment: z.enum(["test", "preview", "production"]).optional(),
      disabled: z.boolean().optional(),
    }).safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues }, 400);
    if (Object.keys(b.data).length === 0) return c.json({ error: "invalid_body" }, 400);
    const { disabled } = b.data;
    const disableAt = deps.now ? sql`${nowOf(deps).toISOString()}::timestamptz` : sql`clock_timestamp()`;
    const [s] = await deps.db.transaction(async tx => {
      await checkWebsiteSourceChange(tx, w.id, { id: existing.id, ...b.data });
      return tx.update(sources).set({
        rateLimitPerMinute: b.data.rate_limit_per_minute,
        defaultConsentScope: b.data.default_consent_scope,
        environment: b.data.environment,
        disabledAt: disabled === undefined ? undefined : disabled ? sql`coalesce(${sources.disabledAt}, ${disableAt})` : null,
      }).where(and(eq(sources.id, existing.id), eq(sources.workspaceId, w.id))).returning();
    });
    if (!s) return c.json({ error: "not_found" }, 404);
    return c.json({ id: s.id, kind: s.kind, name: s.name, key_prefix: s.keyPrefix, default_consent_scope: s.defaultConsentScope, environment: s.environment, rate_limit_per_minute: s.rateLimitPerMinute, disabled: s.disabledAt !== null });
  });
  admin.post("/workspaces/:ws/sources/:id/credentials", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const sourceId = c.req.param("id");
    if (!w || !UUID_RE.test(sourceId)) return c.json({ error: "not_found" }, 404);
    const [existing] = await deps.db.select().from(sources).where(and(eq(sources.id, sourceId), eq(sources.workspaceId, w.id))).limit(1);
    if (!existing) return c.json({ error: "not_found" }, 404);
    if (existing.kind === "reverse_etl" || existing.name.startsWith("__archway_")) {
      return c.json({ error: "system_source_not_rotatable" }, 400);
    }
    const rawBody = await c.req.text();
    let parsedJson: unknown = {};
    if (rawBody.trim().length > 0) {
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return c.json({ error: "invalid_json" }, 400);
      }
    }
    const body = z.strictObject({ hmac_secret: z.string().min(16).max(4096).optional() }).safeParse(parsedJson);
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const key = existing.kind === "http" || existing.kind === "pixel" ? newWriteKey() : null;
    const hmac = existing.kind === "engine" ? body.data.hmac_secret ?? newWriteKey().key : null;
    let sealed = hmac ? seal(hmac, deps.secretKey) : null;
    let keyHash = key?.hash ?? null;
    if (isWebhookProvider(existing.kind)) {
      if (!body.data.hmac_secret?.trim()) return c.json({ error: "hmac_secret_required" }, 400);
      sealed = seal(body.data.hmac_secret, deps.secretKey, { aad: webhookAad(w.id, existing.id, existing.kind) });
      keyHash = `webhook:${sha256Hex(body.data.hmac_secret)}`;
    }
    const connectorProvider = connectorProviderOfKind(existing.kind);
    if (connectorProvider) {
      if (!body.data.hmac_secret?.trim()) return c.json({ error: "hmac_secret_required" }, 400);
      sealed = seal(body.data.hmac_secret, deps.secretKey, { aad: connectorAad(w.id, existing.id, connectorProvider) });
      keyHash = `connector:${connectorProvider}:${sha256Hex(`${w.id}:${existing.id}:${body.data.hmac_secret}`)}`;
    }
    try {
      const [updated] = await deps.db.update(sources).set({
        keyPrefix: key?.prefix ?? null,
        keyHash,
        hmacSecretSealed: sealed,
      }).where(and(eq(sources.id, existing.id), eq(sources.workspaceId, w.id))).returning();
      return c.json({
        id: updated!.id,
        kind: updated!.kind,
        name: updated!.name,
        key_prefix: updated!.keyPrefix,
        ...(key ? { write_key: key.key } : {}),
        ...(hmac ? { hmac_secret: hmac } : {}),
      });
    } catch (err) {
      const pgCode = errorFacts(err).code ?? errorFacts(err).cause_code;
      if (pgCode === "23505") return c.json({ error: "conflict" }, 409);
      throw err;
    }
  });

  admin.get("/workspaces/:ws/destinations", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return c.json((await deps.db.select().from(destinations).where(eq(destinations.workspaceId, w.id))).map(view));
  });
  const validateConfig = (type: string, config: Record<string, unknown>, changed = true) => {
    const adapter = adapterOf(type);
    if (!adapter) return { ok: false as const, error: `unknown destination type ${type}` };
    if (Object.hasOwn(config, "money") && !supportsMoney(adapter)) return { ok: false as const, error: "unsupported_money_destination" };
    const hasTransform = Object.hasOwn(config, "transform") && config.transform !== undefined;
    let validatedTransform: unknown;
    if (hasTransform) {
      const parsedT = parseTransformSpec(config.transform);
      if (!parsedT.ok) {
        return { ok: false as const, error: "invalid config", issues: parsedT.issues.map((i) => ({ path: `transform.${i.path}`, message: i.message })) };
      }
      try {
        const compiled = compileTransformPipeline(parsedT.spec, { wasmModules: deps.transformWasmModules });
        void compiled.dispose();
      } catch (e) {
        if (e instanceof TransformSpecError) {
          return { ok: false as const, error: "invalid config", issues: e.issues.map((i) => ({ path: `transform.${i.path}`, message: i.message })) };
        }
        return { ok: false as const, error: "invalid config", issues: [{ path: "transform", message: "transform validation failed" }] };
      }
      validatedTransform = parsedT.spec;
    }
    const { transform: _ignoredTransform, ...adapterConfigRaw } = config;
    const r = adapter.configSchema.safeParse(adapterConfigRaw);
    if (!r.success) return { ok: false as const, error: "invalid config", issues: r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) };
    const problem = changed ? adapter.configProblem?.(r.data as never) : undefined;
    if (problem) return { ok: false as const, error: "invalid config", issues: [{ path: "", message: problem }] };
    const data = r.data as Record<string, unknown>;
    return { ok: true as const, data: hasTransform ? { ...data, transform: validatedTransform } : data };
  };
  const routableSources = async (tx: Deps, workspaceId: string, ids: string[]) => {
    const rows = await tx.db.select({ id: sources.id }).from(sources)
      .leftJoin(retlSyncRetirements, and(
        eq(retlSyncRetirements.workspaceId, sources.workspaceId), eq(retlSyncRetirements.sourceId, sources.id),
      ))
      .where(and(eq(sources.workspaceId, workspaceId), inArray(sources.id, ids), isNull(retlSyncRetirements.syncId)));
    return rows.length === ids.length;
  };
  // Check after acquiring the same workspace lock used to retire a sync.
  const checkBindings = async (tx: Deps, workspaceId: string, ids?: string[] | null) => {
    if (ids && !await routableSources(tx, workspaceId, ids)) {
      throw new HTTPException(400, { res: Response.json({ error: "invalid_source_ids" }, { status: 400 }) });
    }
  };
  admin.post("/workspaces/:ws/destinations", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const b = DestinationInput.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues }, 400);
    const config = b.data.config ?? {};
    const v = validateConfig(b.data.type, config);
    if (!v.ok) return c.json(v, 400);
    const [d] = await changeDestinations(deps, w.id, async tx => {
      await checkBindings(tx, w.id, b.data.event_filter?.source_ids);
      return tx.db.insert(destinations).values({
        workspaceId: w.id, type: b.data.type, name: b.data.name, enabled: b.data.enabled ?? false, config: v.data,
        eventFilter: destinationFilter(b.data.type, b.data.enabled ?? false, nowOf(tx), b.data.event_filter ?? {}),
        consentCategory: b.data.consent_category ?? null,
        testMode: b.data.test_mode ?? false, credentialRef: b.data.credential_ref ?? null, retryWindowHours: b.data.retry_window_hours ?? 24,
      }).onConflictDoNothing().returning();
    });
    return d ? c.json(view(d), 201) : c.json({ error: "conflict" }, 409);
  });
  admin.patch("/workspaces/:ws/destinations/:id", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const d = w ? await destOf(w.id, c.req.param("id")) : undefined;
    if (!w || !d) return c.json({ error: "not_found" }, 404);
    const b = DestinationPatch.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues }, 400);
    const config = b.data.config ?? d.config;
    const v = validateConfig(d.type, config, b.data.config !== undefined);
    if (!v.ok) return c.json(v, 400);
    const expectedUpdatedMs = b.data.expected_updated_at !== undefined ? Date.parse(b.data.expected_updated_at) : null;
    const outcome = await changeDestinations(deps, w.id, async (tx, current) => {
      const before = current.find(row => row.id === d.id);
      if (!before) return { kind: "not_found" as const };
      await checkBindings(tx, w.id, b.data.event_filter?.source_ids);
      if (before.eventFilter.rehearsal === "warehouse") {
        const [retired] = await tx.db.select({ id: retlSyncRetirements.syncId }).from(retlSyncRetirements)
          .where(and(eq(retlSyncRetirements.workspaceId, w.id), eq(retlSyncRetirements.destinationId, d.id)));
        if (retired) throw new HTTPException(409, { res: Response.json({ error: "retired_destination" }, { status: 409 }) });
      }
      const beforeUpdatedMs = new Date(before.updatedAt).getTime();
      if (expectedUpdatedMs !== null && beforeUpdatedMs !== expectedUpdatedMs) {
        return { kind: "conflict" as const, currentUpdatedAt: new Date(before.updatedAt).toISOString() };
      }
      const nextUpdatedAt = new Date(Math.max(nowOf(deps).getTime(), beforeUpdatedMs + 1));
      const filter = destinationFilter(before.type, b.data.enabled ?? before.enabled, nowOf(tx), b.data.event_filter ?? before.eventFilter, before.eventFilter);
      const [u] = await tx.db.update(destinations).set({
        ...(b.data.name !== undefined ? { name: b.data.name } : {}), ...(b.data.enabled !== undefined ? { enabled: b.data.enabled } : {}), ...(b.data.config !== undefined ? { config: preserveMoney(before, v.data) } : {}),
        eventFilter: filter, ...(b.data.consent_category !== undefined ? { consentCategory: b.data.consent_category } : {}),
        ...(b.data.test_mode !== undefined ? { testMode: b.data.test_mode } : {}), ...(b.data.credential_ref !== undefined ? { credentialRef: b.data.credential_ref } : {}),
        ...(b.data.retry_window_hours !== undefined ? { retryWindowHours: b.data.retry_window_hours } : {}), ...(b.data.credential_ref !== undefined ? { needsReauthAt: null } : {}), updatedAt: nextUpdatedAt,
      }).where(eq(destinations.id, d.id)).returning();
      await checkPatch(tx, before, u!);
      return { kind: "updated" as const, row: u! };
    });
    if (outcome.kind === "not_found") return c.json({ error: "not_found" }, 404);
    if (outcome.kind === "conflict") {
      return c.json({
        error: "destination_conflict",
        detail: "This destination was updated elsewhere. Reload the latest configuration before saving again.",
        current_updated_at: outcome.currentUpdatedAt,
      }, 409);
    }
    return c.json(view(outcome.row));
  });

  admin.get("/workspaces/:ws/destination-money", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    c.header("cache-control", "no-store");
    return c.json({ destinations: await listMoneyDestinations(deps, w.id) });
  });

  admin.post("/workspaces/:ws/destinations/:id/money", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const input = MoneyRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_body" }, 400);
    c.header("cache-control", "no-store");
    return c.json(await destinationMoney(deps, w.id, c.req.param("id"), input.data));
  });

  admin.post("/workspaces/:ws/website-migration", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const parsed = WebsiteMigration.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_website_migration" }, 400);
    const input = parsed.data;
    c.header("cache-control", "no-store");
    const run = async () => c.json(await websiteMigration(deps, w.id, input));
    if (input.action !== "setup" && input.action !== "apply") return run();
    return governAdminMutation(c, deps, {
      workspaceId: w.id,
      actionType: "connections.segment.handoff",
      riskTier: "high",
      summary: input.action === "setup" ? "Set up test website routes" : "Switch test website delivery to " + input.to,
      impactPreview: {
        source_id: input.source_id, target: "Klaviyo", test_mode: true, revision: input.revision,
        to: input.action === "setup" ? "segment" : input.to,
      },
      idempotencyKey: "website-" + input.action + "-" + input.revision,
    }, run);
  });

  admin.post("/workspaces/:ws/destinations/:id/segment-handoff", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const input = Handoff.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_body" }, 400);
    const destId = c.req.param("id");
    const runHandoff = async () => c.json(await segmentHandoff(deps, w.id, destId, input.data));
    if (input.data.revision !== undefined) {
      const auditActor = getAuditActor(c);
      return governAdminMutation(
        c,
        deps,
        {
          workspaceId: w.id,
          actionType: "connections.segment.handoff",
          riskTier: "high",
          summary: `Switch Segment handoff for destination ${destId} to ${input.data.to}`,
          impactPreview: {
            destination_id: destId,
            target: input.data.target,
            to: input.data.to,
            ...(input.data.allow_unsettled_rollback ? { allow_unsettled_rollback: true } : {}),
          },
          ...(auditActor ? { actor: { kind: auditActor.actorKind === "person" ? "person" as const : "agent" as const, id: auditActor.actorId } } : {}),
        },
        runHandoff,
      );
    }
    return runHandoff();
  });

  admin.post("/workspaces/:ws/destinations/:id/settle-ambiguous", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const destId = c.req.param("id");
    if (!w || !UUID_RE.test(destId)) return c.json({ error: "not_found" }, 404);
    const input = SettleAmbiguousRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_body", issues: input.error.issues }, 400);
    return c.json(await settleAmbiguousDeliveries(deps, w.id, destId, input.data));
  });

  admin.get("/workspaces/:ws/destinations/:id/health", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("id");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const parsedHours = parseQueryInt(c.req.query("hours"), { min: 1, max: 24 * 30 });
    if (!parsedHours.ok) return c.json({ error: "invalid_query", detail: "hours must be an integer between 1 and 720" }, 400);
    const rawSince = c.req.query("since");
    let since: Date | undefined;
    if (rawSince !== undefined) {
      const sinceMs = z.iso.datetime({ offset: true }).safeParse(rawSince).success ? Date.parse(rawSince) : NaN;
      const nowMs = nowOf(deps).getTime();
      if (!(sinceMs <= nowMs + 60_000 && sinceMs >= nowMs - 30 * 86_400_000)) {
        return c.json({ error: "invalid_query", detail: "since must be an ISO-8601 datetime with an offset, at most 60 seconds ahead and 30 days behind the server clock" }, 400);
      }
      since = new Date(sinceMs);
    }
    const h = await destinationHealth(deps, w.id, id, parsedHours.value ?? 24, since);
    return h ? c.json(h) : c.json({ error: "not_found" }, 404);
  });

  admin.post("/workspaces/:ws/destinations/:id/replay", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const d = w ? await destOf(w.id, c.req.param("id")) : undefined;
    if (!w || !d) return c.json({ error: "not_found" }, 404);
    const b = z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }), mode: z.enum(["failed", "all"]).default("failed") }).safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues }, 400);
    return c.json(await replayRange(deps, d, { from: new Date(b.data.from), to: new Date(b.data.to), mode: b.data.mode }));
  });

  admin.post("/workspaces/:ws/destinations/:id/test-send", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const d = w ? await destOf(w.id, c.req.param("id")) : undefined;
    if (!w || !d) return c.json({ error: "not_found" }, 404);
    const adapter = adapterOf(d.type);
    if (!adapter) return c.json({ error: "no_adapter" }, 400);
    const rawBody = await c.req.text();
    const b = z.object({
      event: z.unknown().optional(), source_id: SourceId.optional(),
      live: z.boolean().optional(), preview: z.boolean().optional(),
    }).safeParse(rawBody.trim() ? await c.req.json().catch(() => null) : {});
    if (!b.success) return c.json({ error: "invalid_body" }, 400);
    const preview = b.data.preview;
    if (preview && (b.data.live || adapter.map !== klaviyoAdapter.map || d.type !== "klaviyo")) return c.json({ error: "invalid_preview" }, 400);
    if (d.eventFilter.source_ids && !b.data.source_id) return c.json({ error: "source_id_required" }, 400);
    if (b.data.source_id && !await routableSources(deps, w.id, [b.data.source_id])) return c.json({ error: "invalid_source_id" }, 400);
    const now = nowOf(deps);
    const parsed = parseEvent(b.data.event ?? SAMPLE_PURCHASE(now), { now, consent: { scope: "unknown" } });
    if (!parsed.ok) return c.json({ error: "invalid_event", ...(preview ? {} : { issues: parsed.issues }) }, 400);
    const testMode = b.data.live ? d.testMode : true;
    const decision = decide(adapter, { ...d, testMode }, parsed.event, now, b.data.source_id);
    if (preview && decision.kind === "skipped") return c.json({ decision: { kind: "skipped", reason: klaviyoPreviewSkip(decision.reason) } });
    if (decision.kind !== "pending") return c.json({ decision });
    let event = applyConsentGate(parsed.event);
    const { transform: rawTransform, ...adapterConfigRaw } = (d.config ?? {}) as Record<string, unknown>;
    const config = adapter.configSchema.parse(adapterConfigRaw);
    let transformTrace: unknown;
    if (rawTransform !== undefined) {
      let pipeline: CompiledTransformPipeline;
      try {
        pipeline = compileTransformPipeline(rawTransform, { wasmModules: deps.transformWasmModules });
      } catch {
        return c.json({ error: "invalid_transform" }, 422);
      }
      try {
        const tr = await runTransformPipeline(event, pipeline);
        if (preview && tr.kind === "drop") return c.json({ decision: { kind: "skipped", reason: "The transform dropped this event." } });
        if (tr.kind === "drop") return c.json({ decision: { kind: "skipped", reason: `transform dropped: ${tr.reason}` }, transform_trace: tr.trace });
        if (tr.kind === "error") return c.json({ error: "transform_failed", code: tr.code }, 422);
        event = tr.event;
        transformTrace = tr.trace;
      } finally {
        await pipeline.dispose();
      }
    }
    const mapped = adapter.map(event, { config, testMode, now });
    if (preview) {
      if (mapped.kind === "skip") return c.json({ decision: { kind: "skipped", reason: klaviyoPreviewSkip(mapped.reason) } });
      return c.json({
        decision: { kind: "pending" }, test_mode: true, dry_run: true,
        match_inputs: mapped.matchInputs,
        preview: previewKlaviyoRequest(mapped.item as KlaviyoItem, config),
      });
    }
    if (mapped.kind === "skip") return c.json({ decision: { kind: "skipped", reason: mapped.reason }, ...(transformTrace ? { transform_trace: transformTrace } : {}) });
    const fence = resolveShadowFence(deps.shadowFence);
    const fenced = isDestinationFenced(d.type, fence);
    let credentials: Record<string, string>;
    try {
      credentials = await deps.credentials.get({ workspaceId: w.id, destinationId: d.id, type: d.type, ref: d.credentialRef, keys: adapter.credentialKeys });
    } catch (e) {
      if (fenced) credentials = {};
      else return c.json({ decision, error: "missing_credentials", detail: (e as Error).message }, 424);
    }
    const scrub = makeScrubber([
      ...Object.values(credentials),
      event.traits.email,
      event.traits.phone,
      event.traits.first_name,
      event.traits.last_name,
      event.traits.city,
      event.traits.postal_code,
      event.traits.birthdate,
      event.identity.user_id ?? undefined,
      event.context.ip ?? undefined,
    ]);
    if (fenced) {
      const summary: Record<string, unknown> = {
        shadow_mode: true,
        source: "test_send",
        workspace_id: w.id,
        destination_id: d.id,
        destination_name: d.name,
        destination_type: d.type,
        test_mode: testMode,
        batch_size: 1,
        events: [{ event_id: event.event_id, vendor_event_name: mapped.vendorEventName, match_inputs: mapped.matchInputs }],
        recorded_at: now.toISOString(),
      };
      const record = fence.shadowSinkUrl
        ? (await sendShadowSinkSummary({ baseUrl: fence.shadowSinkUrl, destinationKind: d.type, payload: summary, fetchImpl: deps.fetch })).record
        : buildDryRunHttpRecord(d.type, summary);
      return c.json({ decision, test_mode: testMode, dry_run: true, vendor_event: mapped.vendorEventName, match_inputs: mapped.matchInputs, ...(transformTrace ? { transform_trace: transformTrace } : {}), http: scrubDeep([record], scrub), outcomes: [{ ok: true }] });
    }
    const sent = await adapter.send([{ eventId: event.event_id, item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName }], { config, credentials, testMode, fetch: deps.fetch, now });
    const outcomes = sent.outcomes.map((o) => (o.ok ? { ok: true } : { ok: false, class: adapter.classify(o.error), message: scrub(o.error.message), status: o.error.status ?? null }));
    return c.json({ decision, test_mode: testMode, dry_run: !!sent.dryRun, vendor_event: mapped.vendorEventName, match_inputs: mapped.matchInputs, ...(transformTrace ? { transform_trace: transformTrace } : {}), http: scrubDeep(sent.http, scrub), outcomes });
  });

  admin.post("/workspaces/:ws/destinations/:id/dynamic-fields/:action/:field", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const d = w ? await destOf(w.id, c.req.param("id")) : undefined;
    if (!w || !d) return c.json({ error: "not_found" }, 404);
    const adapter = adapterOf(d.type) as ActionDestinationAdapter | undefined;
    if (!adapter?.resolveDynamicField) return c.json({ error: "unsupported", detail: "destination does not provide dynamic fields" }, 400);
    const { transform: _ignoredTransform, ...adapterConfigRaw } = d.config;
    const parsedConfig = adapter.configSchema.safeParse(adapterConfigRaw);
    if (!parsedConfig.success) return c.json({ error: "invalid_config" }, 400);
    let credentials: Record<string, string>;
    try {
      credentials = await deps.credentials.get({ workspaceId: w.id, destinationId: d.id, type: d.type, ref: d.credentialRef, keys: adapter.credentialKeys });
    } catch (e) {
      return c.json({ error: "missing_credentials", detail: (e as Error).message }, 424);
    }
    const scrub = makeScrubber(Object.values(credentials));
    try {
      const rawChoices = await adapter.resolveDynamicField(c.req.param("action"), c.req.param("field"), { config: parsedConfig.data, credentials, fetch: deps.fetch });
      if (!Array.isArray(rawChoices)) {
        return c.json({ error: "dynamic_field_failed", detail: "dynamic field resolver returned an invalid response" }, 502);
      }
      const choices = rawChoices.map((ch) => {
        if (!ch || typeof ch !== "object" || typeof ch.label !== "string" || typeof ch.value !== "string") {
          throw new Error("dynamic field resolver returned an invalid choice");
        }
        return {
          label: scrub(ch.label),
          value: scrub(ch.value),
          ...(typeof ch.description === "string" ? { description: scrub(ch.description) } : {}),
        };
      });
      return c.json({ choices });
    } catch (e) {
      return c.json({ error: "dynamic_field_failed", detail: scrub((e as Error).message).slice(0, 200) }, 400);
    }
  });

  const retlView = (s: RetlSyncRow) => ({
    id: s.id,
    source_id: s.sourceId,
    name: s.name,
    enabled: s.enabled,
    driver: s.driver,
    connection_ref: s.connectionRef,
    query_sql: s.querySql,
    primary_key_column: s.primaryKeyColumn,
    event_name: s.eventName,
    event_type: s.eventType,
    sync_mode: s.syncMode,
    removed_event_name: s.removedEventName,
    column_mapping: s.columnMapping,
    default_consent_scope: s.defaultConsentScope,
    schedule_minutes: s.scheduleMinutes,
    depends_on_sync_id: s.dependsOnSyncId,
    last_run_at: s.lastRunAt,
    last_run_status: s.lastRunStatus,
    last_run_error: s.lastRunError,
    // The durable summary belongs to the last completed run. Never report its totals as a failed attempt.
    last_run_summary: s.lastRunStatus === "ok" ? s.lastRunSummary : null,
    ...(s.lastRunStatus !== "ok" && s.lastRunSummary && { last_completed_summary: s.lastRunSummary }),
    updated_at: s.updatedAt,
  });
  const retlOf = async (workspaceId: string, id: string): Promise<RetlSyncRow | undefined> => {
    if (!UUID_RE.test(id)) return undefined;
    const [r] = await deps.db.select().from(retlSyncs).where(and(eq(retlSyncs.id, id), eq(retlSyncs.workspaceId, workspaceId)));
    return r;
  };

  if (deps.workspaceMcpEnabled) {
    admin.all(workspaceMcpPath, async (c) => {
      const [workspace] = await deps.db.select({ id: workspaces.id }).from(workspaces)
        .where(eq(workspaces.id, c.req.param("ws")));
      if (!workspace) return c.json({ error: "not_found" }, 404);
      const workspaceId = workspace.id;
      return handleWorkspaceMcp(c.req.raw, {
        findSyncs: (limit, cursor) => findRetlSyncs(deps, workspaceId, limit, cursor),
        async listRuns(id, limit, cursor) {
          const [sync] = await deps.db.select({ id: retlSyncs.id }).from(retlSyncs)
            .where(and(eq(retlSyncs.workspaceId, workspaceId), eq(retlSyncs.id, id)));
          return sync && listRetlRuns(deps, { workspaceId, id }, limit, cursor);
        },
        getRun: (id, runId) => getRetlRun(deps, { workspaceId, id }, runId),
        async explain(id) {
          const sync = await retlOf(workspaceId, id);
          return sync && diagnoseRetlSync(sync, syncRevision(sync));
        },
      });
    });
  }

  admin.post("/workspaces/:ws/retl/klaviyo", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const input = KlaviyoSyncAction.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_body", detail: "Check the test connection, model and profile columns." }, 400);
    const action = input.data;
    const execute = async () => c.json(await manageKlaviyoSync(deps, w.id, action));
    c.header("cache-control", "no-store");
    try {
      if (action.action === "preview" || action.action === "preview_changes" || action.action === "run") return await execute();
      const summary = {
        start: "Configure a test warehouse sync",
        pause: "Pause a test warehouse sync",
        resume: "Resume a test warehouse sync",
      };
      return await governAdminMutation(c, deps, {
        workspaceId: w.id, actionType: "connections.config.apply", riskTier: "medium",
        summary: summary[action.action],
        impactPreview: {
          operation: action.action, target: "Klaviyo", test_mode: true,
          ...(action.action === "resume" && { schedule_minutes: action.schedule_minutes, apply_reviewed_consent_holds: true }),
        },
        idempotencyKey: "warehouse-" + action.action + "-" + action.revision,
      }, execute);
    } catch (error) {
      if (error instanceof MissingCredentials) return c.json({ error: "missing_credentials", detail: "Configure the test warehouse connection." }, 424);
      if (error instanceof RetlSafeError) return c.json({ error: "retl_error", detail: error.message }, 409);
      if (error instanceof HTTPException) throw error;
      return c.json({ error: "warehouse_failed", detail: "Check the model SQL and test connection, then retry." }, 502);
    }
  });

  admin.post("/workspaces/:ws/retl/syncs", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const b = RetlSyncInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues }, 400);
    const created = await deps.db.transaction(async (tx) => {
      if (b.data.depends_on_sync_id) await checkDependency(tx, w.id, null, b.data.depends_on_sync_id);
      await checkWebsiteSourceChange(tx, w.id, { environment: "production" });
      const [src] = await tx
        .insert(sources)
        .values({ workspaceId: w.id, kind: "reverse_etl", name: `retl:${b.data.name}`, defaultConsentScope: b.data.default_consent_scope, environment: "production" })
        .onConflictDoNothing()
        .returning();
      if (!src) return undefined;
      const [sync] = await tx
        .insert(retlSyncs)
        .values({
          workspaceId: w.id,
          sourceId: src.id,
          name: b.data.name,
          enabled: b.data.enabled ?? false,
          driver: b.data.driver,
          connectionRef: b.data.connection_ref,
          querySql: b.data.query_sql,
          primaryKeyColumn: b.data.primary_key_column,
          eventName: b.data.event_name,
          eventType: b.data.event_type,
          syncMode: b.data.sync_mode,
          removedEventName: b.data.removed_event_name ?? null,
          columnMapping: b.data.column_mapping,
          defaultConsentScope: b.data.default_consent_scope,
          scheduleMinutes: b.data.schedule_minutes ?? null,
          dependsOnSyncId: b.data.depends_on_sync_id,
        })
        .onConflictDoNothing()
        .returning();
      return sync;
    });
    return created ? c.json(retlView(created), 201) : c.json({ error: "conflict" }, 409);
  });

  admin.get("/workspaces/:ws/retl/syncs", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rows = await deps.db.select({ sync: retlSyncs, environment: sources.environment }).from(retlSyncs)
      .innerJoin(sources, eq(sources.id, retlSyncs.sourceId)).where(eq(retlSyncs.workspaceId, w.id));
    return c.json(rows.map(({ sync, environment }) => ({
      ...retlView(sync),
      ...(environment === "test" && { klaviyo_test_revision: syncRevision(sync) }),
    })));
  });

  registerRetlRetirementRoutes(admin, deps, workspaceOf, principalByRequest);
  registerRetlTriggerRoutes(admin, deps, workspaceOf, principalByRequest);
  registerRetlDraftRoutes(admin, deps, workspaceOf, principalByRequest);

  const runPage = z.strictObject({
    limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(100)).default(10),
    cursor: z.uuid().optional(),
  });
  admin.get("/workspaces/:ws/retl/syncs/:id/runs", async (c) => {
    c.header("cache-control", "no-store");
    const w = await workspaceOf(c.req.param("ws"));
    const sync = w && await retlOf(w.id, c.req.param("id"));
    if (!sync) return c.json({ error: "not_found" }, 404);
    const page = runPage.safeParse(c.req.query());
    if (!page.success || Object.values(c.req.queries()).some(values => values.length > 1)) {
      return c.json({ error: "invalid_page" }, 400);
    }
    const result = await listRetlRuns(deps, sync, page.data.limit, page.data.cursor);
    return result ? c.json(result) : c.json({ error: "invalid_cursor" }, 400);
  });

  admin.get("/workspaces/:ws/retl/syncs/:id/runs/:runId", async (c) => {
    c.header("cache-control", "no-store");
    const w = await workspaceOf(c.req.param("ws"));
    const { id, runId } = c.req.param();
    if (!w || !UUID_RE.test(id) || !UUID_RE.test(runId)) return c.json({ error: "not_found" }, 404);
    const run = await getRetlRun(deps, { workspaceId: w.id, id }, runId);
    return run ? c.json(run) : c.json({ error: "not_found" }, 404);
  });

  admin.post("/workspaces/:ws/retl/syncs/:id/runs/:runId/cancel", async (c) => {
    c.header("cache-control", "no-store");
    const w = await workspaceOf(c.req.param("ws"));
    const { id, runId } = c.req.param();
    if (!w || !UUID_RE.test(id) || !UUID_RE.test(runId)) return c.json({ error: "not_found" }, 404);
    if (!z.strictObject({}).safeParse(await c.req.json().catch(() => null)).success) return c.json({ error: "invalid_body" }, 400);
    const sync = { workspaceId: w.id, id };
    const run = await getRetlRun(deps, sync, runId);
    if (!run) return c.json({ error: "not_found" }, 404);
    if (run.status === "cancelled") return c.json(run);
    if (!run.can_cancel) return c.json({ error: "run_not_cancellable" }, 409);
    return governAdminMutation(c, deps, {
      workspaceId: w.id, actionType: "connections.config.apply", riskTier: "medium",
      summary: "Cancel a test warehouse run before applying changes",
      impactPreview: { operation: "cancel", test_mode: true, sync_id: run.sync_id, run_id: run.id },
      idempotencyKey: "warehouse-cancel-" + run.id,
    }, async () => {
      const cancelled = await cancelRetlRun(deps, sync, runId);
      if (cancelled === undefined) return c.json({ error: "not_found" }, 404);
      return cancelled ? c.json(cancelled) : c.json({ error: "run_not_cancellable" }, 409);
    });
  });

  admin.get("/workspaces/:ws/retl/syncs/:id/diagnosis", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const sync = w && await retlOf(w.id, c.req.param("id"));
    if (!sync) return c.json({ error: "not_found" }, 404);
    return c.json(diagnoseRetlSync(sync, syncRevision(sync)));
  });

  admin.patch("/workspaces/:ws/retl/syncs/:id", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const existing = w ? await retlOf(w.id, c.req.param("id")) : undefined;
    if (!w || !existing) return c.json({ error: "not_found" }, 404);
    const [test] = await testProfileSync(deps, w.id, existing.id);
    if (test) return c.json({ error: "use_klaviyo_sync_actions" }, 409);
    const b = RetlSyncPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues }, 400);
    return deps.db.transaction(async (tx) => {
      if (b.data.depends_on_sync_id !== undefined) await checkDependency(tx, w.id, existing.id, b.data.depends_on_sync_id);
      const { current, edit } = await guardRetlEdit(tx, w.id, existing.id, b.data.enabled, nowOf(deps));
      const nextSql = b.data.query_sql ?? current.querySql;
      const sqlCheck = validateRetlSql(nextSql, b.data.driver ?? current.driver);
      if (!sqlCheck.ok) return c.json({ error: "invalid_body", issues: [{ path: ["query_sql"], message: sqlCheck.error }] }, 400);
      const nextMode = b.data.sync_mode ?? current.syncMode;
      const nextRemoved = b.data.removed_event_name !== undefined ? b.data.removed_event_name : current.removedEventName;
      if (nextMode === "diff" && !nextRemoved) return c.json({ error: "invalid_body", issues: [{ path: ["removed_event_name"], message: "diff mode requires removed_event_name" }] }, 400);
      if (b.data.default_consent_scope !== undefined || b.data.name !== undefined) {
        await tx
          .update(sources)
          .set({
            ...(b.data.default_consent_scope !== undefined ? { defaultConsentScope: b.data.default_consent_scope } : {}),
            ...(b.data.name !== undefined ? { name: `retl:${b.data.name}` } : {}),
          })
          .where(eq(sources.id, existing.sourceId));
      }
      const [updated] = await tx
        .update(retlSyncs)
        .set({
          ...(b.data.name !== undefined ? { name: b.data.name } : {}),
          ...(b.data.enabled !== undefined ? { enabled: b.data.enabled } : {}),
          ...(b.data.driver !== undefined ? { driver: b.data.driver } : {}),
          ...(b.data.connection_ref !== undefined ? { connectionRef: b.data.connection_ref } : {}),
          ...(b.data.query_sql !== undefined ? { querySql: nextSql } : {}),
          ...(b.data.primary_key_column !== undefined ? { primaryKeyColumn: b.data.primary_key_column } : {}),
          ...(b.data.event_name !== undefined ? { eventName: b.data.event_name } : {}),
          ...(b.data.event_type !== undefined ? { eventType: b.data.event_type } : {}),
          ...(b.data.sync_mode !== undefined ? { syncMode: nextMode } : {}),
          ...(b.data.removed_event_name !== undefined ? { removedEventName: nextRemoved } : {}),
          ...(b.data.column_mapping !== undefined ? { columnMapping: b.data.column_mapping } : {}),
          ...(b.data.default_consent_scope !== undefined ? { defaultConsentScope: b.data.default_consent_scope } : {}),
          ...(b.data.depends_on_sync_id !== undefined ? { dependsOnSyncId: b.data.depends_on_sync_id } : {}),
          ...(b.data.schedule_minutes !== undefined ? { scheduleMinutes: b.data.schedule_minutes } : {}),
          ...edit,
        })
        .where(eq(retlSyncs.id, existing.id))
        .returning();
      return c.json(retlView(updated!));
    });
  });

  admin.delete("/workspaces/:ws/retl/syncs/:id", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const existing = w ? await retlOf(w.id, c.req.param("id")) : undefined;
    if (!w || !existing) return c.json({ error: "not_found" }, 404);
    const now = nowOf(deps);
    await deps.db.transaction(async (tx) => {
      await lockDependencies(tx, w.id);
      const [binding] = await tx.select({ sourceId: sources.id, environment: sources.environment }).from(retlSyncs)
        .innerJoin(sources, and(eq(sources.id, retlSyncs.sourceId), eq(sources.workspaceId, retlSyncs.workspaceId)))
        .where(and(eq(retlSyncs.workspaceId, w.id), eq(retlSyncs.id, existing.id))).for("update");
      if (!binding || binding.sourceId !== existing.sourceId || binding.environment === "test") {
        throw new HTTPException(409, { res: Response.json({ error: "review_sync_deletion" }, { status: 409 }) });
      }
      const [dependent] = await tx.select({ id: retlSyncs.id }).from(retlSyncs)
        .where(and(eq(retlSyncs.workspaceId, w.id), eq(retlSyncs.dependsOnSyncId, existing.id))).limit(1);
      if (dependent) dependencyConflict();
      await tx.delete(retlSyncs).where(eq(retlSyncs.id, existing.id));
      await tx.update(sources).set({ disabledAt: now, name: `retl:deleted:${existing.id}` }).where(eq(sources.id, existing.sourceId));
    });
    return c.json({ deleted: true, id: existing.id });
  });

  admin.post("/workspaces/:ws/retl/syncs/:id/run", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const existing = w ? await retlOf(w.id, c.req.param("id")) : undefined;
    if (!w || !existing) return c.json({ error: "not_found" }, 404);
    const b = z.object({ dry_run: z.boolean().default(false), max_rows: z.number().int().min(1).max(50_000).optional() }).safeParse(await c.req.json().catch(() => ({})));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues }, 400);
    try {
      const result = await runRetlSync(deps, existing.id, { dryRun: b.data.dry_run, maxRows: b.data.max_rows, workspaceId: w.id });
      return c.json(result);
    } catch (e) {
      if (e instanceof RetlBlocked) return c.json({ error: "retl_blocked", ...e.detail }, 409);
      if (e instanceof MissingCredentials) return c.json({ error: "missing_credentials", detail: e.message }, 424);
      if (e instanceof RetlSafeError) {
        const status = e instanceof RetlCancelled || /already running|lease expired/.test(e.message) ? 409 : 400;
        return c.json({ error: "retl_error", detail: e.message }, status);
      }
      throw e;
    }
  });

  admin.post("/workspaces/:ws/erasures", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const b = z.object({ email: z.string().min(3).max(320).optional(), phone: z.string().min(7).max(40).optional(), user_id: z.string().min(1).max(128).optional(), instance_id: z.string().min(1).max(128).optional(), reference: z.string().max(200).optional() }).safeParse(await c.req.json().catch(() => null));
    if (!b.success || !(b.data.email || b.data.phone || b.data.user_id || b.data.instance_id)) return c.json({ error: "invalid_body", detail: "give at least one of email, phone, user_id, instance_id" }, 400);
    const { reference, ...subject } = b.data;
    if (personKeysOf(subject).length === 0) {
      return c.json({ error: "invalid_body", detail: "erasure subject did not yield any valid identifier" }, 400);
    }
    return c.json(await erasePerson(deps, w.id, subject, reference), 200);
  });
  admin.get("/workspaces/:ws/erasures", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return c.json((await listErasures(deps, w.id)).map((r) => ({ id: r.id, reference: r.reference, status: r.status, events_deleted: r.eventsDeleted, deliveries_cancelled: r.deliveriesCancelled, stopped_before_send: r.stoppedBeforeSend, in_flight_cancelled: r.inFlightCancelled, sinks: r.sinks, key_count: r.keyHashes.length, requested_at: r.requestedAt, completed_at: r.completedAt })));
  });

  admin.get("/workspaces/:ws/log", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = c.req.query();
    if (q.destination_id && !UUID_RE.test(q.destination_id)) return c.json({ error: "invalid_query", detail: "destination_id must be a UUID" }, 400);
    if (q.event_row_id !== undefined && !UUID_RE.test(q.event_row_id)) return c.json({ error: "invalid_query", detail: "event_row_id must be a UUID" }, 400);
    const beforeId = parseQueryInt(q.before_id, { min: 1, max: Number.MAX_SAFE_INTEGER });
    if (!beforeId.ok) return c.json({ error: "invalid_query", detail: "before_id must be a positive integer" }, 400);
    const limit = parseQueryInt(q.limit, { min: 1, max: 500 });
    if (!limit.ok) return c.json({ error: "invalid_query", detail: "limit must be an integer between 1 and 500" }, 400);
    return c.json(await listLog(deps, w.id, { eventRowId: q.event_row_id, destinationId: q.destination_id, status: q.status, eventId: q.event_id, beforeId: beforeId.value, limit: limit.value }));
  });
  admin.get("/workspaces/:ws/events", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = c.req.query();
    if (q.source_id && !UUID_RE.test(q.source_id)) return c.json({ error: "invalid_query", detail: "source_id must be a UUID" }, 400);
    if (q.destination_id && !UUID_RE.test(q.destination_id)) return c.json({ error: "invalid_query", detail: "destination_id must be a UUID" }, 400);
    const limit = parseQueryInt(q.limit, { min: 1, max: 200 });
    if (!limit.ok) return c.json({ error: "invalid_query", detail: "limit must be an integer between 1 and 200" }, 400);
    const startedAt = nowOf(deps);
    const rows = await listEvents(deps, w.id, { sourceId: q.source_id, destinationId: q.destination_id, eventName: q.event_name, limit: limit.value });
    if (q.with_cursor !== "1") return c.json(rows);
    // Start at the beginning of the newest millisecond. A concurrent insert can
    // sort before the newest UUID. Studio deduplicates this overlap by row ID.
    const cursor = formatEventStreamCursor(rows[0]?.received_at ?? startedAt, "00000000-0000-0000-0000-000000000000");
    return c.json({ events: rows, cursor });
  });
  const MAX_SSE_STREAMS_PER_WORKSPACE = 8;
  const SSE_OVERLAP_LOOKBACK_MS = 2_000;
  const MAX_SSE_SEEN_IDS = 5_000;
  const activeSseStreamsByWorkspace = new Map<string, number>();

  admin.get("/workspaces/:ws/events/stream", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const activeCount = activeSseStreamsByWorkspace.get(w.id) ?? 0;
    if (activeCount >= MAX_SSE_STREAMS_PER_WORKSPACE) {
      return c.json({ error: "too_many_streams", detail: `at most ${MAX_SSE_STREAMS_PER_WORKSPACE} concurrent event streams per workspace` }, 429);
    }
    const q = c.req.query();
    if (q.source_id && !UUID_RE.test(q.source_id)) return c.json({ error: "invalid_query", detail: "source_id must be a UUID" }, 400);
    if (q.destination_id && !UUID_RE.test(q.destination_id)) return c.json({ error: "invalid_query", detail: "destination_id must be a UUID" }, 400);
    const pollMsRes = parseQueryInt(q.poll_ms, { min: 250, max: 5_000 });
    if (!pollMsRes.ok) return c.json({ error: "invalid_query", detail: "poll_ms must be an integer between 250 and 5000" }, 400);
    const maxSecRes = parseQueryInt(q.max_seconds, { min: 1, max: 300 });
    if (!maxSecRes.ok) return c.json({ error: "invalid_query", detail: "max_seconds must be an integer between 1 and 300" }, 400);
    const replayRes = parseQueryInt(q.replay, { min: 0, max: 50 });
    if (!replayRes.ok) return c.json({ error: "invalid_query", detail: "replay must be an integer between 0 and 50" }, 400);

    const rawCursor = q.after ?? c.req.header("last-event-id");
    let cursor = rawCursor ? parseEventStreamCursor(rawCursor) : null;
    if (rawCursor && !cursor) {
      return c.json({ error: "invalid_query", detail: "after / Last-Event-ID must be <ISO-timestamp>|<uuid>" }, 400);
    }

    const filter = {
      sourceId: q.source_id,
      destinationId: q.destination_id,
      eventName: q.event_name,
    };
    const replayCount = replayRes.value ?? 0;
    const pollMs = pollMsRes.value ?? 1_000;
    const maxDurationMs = (maxSecRes.value ?? 240) * 1_000;

    // Seed initial cursor from latest matching event when caller did not provide one.
    const initialEvents = !cursor
      ? (await listEvents(deps, w.id, { ...filter, limit: Math.max(replayCount, 1) })).reverse()
      : [];
    if (!cursor) {
      const latest = initialEvents.at(-1);
      cursor = latest
        ? { receivedAt: new Date(latest.received_at), id: latest.id }
        : { receivedAt: nowOf(deps), id: "00000000-0000-0000-0000-000000000000" };
    }
    const replayEvents = !rawCursor && replayCount > 0 ? initialEvents.slice(-replayCount) : [];

    // Re-check stream cap right before incrementing in case another stream opened during the initial query.
    const currentStreams = activeSseStreamsByWorkspace.get(w.id) ?? 0;
    if (currentStreams >= MAX_SSE_STREAMS_PER_WORKSPACE) {
      return c.json({ error: "too_many_streams", detail: `at most ${MAX_SSE_STREAMS_PER_WORKSPACE} concurrent event streams per workspace` }, 429);
    }
    activeSseStreamsByWorkspace.set(w.id, currentStreams + 1);

    const encoder = new TextEncoder();
    const signal = c.req.raw.signal;
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let currentCursor = cursor!;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let lastHeartbeatMs = Date.now();
        const deadlineMs = Date.now() + maxDurationMs;

        // Bounded ring of already-emitted event IDs so a 2s lookback window catches late-committing
        // concurrent ingest transactions without emitting duplicate frames.
        const seenIds = new Set<string>();
        const rememberId = (id: string) => {
          seenIds.add(id);
          if (seenIds.size > MAX_SSE_SEEN_IDS) {
            const oldest = seenIds.values().next().value;
            if (oldest !== undefined) seenIds.delete(oldest);
          }
        };
        for (const ev of initialEvents) rememberId(ev.id);
        if (rawCursor && cursor) rememberId(cursor.id);

        const closeClean = () => {
          if (closed) return;
          closed = true;
          signal.removeEventListener("abort", closeClean);
          const remaining = (activeSseStreamsByWorkspace.get(w.id) ?? 1) - 1;
          if (remaining <= 0) activeSseStreamsByWorkspace.delete(w.id);
          else activeSseStreamsByWorkspace.set(w.id, remaining);
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          try { controller.close(); } catch { /* stream already closed */ }
        };
        cleanup = closeClean;

        const enqueueText = (text: string) => {
          if (closed) return;
          try { controller.enqueue(encoder.encode(text)); } catch { closeClean(); }
        };

        signal.addEventListener("abort", closeClean, { once: true });
        if (signal.aborted) {
          closeClean();
          return;
        }

        enqueueText(`event: ready\ndata: ${JSON.stringify({ cursor: formatEventStreamCursor(currentCursor.receivedAt, currentCursor.id) })}\n\n`);
        for (const ev of replayEvents) {
          const evCursor = formatEventStreamCursor(ev.received_at, ev.id);
          enqueueText(`id: ${evCursor}\nevent: event\ndata: ${JSON.stringify(ev)}\n\n`);
        }

        const minCursor = cursor!;
        let resumePageCursor: { receivedAt: Date; id: string } | null = null;
        const compareCursor = (a: { receivedAt: Date; id: string }, b: { receivedAt: Date; id: string }): number => {
          const diff = a.receivedAt.getTime() - b.receivedAt.getTime();
          if (diff !== 0) return diff;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        };

        const tick = async () => {
          if (closed || signal.aborted) {
            closeClean();
            return;
          }
          try {
            const rawLookback = {
              receivedAt: new Date(Math.max(0, currentCursor.receivedAt.getTime() - SSE_OVERLAP_LOOKBACK_MS)),
              id: "00000000-0000-0000-0000-000000000000",
            };
            // Never seek earlier than the caller's initial cursor (e.g. Last-Event-ID) on reconnect,
            // and if the previous tick saturated all pages, continue directly from that page cursor.
            let pageCursor =
              resumePageCursor ??
              (compareCursor(rawLookback, minCursor) < 0 ? minCursor : rawLookback);
            resumePageCursor = null;
            let emitted = 0;
            const MAX_PAGES_PER_TICK = 25;
            const PAGE_SIZE = 100;
            let saturated = false;

            for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
              if (closed || signal.aborted) {
                closeClean();
                return;
              }
              const batch = await listEventsSince(deps, w.id, { ...filter, after: pageCursor, limit: PAGE_SIZE });
              if (batch.length === 0) break;

              for (const ev of batch) {
                const evReceivedAt = new Date(ev.received_at);
                const evPos = { receivedAt: evReceivedAt, id: ev.id };
                if (compareCursor(evPos, currentCursor) > 0) {
                  currentCursor = evPos;
                }
                if (seenIds.has(ev.id)) continue;
                rememberId(ev.id);
                const evCursor = formatEventStreamCursor(ev.received_at, ev.id);
                enqueueText(`id: ${evCursor}\nevent: event\ndata: ${JSON.stringify(ev)}\n\n`);
                emitted += 1;
              }

              const lastEv = batch.at(-1)!;
              pageCursor = { receivedAt: new Date(lastEv.received_at), id: lastEv.id };
              if (batch.length < PAGE_SIZE) break;
              if (page === MAX_PAGES_PER_TICK - 1) saturated = true;
            }
            if (saturated) {
              resumePageCursor = pageCursor;
            }

            if (emitted === 0 && Date.now() - lastHeartbeatMs >= 15_000) {
              lastHeartbeatMs = Date.now();
              enqueueText(": ping\n\n");
            }
          } catch {
            closeClean();
            return;
          }
          if (closed || signal.aborted) {
            closeClean();
            return;
          }
          if (Date.now() >= deadlineMs) {
            enqueueText(`event: end\ndata: ${JSON.stringify({ cursor: formatEventStreamCursor(currentCursor.receivedAt, currentCursor.id) })}\n\n`);
            closeClean();
            return;
          }
          timer = setTimeout(() => { void tick(); }, pollMs);
        };

        timer = setTimeout(() => { void tick(); }, pollMs);
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-store",
        "X-Accel-Buffering": "no",
      },
    });
  });
  admin.get("/workspaces/:ws/sources/:id/metrics", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("id");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const parsedHours = parseQueryInt(c.req.query("hours"), { min: 1, max: 168 });
    if (!parsedHours.ok) return c.json({ error: "invalid_query", detail: "hours must be an integer between 1 and 168" }, 400);
    const metrics = await sourceMetrics(deps, w.id, id, parsedHours.value ?? 24);
    if (!metrics) return c.json({ error: "not_found" }, 404);
    c.header("cache-control", "private, no-store");
    return c.json(metrics);
  });
  admin.get("/workspaces/:ws/deliveries", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = c.req.query();
    if (q.destination_id && !UUID_RE.test(q.destination_id)) return c.json({ error: "invalid_query", detail: "destination_id must be a UUID" }, 400);
    const statuses = parseDeliveryStatusFilter(q.status);
    if (statuses === null) {
      return c.json({ error: "invalid_query", detail: "status must be a comma-separated list of valid delivery statuses or failed/dlq" }, 400);
    }
    const limit = parseQueryInt(q.limit, { min: 1, max: 200 });
    if (!limit.ok) return c.json({ error: "invalid_query", detail: "limit must be an integer between 1 and 200" }, 400);
    c.header("cache-control", "private, no-store");
    return c.json(await listDeliveries(deps, w.id, { destinationId: q.destination_id, statuses, limit: limit.value }));
  });
  admin.get("/workspaces/:ws/studio/overview", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    c.header("cache-control", "private, no-store");
    return c.json(await getStudioOverview(deps, { id: w.id, slug: w.slug, name: w.name, shopDomain: w.shopDomain }));
  });
  admin.get("/workspaces/:ws/analytics/overview", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = c.req.query();
    const days = parseQueryInt(q.days, { min: 1, max: 90 });
    if (!days.ok) return c.json({ error: "invalid_query", detail: "days must be an integer between 1 and 90" }, 400);
    let environment: GrowthEnvironment | undefined;
    if (q.environment !== undefined && q.environment !== "") {
      const envVal = q.environment.trim();
      if (!(GROWTH_ENVIRONMENTS as readonly string[]).includes(envVal)) {
        return c.json({ error: "invalid_query", detail: "environment must be one of production, preview, test" }, 400);
      }
      environment = envVal as GrowthEnvironment;
    }
    c.header("cache-control", "private, no-store");
    return c.json(await getWorkspaceGrowthOverview(deps, { id: w.id, slug: w.slug, name: w.name }, { days: days.value, environment }));
  });
  admin.get("/workspaces/:ws/orders/:orderId/trace", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return c.json(await traceOrder(deps, w.id, c.req.param("orderId")));
  });
  admin.get("/workspaces/:ws/engine-rejections", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = c.req.query();
    const limit = parseQueryInt(q.limit, { min: 1, max: 200 });
    if (!limit.ok) return c.json({ error: "invalid_query", detail: "limit must be an integer between 1 and 200" }, 400);
    return c.json(await listEngineRejections(deps, w.id, { orderId: q.order_id, limit: limit.value }));
  });
  admin.get("/workspaces/:ws/config/schema.json", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    c.header("cache-control", "no-store");
    return c.json(getConnectionsConfigJsonSchema());
  });
  admin.get("/workspaces/:ws/config/export", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return handleConfigV1Export(c, deps, w.id);
  });
  admin.post("/workspaces/:ws/config/validate", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return handleConfigV1Validate(c, deps, w.id);
  });
  // The attribution app's read of the cart facts of paid orders (order-attribution.ts). Nothing else reads them.
  admin.get("/workspaces/:ws/order-attribution", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = c.req.query();
    const limit = parseQueryInt(q.limit, { min: 1, max: 500 });
    if (!limit.ok) return c.json({ error: "invalid_query", detail: "limit must be an integer between 1 and 500" }, 400);
    const from = q.from === undefined ? undefined : new Date(q.from);
    const to = q.to === undefined ? undefined : new Date(q.to);
    if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) return c.json({ error: "invalid_query", detail: "from and to must be ISO timestamps" }, 400);
    const page = await listOrderAttribution(deps, w.id, { from, to, cursor: q.cursor, limit: limit.value });
    if (!page) return c.json({ error: "invalid_query", detail: "cursor is not one this endpoint issued" }, 400);
    return c.json(page);
  });
  admin.get("/workspaces/:ws/config", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    try {
      return c.json(await exportWorkspaceConfig(deps, w.id));
    } catch (err) {
      if (err instanceof ConfigExportSecretError) {
        return c.json({ error: "export_blocked_raw_secret", path: err.fieldPath, detail: err.message }, 409);
      }
      throw err;
    }
  });
  admin.post("/workspaces/:ws/config/diff", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = await c.req.json().catch(() => null);
    if (hasV1DiffSignals(body)) {
      return handleConfigV1Diff(c, deps, w.id, body);
    }
    const desired = body && typeof body === "object" && "config" in body ? (body as { config: unknown }).config : body;
    try {
      const res = await diffWorkspaceConfig(deps, w.id, desired);
      if (!res.ok) {
        if (res.cdpDisabled) return c.json({ error: "cdp_disabled" }, 404);
        return c.json({ error: "invalid_config", validation: res.validation }, 400);
      }
      return c.json({ ok: true, diff: res.diff, validation: res.validation });
    } catch (err) {
      if (err instanceof ConfigExportSecretError) {
        return c.json({ error: "export_blocked_raw_secret", path: err.fieldPath, detail: err.message }, 409);
      }
      throw err;
    }
  });
  admin.post("/workspaces/:ws/config/apply", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const auditActor = getAuditActor(c);
    const principal = principalByRequest.get(c.req.raw);
    const body = await c.req.json().catch(() => null);
    if (hasV1ApplySignals(c, body)) {
      return handleConfigV1Apply(c, deps, w.id, body, auditActor, principal);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "invalid_body" }, 400);
    }
    const rec = body as Record<string, unknown>;
    let desired: unknown;
    let dryRun = false;
    if ("config" in rec || "dry_run" in rec || "dryRun" in rec) {
      const envParsed = z.strictObject({ config: z.unknown(), dry_run: z.boolean().optional() }).safeParse(rec);
      if (!envParsed.success) {
        return c.json({ error: "invalid_body", issues: envParsed.error.issues }, 400);
      }
      desired = envParsed.data.config;
      dryRun = envParsed.data.dry_run === true;
    } else {
      desired = rec;
    }
    const runLegacyApply = async () => {
      try {
        const res = await applyWorkspaceConfig(deps, w.id, desired, {
          dryRun,
          ...(auditActor ? { auditActor } : {}),
        });
        if (!res.ok) {
          if (res.cdpDisabled) return c.json({ error: "cdp_disabled" }, 404);
          return c.json({ error: "invalid_config", validation: res.validation }, 400);
        }
        return c.json({ ok: true, result: res.result });
      } catch (err) {
        if (err instanceof ConfigExportSecretError) {
          return c.json({ error: "export_blocked_raw_secret", path: err.fieldPath, detail: err.message }, 409);
        }
        throw err;
      }
    };
    if (!dryRun) {
      return governAdminMutation(
        c,
        deps,
        {
          workspaceId: w.id,
          actionType: "connections.config.apply",
          riskTier: "high",
          summary: "Apply workspace config",
          impactPreview: { dry_run: false, format: "legacy" },
          ...(auditActor ? { actor: { kind: auditActor.actorKind === "person" ? "person" as const : "agent" as const, id: auditActor.actorId } } : {}),
        },
        runLegacyApply,
      );
    }
    return runLegacyApply();
  });

  const getGovernanceActor = (c: Context): GovernanceActor | undefined => {
    const p = principalByRequest.get(c.req.raw);
    if (!p) return undefined;
    return p.authSource === "console_oidc" ? { kind: "person", id: p.actor } : { kind: "agent", id: p.actor };
  };

  mountLinkAttributionRoutes(admin, deps, workspaceOf);
  mountAdminLinkRoutes(admin, deps, workspaceOf);
  mountCreatorRoutes(admin, deps, workspaceOf);
  mountReconciliationRoutes(admin, deps, workspaceOf);
  mountComplianceRoutes(admin, deps, workspaceOf);
  mountGovernanceRoutes(admin, deps, workspaceOf, helpers.governanceBridge, getGovernanceActor);
  mountWarehouseScaleRoutes(admin, deps, workspaceOf);
  mountAdminSourceConnectorRoutes(admin, deps, workspaceOf);
  if (deps.cdpEnabled) {
    mountAdminCdpRoutes(admin, deps, workspaceOf, getAuditActor);
    if (deps.klaviyoSubscriptionTest) mountKlaviyoSubscriptionTest(admin, deps, workspaceOf, principalByRequest);
    mountLiftRoutes(admin, deps, workspaceOf);
  }
  return admin;
}
