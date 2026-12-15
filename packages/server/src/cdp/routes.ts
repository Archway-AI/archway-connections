// HTTP routes for Composable CDP compilation/simulation and Signed-Token In-App Eligibility & Bell Inbox Feed.
import { createHmac, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import {
  assertAudienceIrBounds,
  AudienceCompileError,
  AudienceIRSchema,
  buildInboxEvent,
  ClickHouseWarehouseDriver,
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
  evaluateInAppEligibility,
  filterRowByPrivacy,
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
import { destinations, sources } from "../db/schema.ts";
import type { DestinationRow } from "../router.ts";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { storeAndRouteIn } from "../ingest.ts";
import type { SourceRow } from "../ingest.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, isProfileTombstoned } from "../lifecycle.ts";
import { MemoryRateLimiter } from "../ratelimit.ts";
import { mountAdminCdpCrudRoutes } from "./admin-crud.ts";
import { errorFacts } from "../safe-error.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IN_APP_SYSTEM_SOURCE_NAME = "__archway_in_app_system";
const SHOPPER_MAX_BODY_BYTES = 32 * 1024;
const SHOPPER_RATE_LIMIT_PER_MIN = 120;
const ANON_ELIGIBLE_WS_RATE_LIMIT_PER_MIN = 600;
const MARK_ALL_READ_BATCH_LIMIT = 200;

function trustedClientIp(c: Context, trustProxy: boolean): string | undefined {
  if (!trustProxy) return undefined;
  const xff = c.req.header("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      if (isIP(parts[i]!) !== 0) return parts[i];
    }
  }
  const real = c.req.header("x-real-ip")?.trim();
  return real && isIP(real) !== 0 ? real : undefined;
}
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
        FROM cdp_consent_ledger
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
  const personKeysToCheck = new Set<string>([`uid:${lower}`]);
  const linked = await tx.db.execute<{ id_type: string; id_value_norm: string }>(
    sql`SELECT id_type, id_value_norm FROM cdp_identities WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${lower}::uuid`,
  );
  for (const row of linked.rows) {
    if (row.id_type === "email_hash") personKeysToCheck.add(`em:${row.id_value_norm}`);
    else if (row.id_type === "phone_hash") personKeysToCheck.add(`ph:${row.id_value_norm}`);
    else if (row.id_type === "instance_id") personKeysToCheck.add(`iid:${row.id_value_norm}`);
    else if (row.id_type === "customer_id" || row.id_type === "external_id") {
      personKeysToCheck.add(`uid:${row.id_value_norm}`);
      if (UUID_RE.test(row.id_value_norm)) personKeysToCheck.add(`uid:${canonicalUuid(row.id_value_norm)}`);
    }
  }
  const keyArr = [...personKeysToCheck];
  const pgKeyArr = sql`ARRAY[${sql.join(keyArr.map((v) => sql`${v}`), sql`, `)}]::text[]`;
  const withdrawalsRes = await tx.db.execute<{ scope: string; effective_at: Date | string }>(
    sql`SELECT scope, effective_at FROM consent_withdrawals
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
          MAX(occurred_at) FILTER (WHERE event_name = 'consent_updated' AND consent_scope IN ('analytics', 'marketing')) AS latest_grant_at,
          MAX(occurred_at) FILTER (WHERE event_name = 'consent_updated' AND consent_scope = 'analytics') AS latest_analytics_grant_at,
          MAX(occurred_at) FILTER (WHERE consent_scope IN ('denied', 'unknown')) AS latest_denial_at
        FROM events
        WHERE workspace_id = ${workspaceId}::uuid
          AND person_keys && ${pgKeyArr}
          AND consent_stated = true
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

async function persistInboxEvent(
  tx: Deps,
  source: SourceRow,
  workspaceId: string,
  profileId: string,
  event: EmittedMessagingEvent,
  opts: { scope?: "analytics" | "denied" | "unknown"; dests?: DestinationRow[] } = {},
): Promise<"analytics" | "denied" | "unknown"> {
  const scope = opts.scope ?? (await resolveInboxTelemetryConsent(tx, workspaceId, profileId));
  const parsed = parseEvent({ ...event, consent: { scope } });
  if (parsed.ok) {
    await storeAndRouteIn(tx, source, parsed.event, false, opts.dests, undefined, { prelocked: true });
  }
  return scope;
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
    let audiencesCache: Record<string, boolean> = {};
    let rateKey: string;

    if (tok) {
      const v = verifyCustomerToken(tok, secrets(), { expectedWorkspaceId: wsCheck.workspaceId, nowSec });
      if (!v.ok) return c.json({ error: v.error }, v.status);
      if (!UUID_RE.test(v.claims.workspaceId) || !UUID_RE.test(v.claims.profileId)) {
        return c.json({ error: "invalid_claims" }, 401);
      }
      const gate = shopperLimiter.take(`elig:p:${canonicalUuid(v.claims.workspaceId)}:${canonicalUuid(v.claims.profileId)}`, SHOPPER_RATE_LIMIT_PER_MIN, now.getTime());
      if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
      if (await isProfileTombstoned(deps.db, v.claims.workspaceId, v.claims.profileId)) {
        return c.json({ error: "profile_erased" }, 401);
      }
      workspaceId = v.claims.workspaceId;
      isAnonymous = false;
      const profRes = await deps.db.execute(
        sql`SELECT audiences_cache, suppressed_at FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${v.claims.profileId}::uuid`,
      );
      const profRow = (profRes.rows as Record<string, unknown>[])[0];
      if (profRow?.suppressed_at != null) {
        return c.json({ campaigns: [] });
      }
      if (profRow?.audiences_cache && typeof profRow.audiences_cache === "object") {
        audiencesCache = profRow.audiences_cache as Record<string, boolean>;
      }
    } else {
      const wsHeader = wsCheck.workspaceId ?? "";
      const cid = (c.req.header("x-archway-cid") ?? "").trim();
      if (!UUID_RE.test(wsHeader) || !cid || cid.length > 128) {
        return c.json({ error: "missing_workspace_or_cid" }, 401);
      }
      const wsCanon = canonicalUuid(wsHeader);
      const scopeGate = anonEligibleScopeLimiter.take(
        `elig:scope:${wsCanon}:${trustedClientIp(c, trustProxy) ?? "global"}`,
        ANON_ELIGIBLE_WS_RATE_LIMIT_PER_MIN,
        now.getTime(),
      );
      if (!scopeGate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(scopeGate.retryAfterSec) });
      rateKey = `elig:a:${wsCanon}:${cid}`;
      const gate = anonEligibleCidLimiter.take(rateKey, SHOPPER_RATE_LIMIT_PER_MIN, now.getTime());
      if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
      workspaceId = wsHeader;
    }

    const res = await deps.db.execute(
      sql`SELECT * FROM in_app_campaigns WHERE workspace_id = ${workspaceId}::uuid AND status = 'live'`,
    );
    const campaigns: InAppCampaignRule[] = (res.rows as Record<string, unknown>[]).map((r) => ({
      campaignId: String(r.campaign_id),
      name: String(r.name),
      status: String(r.status) as InAppCampaignRule["status"],
      priority: Number(r.priority ?? 100),
      allowAnonymous: Boolean(r.allow_anonymous),
      requiredAudienceIds: Array.isArray(r.required_audience_ids) ? (r.required_audience_ids as string[]) : [],
      excludedAudienceIds: Array.isArray(r.excluded_audience_ids) ? (r.excluded_audience_ids as string[]) : [],
      triggerRule: (r.trigger_rule ?? { eventName: "page_view" }) as InAppCampaignRule["triggerRule"],
      elements: Array.isArray(r.elements_json) ? (r.elements_json as Record<string, unknown>[]) : [],
      minTriggerIntervalSec: Number(r.min_trigger_interval_sec ?? 86_400),
      maxImpressions: Number(r.max_impressions ?? 3),
      startsAt: r.starts_at instanceof Date ? r.starts_at.toISOString() : typeof r.starts_at === "string" ? r.starts_at : null,
      endsAt: r.ends_at instanceof Date ? r.ends_at.toISOString() : typeof r.ends_at === "string" ? r.ends_at : null,
    }));

    const eligible = evaluateInAppEligibility({ campaigns, isAnonymous, audiencesCache, nowIso: now.toISOString() }).map(
      ({ requiredAudienceIds: _req, excludedAudienceIds: _excl, ...publicRule }) => publicRule,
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
    if (!UUID_RE.test(v.claims.workspaceId) || !UUID_RE.test(v.claims.profileId)) {
      return c.json({ error: "invalid_claims" }, 401);
    }
    const gate = shopperLimiter.take(`inbox:${canonicalUuid(v.claims.workspaceId)}:${canonicalUuid(v.claims.profileId)}`, SHOPPER_RATE_LIMIT_PER_MIN, now.getTime());
    if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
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

  app.post("/v1/inbox/mark-all-read", async (c) => {
    const now = nowOf(deps);
    const wsCheck = resolveExpectedWorkspace(c);
    if (!wsCheck.ok) return c.json({ error: "workspace_mismatch" }, 403);
    const v = verifyCustomerToken(bearerToken(c.req.header("authorization")), secrets(), {
      expectedWorkspaceId: wsCheck.workspaceId,
      nowSec: Math.floor(now.getTime() / 1000),
    });
    if (!v.ok) return c.json({ error: v.error }, v.status);
    if (!UUID_RE.test(v.claims.workspaceId) || !UUID_RE.test(v.claims.profileId)) {
      return c.json({ error: "invalid_claims" }, 401);
    }
    const gate = shopperLimiter.take(`inbox:${canonicalUuid(v.claims.workspaceId)}:${canonicalUuid(v.claims.profileId)}`, SHOPPER_RATE_LIMIT_PER_MIN, now.getTime());
    if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });

    const feedId = validFeedId(c.req.query("feedId"));
    if (!feedId) return c.json({ error: "invalid_feed_id" }, 400);
    const nowIso = now.toISOString();
    const resTx = await inTransaction(deps, async (tx) => {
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
        for (const msg of rows) {
          await persistInboxEvent(tx, src, v.claims.workspaceId, v.claims.profileId, buildInboxEvent("message_opened", msg, nowIso), { scope, dests });
        }
      }
      return { erased: false as const, updated: rows.length, hasMore };
    });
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
    if (!UUID_RE.test(v.claims.workspaceId) || !UUID_RE.test(v.claims.profileId)) {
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

    const outcome = await inTransaction(deps, async (tx) => {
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
      await persistInboxEvent(tx, src, v.claims.workspaceId, v.claims.profileId, event);
      return { kind: "ok" as const, body: { message, event, changed: true } };
    });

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
): void {
  const secret = () => inboxSigningSecret(deps);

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
        context: z.enum(["analytics", "internal_personalization", "external_sync"]).default("analytics"),
        ir: AudienceIRSchema,
        exclude_audience_ids: z.array(z.string().min(1).max(128)).max(50).optional(),
        aliases: z.record(z.string().min(1).max(128), z.array(z.string().min(1).max(128)).max(20)).optional(),
        holdout: z.object({ pct: z.number().min(0).max(50), salt: z.string().min(1).max(128), arm: z.enum(["treatment", "holdout"]) }).optional(),
      })
      .safeParse(rawJson);
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    try {
      const driver = body.data.dialect === "clickhouse" ? new ClickHouseWarehouseDriver() : new PostgresWarehouseDriver();
      const compiled = driver.compileAudience(
        { ...body.data.ir, workspaceId: w.id },
        DEFAULT_COMMERCE_SCHEMA_GRAPH,
        {
          context: body.data.context,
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
            futureEvents: z.array(z.object({ eventName: z.string(), atOffsetSec: z.number().int().min(0), correlationKey: z.string().optional(), properties: z.record(z.string(), z.unknown()).optional() })).optional(),
          }),
        ).min(1).max(100),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    try {
      const report = simulateJourney(body.data.graph, body.data.profiles, {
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
        trigger_rule: z.object({ eventName: z.string().min(1).max(128), urlGlob: z.string().max(512).optional(), delaySec: z.number().int().min(0).max(86_400).optional() }),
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
        await persistInboxEvent(tx, src, w.id, canonicalProfileId, buildInboxEvent("message_delivered", mapMessageRow(insertedRow), nowIso));
      }
      return "ok" as const;
    });
    if (published === "erased") return c.json({ error: "profile_erased" }, 409);
    if (published === "campaign_not_found") return c.json({ error: "campaign_not_found" }, 404);
    if (published === "journey_inactive") return c.json({ error: "journey_run_not_active" }, 409);
    return c.json({ message_id: messageId, profile_id: canonicalProfileId }, 201);
  });

  // Live audience resolution (evaluates stored cdp_audiences or ad-hoc AudienceIR as-of now, honoring suppression and effective_at <= now).
  admin.post("/workspaces/:ws/cdp/audiences/resolve", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawJson = await c.req.json().catch(() => null);
    if (rawJson && typeof rawJson === "object" && "ir" in rawJson) {
      try {
        assertAudienceIrBounds((rawJson as { ir?: unknown }).ir);
      } catch (err) {
        return c.json({ error: "resolve_refused", detail: err instanceof Error ? err.message : "invalid audience IR" }, 400);
      }
    }
    const body = z
      .object({
        include_audience_ids: z.array(z.string().uuid()).max(50).default([]),
        exclude_audience_ids: z.array(z.string().uuid()).max(50).default([]),
        ir: AudienceIRSchema.optional(),
        context: z.enum(["analytics", "internal_personalization", "external_sync"]).default("internal_personalization"),
      })
      .safeParse(rawJson);
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    const nowIso = nowOf(deps).toISOString();
    const driver = new PostgresWarehouseDriver();
    type PgClientLike = {
      query: <T>(text: string, values?: readonly unknown[]) => Promise<{ rows: T[] }>;
      release: () => void;
    };
    const pool = (deps.db as unknown as { $client: { connect: () => Promise<PgClientLike> } }).$client;

    const client = await pool.connect();
    let inReadTx = false;
    const evalIr = async (ir: z.infer<typeof AudienceIRSchema>): Promise<string[]> => {
      const compiled = driver.compileAudience({ ...ir, workspaceId: w.id }, DEFAULT_COMMERCE_SCHEMA_GRAPH, {
        context: body.data.context,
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

    try {
      await client.query("BEGIN TRANSACTION READ ONLY");
      inReadTx = true;
      await client.query("SET LOCAL statement_timeout = '10000'");
      await client.query("SET LOCAL lock_timeout = '3000'");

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
        const rows = await client.query<{ audience_id: string; ir_json: unknown }>(
          "SELECT audience_id, ir_json FROM cdp_audiences WHERE workspace_id = $1::uuid AND audience_id = ANY($2::uuid[])",
          [w.id, allIds],
        );
        for (const r of rows.rows) {
          const aid = canonicalUuid(String(r.audience_id));
          try {
            assertAudienceIrBounds(r.ir_json);
            const parsed = AudienceIRSchema.safeParse(r.ir_json);
            if (parsed.success) byId.set(aid, parsed.data);
            else invalidIds.push(aid);
          } catch {
            invalidIds.push(aid);
          }
        }
      }
      if (invalidIds.length > 0) {
        await client.query("COMMIT");
        inReadTx = false;
        return c.json({ error: "invalid_audience_ir", invalid_audience_ids: invalidIds.sort() }, 400);
      }
      const missingIncludeIds = incIds.filter((id) => !byId.has(id));
      const missingExcludeIds = exclIds.filter((id) => !byId.has(id));
      if (missingIncludeIds.length > 0 || missingExcludeIds.length > 0) {
        await client.query("COMMIT");
        inReadTx = false;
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
      for (const exclId of exclIds) {
        for (const pid of await evalIr(byId.get(exclId)!)) included.delete(pid);
      }
      await client.query("COMMIT");
      inReadTx = false;
      return c.json({ as_of: nowIso, profile_ids: [...included].sort() });
    } catch (err) {
      if (inReadTx) await client.query("ROLLBACK").catch(() => {});
      if (err instanceof AudienceCompileError) {
        return c.json({ error: "resolve_refused", detail: err.message }, 400);
      }
      const facts = errorFacts(err);
      const pgCode = facts.code ?? facts.cause_code;
      deps.log?.({ level: "warn", msg: "audience resolve failed", ...facts });
      if (pgCode === "57014") return c.json({ error: "resolve_refused", detail: "query_timeout" }, 400);
      if (pgCode === "22P02" || pgCode === "22007") return c.json({ error: "resolve_refused", detail: "invalid_query_value" }, 400);
      return c.json({ error: "internal_error" }, 500);
    } finally {
      client.release();
    }
  });

  // Fresh delivery-time recipient lookup for Campaigns (`CampaignAudienceDirectory.getRecipient` seam):
  // re-checks tombstones, profile suppression, effective_at <= now consent ledger, and active channel endpoint fresh on every send.
  admin.get("/workspaces/:ws/cdp/profiles/:profileId/recipient", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawPid = c.req.param("profileId");
    if (!UUID_RE.test(rawPid)) return c.json({ error: "not_found" }, 404);
    const profileId = canonicalUuid(rawPid);
    const rawChannel = c.req.query("channel") ?? "email";
    if (!["email", "sms", "push", "in_app"].includes(rawChannel)) {
      return c.json({ error: "invalid_channel" }, 400);
    }
    const channel = rawChannel as "email" | "sms" | "push" | "in_app";
    const purpose = c.req.query("purpose") ?? "marketing";
    const nowIso = nowOf(deps).toISOString();

    if (await isProfileTombstoned(deps.db, w.id, profileId)) {
      return c.json({ error: "profile_erased" }, 404);
    }
    const profRes = await deps.db.execute<{ attributes: Record<string, unknown>; suppressed_at: Date | string | null }>(
      sql`SELECT attributes, suppressed_at FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid LIMIT 1`,
    );
    const prof = profRes.rows[0];
    if (!prof) return c.json({ error: "not_found" }, 404);

    // Map consent channel families (`push`, `in_app`) to their concrete cdp_channel_endpoints variants while evaluating consent on the family.
    const endpointVariants: Record<"email" | "sms" | "push" | "in_app", readonly string[]> = {
      email: ["email"],
      sms: ["sms"],
      push: ["push_apns", "push_fcm", "push_web", "push"],
      in_app: ["in_app_web", "in_app_mobile", "in_app"],
    };
    const epChannels = endpointVariants[channel];
    const pgEpChannels = sql`ARRAY[${sql.join(epChannels.map((v) => sql`${v}`), sql`, `)}]::text[]`;
    const epRes = await deps.db.execute<{ endpoint_id: string; address_or_token: string; status: string }>(
      sql`SELECT endpoint_id, address_or_token, status FROM cdp_channel_endpoints
          WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid AND channel = ANY(${pgEpChannels}) AND status = 'active'
          ORDER BY last_seen_at DESC LIMIT 1`,
    );
    const selectedEndpoint = epRes.rows[0];
    // Resolve consent applicable ONLY to the selected active endpoint (endpoint-specific entries take precedence on timestamp ties,
    // profile-wide `endpoint_id IS NULL` entries apply otherwise, and entries for OTHER endpoints are never applied).
    const endpointFilter = selectedEndpoint
      ? sql`AND (endpoint_id = ${selectedEndpoint.endpoint_id}::uuid OR endpoint_id IS NULL)`
      : sql`AND endpoint_id IS NULL`;
    const consentRes = await deps.db.execute<{ status: string; effective_at: Date | string }>(
      sql`SELECT status, effective_at FROM cdp_consent_ledger
          WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid
            AND channel = ${channel} AND purpose = ${purpose} AND effective_at <= ${nowIso}::timestamptz
            ${endpointFilter}
          ORDER BY effective_at DESC, (endpoint_id IS NOT NULL) DESC LIMIT 1`,
    );
    const suppressed = prof.suppressed_at !== null;
    let consentStatus = consentRes.rows[0]?.status ?? "not_subscribed";
    const toMs = (raw: Date | string | null | undefined): number => {
      if (raw == null) return Number.NEGATIVE_INFINITY;
      const ts = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
      return Number.isFinite(ts) ? ts : Number.NEGATIVE_INFINITY;
    };
    const ledgerEffectiveMs = toMs(consentRes.rows[0]?.effective_at);

    // Reconcile effective `/v1/consent` withdrawals across all linked person keys so a marketing downgrade
    // (e.g. to `analytics`, `denied`, or `unknown`) blocks sends even if `cdp_consent_ledger` had an earlier subscription.
    if (!suppressed && consentStatus === "subscribed" && (purpose === "marketing" || purpose === "analytics")) {
      const personKeysToCheck = new Set<string>([`uid:${profileId}`]);
      const linked = await deps.db.execute<{ id_type: string; id_value_norm: string }>(
        sql`SELECT id_type, id_value_norm FROM cdp_identities WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid`,
      );
      for (const row of linked.rows) {
        if (row.id_type === "email_hash") personKeysToCheck.add(`em:${row.id_value_norm}`);
        else if (row.id_type === "phone_hash") personKeysToCheck.add(`ph:${row.id_value_norm}`);
        else if (row.id_type === "instance_id") personKeysToCheck.add(`iid:${row.id_value_norm}`);
        else if (row.id_type === "customer_id" || row.id_type === "external_id") {
          personKeysToCheck.add(`uid:${row.id_value_norm}`);
          if (UUID_RE.test(row.id_value_norm)) personKeysToCheck.add(`uid:${canonicalUuid(row.id_value_norm)}`);
        }
      }
      const keyArr = [...personKeysToCheck];
      const pgKeyArr = sql`ARRAY[${sql.join(keyArr.map((v) => sql`${v}`), sql`, `)}]::text[]`;
      const forbiddenScopes = purpose === "marketing" ? ["denied", "unknown", "analytics"] : ["denied", "unknown"];
      const pgForbidden = sql`ARRAY[${sql.join(forbiddenScopes.map((v) => sql`${v}`), sql`, `)}]::text[]`;
      const wdRes = await deps.db.execute<{ max_at: Date | string | null }>(
        sql`SELECT MAX(effective_at) AS max_at FROM consent_withdrawals
            WHERE workspace_id = ${w.id}::uuid
              AND person_key = ANY(${pgKeyArr})
              AND scope = ANY(${pgForbidden})
              AND effective_at <= ${nowIso}::timestamptz`,
      );
      const evRes = await deps.db.execute<{ latest_grant_at: Date | string | null; latest_analytics_at: Date | string | null; latest_downgrade_at: Date | string | null }>(
        sql`SELECT
              MAX(occurred_at) FILTER (WHERE event_name = 'consent_updated' AND consent_scope = ANY(${purpose === "marketing" ? sql`ARRAY['marketing']::text[]` : sql`ARRAY['analytics','marketing']::text[]`})) AS latest_grant_at,
              MAX(occurred_at) FILTER (WHERE event_name = 'consent_updated' AND consent_scope = 'analytics') AS latest_analytics_at,
              MAX(occurred_at) FILTER (WHERE consent_scope = ANY(${pgForbidden})) AS latest_downgrade_at
            FROM events
            WHERE workspace_id = ${w.id}::uuid
              AND person_keys && ${pgKeyArr}
              AND consent_stated = true
              AND occurred_at <= ${nowIso}::timestamptz`,
      );
      const latestWdMs = toMs(wdRes.rows[0]?.max_at);
      const latestEvGrantMs = toMs(evRes.rows[0]?.latest_grant_at);
      const latestEvAnalyticsMs = toMs(evRes.rows[0]?.latest_analytics_at);
      const latestEvDowngradeMs = toMs(evRes.rows[0]?.latest_downgrade_at);
      const latestGrantMs = Math.max(ledgerEffectiveMs, latestEvGrantMs);

      const blockedByEvent = Number.isFinite(latestEvDowngradeMs) && !(latestGrantMs > latestEvDowngradeMs);
      const blockedByTable =
        Number.isFinite(latestWdMs) &&
        !(latestGrantMs > latestWdMs) &&
        !(purpose === "analytics" && Number.isFinite(latestEvAnalyticsMs) && latestEvAnalyticsMs === latestWdMs && !(latestEvDowngradeMs >= latestEvAnalyticsMs));
      if (blockedByEvent || blockedByTable) {
        consentStatus = "unsubscribed";
      }
    }
    const hasConsent = !suppressed && consentStatus === "subscribed";
    const safeAttributes = filterRowByPrivacy(
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      "customers",
      prof.attributes ?? {},
      "internal_personalization",
    ).row;
    return c.json({
      profile_id: profileId,
      as_of: nowIso,
      channel,
      purpose,
      address: selectedEndpoint?.address_or_token ?? null,
      suppressed,
      consent_status: consentStatus,
      has_marketing_consent: hasConsent,
      attributes: safeAttributes,
    });
  });

  mountAdminCdpCrudRoutes(admin, deps, workspaceOf);
}
