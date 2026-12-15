// HTTP ChannelActionPort bridging Connections' Unified JourneyEngine to Archway Campaigns'
// `/internal/channels/send` & `/internal/channels/retract` boundary, plus direct local writes for `in_app_feed`.
import { randomUUID } from "node:crypto";
import type { ChannelActionPort } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";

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
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class HttpCampaignsChannelActionPort implements ChannelActionPort {
  private readonly db: Db;
  private readonly baseUrl: string | null;
  private readonly adminKey: string | null;
  private readonly defaultFromName: string;
  private readonly defaultFromEmail: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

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
  }

  async send(req: Parameters<ChannelActionPort["send"]>[0]): ReturnType<ChannelActionPort["send"]> {
    const nowIso = this.now().toISOString();

    // 1. Local persistent Bell Notification Inbox feed writes directly into `in_app_messages` fenced on active run.
    if (req.channel === "in_app_feed" || req.channel === "in_app_modal") {
      const messageId = randomUUID();
      const payloadJson = JSON.stringify({
        template_version_id: req.templateVersionId,
        node_id: req.nodeId,
        ...(typeof req.contextVars.title === "string" ? { title: req.contextVars.title } : {}),
        ...(typeof req.contextVars.body === "string" ? { body: req.contextVars.body } : {}),
      });
      const res = await this.db.execute<{ message_id: string }>(
        sql`INSERT INTO in_app_messages (
              workspace_id, message_id, profile_id, feed_id, source_module, journey_run_id, payload_json, delivery_status, created_at
            )
            SELECT ${req.workspaceId}::uuid, ${messageId}::uuid, ${req.profileId}::uuid, 'default', 'journeys', ${req.journeyRunId}::uuid, ${payloadJson}::jsonb, 'delivered', ${nowIso}::timestamptz
            WHERE EXISTS (
              SELECT 1 FROM journey_runs r
              WHERE r.workspace_id = ${req.workspaceId}::uuid
                AND r.run_id = ${req.journeyRunId}::uuid
                AND r.profile_id = ${req.profileId}::uuid
                AND r.status IN ('running', 'waiting_time', 'waiting_event', 'waiting_delivery')
            )
            RETURNING message_id`,
      );
      if (!res.rows[0]) {
        return { sendId: messageId, status: "suppressed" };
      }
      return { sendId: `inapp:${messageId}`, status: "delivered" };
    }

    // 2. Email dispatches over the clean HTTP boundary to Archway Campaigns `/internal/channels/send`.
    // Reject non-email external channels cleanly rather than misrouting SMS/push through the email endpoint.
    if (req.channel !== "email") {
      return { sendId: `unsupported:${req.channel}:${req.idempotencyKey}`, status: "skipped" };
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
    const subject =
      typeof req.contextVars.subject === "string" && req.contextVars.subject.trim()
        ? req.contextVars.subject
        : "Update from your store";
    const fromName =
      typeof req.contextVars.from_name === "string" && req.contextVars.from_name.trim()
        ? req.contextVars.from_name
        : this.defaultFromName;
    const fromEmail =
      typeof req.contextVars.from_email === "string" && req.contextVars.from_email.trim()
        ? req.contextVars.from_email
        : this.defaultFromEmail;

    const res = await this.fetchImpl(`${this.baseUrl}/internal/channels/send`, {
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
        template_version_id: req.templateVersionId,
        subject,
        from_name: fromName,
        from_email: fromEmail,
        idempotency_key: req.idempotencyKey,
        ...(nodeMode ? { node_mode: nodeMode } : {}),
        ...(typeof req.contextVars.__exit_event === "string" ? { exit_event: req.contextVars.__exit_event } : {}),
        ...(typeof req.contextVars.__cycle_id === "string" ? { cycle_id: req.contextVars.__cycle_id } : {}),
      }),
      ...(this.timeoutMs > 0 ? { signal: AbortSignal.timeout(this.timeoutMs) } : {}),
    });

    if (!res.ok) {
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

  async retract(sendId: string, reason: string, workspaceId?: string): Promise<void> {
    const nowIso = this.now().toISOString();
    if (sendId.startsWith("inapp:") || UUID_RE.test(sendId)) {
      const msgId = sendId.startsWith("inapp:") ? sendId.slice("inapp:".length) : sendId;
      if (!UUID_RE.test(msgId)) return;
      if (!workspaceId || !UUID_RE.test(workspaceId)) {
        throw new Error("retract requires a valid workspaceId for in-app message retraction.");
      }
      await this.db.execute(
        sql`UPDATE in_app_messages
            SET delivery_status = 'retracted', retracted_at = ${nowIso}::timestamptz, retract_reason = ${reason}
            WHERE workspace_id = ${workspaceId}::uuid AND message_id = ${msgId}::uuid AND retracted_at IS NULL`,
      );
      return;
    }
    if (!this.baseUrl || !this.adminKey) return;
    // HTTP retraction call for held review queue items in Campaigns.
    const [runWs, journeyRunId] = sendId.startsWith("run:") ? sendId.slice(4).split(":") : [null, null];
    if (!runWs || !journeyRunId) return;
    if (workspaceId && runWs.toLowerCase() !== workspaceId.toLowerCase()) {
      throw new Error("Cross-tenant journey retraction refused.");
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
