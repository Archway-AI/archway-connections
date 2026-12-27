// HTTP routes for Composable CDP compilation/simulation and Signed-Token In-App Eligibility & Bell Inbox Feed.
import { createHmac, randomUUID } from "node:crypto";
import {
  assertAudienceIrBounds,
  AudienceCompileError,
  AudienceIRSchema,
  buildInboxEvent,
  ClickHouseWarehouseDriver,
  DATA_GRAPH_USES,
  evaluateColumnAccess,
  evaluateInAppEligibility,
  isValidAccountId,
  isGovernedDataGraph,
  isSafeActionUrl,
  JourneyGraphSchema,
  PostgresWarehouseDriver,
  SafeActionUrlSchema,
  signCustomerToken,
  simulateJourney,
  verifyCustomerToken,
} from "@archwayai/connections-cdp";
import type { EmittedMessagingEvent, InAppCampaignRule, InAppFeedMessage, InboxAction } from "@archwayai/connections-cdp";
import { parseEvent } from "@archwayai/connections-spec";
import { and, eq, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { resolveJourneyObjectTrigger } from "./journey-enroll.ts";
import { matchesJourneyReview, ReviewBinding, reviewSendAllowed } from "./review-context.ts";
import { runWithWorkspaceScope, withScopedClient } from "../db/client.ts";
import { destinations, sources } from "../db/schema.ts";
import type { DestinationRow } from "../router.ts";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { activeTrackingPlan } from "../contracts/plans.ts";
import { resolveCorrections } from "../contracts/review.ts";
import { enforceTrackingPlan } from "../contracts/enforce.ts";
import { storeAndRouteBatchIn } from "../ingest.ts";
import type { SourceRow } from "../ingest.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, isProfileTombstoned } from "../lifecycle.ts";
import { rateLimitIp } from "../client-ip.ts";
import { MemoryRateLimiter } from "../ratelimit.ts";
import { lookupRecipients } from "./recipients.ts";
import { ResolveProfileRequestSchema, resolveWorkspaceProfile } from "./profile-resolve.ts";
import { mountAdminProfileDecisionRoute } from "./decision-routes.ts";
import { mountFrequencyCapRoutes } from "./frequency-cap-runtime.ts";
import { profileConsentKeys } from "./idr.ts";
import { computeScores, ScoreInputError } from "./scores.ts";
import { mountWarehouseRoutes } from "../warehouses/routes.ts";
import { mountTraitRoutes } from "./computed-traits.ts";
import { mountCohortRoutes } from "./cohort-sync.ts";
import { mountIdrRoutes } from "./idr-routes.ts";
import { mountCsvIoRoutes } from "./csv-io.ts";
import { mountSuppressionRoutes } from "./suppressions-api.ts";
import { mountAdminCdpAssetRoutes } from "./assets.ts";
import { mountAdminCdpCrudRoutes } from "./admin-crud.ts";
import { mountAudienceCountRoute } from "./audience-count.ts";
import { mountCatalogRoutes } from "./catalog.ts";
import { mountCustomObjectRoutes } from "./custom-objects.ts";
import type { ConfigAuditActor } from "../config-as-code.ts";
import { loadDataGraph, loadDataGraphSnapshot } from "./data-graph.ts";
import { errorFacts } from "../safe-error.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IN_APP_SYSTEM_SOURCE_NAME = "__archway_in_app_system";
const SHOPPER_MAX_BODY_BYTES = 32 * 1024;
const SHOPPER_RATE_LIMIT_PER_MIN = 120;
const ANON_ELIGIBLE_WS_RATE_LIMIT_PER_MIN = 600;
const MARK_ALL_READ_BATCH_LIMIT = 200;

const AUDIENCE_RESOLVE_MAX_PROFILES = 50_000;
const URL_FIELD_NAMES = new Set(["url", "href", "action_url", "actionurl", "src"]);

function deriveInboxKey(secretKey: string): string {
  const raw = Buffer.from(secretKey, "base64");
  if (raw.length !== 32) {
    throw new Error("CONNECTIONS_SECRET_KEY must be 32 bytes, base64 encoded");
  }
  return createHmac("sha256", raw).update("archway-customer-inbox-v1").digest("hex");
}

function inboxSigningSecret(deps: Deps): string {
  return deriveInboxKey(deps.secretKey);
}

function inboxSigningSecrets(deps: Deps): string[] {
  return [deriveInboxKey(deps.secretKey), ...(deps.previousSecretKeys ?? []).map(deriveInboxKey)];
}

/** Resolves expected workspace binding consistently across header & query; refuses conflicting values fail-closed (`403`). */
function resolveExpectedWorkspace(c: Context): { ok: true; workspaceId?: string } | { ok: false } {
  const headerWs = c.req.header("x-archway-workspace")?.trim() || undefined;
  const queryWs = c.req.query("workspace_id")?.trim() || undefined;
  if (headerWs && queryWs) {
    const same =
      headerWs === queryWs ||
      (UUID_RE.test(headerWs) && UUID_RE.test(queryWs) && headerWs.toLowerCase() === queryWs.toLowerCase());
    if (!same) return { ok: false };
  }
  return { ok: true, workspaceId: headerWs ?? queryWs };
}

function hasUnstorableUnicode(value: unknown, depth = 0): boolean {
  if (depth > 20) return true;
  if (typeof value === "string") {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code === 0) return true;
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
        else return true;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
  }
  if (Array.isArray(value)) return value.some((v) => hasUnstorableUnicode(v, depth + 1));
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (hasUnstorableUnicode(k, depth + 1) || hasUnstorableUnicode(v, depth + 1)) return true;
    }
  }
  return false;
}

function findUnsafeEmbeddedUrl(value: unknown, path = "", depth = 0): string | null {
  if (!value || typeof value !== "object") return null;
  if (depth > 16) return path || "nesting_depth_exceeded";
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const bad = findUnsafeEmbeddedUrl(value[i], `${path}[${i}]`, depth + 1);
      if (bad) return bad;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${k}` : k;
    if (URL_FIELD_NAMES.has(k.toLowerCase()) && typeof v === "string") {
      if (!isSafeActionUrl(v)) return nextPath;
    } else if (v && typeof v === "object") {
      const bad = findUnsafeEmbeddedUrl(v, nextPath, depth + 1);
      if (bad) return bad;
    }
  }
  return null;
}

function validFeedId(raw: string | undefined): string | null {
  const feedId = raw ?? "default";
  if (!feedId || feedId.length > 64 || /[\u0000-\u001f\u007f]/.test(feedId)) return null; // eslint-disable-line no-control-regex
  return feedId;
}

function bearerToken(header: string | undefined): string | undefined {
  if (!header?.toLowerCase().startsWith("bearer ")) return undefined;
  return header.slice(7).trim() || undefined;
}

const CursorPayloadSchema = z.object({
  priority: z.number().int(),
  created_at: z.iso.datetime({ offset: true }),
  message_id: z.string().uuid(),
});
type InboxCursor = z.infer<typeof CursorPayloadSchema>;

function encodeInboxCursor(row: { priority: number; createdAtCursor: string; messageId: string }): string {
  return Buffer.from(
    JSON.stringify({ priority: row.priority, created_at: row.createdAtCursor, message_id: row.messageId }),
    "utf8",
  ).toString("base64url");
}

function decodeInboxCursor(raw: string): InboxCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    const res = CursorPayloadSchema.safeParse(parsed);
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

async function ensureInAppSystemSource(tx: Deps, workspaceId: string): Promise<SourceRow> {
  await tx.db
    .insert(sources)
    .values({
      workspaceId,
      kind: "engine",
      name: IN_APP_SYSTEM_SOURCE_NAME,
      defaultConsentScope: "analytics",
      environment: "production",
    })
    .onConflictDoNothing({ target: [sources.workspaceId, sources.name] });
  const [src] = await tx.db
    .select()
    .from(sources)
    .where(and(eq(sources.workspaceId, workspaceId), eq(sources.name, IN_APP_SYSTEM_SOURCE_NAME)))
    .limit(1);
  if (!src) throw new Error("Failed to resolve workspace in-app system source.");
  return src;
}

async function resolveInboxTelemetryConsent(tx: Deps, workspaceId: string, profileId: string): Promise<"analytics" | "denied" | "unknown"> {
  const lower = canonicalUuid(profileId);
  const nowIso = nowOf(tx).toISOString();
  const profRes = await tx.db.execute<{ suppressed_at: unknown }>(
    sql`SELECT suppressed_at FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${lower}::uuid LIMIT 1`,
  );
  if (profRes.rows[0]?.suppressed_at != null) return "denied";

  // Check CDP consent ledger entries ALREADY IN EFFECT (effective_at <= now): any latest analytics entry whose status
  // is not explicitly `subscribed` (including `unsubscribed`, `suppressed`, `not_subscribed`, `pending_double_opt_in`) denies telemetry.
  const ledgerRes = await tx.db.execute<{ status: string; effective_at: Date | string }>(
    sql`SELECT DISTINCT ON (channel, purpose) status, effective_at
        FROM cdp_effective_consent
        WHERE workspace_id = ${workspaceId}::uuid
          AND profile_id = ${lower}::uuid
          AND (purpose = 'analytics' OR channel = 'analytics')
          AND effective_at <= ${nowIso}::timestamptz
        ORDER BY channel, purpose, effective_at DESC`,
  );
  if (ledgerRes.rows.some((r) => r.status !== "subscribed")) {
    return "denied";
  }
  const latestLedgerGrantMs = ledgerRes.rows.reduce((max, r) => {
    const ts = r.effective_at instanceof Date ? r.effective_at.getTime() : Date.parse(String(r.effective_at));
    return Number.isFinite(ts) && ts > max ? ts : max;
  }, Number.NEGATIVE_INFINITY);

  // Resolve CURRENT active consent withdrawals (already in effect) across `uid:<profileId>` and linked identities.
  const pgKeyArr = sql`${sql.param(await profileConsentKeys(tx, workspaceId, lower))}::text[]`;
  const withdrawalsRes = await tx.db.execute<{ scope: string; effective_at: Date | string }>(
    sql`SELECT scope, effective_at FROM consent_withdrawal_times
        WHERE workspace_id = ${workspaceId}::uuid
          AND person_key = ANY(${pgKeyArr})
          AND scope IN ('denied', 'unknown')
          AND effective_at <= ${nowIso}::timestamptz`,
  );
  const latestWithdrawalMs = withdrawalsRes.rows.reduce((max, r) => {
    const ts = r.effective_at instanceof Date ? r.effective_at.getTime() : Date.parse(String(r.effective_at));
    return Number.isFinite(ts) && ts > max ? ts : max;
  }, Number.NEGATIVE_INFINITY);

  // Explicit stated consent transitions in `events` already in effect (`occurred_at <= now` AND `consent_stated = true`):
  // track both denials/unknowns and `consent_updated` grants so an explicit `analytics` re-grant after a `denied` withdrawal
  // is not masked by `recordWithdrawal` preserving `scope = 'denied'` while advancing `effective_at` to the analytics grant timestamp.
  const eventTransitionsRes = await tx.db.execute<{
    latest_grant_at: Date | string | null;
    latest_analytics_grant_at: Date | string | null;
    latest_denial_at: Date | string | null;
  }>(
    sql`SELECT
          MAX(occurred_at) FILTER (WHERE can_grant AND consent_scope IN ('analytics', 'marketing')) AS latest_grant_at,
          MAX(occurred_at) FILTER (WHERE can_grant AND consent_scope = 'analytics') AS latest_analytics_grant_at,
          MAX(occurred_at) FILTER (WHERE consent_scope IN ('denied', 'unknown')) AS latest_denial_at
        FROM cdp_consent_transitions
        WHERE workspace_id = ${workspaceId}::uuid
          AND person_keys && ${pgKeyArr}
          AND occurred_at <= ${nowIso}::timestamptz`,
  );
  const toMs = (raw: Date | string | null | undefined): number => {
    if (raw == null) return Number.NEGATIVE_INFINITY;
    const ts = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
    return Number.isFinite(ts) ? ts : Number.NEGATIVE_INFINITY;
  };
  const tr = eventTransitionsRes.rows[0];
  const latestExplicitGrantMs = toMs(tr?.latest_grant_at);
  const latestAnalyticsGrantMs = toMs(tr?.latest_analytics_grant_at);
  const latestEventDenialMs = toMs(tr?.latest_denial_at);

  const latestGrantMs = Math.max(latestLedgerGrantMs, latestExplicitGrantMs);
  if (Number.isFinite(latestEventDenialMs) && !(latestGrantMs > latestEventDenialMs)) {
    return "denied";
  }
  if (Number.isFinite(latestWithdrawalMs)) {
    // Active withdrawal remains in force unless superseded by a strictly newer effective grant, OR matched at the exact timestamp
    // by an explicit `analytics` re-grant (`recordWithdrawal` keeps `'denied'` and bumps `effective_at` to the analytics grant time).
    if (latestGrantMs > latestWithdrawalMs) return "analytics";
    if (
      Number.isFinite(latestAnalyticsGrantMs) &&
      latestAnalyticsGrantMs === latestWithdrawalMs &&
      !(latestEventDenialMs >= latestAnalyticsGrantMs)
    ) {
      return "analytics";
    }
    return "denied";
  }
  // Canonical unknown-consent default: require positive effective grant evidence before emitting identified analytics.
  return Number.isFinite(latestGrantMs) ? "analytics" : "unknown";
}

async function persistInboxEvents(
  tx: Deps,
  source: SourceRow,
  workspaceId: string,
  profileId: string,
  events: EmittedMessagingEvent[],
  opts: { scope?: "analytics" | "denied" | "unknown"; dests?: DestinationRow[] } = {},
) {
  const scope = opts.scope ?? (await resolveInboxTelemetryConsent(tx, workspaceId, profileId));
  const items = events.flatMap(event => {
    const parsed = parseEvent({ ...event, consent: { scope } });
    return parsed.ok ? [{ event: parsed.event, stated: false }] : [];
  });
  if (!items.length) return;
  const plan = await activeTrackingPlan(tx, workspaceId);
  const assessed = plan ? await enforceTrackingPlan(tx, source, plan, items, nowOf(tx)) : items;
  const unblocked = assessed.filter((item) => !("blocked" in item && item.blocked));
  if (unblocked.length === 0) return;
  // All telemetry in this operation is for the one profile already locked by the inbox transaction.
  const results = await storeAndRouteBatchIn(
    tx,
    { ...source, userIdKind: "profile" },
    unblocked.map((item) => ({ event: item.event, stated: false })),
    { prelocked: true, lockedProfileIds: new Set([canonicalUuid(profileId)]), dests: opts.dests },
  );
  await resolveCorrections(tx, source, plan, unblocked, results, nowOf(tx));
}

function mapMessageRow(row: Record<string, unknown>): InAppFeedMessage {
  const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null);
  return {
    workspaceId: String(row.workspace_id),
    messageId: String(row.message_id),
    profileId: String(row.profile_id),
    feedId: String(row.feed_id),
    sourceModule: String(row.source_module),
    campaignId: row.campaign_id ? String(row.campaign_id) : null,
    journeyRunId: row.journey_run_id ? String(row.journey_run_id) : null,
    payload: (row.payload_json ?? {}) as Record<string, unknown>,
    actionUrl: typeof row.action_url === "string" && isSafeActionUrl(row.action_url) ? row.action_url : null,
    priority: Number(row.priority ?? 100),
    deliveryStatus: String(row.delivery_status) as InAppFeedMessage["deliveryStatus"],
    expiresAt: iso(row.expires_at),
    seenAt: iso(row.seen_at),
    readAt: iso(row.read_at),
    interactedAt: iso(row.interacted_at),
    archivedAt: iso(row.archived_at),
    retractedAt: iso(row.retracted_at),
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
  };
}

/** Mounts storefront shopper endpoints (`/v1/in-app/eligible`, `/v1/inbox`, `/v1/inbox/:id/:action`, `/v1/inbox/mark-all-read`) before write-key middleware. */
export function mountShopperInAppRoutes<E extends object>(app: Hono<E>, deps: Deps): void {
  const secrets = () => inboxSigningSecrets(deps);
  const shopperLimiter = new MemoryRateLimiter();
  // Isolate anonymous eligibility traffic from authenticated shoppers so rotating `x-archway-cid`
  // can neither bypass limits nor evict authenticated shoppers' buckets.
  const anonEligibleCidLimiter = new MemoryRateLimiter();
  const anonEligibleScopeLimiter = new MemoryRateLimiter();
  const trustProxy = deps.trustProxy === true;
  const shopperTooLarge = (c: Context) => c.json({ error: "payload_too_large", max_bytes: SHOPPER_MAX_BODY_BYTES }, 413);
  app.use("/v1/inbox", bodyLimit({ maxSize: SHOPPER_MAX_BODY_BYTES, onError: shopperTooLarge }));
  app.use("/v1/inbox/*", bodyLimit({ maxSize: SHOPPER_MAX_BODY_BYTES, onError: shopperTooLarge }));

  // Triggered Ephemeral In-App eligibility (supports signed customer token OR anonymous `_archway_cid`).
  app.get("/v1/in-app/eligible", async (c) => {
    const now = nowOf(deps);
    const nowSec = Math.floor(now.getTime() / 1000);
    const wsCheck = resolveExpectedWorkspace(c);
    if (!wsCheck.ok) return c.json({ error: "workspace_mismatch" }, 403);
    const tok = bearerToken(c.req.header("authorization"));
    let workspaceId: string;
    let isAnonymous = true;
    let eligibleProfileId: string | null = null;
    let eligibleAccountId: string | null = null;
    let rateKey: string;

    if (tok) {
      const v = verifyCustomerToken(tok, secrets(), { expectedWorkspaceId: wsCheck.workspaceId, nowSec });
      if (!v.ok) return c.json({ error: v.error }, v.status);
      if (!UUID_RE.test(v.claims.workspaceId) || !UUID_RE.test(v.claims.profileId) || (v.claims.accountId !== undefined && !isValidAccountId(v.claims.accountId))) {
        return c.json({ error: "invalid_claims" }, 401);
      }
      const gate = shopperLimiter.take(`elig:p:${canonicalUuid(v.claims.workspaceId)}:${canonicalUuid(v.claims.profileId)}`, SHOPPER_RATE_LIMIT_PER_MIN, now.getTime());
      if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
      if (await runWithWorkspaceScope(v.claims.workspaceId, () => isProfileTombstoned(deps.db, v.claims.workspaceId, v.claims.profileId))) {
        return c.json({ error: "profile_erased" }, 401);
      }
      workspaceId = v.claims.workspaceId;
      isAnonymous = false;
      eligibleProfileId = v.claims.profileId;
      eligibleAccountId = v.claims.accountId ?? null;
    } else {
      const wsHeader = wsCheck.workspaceId ?? "";
      const cid = (c.req.header("x-archway-cid") ?? "").trim();
      if (!UUID_RE.test(wsHeader) || !cid || cid.length > 128) {
        return c.json({ error: "missing_workspace_or_cid" }, 401);
      }
      const wsCanon = canonicalUuid(wsHeader);
      const scopeGate = anonEligibleScopeLimiter.take(
        `elig:scope:${wsCanon}:${rateLimitIp(c, trustProxy)}`,
        ANON_ELIGIBLE_WS_RATE_LIMIT_PER_MIN,
        now.getTime(),
      );
      if (!scopeGate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(scopeGate.retryAfterSec) });
      rateKey = `elig:a:${wsCanon}:${cid}`;
      const gate = anonEligibleCidLimiter.take(rateKey, SHOPPER_RATE_LIMIT_PER_MIN, now.getTime());
      if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
      workspaceId = wsHeader;
    }

    const res = await runWithWorkspaceScope(workspaceId, () =>
      deps.db.execute(
        sql`SELECT c.*, p.audiences_cache, g.workspace_id IS NOT NULL AS governed
            FROM in_app_campaigns c
            LEFT JOIN cdp_profiles p ON p.workspace_id = c.workspace_id AND p.profile_id = ${eligibleProfileId}::uuid
            LEFT JOIN cdp_data_graphs g ON g.workspace_id = c.workspace_id
            WHERE c.workspace_id = ${workspaceId}::uuid AND c.status = 'live' AND p.suppressed_at IS NULL
              AND (g.workspace_id IS NULL OR (c.required_audience_ids = '[]'::jsonb AND c.excluded_audience_ids = '[]'::jsonb)
                OR (p.profile_id IS NOT NULL AND g.audiences_ready AND NOT EXISTS (
                  SELECT 1 FROM jsonb_array_elements_text(c.required_audience_ids || c.excluded_audience_ids) ref(id)
                  WHERE NOT EXISTS (SELECT 1 FROM cdp_audiences a WHERE a.workspace_id = c.workspace_id
                    AND a.graph_usable AND a.audience_id::text = lower(ref.id)))))`,
      ),
    );
    const rows = res.rows as Record<string, unknown>[];
    const audiencesCache = (rows[0]?.audiences_cache ?? {}) as Record<string, boolean>;
    const readAudienceIds = (input: unknown, governed: unknown): string[] =>
      Array.isArray(input) ? (input as string[]).map((id) => governed ? id.toLowerCase() : id) : [];
    const readAccountIds = (input: unknown): string[] => (Array.isArray(input) ? input.filter(isValidAccountId) : []);
    const campaigns: InAppCampaignRule[] = rows.map((r) => ({
      campaignId: String(r.campaign_id),
      name: String(r.name),
      status: String(r.status) as InAppCampaignRule["status"],
      priority: Number(r.priority ?? 100),
      allowAnonymous: Boolean(r.allow_anonymous),
      requiredAudienceIds: readAudienceIds(r.required_audience_ids, r.governed),
      excludedAudienceIds: readAudienceIds(r.excluded_audience_ids, r.governed),
      requiredAccountIds: readAccountIds((r.trigger_rule as { requiredAccountIds?: unknown; required_account_ids?: unknown } | null)?.required_account_ids ?? (r.trigger_rule as { requiredAccountIds?: unknown } | null)?.requiredAccountIds ?? r.required_account_ids),
      triggerRule: (r.trigger_rule ?? { eventName: "page_view" }) as InAppCampaignRule["triggerRule"],
      elements: Array.isArray(r.elements_json) ? (r.elements_json as Record<string, unknown>[]) : [],
      minTriggerIntervalSec: Number(r.min_trigger_interval_sec ?? 86_400),
      maxImpressions: Number(r.max_impressions ?? 3),
      startsAt: r.starts_at instanceof Date ? r.starts_at.toISOString() : typeof r.starts_at === "string" ? r.starts_at : null,
      endsAt: r.ends_at instanceof Date ? r.ends_at.toISOString() : typeof r.ends_at === "string" ? r.ends_at : null,
    }));

    const eligible = evaluateInAppEligibility({ campaigns, isAnonymous, accountId: eligibleAccountId, audiencesCache, nowIso: now.toISOString() }).map(
      ({ requiredAudienceIds: _req, excludedAudienceIds: _excl, requiredAccountIds: _acct, ...publicRule }) => {
        const { required_account_ids: _snake, requiredAccountIds: _camel, ...publicTrigger } = (publicRule.triggerRule ?? {}) as Record<string, unknown>;
        return { ...publicRule, triggerRule: publicTrigger as InAppCampaignRule["triggerRule"] };
      },
    );
    return c.json({ campaigns: eligible });
  });

  // Persistent Bell Notification Center feed (strict Signed Customer Token required!).
  app.get("/v1/inbox", async (c) => {
    const now = nowOf(deps);
    const nowIso = now.toISOString();
    const wsCheck = resolveExpectedWorkspace(c);
    if (!wsCheck.ok) return c.json({ error: "workspace_mismatch" }, 403);
    const v = verifyCustomerToken(bearerToken(c.req.header("authorization")), secrets(), {
      expectedWorkspaceId: wsCheck.workspaceId,
      nowSec: Math.floor(now.getTime() / 1000),
    });
    if (!v.ok) return c.json({ error: v.error }, v.status);
    if (!UUID_RE.test(v.claims.workspaceId) || !UUID_RE.test(v.claims.profileId) || (v.claims.accountId !== undefined && !isValidAccountId(v.claims.accountId))) {
      return c.json({ error: "invalid_claims" }, 401);
    }
    const gate = shopperLimiter.take(`inbox:${canonicalUuid(v.claims.workspaceId)}:${canonicalUuid(v.claims.profileId)}`, SHOPPER_RATE_LIMIT_PER_MIN, now.getTime());
    if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
    return runWithWorkspaceScope(v.claims.workspaceId, async () => {
      if (await isProfileTombstoned(deps.db, v.claims.workspaceId, v.claims.profileId)) {
        return c.json({ error: "profile_erased" }, 401);
      }

      const feedId = validFeedId(c.req.query("feedId"));
      if (!feedId) return c.json({ error: "invalid_feed_id" }, 400);
      const statusFilter = c.req.query("status") ?? "all";
      const rawLimit = Number(c.req.query("limit") ?? 100);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100) : 100;
      const rawCursor = c.req.query("cursor");
      const cursor = rawCursor ? decodeInboxCursor(rawCursor) : null;
      if (rawCursor && !cursor) {
        return c.json({ error: "invalid_cursor" }, 400);
      }
      const statusSql =
        statusFilter === "unread"
          ? sql`AND read_at IS NULL`
          : statusFilter === "unseen"
            ? sql`AND seen_at IS NULL`
            : sql``;
      const cursorSql = cursor
        ? sql`AND (
                priority > ${cursor.priority}
                OR (priority = ${cursor.priority} AND created_at < ${cursor.created_at}::timestamptz)
                OR (priority = ${cursor.priority} AND created_at = ${cursor.created_at}::timestamptz AND message_id < ${cursor.message_id}::uuid)
              )`
        : sql``;

      // Compute exact badge metadata over the ENTIRE active delivered feed (never truncated by pagination LIMIT).
      const metaRes = await deps.db.execute<{ total_count: number; unread_count: number; unseen_count: number }>(
        sql`SELECT
              COUNT(*)::int AS total_count,
              COUNT(*) FILTER (WHERE read_at IS NULL)::int AS unread_count,
              COUNT(*) FILTER (WHERE seen_at IS NULL)::int AS unseen_count
            FROM in_app_messages
            WHERE workspace_id = ${v.claims.workspaceId}::uuid
              AND profile_id = ${v.claims.profileId}::uuid
              AND feed_id = ${feedId}
              AND delivery_status = 'delivered'
              AND retracted_at IS NULL
              AND archived_at IS NULL
              AND (expires_at IS NULL OR expires_at > ${nowIso}::timestamptz)`,
      );
      const mRow = metaRes.rows[0];
      const metadata = {
        total_count: Number(mRow?.total_count ?? 0),
        unread_count: Number(mRow?.unread_count ?? 0),
        unseen_count: Number(mRow?.unseen_count ?? 0),
      };

      // Stable keyset pagination ordered by (priority ASC, created_at DESC, message_id DESC) with microsecond-lossless cursor.
      const res = await deps.db.execute(
        sql`SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
            FROM in_app_messages
            WHERE workspace_id = ${v.claims.workspaceId}::uuid
              AND profile_id = ${v.claims.profileId}::uuid
              AND feed_id = ${feedId}
              AND delivery_status = 'delivered'
              AND retracted_at IS NULL
              AND archived_at IS NULL
              AND (expires_at IS NULL OR expires_at > ${nowIso}::timestamptz)
              ${statusSql}
              ${cursorSql}
            ORDER BY priority ASC, created_at DESC, message_id DESC
            LIMIT ${limit + 1}`,
      );
      const rawRows = res.rows as Record<string, unknown>[];
      const hasMore = rawRows.length > limit;
      const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
      const items = pageRows.map(mapMessageRow);
      const lastRaw = pageRows[pageRows.length - 1];
      const next_cursor =
        hasMore && lastRaw
          ? encodeInboxCursor({
              priority: Number(lastRaw.priority ?? 100),
              createdAtCursor: String(lastRaw.created_at_cursor),
              messageId: String(lastRaw.message_id),
            })
          : null;
      return c.json({ items, metadata, next_cursor });
    });
  });

  app.post("/v1/inbox/mark-all-read", async (c) => {
    const now = nowOf(deps);
    const wsCheck = resolveExpectedWorkspace(c);
    if (!wsCheck.ok) return c.json({ error: "workspace_mismatch" }, 403);
    const v = verifyCustomerToken(bearerToken(c.req.header("authorization")), secrets(), {
      expectedWorkspaceId: wsCheck.workspaceId,
      nowSec: Math.floor(now.getTime() / 1000),
    });
    if (!v.ok) return c.json({ error: v.error }, v.status);
    if (!UUID_RE.test(v.claims.workspaceId) || !UUID_RE.test(v.claims.profileId) || (v.claims.accountId !== undefined && !isValidAccountId(v.claims.accountId))) {
      return c.json({ error: "invalid_claims" }, 401);
    }
    const gate = shopperLimiter.take(`inbox:${canonicalUuid(v.claims.workspaceId)}:${canonicalUuid(v.claims.profileId)}`, SHOPPER_RATE_LIMIT_PER_MIN, now.getTime());
    if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });

    const feedId = validFeedId(c.req.query("feedId"));
    if (!feedId) return c.json({ error: "invalid_feed_id" }, 400);
    const nowIso = now.toISOString();
    const resTx = await runWithWorkspaceScope(v.claims.workspaceId, () => inTransaction(deps, async (tx) => {
      const locks = erasureGuardsForKeys(v.claims.workspaceId, [`uid:${canonicalUuid(v.claims.profileId)}`]).lockKeys;
      await acquireErasureLocks(tx.db, locks);
      if (await isProfileTombstoned(tx.db, v.claims.workspaceId, v.claims.profileId)) {
        return { erased: true as const, updated: 0, hasMore: false };
      }
      const res = await tx.db.execute(
        sql`WITH target AS (
              SELECT message_id
              FROM in_app_messages
              WHERE workspace_id = ${v.claims.workspaceId}::uuid
                AND profile_id = ${v.claims.profileId}::uuid
                AND feed_id = ${feedId}
                AND delivery_status = 'delivered'
                AND retracted_at IS NULL
                AND archived_at IS NULL
                AND read_at IS NULL
                AND (expires_at IS NULL OR expires_at > ${nowIso}::timestamptz)
              ORDER BY priority ASC, created_at DESC, message_id DESC
              LIMIT ${MARK_ALL_READ_BATCH_LIMIT + 1}
              FOR UPDATE
            ),
            batch AS (
              SELECT message_id FROM target LIMIT ${MARK_ALL_READ_BATCH_LIMIT}
            ),
            updated AS (
              UPDATE in_app_messages m
              SET seen_at = COALESCE(m.seen_at, ${nowIso}::timestamptz),
                  read_at = COALESCE(m.read_at, ${nowIso}::timestamptz)
              FROM batch b
              WHERE m.workspace_id = ${v.claims.workspaceId}::uuid
                AND m.profile_id = ${v.claims.profileId}::uuid
                AND m.message_id = b.message_id
              RETURNING m.*
            )
            SELECT u.*, ((SELECT COUNT(*) FROM target) > ${MARK_ALL_READ_BATCH_LIMIT}) AS has_more
            FROM updated u`,
      );
      const rawUpdated = res.rows as Record<string, unknown>[];
      const hasMore = Boolean(rawUpdated[0]?.has_more);
      const rows = rawUpdated.map(mapMessageRow);
      if (rows.length > 0) {
        const src = await ensureInAppSystemSource(tx, v.claims.workspaceId);
        // Resolve consent and enabled destinations once per batch instead of repeating queries per message card.
        const scope = await resolveInboxTelemetryConsent(tx, v.claims.workspaceId, v.claims.profileId);
        const dests = await tx.db
          .select()
          .from(destinations)
          .where(and(eq(destinations.workspaceId, v.claims.workspaceId), eq(destinations.enabled, true)));
        await persistInboxEvents(tx, src, v.claims.workspaceId, v.claims.profileId,
          rows.map(msg => buildInboxEvent("message_opened", msg, nowIso)), { scope, dests });
      }
      return { erased: false as const, updated: rows.length, hasMore };
    }));
    if (resTx.erased) return c.json({ error: "profile_erased" }, 401);
    return c.json({ updated: resTx.updated, ...(resTx.hasMore ? { has_more: true } : {}) });
  });

  app.post("/v1/inbox/:messageId/:action", async (c) => {
    const now = nowOf(deps);
    const nowIso = now.toISOString();
    const wsCheck = resolveExpectedWorkspace(c);
    if (!wsCheck.ok) return c.json({ error: "workspace_mismatch" }, 403);
    const v = verifyCustomerToken(bearerToken(c.req.header("authorization")), secrets(), {
      expectedWorkspaceId: wsCheck.workspaceId,
      nowSec: Math.floor(now.getTime() / 1000),
    });
    if (!v.ok) return c.json({ error: v.error }, v.status);
    if (!UUID_RE.test(v.claims.workspaceId) || !UUID_RE.test(v.claims.profileId) || (v.claims.accountId !== undefined && !isValidAccountId(v.claims.accountId))) {
      return c.json({ error: "invalid_claims" }, 401);
    }
    const gate = shopperLimiter.take(`inbox:${canonicalUuid(v.claims.workspaceId)}:${canonicalUuid(v.claims.profileId)}`, SHOPPER_RATE_LIMIT_PER_MIN, now.getTime());
    if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });

    const messageId = c.req.param("messageId");
    const action = c.req.param("action") as InboxAction;
    if (!UUID_RE.test(messageId)) return c.json({ error: "not_found" }, 404);
    if (!["seen", "read", "interacted", "archive"].includes(action)) {
      return c.json({ error: "invalid_action" }, 400);
    }

    const outcome = await runWithWorkspaceScope(v.claims.workspaceId, () => inTransaction(deps, async (tx) => {
      const locks = erasureGuardsForKeys(v.claims.workspaceId, [`uid:${canonicalUuid(v.claims.profileId)}`]).lockKeys;
      await acquireErasureLocks(tx.db, locks);
      if (await isProfileTombstoned(tx.db, v.claims.workspaceId, v.claims.profileId)) {
        return { kind: "erased" as const };
      }
      // Atomic monotonic update: COALESCE preserves prior timestamps under concurrent seen/read/interacted/archive requests.
      const setSql =
        action === "seen"
          ? sql`seen_at = COALESCE(m.seen_at, ${nowIso}::timestamptz)`
          : action === "read"
            ? sql`seen_at = COALESCE(m.seen_at, ${nowIso}::timestamptz), read_at = COALESCE(m.read_at, ${nowIso}::timestamptz)`
            : action === "interacted"
              ? sql`seen_at = COALESCE(m.seen_at, ${nowIso}::timestamptz), read_at = COALESCE(m.read_at, ${nowIso}::timestamptz), interacted_at = COALESCE(m.interacted_at, ${nowIso}::timestamptz)`
              : sql`archived_at = COALESCE(m.archived_at, ${nowIso}::timestamptz)`;

      const alreadyColSql =
        action === "seen"
          ? sql`b.seen_at IS NOT NULL`
          : action === "read"
            ? sql`b.read_at IS NOT NULL`
            : action === "interacted"
              ? sql`b.interacted_at IS NOT NULL`
              : sql`b.archived_at IS NOT NULL`;

      const res = await tx.db.execute(
        sql`WITH before AS (
              SELECT message_id, seen_at, read_at, interacted_at, archived_at
              FROM in_app_messages
              WHERE workspace_id = ${v.claims.workspaceId}::uuid
                AND profile_id = ${v.claims.profileId}::uuid
                AND message_id = ${messageId}::uuid
                AND delivery_status = 'delivered'
                AND retracted_at IS NULL
                AND (expires_at IS NULL OR expires_at > ${nowIso}::timestamptz)
              FOR UPDATE
            ),
            updated AS (
              UPDATE in_app_messages m
              SET ${setSql}
              FROM before b
              WHERE m.workspace_id = ${v.claims.workspaceId}::uuid
                AND m.profile_id = ${v.claims.profileId}::uuid
                AND m.message_id = b.message_id
              RETURNING m.*
            )
            SELECT u.*, (${alreadyColSql}) AS already_applied
            FROM updated u
            JOIN before b ON b.message_id = u.message_id`,
      );
      const row = (res.rows as Record<string, unknown>[])[0];
      if (!row) return { kind: "not_found" as const };

      const message = mapMessageRow(row);
      const changed = !row.already_applied;
      if (!changed) {
        return { kind: "ok" as const, body: { message, event: null as EmittedMessagingEvent | null, changed: false } };
      }

      const event =
        action === "seen"
          ? buildInboxEvent("message_impression", message, nowIso)
          : action === "read"
            ? buildInboxEvent("message_opened", message, nowIso)
            : action === "interacted"
              ? buildInboxEvent("message_clicked", message, nowIso)
              : buildInboxEvent("message_dismissed", message, nowIso, { reason: "archived" });

      const src = await ensureInAppSystemSource(tx, v.claims.workspaceId);
      await persistInboxEvents(tx, src, v.claims.workspaceId, v.claims.profileId, [event]);
      return { kind: "ok" as const, body: { message, event, changed: true } };
    }));

    if (outcome.kind === "erased") return c.json({ error: "profile_erased" }, 401);
    if (outcome.kind === "not_found") return c.json({ error: "not_found" }, 404);
    return c.json(outcome.body);
  });
}

/** Mounts admin CDP endpoints under `/admin/v1/workspaces/:ws/cdp/...`. */
export function mountAdminCdpRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  getAuditActor?: (c: Context) => ConfigAuditActor | undefined,
): void {
  const secret = () => inboxSigningSecret(deps);
  const audienceContext = z.enum(["analytics", "internal_personalization", "external_sync", ...DATA_GRAPH_USES]);

  admin.post("/workspaces/:ws/cdp/audiences/compile", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawJson = await c.req.json().catch(() => null);
    if (rawJson && typeof rawJson === "object" && "ir" in rawJson) {
      try {
        assertAudienceIrBounds((rawJson as { ir?: unknown }).ir);
      } catch (err) {
        return c.json({ error: "compile_refused", detail: err instanceof Error ? err.message : "invalid audience IR" }, 400);
      }
    }
    const body = z
      .object({
        dialect: z.enum(["postgres", "clickhouse"]).default("postgres"),
        context: audienceContext.default("analytics"),
        ir: AudienceIRSchema,
        exclude_audience_ids: z.array(z.string().min(1).max(128)).max(50).optional(),
        aliases: z.record(z.string().min(1).max(128), z.array(z.string().min(1).max(128)).max(20)).optional(),
        holdout: z.object({ pct: z.number().min(0).max(50), salt: z.string().min(1).max(128), arm: z.enum(["treatment", "holdout"]) }).optional(),
      })
      .safeParse(rawJson);
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    try {
      const driver = body.data.dialect === "clickhouse" ? new ClickHouseWarehouseDriver() : new PostgresWarehouseDriver();
      const { graph, version } = await loadDataGraph(deps.db, w.id);
      const compiled = driver.compileAudience(
        { ...body.data.ir, workspaceId: w.id },
        graph,
        {
          context: body.data.context,
          audienceMemberships: version > 0 ? "published" : undefined,
          excludeAudienceIds: body.data.exclude_audience_ids,
          ...(body.data.aliases ? { aliases: { eventAliases: body.data.aliases } } : {}),
          ...(body.data.holdout ? { holdout: body.data.holdout } : {}),
          nowIso: nowOf(deps).toISOString(),
        },
      );
      return c.json(compiled);
    } catch (err) {
      if (err instanceof AudienceCompileError) {
        return c.json({ error: "compile_refused", detail: err.message }, 400);
      }
      return c.json({ error: "compile_refused", detail: "audience compilation failed" }, 400);
    }
  });

  admin.get("/workspaces/:ws/cdp/journeys/:journeyId/runs/:runId/review-context", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const journeyId = c.req.param("journeyId").toLowerCase();
    const runId = c.req.param("runId").toLowerCase();
    const query = ReviewBinding.safeParse(c.req.query());
    if (!query.success || !z.string().uuid().safeParse(journeyId).success || !z.string().uuid().safeParse(runId).success) {
      return c.json({ error: "invalid_review" }, 400);
    }
    c.header("Cache-Control", "private, no-store");
    const review = query.data;
    return runWithWorkspaceScope(w.id, async () => {
      if (!await matchesJourneyReview(deps.db, w.id, journeyId, runId, review)) {
        return c.json({ error: "review_not_pending" }, 409);
      }
      if (!await reviewSendAllowed(deps.db, w.id, journeyId, review, nowOf(deps))) {
        return c.json({ error: "review_deferred" }, 409);
      }
      const source = await resolveJourneyObjectTrigger(deps, w.id, runId, {
        profileId: review.profile_id, journeyId, versionId: review.version_id,
      });
      if (source.status === "unavailable") return c.json({ error: "review_no_longer_eligible" }, 409);
      return c.json({
        status: "ready", workspace_id: w.id, journey_id: journeyId, run_id: runId, ...review,
        ...(source.status === "resolved" ? { trigger: source.trigger } : {}),
      });
    });
  });

  admin.post("/workspaces/:ws/cdp/journeys/simulate", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = z
      .object({
        graph: JourneyGraphSchema,
        horizon_sec: z.number().int().min(60).max(365 * 86_400).optional(),
        node_statuses: z.record(z.string(), z.enum(["draft", "live", "manual", "disabled"])).optional(),
        profiles: z.array(
          z.object({
            profileId: z.string().min(1),
            attributes: z.record(z.string(), z.unknown()).default({}),
            correlationKey: z.string().optional(),
            consentEmailSubscribed: z.boolean().optional(),
            consentSmsSubscribed: z.boolean().optional(),
            consentPushSubscribed: z.boolean().optional(),
            triggerProps: z.record(z.string(), z.unknown()).optional(),
            traits: z.record(z.string(), z.unknown()).optional(),
            futureEvents: z.array(z.object({ eventName: z.string(), atOffsetSec: z.number().int().min(0), correlationKey: z.string().optional(), properties: z.record(z.string(), z.unknown()).optional() })).optional(),
          }),
        ).min(1).max(100),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    try {
      const report = simulateJourney(body.data.graph, body.data.profiles, {
        dataGraph: await loadDataGraph(deps.db, w.id),
        horizonSec: body.data.horizon_sec,
        nodeStatuses: body.data.node_statuses,
      });
      return c.json(report);
    } catch (err) {
      return c.json({ error: "invalid_graph", detail: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  admin.post("/workspaces/:ws/cdp/customer-tokens", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = z
      .object({ profile_id: z.string().uuid(), ttl_sec: z.number().int().min(30).max(86_400).default(900) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const canonicalProfileId = canonicalUuid(body.data.profile_id);
    const nowSec = Math.floor(nowOf(deps).getTime() / 1000);
    const token = signCustomerToken({ workspaceId: w.id, profileId: canonicalProfileId, ttlSec: body.data.ttl_sec, nowSec }, secret());
    return c.json({ token, workspace_id: w.id, profile_id: canonicalProfileId, expires_at: new Date((nowSec + body.data.ttl_sec) * 1000).toISOString() }, 201);
  });

  admin.post("/workspaces/:ws/cdp/in-app/campaigns", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = z
      .object({
        campaign_id: z.string().uuid().optional(),
        name: z.string().min(1).max(200),
        status: z.enum(["draft", "live", "paused", "archived"]).default("live"),
        priority: z.number().int().default(100),
        allow_anonymous: z.boolean().default(false),
        required_audience_ids: z.array(z.string().min(1).max(128)).max(50).default([]),
        excluded_audience_ids: z.array(z.string().min(1).max(128)).max(50).default([]),
        trigger_rule: z.object({ eventName: z.string().min(1).max(128), urlGlob: z.string().max(512).optional(), delaySec: z.number().int().min(0).max(86_400).optional(), required_account_ids: z.array(z.string().min(1).max(128).refine(isValidAccountId)).max(50).optional() }),
        elements: z.array(z.record(z.string(), z.unknown())).max(50).default([]),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    if (hasUnstorableUnicode(body.data)) {
      return c.json({ error: "invalid_body", detail: "payload contains unsupported NUL or lone-surrogate Unicode characters" }, 400);
    }
    const unsafeElementUrl = findUnsafeEmbeddedUrl(body.data.elements, "elements");
    if (unsafeElementUrl) {
      return c.json({ error: "invalid_body", detail: `unsafe URL in ${unsafeElementUrl}` }, 400);
    }
    const campaignId = body.data.campaign_id ?? randomUUID();
    await deps.db.execute(
      sql`INSERT INTO in_app_campaigns (
            workspace_id, campaign_id, name, status, priority, allow_anonymous,
            required_audience_ids, excluded_audience_ids, trigger_rule, elements_json
          ) VALUES (
            ${w.id}::uuid, ${campaignId}::uuid, ${body.data.name}, ${body.data.status}, ${body.data.priority}, ${body.data.allow_anonymous},
            ${JSON.stringify(body.data.required_audience_ids)}::jsonb, ${JSON.stringify(body.data.excluded_audience_ids)}::jsonb,
            ${JSON.stringify(body.data.trigger_rule)}::jsonb, ${JSON.stringify(body.data.elements)}::jsonb
          )
          ON CONFLICT (workspace_id, campaign_id) DO UPDATE SET
            name = EXCLUDED.name, status = EXCLUDED.status, priority = EXCLUDED.priority,
            allow_anonymous = EXCLUDED.allow_anonymous, required_audience_ids = EXCLUDED.required_audience_ids,
            excluded_audience_ids = EXCLUDED.excluded_audience_ids, trigger_rule = EXCLUDED.trigger_rule,
            elements_json = EXCLUDED.elements_json, updated_at = now()`,
    );
    return c.json({ campaign_id: campaignId, status: body.data.status }, 201);
  });

  admin.post("/workspaces/:ws/cdp/in-app/messages", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = z
      .object({
        profile_id: z.string().uuid(),
        feed_id: z.string().min(1).max(64).default("default"),
        source_module: z.string().min(1).max(64).default("campaigns"),
        campaign_id: z.string().uuid().optional(),
        journey_run_id: z.string().uuid().optional(),
        payload: z.record(z.string(), z.unknown()),
        action_url: SafeActionUrlSchema.optional(),
        priority: z.number().int().default(100),
        delivery_status: z.enum(["queued", "delivered", "retracted", "expired"]).default("delivered"),
        expires_at: z.iso.datetime({ offset: true }).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    if (hasUnstorableUnicode(body.data)) {
      return c.json({ error: "invalid_body", detail: "payload contains unsupported NUL or lone-surrogate Unicode characters" }, 400);
    }
    const unsafePayloadUrl = findUnsafeEmbeddedUrl(body.data.payload, "payload");
    if (unsafePayloadUrl) {
      return c.json({ error: "invalid_body", detail: `unsafe URL in ${unsafePayloadUrl}` }, 400);
    }
    const canonicalProfileId = canonicalUuid(body.data.profile_id);
    const messageId = randomUUID();
    const nowIso = nowOf(deps).toISOString();
    const published = await inTransaction(deps, async (tx) => {
      const locks = erasureGuardsForKeys(w.id, [`uid:${canonicalProfileId}`]).lockKeys;
      await acquireErasureLocks(tx.db, locks);
      if (await isProfileTombstoned(tx.db, w.id, canonicalProfileId)) {
        return "erased" as const;
      }
      if (body.data.campaign_id) {
        const cmpRes = await tx.db.execute(
          sql`SELECT 1 FROM in_app_campaigns WHERE workspace_id = ${w.id}::uuid AND campaign_id = ${body.data.campaign_id}::uuid LIMIT 1`,
        );
        if (cmpRes.rows.length === 0) {
          return "campaign_not_found" as const;
        }
      }
      // Fence delayed publishers against concurrent journey exits: if a journey_run_id is provided,
      // verify it belongs to this workspace/profile and is still active before inserting a new card.
      if (body.data.journey_run_id) {
        const runRes = await tx.db.execute<{ status: string }>(
          sql`SELECT status FROM journey_runs
              WHERE workspace_id = ${w.id}::uuid
                AND run_id = ${body.data.journey_run_id}::uuid
                AND profile_id = ${canonicalProfileId}::uuid
              FOR UPDATE`,
        );
        const runStatus = runRes.rows[0]?.status;
        if (
          !runStatus ||
          !["running", "waiting_time", "waiting_event", "waiting_delivery", "awaiting_review"].includes(runStatus)
        ) {
          return "journey_inactive" as const;
        }
      }
      const inserted = await tx.db.execute(
        sql`INSERT INTO in_app_messages (
              workspace_id, message_id, profile_id, feed_id, source_module,
              campaign_id, journey_run_id, payload_json, action_url, priority, delivery_status, expires_at
            ) VALUES (
              ${w.id}::uuid, ${messageId}::uuid, ${canonicalProfileId}::uuid, ${body.data.feed_id}, ${body.data.source_module},
              ${body.data.campaign_id ?? null}::uuid, ${body.data.journey_run_id ?? null}::uuid,
              ${JSON.stringify(body.data.payload)}::jsonb, ${body.data.action_url ?? null}, ${body.data.priority},
              ${body.data.delivery_status}, ${body.data.expires_at ?? null}::timestamptz
            )
            RETURNING *`,
      );
      const insertedRow = (inserted.rows as Record<string, unknown>[])[0];
      if (insertedRow && body.data.delivery_status === "delivered") {
        const src = await ensureInAppSystemSource(tx, w.id);
        await persistInboxEvents(tx, src, w.id, canonicalProfileId, [buildInboxEvent("message_delivered", mapMessageRow(insertedRow), nowIso)]);
      }
      return "ok" as const;
    });
    if (published === "erased") return c.json({ error: "profile_erased" }, 409);
    if (published === "campaign_not_found") return c.json({ error: "campaign_not_found" }, 404);
    if (published === "journey_inactive") return c.json({ error: "journey_run_not_active" }, 409);
    return c.json({ message_id: messageId, profile_id: canonicalProfileId }, 201);
  });

  // Live audience resolution (evaluates stored cdp_audiences or ad-hoc AudienceIR as-of now, honoring suppression and effective_at <= now).
  const resolveAudience = async (c: Context, workspace: string, rawJson: unknown) => {
    const w = await workspaceOf(workspace);
    if (!w) return c.json({ error: "not_found" }, 404);
    if (rawJson && typeof rawJson === "object" && "ir" in rawJson) {
      try {
        assertAudienceIrBounds((rawJson as { ir?: unknown }).ir);
      } catch (err) {
        return c.json({ error: "resolve_refused", detail: err instanceof Error ? err.message : "invalid audience IR" }, 400);
      }
    }
    const body = z
      .strictObject({
        now_iso: z.iso.datetime({ offset: true }).optional(),
        include_list_ids: z.array(z.string().uuid()).max(50).default([]),
        exclude_list_ids: z.array(z.string().uuid()).max(50).default([]),
        include_audience_ids: z.array(z.string().uuid()).max(50).default([]),
        exclude_audience_ids: z.array(z.string().uuid()).max(50).default([]),
        ir: AudienceIRSchema.optional(),
        context: audienceContext.default("internal_personalization"),
      })
      .safeParse(rawJson);
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    const nowIso = nowOf(deps).toISOString();
    const driver = new PostgresWarehouseDriver();
    try {
      return await withScopedClient(
        deps.db,
        { kind: "workspace", workspaceId: w.id },
        async (client) => {
          const { graph, version } = await loadDataGraphSnapshot(client, w.id);
          if (version > 0 && body.data.exclude_audience_ids.length > 0) {
            const readiness = await client.query<{ audiences_ready: boolean }>(
              "SELECT audiences_ready FROM cdp_data_graphs WHERE workspace_id = $1::uuid", [w.id],
            );
            if (!readiness.rows[0]?.audiences_ready) throw new AudienceCompileError("Excluded audience memberships are being rebuilt.");
          }
          const evalIr = async (ir: z.infer<typeof AudienceIRSchema>): Promise<string[]> => {
            const compiled = driver.compileAudience({ ...ir, workspaceId: w.id }, graph, {
              context: body.data.context,
              audienceMemberships: version > 0 ? "published" : undefined,
              nowIso,
              reconcileConsentWithdrawals: true,
            });
            const boundedSql = `${compiled.sql} LIMIT ${AUDIENCE_RESOLVE_MAX_PROFILES + 1}`;
            const res = await client.query<{ profile_id: string }>(boundedSql, [...compiled.params]);
            if (res.rows.length > AUDIENCE_RESOLVE_MAX_PROFILES) {
              throw new AudienceCompileError(`audience resolution exceeded maximum of ${AUDIENCE_RESOLVE_MAX_PROFILES} profiles`);
            }
            return res.rows.map((r) => String(r.profile_id));
          };

          const included = new Set<string>();
          if (body.data.ir) {
            for (const pid of await evalIr(body.data.ir)) included.add(pid);
          }
          const incIds = [...new Set(body.data.include_audience_ids.map(canonicalUuid))];
          const exclIds = [...new Set(body.data.exclude_audience_ids.map(canonicalUuid))];
          const allIds = [...new Set([...incIds, ...exclIds])];
          const byId = new Map<string, z.infer<typeof AudienceIRSchema>>();
          const invalidIds: string[] = [];
          if (allIds.length > 0) {
            const rows = await client.query<{ audience_id: string; ir_json: unknown; graph_usable: boolean }>(
              "SELECT audience_id, ir_json, graph_usable FROM cdp_audiences WHERE workspace_id = $1::uuid AND audience_id = ANY($2::uuid[])",
              [w.id, allIds],
            );
            for (const r of rows.rows) {
              const aid = canonicalUuid(String(r.audience_id));
              try {
                assertAudienceIrBounds(r.ir_json);
                const parsed = AudienceIRSchema.safeParse(r.ir_json);
                if (parsed.success && r.graph_usable) byId.set(aid, parsed.data);
                else invalidIds.push(aid);
              } catch {
                invalidIds.push(aid);
              }
            }
          }
          if (invalidIds.length > 0) {
            return c.json({ error: "invalid_audience_ir", invalid_audience_ids: invalidIds.sort() }, 400);
          }
          const missingIncludeIds = incIds.filter((id) => !byId.has(id));
          const missingExcludeIds = exclIds.filter((id) => !byId.has(id));
          if (missingIncludeIds.length > 0 || missingExcludeIds.length > 0) {
            return c.json(
              {
                error: "audience_not_found",
                missing_include_ids: missingIncludeIds,
                missing_exclude_ids: missingExcludeIds,
              },
              404,
            );
          }
          for (const incId of incIds) {
            for (const pid of await evalIr(byId.get(incId)!)) included.add(pid);
          }
          const { include_list_ids, exclude_list_ids } = body.data;
          const listIds = [...new Set([...include_list_ids, ...exclude_list_ids].map(canonicalUuid))];
          if (listIds.length) {
            if (isGovernedDataGraph(graph)) {
              const use = body.data.context;
              if (use === "external_sync" || use === "external_destination" || use === "warehouse_export") {
                throw new AudienceCompileError("Static list membership has no export-use classification.");
              }
              const access = evaluateColumnAccess(graph, graph.parentModel, "profile_id", "segmentation");
              if (!access.allowed) throw new AudienceCompileError(access.reason ?? "Profile segmentation is blocked.");
            }
            const lists = await client.query<{ list_id: string }>(
              "SELECT list_id FROM cdp_lists WHERE workspace_id = $1::uuid AND list_id = ANY($2::uuid[])",
              [w.id, listIds],
            );
            if (lists.rows.length !== listIds.length) {
              return c.json({ error: "list_not_found" }, 404);
            }
          }
          const excluded = new Set<string>();
          for (const exclId of exclIds) {
            for (const pid of await evalIr(byId.get(exclId)!)) {
              if (listIds.length) excluded.add(pid);
              else included.delete(pid);
            }
          }
          if (listIds.length) {
            const members = await client.query<{ profile_id: string }>(`
              WITH candidates AS (
                SELECT unnest($2::uuid[]) AS profile_id
                UNION ALL
                SELECT profile_id FROM cdp_list_memberships WHERE workspace_id = $1::uuid AND list_id = ANY($3::uuid[])
                EXCEPT
                SELECT unnest($5::uuid[])
              )
              SELECT p.profile_id FROM candidates JOIN cdp_profiles p USING (profile_id)
              WHERE p.workspace_id = $1::uuid AND p.suppressed_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM cdp_list_memberships m WHERE m.workspace_id = p.workspace_id
                    AND m.profile_id = p.profile_id AND m.list_id = ANY($4::uuid[])
                )
                AND NOT EXISTS (
                  SELECT 1 FROM privacy_erasure_tombstones t WHERE t.workspace_id = p.workspace_id
                    AND t.person_key_hash IN (encode(sha256(convert_to('erasure:profile:' || p.profile_id, 'UTF8')), 'hex'),
                                              encode(sha256(convert_to('erasure:uid:' || p.profile_id, 'UTF8')), 'hex'))
                )
              LIMIT $6`, [w.id, [...included], include_list_ids, exclude_list_ids, [...excluded], AUDIENCE_RESOLVE_MAX_PROFILES + 1]);
            if (members.rows.length > AUDIENCE_RESOLVE_MAX_PROFILES) {
              throw new AudienceCompileError(`audience resolution exceeded maximum of ${AUDIENCE_RESOLVE_MAX_PROFILES} profiles`);
            }
            included.clear();
            for (const row of members.rows) included.add(row.profile_id);
          }
          const exporting = body.data.context === "warehouse_export";
          if (exporting && isGovernedDataGraph(graph)) {
            const access = evaluateColumnAccess(graph, graph.parentModel, "profile_id", "warehouse_export");
            if (!access.allowed) throw new AudienceCompileError(access.reason ?? "Profile export is blocked.");
          }
          return c.json({
            as_of: nowIso, profile_ids: [...included].sort(),
            ...(listIds.length ? { lists_resolved: true } : {}),
            ...(exporting ? { export_workspace_id: w.id } : {}),
          });
        },
        {
          beginSql: "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
          setupSql: ["SET LOCAL statement_timeout = '10000'", "SET LOCAL lock_timeout = '3000'"],
        },
      );
    } catch (err) {
      if (err instanceof AudienceCompileError) {
        return c.json({ error: "resolve_refused", detail: err.message }, 400);
      }
      const facts = errorFacts(err);
      const pgCode = facts.code ?? facts.cause_code;
      deps.log?.({ level: "warn", msg: "audience resolve failed", ...facts });
      if (pgCode === "57014") return c.json({ error: "resolve_refused", detail: "query_timeout" }, 400);
      if (pgCode === "22P02" || pgCode === "22007") return c.json({ error: "resolve_refused", detail: "invalid_query_value" }, 400);
      return c.json({ error: "internal_error" }, 500);
    }
  };

  admin.post("/workspaces/:ws/cdp/audiences/resolve", async (c) =>
    resolveAudience(c, c.req.param("ws"), await c.req.json().catch(() => null)));
  mountAudienceCountRoute(admin, deps, workspaceOf, audienceContext);
  admin.get("/workspaces/:ws/cdp/lists/:listId/members", (c) =>
    resolveAudience(c, c.req.param("ws"), { include_list_ids: [c.req.param("listId")], context: c.req.query("context") }));
  admin.post("/workspaces/:ws/cdp/lists/:listId/resolve", async (c) => {
    const raw = await c.req.text();
    const body = z.strictObject({ context: audienceContext.optional() }).safeParse(
      raw ? await c.req.json().catch(() => null) : {},
    );
    const query = c.req.query("context");
    if (!body.success || (query !== undefined && body.data.context !== undefined && body.data.context !== query)) {
      return c.json({ error: "invalid_body" }, 400);
    }
    return resolveAudience(c, c.req.param("ws"), {
      include_list_ids: [c.req.param("listId")], context: body.data.context ?? query,
    });
  });

  const recipientChannel = z.enum(["email", "sms", "push", "in_app"]).default("email");
  const batchSchema = z.object({
    profile_ids: z.array(z.string().regex(UUID_RE)).min(1).max(250),
    channel: recipientChannel,
    purpose: z.string().default("marketing"),
  });

  admin.post("/workspaces/:ws/cdp/profiles/resolve", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = ResolveProfileRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    return c.json(await resolveWorkspaceProfile(deps, w.id, body.data));
  });

  mountAdminProfileDecisionRoute(admin, deps, workspaceOf);
  mountFrequencyCapRoutes(admin, deps, workspaceOf);

  admin.get("/workspaces/:ws/cdp/profiles/:profileId/recipient", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const id = c.req.param("profileId");
    if (!UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const channel = recipientChannel.safeParse(c.req.query("channel"));
    if (!channel.success) return c.json({ error: "invalid_channel" }, 400);
    const as_of = nowOf(deps).toISOString();
    const [row] = await lookupRecipients(deps.db, w.id, [id], channel.data, c.req.query("purpose") ?? "marketing", as_of);
    if (!row || row.status === "not_found") return c.json({ error: "not_found" }, 404);
    if (row.status === "erased") return c.json({ error: "profile_erased" }, 404);
    const { status: _status, ...recipient } = row;
    return c.json({ ...recipient, as_of });
  });

  admin.post("/workspaces/:ws/cdp/profiles/recipients/batch", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = batchSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_batch" }, 400);
    const { profile_ids, channel, purpose } = body.data;
    const as_of = nowOf(deps).toISOString();
    const rows = await lookupRecipients(deps.db, w.id, profile_ids, channel, purpose, as_of);
    if (!rows.length) return c.json({ error: "not_found" }, 404);
    const recipients = rows.map((row) => {
      if (row.status !== "ok" || row.address) return row;
      return {
        profile_id: row.profile_id, status: "no_active_endpoint", suppressed: row.suppressed,
        consent_status: row.consent_status, has_marketing_consent: false,
      };
    });
    return c.json({ as_of, recipients });
  });

  admin.post("/workspaces/:ws/cdp/scores/compute", async (c) => {
    const workspace = await workspaceOf(c.req.param("ws"));
    if (!workspace) return c.json({ error: "not_found" }, 404);
    const payload = await c.req.text();
    try {
      const options = payload.trim() ? JSON.parse(payload) : {};
      return c.json(await computeScores(deps, workspace.id, options));
    } catch (error) {
      if (error instanceof SyntaxError) return c.json({ error: "invalid_score_options" }, 400);
      if (error instanceof ScoreInputError) return c.json({ error: error.code }, 400);
      throw error;
    }
  });

  mountAdminCdpAssetRoutes(admin, deps, workspaceOf, getAuditActor);
  mountAdminCdpCrudRoutes(admin, deps, workspaceOf, getAuditActor);
  mountIdrRoutes(admin, deps, workspaceOf);
  mountCsvIoRoutes(admin, deps, workspaceOf);
  mountSuppressionRoutes(admin, deps, workspaceOf, getAuditActor);
  mountCatalogRoutes(admin, deps, workspaceOf);
  mountCustomObjectRoutes(admin, deps, workspaceOf);
  mountCohortRoutes(admin, deps, workspaceOf);
  mountTraitRoutes(admin, deps, workspaceOf);
  mountWarehouseRoutes(admin, deps, workspaceOf);
}
