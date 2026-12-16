// Slack declarative Action destination: posts privacy-safe Block Kit notifications for key events
// (VIP purchases, Reverse ETL audience entries/exits, high-value leads) with live `dynamicFields.channel` lookup.
//
// Transport facts, read 2026-12-11:
//   POST https://slack.com/api/chat.postMessage  https://api.slack.com/methods/chat.postMessage
//   GET  https://slack.com/api/conversations.list https://api.slack.com/methods/conversations.list
//   Auth: `Authorization: Bearer <bot_token>` (xoxb-..., requires `chat:write` and optionally `channels:read`).
//   Slack returns HTTP 200 with `{ ok: false, error: "..." }` for application-level errors (including invalid_auth & ratelimited).
//   Rate limit: ~1 message/second per channel (Tier 1); HTTP 429 carries `Retry-After`.
//   Slack has no sandbox endpoint, so `ctx.testMode` performs a dry run (`dryRun: true`).
import { currencyExponent, toMajor } from "@archwayai/connections-spec";
import { classifyByStatus, defineActionDestination, httpError, MoneyMappingSchema, okAll, readBoundedText, request, retryAfterMs, selectDestinationMoney } from "@archwayai/connections-sdk";
import type { ActionDestinationAdapter, DeliveryError } from "@archwayai/connections-sdk";
import { z } from "zod";

const SLACK_API = "https://slack.com/api";
const MAX_CHANNEL_PAGES = 20;
const MAX_SLACK_FIELD_CHARS = 2000;
const MAX_SLACK_TEXT_CHARS = 3000;

const SLACK_REAUTH_ERRORS = new Set([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "missing_scope",
  "ekm_access_denied",
]);

const SLACK_RETRY_ERRORS = new Set([
  "ratelimited",
  "internal_error",
  "service_unavailable",
  "fatal_error",
  "request_timeout",
]);

export const slackConfig = z.object({
  /** Slack channel ID (e.g. `C0123456789`), discoverable via `dynamicFields.channel`. */
  channel: z.string().min(1).max(128).regex(/^[CGD][A-Z0-9]{4,32}$/, "channel must be a Slack channel ID (e.g. C0123456789)"),
  /** Optional prefix prepended to alert headlines (e.g. "[VIP]" or "[Growth]"). */
  titlePrefix: z.string().max(80).optional(),
  /** Privacy-by-default: raw user email is omitted unless explicitly opted in (and always post-consent-gate). */
  includeUserEmail: z.boolean().default(false),
  /** Optional allowlist of safe top-level event `properties` keys to display as Slack mrkdwn fields. */
  includeProperties: z.array(z.string().min(1).max(64)).max(12).optional(),
  /** Optional event name overrides; map an event name to `null` to skip it. */
  eventMap: z.record(z.string(), z.string().nullable()).optional(),
  money: MoneyMappingSchema.optional(),
});

export type SlackConfig = z.infer<typeof slackConfig>;

export const slackPostMessageSchema = z.object({
  channel: z.string().min(1).max(128),
  text: z.string().min(1).max(3000),
  blocks: z.array(z.record(z.string(), z.unknown())).min(1).max(20),
});

export type SlackPostMessagePayload = z.infer<typeof slackPostMessageSchema>;

/** Escapes Slack mrkdwn special characters so event values cannot inject `<!channel>`, `<!here>`, or spoofed links. */
export function escapeSlackMrkdwn(raw: string): string {
  return raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function truncateEscapedMrkdwn(escaped: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (escaped.length <= maxLen) return escaped;
  if (maxLen === 1) return "…";
  // Avoid slicing mid-entity (`&amp;`, `&lt;`, `&gt;`).
  const sliced = escaped.slice(0, maxLen - 1).replace(/&(?:[a-z]{0,3})?$/, "");
  return `${sliced}…`;
}

function makeMrkdwnField(label: string, rawValue: string, code = false): { type: "mrkdwn"; text: string } {
  const safeLabel = truncateEscapedMrkdwn(escapeSlackMrkdwn(label), 120);
  const prefix = `*${safeLabel}*\n`;
  const escapedVal = escapeSlackMrkdwn(code ? rawValue.replaceAll("`", "'") : rawValue);
  const wrapperOverhead = code ? 2 : 0;
  const budget = Math.max(1, MAX_SLACK_FIELD_CHARS - prefix.length - wrapperOverhead);
  const bounded = truncateEscapedMrkdwn(escapedVal, budget);
  return { type: "mrkdwn", text: code ? `${prefix}\`${bounded}\`` : `${prefix}${bounded}` };
}

function formatScalarRaw(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return value.trim() ? value.trim().slice(0, 160) : undefined;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function safeSlackExcerpt(text: string): string {
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as { ok?: unknown; ts?: unknown; channel?: unknown; error?: unknown };
    return JSON.stringify({
      ok: typeof parsed.ok === "boolean" ? parsed.ok : undefined,
      ...(typeof parsed.ts === "string" ? { ts: parsed.ts } : {}),
      ...(typeof parsed.channel === "string" ? { channel: parsed.channel } : {}),
      ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
    });
  } catch {
    return `non-JSON body (${text.length} bytes)`;
  }
}

export const slackAdapter: ActionDestinationAdapter<SlackConfig> = defineActionDestination({
  type: "slack",
  label: "Slack",
  category: "analytics",
  limits: { maxBatchSize: 1, requestsPerSecond: 1 },
  credentialKeys: ["bot_token"],
  configSchema: slackConfig,
  classify(error: DeliveryError) {
    if (error.code === "slack_reauth") return "reauth";
    if (error.code === "slack_retry") return "retry";
    if (error.code === "slack_drop" || error.code === "redirect_refused") return "drop";
    return classifyByStatus(error);
  },
  actions: {
    post_message: {
      key: "post_message",
      name: "Post Channel Message",
      description: "Posts a privacy-safe Block Kit notification to a Slack channel using chat.postMessage.",
      // Slack chat.postMessage has no deduplication key, so ambiguous network timeouts or expired leases must become `maybe_delivered` instead of auto-retrying.
      idempotent: false,
      fieldsSchema: slackPostMessageSchema,
      dynamicFields: {
        async channel({ credentials, fetch: fetchImpl, signal }) {
          const token = credentials.bot_token;
          if (!token) throw new Error("missing Slack bot_token");
          const combinedSignal = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
          const choices: { label: string; value: string; description?: string }[] = [];
          const seenIds = new Set<string>();
          const seenCursors = new Set<string>();
          let cursor: string | undefined;

          for (let page = 0; page < MAX_CHANNEL_PAGES; page++) {
            const base = `${SLACK_API}/conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=200`;
            const url = cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base;
            const res = await fetchImpl(url, {
              method: "GET",
              headers: { authorization: `Bearer ${token}` },
              redirect: "manual",
              signal: combinedSignal,
            });
            if (res.status >= 300 && res.status < 400) throw new Error(`Slack API refused HTTP ${res.status} redirect`);
            if (!res.ok) throw new Error(`Slack conversations.list failed (HTTP ${res.status})`);
            const { text } = await readBoundedText(res, 2 * 1024 * 1024, { throwOnOverflow: true });
            const data = JSON.parse(text) as {
              ok?: boolean;
              error?: string;
              channels?: { id?: string; name?: string; topic?: { value?: string } }[];
              response_metadata?: { next_cursor?: string };
            };
            if (!data.ok) throw new Error(`Slack conversations.list error: ${data.error ?? "unknown_error"}`);
            for (const ch of data.channels ?? []) {
              if (typeof ch.id !== "string" || typeof ch.name !== "string" || seenIds.has(ch.id)) continue;
              seenIds.add(ch.id);
              choices.push({
                label: `#${ch.name}`,
                value: ch.id,
                ...(ch.topic?.value ? { description: ch.topic.value.slice(0, 120) } : {}),
              });
            }
            const nextCursor = data.response_metadata?.next_cursor?.trim();
            if (!nextCursor || seenCursors.has(nextCursor)) break;
            seenCursors.add(nextCursor);
            cursor = nextCursor;
          }
          return choices;
        },
      },
      map(event, { config }) {
        const mappedName =
          config.eventMap && Object.hasOwn(config.eventMap, event.event_name) ? config.eventMap[event.event_name] : event.event_name;
        if (mappedName === null || mappedName === undefined) {
          return { kind: "skip", reason: "event skipped by eventMap" };
        }

        const money = selectDestinationMoney(event, config.money);
        if (money.kind === "skip") return money;
        const safeName = escapeSlackMrkdwn(mappedName);
        const prefix = config.titlePrefix ? `${escapeSlackMrkdwn(config.titlePrefix)} ` : "";
        const headline = `${prefix}${safeName}`;
        const plainHeadline = `${config.titlePrefix ? `${config.titlePrefix} ` : ""}${mappedName}`.replace(/[\r\n\t]+/g, " ").trim();

        const fields: { type: "mrkdwn"; text: string }[] = [
          makeMrkdwnField("Source", `${event.source} (${event.environment})`),
          makeMrkdwnField("Event ID", event.event_id, true),
        ];

        if (event.identity.user_id) {
          fields.push(makeMrkdwnField("User", event.identity.user_id, true));
        }
        if (config.includeUserEmail && event.traits.email) {
          fields.push(makeMrkdwnField("Email", event.traits.email));
        }

        const props = money.event.properties;
        if (typeof props.order_id === "string" && props.order_id) {
          fields.push(makeMrkdwnField("Order", props.order_id, true));
        }
        if (typeof props.value_minor === "number" && typeof props.currency === "string" && props.currency.length === 3) {
          const cur = props.currency.toUpperCase();
          const amount = toMajor(props.value_minor, cur).toFixed(currencyExponent(cur));
          fields.push(makeMrkdwnField("Value", `${cur} ${amount}`));
        }
        if (typeof props.retl_sync === "string" && props.retl_sync) {
          const change = typeof props.retl_change === "string" ? ` (${props.retl_change})` : "";
          fields.push(makeMrkdwnField("Reverse ETL", `${props.retl_sync}${change}`));
        }
        if (typeof props.group_id === "string" && props.group_id) {
          fields.push(makeMrkdwnField("Group", props.group_id, true));
        }

        for (const key of config.includeProperties ?? []) {
          if (!Object.hasOwn(props, key)) continue;
          const val = formatScalarRaw(props[key]);
          if (val !== undefined && fields.length < 10) {
            fields.push(makeMrkdwnField(key, val));
          }
        }

        const matchInputs: string[] = [];
        if (event.identity.user_id) matchInputs.push("uid");
        if (event.identity.instance_id) matchInputs.push("iid");
        if (config.includeUserEmail && event.traits.email) matchInputs.push("em");

        const payload: SlackPostMessagePayload = {
          channel: config.channel,
          text: truncateEscapedMrkdwn(`${headline} (${escapeSlackMrkdwn(event.event_id)})`, MAX_SLACK_TEXT_CHARS),
          blocks: [
            { type: "header", text: { type: "plain_text", text: plainHeadline.slice(0, 150), emoji: false } },
            { type: "section", fields: fields.slice(0, 10) },
          ],
        };

        return { kind: "item", vendorEventName: mappedName, matchInputs, payload };
      },
      async perform(items, ctx) {
        if (items.length === 0) return { http: [], outcomes: [] };
        if (items.length > 1) throw new Error(`slack sends one event per request (maxBatchSize 1), got ${items.length}`);
        const item = items[0]!;
        const url = `${SLACK_API}/chat.postMessage`;
        const summary = { channel: item.payload.channel, event_id: item.eventId, vendor_event: item.vendorEventName };

        if (ctx.testMode) {
          return { dryRun: true, http: [{ method: "POST", url, durationMs: 0, request: summary }], outcomes: okAll(1) };
        }

        const res = await request({
          fetch: ctx.fetch,
          method: "POST",
          url,
          headers: { authorization: `Bearer ${ctx.credentials.bot_token!}` },
          json: item.payload,
          timeoutMs: 10_000,
          signal: ctx.signal,
          summary,
          excerptChars: 0,
        });
        res.record.responseExcerpt = safeSlackExcerpt(res.text);

        if (res.error) return { http: [res.record], outcomes: [{ ok: false, error: res.error }] };
        if (res.status !== undefined && res.status >= 300 && res.status < 400) {
          return { http: [res.record], outcomes: [{ ok: false, error: { message: `HTTP ${res.status} redirect refused`, status: res.status, code: "redirect_refused" } }] };
        }
        if (res.status !== undefined && res.status >= 200 && res.status < 300) {
          let ok: boolean;
          let slackErr: string | undefined;
          try {
            const body = JSON.parse(res.text) as { ok?: unknown; error?: unknown };
            ok = body.ok === true;
            slackErr = typeof body.error === "string" ? body.error : undefined;
          } catch {
            return { http: [res.record], outcomes: [{ ok: false, error: { message: "Slack returned non-JSON 2xx response", status: res.status, code: "slack_retry" } }] };
          }
          if (ok) return { http: [res.record], outcomes: okAll(1) };
          if (slackErr === "ratelimited") {
            return {
              http: [res.record],
              outcomes: [
                {
                  ok: false,
                  error: {
                    message: "Slack API error: ratelimited",
                    status: 429,
                    code: "slack_retry",
                    retryAfterMs: retryAfterMs(res.headers),
                  },
                },
              ],
            };
          }
          const code = slackErr && SLACK_REAUTH_ERRORS.has(slackErr)
            ? "slack_reauth"
            : slackErr && SLACK_RETRY_ERRORS.has(slackErr)
              ? "slack_retry"
              : "slack_drop";
          return {
            http: [res.record],
            outcomes: [{ ok: false, error: { message: `Slack API error: ${slackErr ?? "unknown_error"}`, status: res.status, code } }],
          };
        }

        return { http: [res.record], outcomes: [{ ok: false, error: httpError(res) }] };
      },
    },
  },
});
