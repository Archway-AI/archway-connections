// HTTP ChannelActionPort bridging Connections' Unified JourneyEngine to Archway Campaigns'
// `/internal/channels/send`, `/internal/channels/retract` and `/internal/coupons/allocate` boundary, plus direct local
// writes for `in_app_feed`.
import { createHash } from "node:crypto";
import type { ChannelActionPort, CouponAllocation } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { runWithWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { resolveShadowFence, sendShadowSinkSummary } from "../shadow-fence.ts";
import type { ShadowFenceConfig } from "../shadow-fence.ts";

export interface HttpCampaignsChannelPortOptions {
  readonly db: Db;
  /** Base URL of Archway Campaigns HTTP API (e.g. `http://127.0.0.1:4310`). Optional if only using local in_app_feed. */
  readonly campaignsBaseUrl?: string;
  readonly campaignsAdminKey?: string;
  readonly defaultFromName?: string;
  readonly defaultFromEmail?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  readonly shadowFence?: ShadowFenceConfig;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Deterministic RFC-4122-shaped UUID derived from `(workspaceId, idempotencyKey)` so retries never duplicate in-app cards. */
export function deterministicInAppMessageId(workspaceId: string, idempotencyKey: string): string {
  const bytes = createHash("sha256")
    .update(`inapp:${workspaceId.toLowerCase()}:${idempotencyKey}`, "utf8")
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

type CampaignsChannel = "email" | "sms" | "push";
type ContextVars = Readonly<Record<string, unknown>>;

const text = (vars: ContextVars, key: string): string | undefined => {
  const value = vars[key];
  return typeof value === "string" && value.trim() ? value : undefined;
};
const optional = (key: string, value: unknown) => (value === undefined ? {} : { [key]: value });

const capped = (value: string | undefined, max: number) => value?.trim().slice(0, max);

const SMS_BODY_MAX = 1600;
const PUSH_BODY_MAX = 2000;
const PUSH_TITLE_MAX = 200;
const URL_MAX = 2048;
const MEDIA_URLS_MAX = 10;

/** A deep link longer than the limit is dropped, not cut: a truncated link opens the wrong place. */
const deepLink = (vars: ContextVars): string | undefined => {
  const link = text(vars, "deep_link")?.trim();
  return link && link.length <= URL_MAX ? link : undefined;
};

/** The journey context Campaigns renders a stored template version with, without the engine's `__` keys. */
const triggerProps = (vars: ContextVars): Record<string, unknown> | undefined => {
  const props = Object.fromEntries(Object.entries(vars).filter(([key]) => !key.startsWith("__")));
  return Object.keys(props).length ? props : undefined;
};

/** `media_urls` passes through only as a non-empty array of http(s) URL strings, capped at Campaigns' limit of 10. */
const mediaUrls = (vars: ContextVars): string[] | undefined => {
  const value = vars.media_urls;
  if (!Array.isArray(value)) return undefined;
  const urls = value.filter((u): u is string => {
    if (typeof u !== "string" || u.length > URL_MAX) return false;
    try {
      const protocol = new URL(u).protocol;
      return protocol === "https:" || protocol === "http:";
    } catch {
      return false;
    }
  });
  return urls.length ? urls.slice(0, MEDIA_URLS_MAX) : undefined;
};

export class HttpCampaignsChannelActionPort implements ChannelActionPort {
  /** The fields each channel adds to `/internal/channels/send`. Email names no channel: Campaigns reads its absence as email. */
  private readonly channelFields: Record<CampaignsChannel, (vars: ContextVars) => Record<string, unknown>> = {
    email: (vars) => ({
      subject: text(vars, "subject") ?? "Update from your store",
      from_name: text(vars, "from_name") ?? this.defaultFromName,
      from_email: text(vars, "from_email") ?? this.defaultFromEmail,
    }),
    // SMS and push carry text only when the journey context has it. Campaigns renders what is missing from
    // `template_version_id` with `trigger_props`, and `send` skips a node that can be neither, so no placeholder text
    // ever reaches a person. SMS rejects push-only fields, and push rejects `media_urls`.
    sms: (vars) => ({
      channel: "sms",
      ...optional("body", capped(text(vars, "body") ?? text(vars, "message"), SMS_BODY_MAX)),
      ...optional("media_urls", mediaUrls(vars)),
      ...optional("trigger_props", triggerProps(vars)),
    }),
    push: (vars) => ({
      channel: "push",
      ...optional("title", capped(text(vars, "title"), PUSH_TITLE_MAX)),
      ...optional("body", capped(text(vars, "body") ?? text(vars, "message"), PUSH_BODY_MAX)),
      ...optional("deep_link", deepLink(vars)),
      ...optional("trigger_props", triggerProps(vars)),
    }),
  };

  private readonly db: Db;
  private readonly baseUrl: string | null;
  private readonly adminKey: string | null;
  private readonly defaultFromName: string;
  private readonly defaultFromEmail: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly shadowFence?: ShadowFenceConfig;

  constructor(options: HttpCampaignsChannelPortOptions) {
    this.db = options.db;
    if (options.campaignsBaseUrl) {
      const parsed = new URL(options.campaignsBaseUrl);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error("Invalid campaignsBaseUrl: must be http:// or https:// without embedded credentials, query, or fragment.");
      }
      this.baseUrl = options.campaignsBaseUrl.replace(/\/+$/, "");
    } else {
      this.baseUrl = null;
    }
    this.adminKey = options.campaignsAdminKey?.trim() || null;
    this.defaultFromName = options.defaultFromName ?? "Store";
    this.defaultFromEmail = options.defaultFromEmail ?? "hello@store.invalid";
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.now = options.now ?? (() => new Date());
    this.shadowFence = options.shadowFence;
  }

  async send(req: Parameters<ChannelActionPort["send"]>[0]): ReturnType<ChannelActionPort["send"]> {
    const nowIso = this.now().toISOString();

    // 1. Local persistent Bell Notification Inbox feed writes directly into `in_app_messages`, serialized via
    //    shared profile/erasure advisory locks + `journey_runs ... FOR UPDATE`, and idempotent on `idempotencyKey`.
    if (req.channel === "in_app_feed" || req.channel === "in_app_modal") {
      const profileId = canonicalUuid(req.profileId);
      const messageId = deterministicInAppMessageId(req.workspaceId, req.idempotencyKey);
      const payloadJson = JSON.stringify({
        template_version_id: req.templateVersionId,
        node_id: req.nodeId,
        ...(typeof req.contextVars.title === "string" ? { title: req.contextVars.title } : {}),
        ...(typeof req.contextVars.body === "string" ? { body: req.contextVars.body } : {}),
      });
      const lockKeys = [
        ...new Set([
          ...erasureGuardsForKeys(req.workspaceId, [`uid:${profileId}`]).lockKeys,
          profileLockKey(req.workspaceId, profileId),
        ]),
      ];

      const outcome = await runWithWorkspaceScope(req.workspaceId, () => this.db.transaction(async (rawTx) => {
        const txDb = rawTx as unknown as Db;
        await acquireErasureLocks(txDb, lockKeys);
        if (await isProfileTombstoned(txDb, req.workspaceId, profileId)) {
          return "suppressed" as const;
        }
        const runRes = await txDb.execute<{ status: string }>(
          sql`SELECT status FROM journey_runs
              WHERE workspace_id = ${req.workspaceId}::uuid
                AND run_id = ${req.journeyRunId}::uuid
                AND profile_id = ${profileId}::uuid
              FOR UPDATE`,
        );
        const runStatus = runRes.rows[0]?.status;
        if (!runStatus || !["running", "waiting_time", "waiting_event", "waiting_delivery"].includes(runStatus)) {
          return "suppressed" as const;
        }
        const ins = await txDb.execute<{ message_id: string }>(
          sql`INSERT INTO in_app_messages (
                workspace_id, message_id, profile_id, feed_id, source_module, journey_run_id, payload_json, delivery_status, created_at
              ) VALUES (
                ${req.workspaceId}::uuid, ${messageId}::uuid, ${profileId}::uuid, 'default', 'journeys', ${req.journeyRunId}::uuid, ${payloadJson}::jsonb, 'delivered', ${nowIso}::timestamptz
              )
              ON CONFLICT (workspace_id, message_id) DO NOTHING
              RETURNING message_id`,
        );
        if (ins.rows[0]) return "delivered" as const;
        // Idempotent retry: preserve existing delivery outcome without creating duplicate cards.
        const existing = await txDb.execute<{ delivery_status: string; retracted_at: Date | string | null }>(
          sql`SELECT delivery_status, retracted_at FROM in_app_messages
              WHERE workspace_id = ${req.workspaceId}::uuid AND message_id = ${messageId}::uuid
              LIMIT 1`,
        );
        if (existing.rows[0] && existing.rows[0].retracted_at === null && existing.rows[0].delivery_status === "delivered") {
          return "delivered" as const;
        }
        return "suppressed" as const;
      }));
      if (outcome !== "delivered") {
        return { sendId: messageId, status: "suppressed" };
      }
      return { sendId: `inapp:${messageId}`, status: "delivered" };
    }

    // 2. Email, SMS and push dispatch over the HTTP boundary to Archway Campaigns `/internal/channels/send`.
    // Campaigns fills an omitted SMS body, or push title or body, only from a stored template version, which must be a
    // UUID. Without one an SMS needs its own body and a push its own title and body. Anything less is skipped here.
    const fields = this.channelFields[req.channel](req.contextVars);
    if (req.channel === "email" && req.triggerSource === "object_date") {
      fields.trigger_props = { trigger: req.contextVars.trigger };
    }
    const fromTemplate = UUID_RE.test(req.templateVersionId);
    const ownText = req.channel === "sms" ? fields.body !== undefined : fields.title !== undefined && fields.body !== undefined;
    if (req.channel !== "email" && !fromTemplate && !ownText) {
      return { sendId: req.idempotencyKey, status: "skipped" };
    }
    // Under CONNECTIONS_DRY_RUN_ALL none of them leaves the box: the shadow sink gets a summary instead.
    const fence = resolveShadowFence(this.shadowFence);
    if (fence.dryRunAll) {
      if (fence.shadowSinkUrl) {
        await sendShadowSinkSummary({
          baseUrl: fence.shadowSinkUrl,
          destinationKind: "campaigns_channel",
          payload: {
            shadow_mode: true,
            source: "cdp_campaigns",
            action: "send",
            workspace_id: req.workspaceId,
            flow_id: req.journeyId,
            journey_run_id: req.journeyRunId,
            node_id: req.nodeId,
            profile_id: req.profileId,
            template_version_id: req.templateVersionId,
            channel: req.channel,
            idempotency_key: req.idempotencyKey,
            recorded_at: nowIso,
          },
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        });
      }
      return { sendId: `dry_run:${req.idempotencyKey}`, status: "sent", dryRun: true };
    }
    if (!this.baseUrl || !this.adminKey) {
      return { sendId: `unconfigured:${req.idempotencyKey}`, status: "deferred" };
    }

    const versionId =
      typeof req.contextVars.__journey_version_id === "string" && req.contextVars.__journey_version_id
        ? req.contextVars.__journey_version_id
        : req.journeyId;
    const nodeMode =
      req.contextVars.__node_mode === "live" ||
      req.contextVars.__node_mode === "manual" ||
      req.contextVars.__node_mode === "draft" ||
      req.contextVars.__node_mode === "disabled"
        ? req.contextVars.__node_mode
        : undefined;

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/internal/channels/send`, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${this.adminKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspace_id: req.workspaceId,
          flow_id: req.journeyId,
          version_id: versionId,
          journey_run_id: req.journeyRunId,
          node_id: req.nodeId,
          profile_id: req.profileId,
          // Campaigns refuses an SMS or push whose template_version_id is not a UUID.
          ...(req.channel === "email" || fromTemplate ? { template_version_id: req.templateVersionId } : {}),
          ...fields,
          ...(req.languagePlan ? { language_plan: req.languagePlan } : {}),
          idempotency_key: req.idempotencyKey,
          ...(nodeMode ? { node_mode: nodeMode } : {}),
          // Campaigns can impose manual approval on a live Connections step.
          ...((nodeMode === "manual" || nodeMode === "live") && req.contextVars.__journey_version_id === versionId &&
            UUID_RE.test(versionId) && UUID_RE.test(req.journeyRunId) ? { review_context: "connections-v1" } : {}),
          ...(typeof req.contextVars.__exit_event === "string" ? { exit_event: req.contextVars.__exit_event } : {}),
          ...(typeof req.contextVars.__cycle_id === "string" ? { cycle_id: req.contextVars.__cycle_id } : {}),
        }),
        ...(this.timeoutMs > 0 ? { signal: AbortSignal.timeout(this.timeoutMs) } : {}),
      });
    } catch {
      // Transient transport failures (connection refused/reset, DNS blip, AbortSignal timeout) defer cleanly
      // and retry safely under the same idempotency_key instead of permanently failing the journey run.
      return { sendId: `deferred:${req.idempotencyKey}`, status: "deferred" };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 503 || res.status === 429 || res.status >= 500) {
        return { sendId: `deferred:${req.idempotencyKey}`, status: "deferred" };
      }
      throw new Error(`Campaigns /internal/channels/send failed (${res.status})`);
    }
    const body = (await res.json().catch(() => ({}))) as {
      status?: string;
      provider_message_id?: string;
      providerMessageId?: string;
      queue_id?: string;
      queueId?: string;
    };
    if (body.status === "sent") {
      return { sendId: body.provider_message_id ?? body.providerMessageId ?? req.idempotencyKey, status: "sent" };
    }
    if (body.status === "held_for_review") {
      const qid = body.queue_id ?? body.queueId ?? req.idempotencyKey;
      return { sendId: `run:${req.workspaceId}:${req.journeyRunId}:${qid}`, status: "held_for_review" };
    }
    if (body.status === "deferred") {
      return { sendId: req.idempotencyKey, status: "deferred" };
    }
    if (body.status === "skipped") {
      return { sendId: req.idempotencyKey, status: "skipped" };
    }
    return { sendId: req.idempotencyKey, status: "suppressed" };
  }

  /**
   * POST `/internal/coupons/allocate`. 200 `{ code }` is a code for this idempotency key, 404 or 409 means the pool has no
   * code to give, and 429, 5xx, a timeout or no Campaigns configuration defer the tile. Any other answer is an error.
   */
  async allocateCoupon(req: Parameters<NonNullable<ChannelActionPort["allocateCoupon"]>>[0]): Promise<CouponAllocation> {
    // Under CONNECTIONS_DRY_RUN_ALL no real code leaves the pool. The run gets a placeholder so it carries on exactly as a
    // live run would, and every later send of the run is fenced too, so the placeholder never reaches a person.
    const fence = resolveShadowFence(this.shadowFence);
    if (fence.dryRunAll) {
      if (fence.shadowSinkUrl) {
        await sendShadowSinkSummary({
          baseUrl: fence.shadowSinkUrl,
          destinationKind: "campaigns_channel",
          payload: {
            shadow_mode: true,
            source: "cdp_campaigns",
            action: "allocate_coupon",
            workspace_id: req.workspaceId,
            flow_id: req.journeyId,
            journey_run_id: req.journeyRunId,
            node_id: req.nodeId,
            profile_id: req.profileId,
            pool_id: req.poolId,
            idempotency_key: req.idempotencyKey,
            recorded_at: this.now().toISOString(),
          },
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        });
      }
      return { status: "allocated", code: `dry_run:${req.idempotencyKey}` };
    }
    if (!this.baseUrl || !this.adminKey) return { status: "deferred" };
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/internal/coupons/allocate`, {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${this.adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          workspace_id: req.workspaceId,
          pool_id: req.poolId,
          profile_id: req.profileId,
          flow_id: req.journeyId,
          journey_run_id: req.journeyRunId,
          node_id: req.nodeId,
          idempotency_key: req.idempotencyKey,
        }),
        ...(this.timeoutMs > 0 ? { signal: AbortSignal.timeout(this.timeoutMs) } : {}),
      });
    } catch {
      return { status: "deferred" };
    }
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      return { status: "deferred" };
    }
    if (res.status === 404 || res.status === 409) {
      await res.body?.cancel().catch(() => {});
      return { status: "exhausted" };
    }
    const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
    if (!res.ok || typeof body?.code !== "string" || !body.code) {
      throw new Error(`Campaigns /internal/coupons/allocate failed (${res.status})`);
    }
    return { status: "allocated", code: body.code };
  }

  async retract(sendId: string, reason: string, workspaceId?: string): Promise<void> {
    const nowIso = this.now().toISOString();
    if (sendId.startsWith("inapp:") || UUID_RE.test(sendId)) {
      const msgId = sendId.startsWith("inapp:") ? sendId.slice("inapp:".length) : sendId;
      if (!UUID_RE.test(msgId)) return;
      if (!workspaceId || !UUID_RE.test(workspaceId)) {
        throw new Error("retract requires a valid workspaceId for in-app message retraction.");
      }
      await runWithWorkspaceScope(workspaceId, () =>
        this.db.execute(
          sql`UPDATE in_app_messages
              SET delivery_status = 'retracted', retracted_at = ${nowIso}::timestamptz, retract_reason = ${reason}
              WHERE workspace_id = ${workspaceId}::uuid AND message_id = ${msgId}::uuid AND retracted_at IS NULL`,
        ),
      );
      return;
    }
    if (sendId.startsWith("dry_run:")) return;
    // HTTP retraction call for held review queue items in Campaigns.
    const [runWs, journeyRunId] = sendId.startsWith("run:") ? sendId.slice(4).split(":") : [null, null];
    if (!runWs || !journeyRunId) return;
    if (workspaceId && runWs.toLowerCase() !== workspaceId.toLowerCase()) {
      throw new Error("Cross-tenant journey retraction refused.");
    }
    const fence = resolveShadowFence(this.shadowFence);
    if (fence.dryRunAll) {
      if (fence.shadowSinkUrl) {
        await sendShadowSinkSummary({
          baseUrl: fence.shadowSinkUrl,
          destinationKind: "campaigns_channel",
          payload: {
            shadow_mode: true,
            source: "cdp_campaigns",
            action: "retract",
            workspace_id: runWs,
            journey_run_id: journeyRunId,
            reason,
            recorded_at: nowIso,
          },
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        });
      }
      return;
    }
    if (!this.baseUrl || !this.adminKey) {
      throw new Error("Campaigns HTTP endpoint is not configured for external journey retraction.");
    }
    const resp = await this.fetchImpl(`${this.baseUrl}/internal/channels/retract`, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${this.adminKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ workspace_id: runWs, journey_run_id: journeyRunId, reason }),
      ...(this.timeoutMs > 0 ? { signal: AbortSignal.timeout(this.timeoutMs) } : {}),
    });
    await resp.body?.cancel().catch(() => {});
    if (!resp.ok) {
      throw new Error(`Campaigns /internal/channels/retract failed (${resp.status})`);
    }
  }
}
