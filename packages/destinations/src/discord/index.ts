// Discord Incoming Webhook declarative Action destination: posts privacy-safe rich embed notifications
// for key events (VIP purchases, Reverse ETL audience entries/exits, high-value leads).
//
// Transport facts:
//   POST https://discord.com/api/webhooks/{webhook.id}/{webhook.token}
//   Docs: https://discord.com/developers/docs/resources/webhook#execute-webhook
//   Auth: webhook URL path carries the secret token (`credentialKeys: ["webhook_url"]`).
//   Success: HTTP 204 No Content (default without `?wait=true`) or HTTP 200 OK.
//   Rate limits: HTTP 429 carries `Retry-After` and/or `X-RateLimit-Reset-After` (seconds, may be fractional) plus JSON `retry_after`.
//   Invalid/revoked webhooks return HTTP 401, 403, or 404 (Unknown Webhook -> `reauth`).
//   Discord has no sandbox endpoint, so `ctx.testMode` performs a dry run (`dryRun: true`).
import { formatMinor } from "@archwayai/connections-spec";
import {
  classifyByStatus,
  defineActionDestination,
  httpError,
  MoneyMappingSchema,
  okAll,
  request,
  retryAfterMs,
  selectDestinationMoney,
} from "@archwayai/connections-sdk";
import type { ActionDestinationAdapter, DeliveryError } from "@archwayai/connections-sdk";
import { z } from "zod";

const MAX_DISCORD_WEBHOOK_URL_CHARS = 2048;
const MAX_DISCORD_TITLE_CHARS = 256;
const MAX_DISCORD_FIELD_NAME_CHARS = 256;
const MAX_DISCORD_FIELD_VALUE_CHARS = 1024;
const MAX_DISCORD_EMBED_FIELDS = 12;
const MAX_DISCORD_EMBED_TOTAL_CHARS = 6000;
const DISCORD_FOOTER_TEXT = "Archway Connections";
const DISCORD_ALLOWED_HOSTS = new Set(["discord.com", "discordapp.com"]);
const DISCORD_WEBHOOK_PATH_RE = /^\/api\/webhooks\/([0-9]{17,22})\/([A-Za-z0-9_-]{24,128})$/;
const DISCORD_FORBIDDEN_URL_SYNTAX_RE = /[\s?#\\%]/;
const CURRENCY_CODE_RE = /^[A-Za-z]{3}$/;

function hasForbiddenUrlChars(raw: string): boolean {
  if (DISCORD_FORBIDDEN_URL_SYNTAX_RE.test(raw) || raw.includes("..")) return true;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const discordConfig = z.object({
  /** Optional prefix prepended to embed titles (e.g. "[VIP]" or "[Growth]"). */
  titlePrefix: z.string().max(80).optional(),
  /** Optional webhook display username override (1 to 80 chars). */
  username: z.string().trim().min(1).max(80).optional(),
  /** Optional embed sidebar accent color (24-bit RGB integer, 0x000000 to 0xffffff). */
  embedColor: z.number().int().min(0).max(0xffffff).optional(),
  /** Privacy-by-default: raw user email is omitted unless explicitly opted in (and always post-consent-gate). */
  includeUserEmail: z.boolean().default(false),
  /** Optional allowlist of safe top-level event `properties` keys to display as Discord embed fields. */
  includeProperties: z.array(z.string().min(1).max(64)).max(MAX_DISCORD_EMBED_FIELDS).optional(),
  /** Optional event name overrides; map an event name to `null` to skip it. */
  eventMap: z.record(z.string(), z.string().nullable()).optional(),
  money: MoneyMappingSchema.optional(),
});

export type DiscordConfig = z.infer<typeof discordConfig>;

export const discordEmbedFieldSchema = z.object({
  name: z.string().min(1).max(MAX_DISCORD_FIELD_NAME_CHARS),
  value: z.string().min(1).max(MAX_DISCORD_FIELD_VALUE_CHARS),
  inline: z.boolean().optional(),
});

export const discordEmbedSchema = z.object({
  title: z.string().min(1).max(MAX_DISCORD_TITLE_CHARS),
  color: z.number().int().min(0).max(0xffffff).optional(),
  timestamp: z.string().min(1).optional(),
  fields: z.array(discordEmbedFieldSchema).min(1).max(MAX_DISCORD_EMBED_FIELDS),
  footer: z.object({ text: z.string().min(1).max(2048) }).optional(),
});

export const discordWebhookPayloadSchema = z.object({
  username: z.string().min(1).max(80).optional(),
  allowed_mentions: z.object({
    parse: z.array(z.string()).max(0),
  }),
  embeds: z.array(discordEmbedSchema).min(1).max(1),
});

export type DiscordWebhookPayload = z.infer<typeof discordWebhookPayloadSchema>;

/**
 * Validates a Discord incoming webhook URL strictly against
 * `https://discord.com/api/webhooks/<id>/<token>` or `https://discordapp.com/api/webhooks/<id>/<token>`.
 * Refuses non-HTTPS schemes, arbitrary hosts, explicit ports, userinfo, query/fragment injection,
 * percent-encoding, and path traversal.
 */
export function discordWebhookUrlProblem(raw: string): string | undefined {
  if (typeof raw !== "string" || !raw) return "Discord webhook_url must be a non-empty URL";
  if (raw.length > MAX_DISCORD_WEBHOOK_URL_CHARS) return "Discord webhook_url exceeds maximum length";
  if (hasForbiddenUrlChars(raw)) {
    return "Discord webhook_url must not contain whitespace, control characters, query, fragment, encoding, or path traversal";
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "Discord webhook_url is not a valid URL";
  }
  if (u.protocol !== "https:") return "Discord webhook_url must use https://";
  if (u.username || u.password) return "Discord webhook_url must not contain embedded credentials";
  if (u.port) return "Discord webhook_url must not specify a custom port";
  if (!DISCORD_ALLOWED_HOSTS.has(u.hostname)) {
    return "Discord webhook_url host must be discord.com or discordapp.com";
  }
  const rawAuthority = raw.slice("https://".length).split("/", 1)[0] ?? "";
  if (!DISCORD_ALLOWED_HOSTS.has(rawAuthority.toLowerCase())) {
    return "Discord webhook_url host must be discord.com or discordapp.com without explicit port or userinfo";
  }
  if (u.search || u.hash) return "Discord webhook_url must not include query parameters or fragments";
  if (!DISCORD_WEBHOOK_PATH_RE.test(u.pathname)) {
    return "Discord webhook_url path must match /api/webhooks/<snowflake>/<token>";
  }
  return undefined;
}

/** Redacts the secret webhook token segment while keeping the origin and numeric webhook ID for diagnostics. */
export function redactDiscordWebhookUrl(raw: string): string {
  if (discordWebhookUrlProblem(raw)) return "invalid-discord-webhook-url";
  const u = new URL(raw);
  const match = DISCORD_WEBHOOK_PATH_RE.exec(u.pathname);
  return match ? `${u.origin}/api/webhooks/${match[1]}/REDACTED` : "invalid-discord-webhook-url";
}

/**
 * Neutralizes Discord broadcast and entity mentions (`@everyone`, `@here`, `<@...>`, `<#...>`, `<&...>`)
 * by inserting a zero-width space inside the trigger prefix so untrusted event fields can never ping users, roles, or channels.
 */
export function escapeDiscordMentions(raw: string): string {
  return raw
    .replace(/@(everyone|here)/gi, "@\u200b$1")
    .replace(/<([@#&])/g, "<\u200b$1");
}

function truncateUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  if (maxUnits === 1) return "…";
  const limit = maxUnits - 1;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > limit) break;
    out += ch;
  }
  return `${out}…`;
}

function makeEmbedField(
  label: string,
  rawValue: string,
  opts: { code?: boolean; inline?: boolean; maxValueChars?: number } = {},
): { name: string; value: string; inline?: boolean } {
  const safeName = truncateUtf16Safe(escapeDiscordMentions(label.replace(/[\r\n\t]+/g, " ").trim() || "Field"), MAX_DISCORD_FIELD_NAME_CHARS);
  const sanitized = escapeDiscordMentions(opts.code ? rawValue.replaceAll("`", "'") : rawValue).trim() || "-";
  const valueCap = Math.min(MAX_DISCORD_FIELD_VALUE_CHARS, opts.maxValueChars ?? MAX_DISCORD_FIELD_VALUE_CHARS);
  if (opts.code) {
    const innerBudget = Math.max(1, valueCap - 2);
    const bounded = truncateUtf16Safe(sanitized, innerBudget);
    return { name: safeName, value: `\`${bounded}\``, ...(opts.inline !== undefined ? { inline: opts.inline } : {}) };
  }
  return {
    name: safeName,
    value: truncateUtf16Safe(sanitized, Math.max(1, valueCap)),
    ...(opts.inline !== undefined ? { inline: opts.inline } : {}),
  };
}

function isEmailPropertyKey(rawKey: string): boolean {
  const normalized = rawKey
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!normalized) return false;
  if (normalized === "email" || normalized === "e_mail" || normalized.includes("e_mail")) return true;
  return normalized.split("_").some((part) => part === "email" || part === "emails");
}

const EMAIL_LOCAL_END_RE = /[\p{L}\p{N}\p{M}._%+'!#$&*/=?^`{|}~"-]$/u;
const EMAIL_DOMAIN_RUN_RE = /^[\p{L}\p{N}\p{M}.\u3002\uff0e\uff61-]+/u;
const EMAIL_LABEL_RE = /^[\p{L}\p{N}\p{M}-]{1,63}$/u;
const EMAIL_TLD_RE = /^(?:[\p{L}\p{M}]{2,63}|[xX][nN]--[A-Za-z0-9-]{2,59})$/u;
const MAX_EMAIL_SCAN_PARTS = 128;

function startsWithEmailDomain(afterAt: string): boolean {
  const match = EMAIL_DOMAIN_RUN_RE.exec(afterAt.slice(0, 255));
  if (!match) return false;
  const normalized = match[0].replace(/[\u3002\uff0e\uff61]/g, ".");
  const domain = normalized.split("..", 1)[0]!.replace(/\.+$/, "");
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!EMAIL_LABEL_RE.test(label) || label.startsWith("-") || label.endsWith("-")) return false;
  }
  return EMAIL_TLD_RE.test(labels[labels.length - 1]!);
}

function containsEmailAddress(value: string): boolean {
  if (!value.includes("@")) return false;
  let idx = value.indexOf("@");
  let scanned = 0;
  while (idx !== -1) {
    scanned++;
    if (scanned > MAX_EMAIL_SCAN_PARTS) return true;
    if (idx > 0) {
      const localTail = value.slice(Math.max(0, idx - 4), idx);
      if (EMAIL_LOCAL_END_RE.test(localTail) && startsWithEmailDomain(value.slice(idx + 1, idx + 256))) {
        return true;
      }
    }
    idx = value.indexOf("@", idx + 1);
  }
  return false;
}

function formatScalarRaw(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return value.trim() ? value.trim() : undefined;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return undefined;
}

function discordRetryDelayMs(headers: Headers | undefined, text: string): number | undefined {
  const fromRetryAfter = retryAfterMs(headers);
  if (fromRetryAfter !== undefined) return fromRetryAfter;
  const resetAfter = headers?.get("x-ratelimit-reset-after");
  if (resetAfter) {
    const sec = Number(resetAfter);
    if (Number.isFinite(sec) && sec >= 0) return Math.ceil(sec * 1000);
  }
  if (text) {
    try {
      const parsed = JSON.parse(text) as { retry_after?: unknown };
      if (typeof parsed.retry_after === "number" && Number.isFinite(parsed.retry_after) && parsed.retry_after >= 0) {
        return Math.ceil(parsed.retry_after * 1000);
      }
    } catch {
      // ignore non-JSON bodies
    }
  }
  return undefined;
}

function safeDiscordExcerpt(status: number | undefined, text: string): string {
  if (status === 204 || !text) return "";
  try {
    const parsed = JSON.parse(text) as { code?: unknown; retry_after?: unknown; global?: unknown };
    return JSON.stringify({
      ...(typeof parsed.code === "number" ? { code: parsed.code } : {}),
      ...(typeof parsed.retry_after === "number" ? { retry_after: parsed.retry_after } : {}),
      ...(typeof parsed.global === "boolean" ? { global: parsed.global } : {}),
    });
  } catch {
    return `non-JSON body (${text.length} bytes)`;
  }
}

export const discordAdapter: ActionDestinationAdapter<DiscordConfig> = defineActionDestination({
  type: "discord",
  label: "Discord",
  category: "analytics",
  limits: { maxBatchSize: 1, requestsPerSecond: 1 },
  credentialKeys: ["webhook_url"],
  configSchema: discordConfig,
  classify(error: DeliveryError) {
    if (error.code === "discord_reauth" || error.code === "discord_invalid_webhook_url" || error.status === 404) {
      return "reauth";
    }
    if (error.code === "discord_retry") return "retry";
    if (error.code === "discord_drop" || error.code === "redirect_refused") return "drop";
    return classifyByStatus(error);
  },
  actions: {
    post_webhook: {
      key: "post_webhook",
      name: "Post Webhook Embed",
      description: "Posts a privacy-safe rich embed notification to a Discord channel via Incoming Webhook.",
      // Discord webhooks have no deduplication key, so ambiguous network timeouts or expired leases must become `maybe_delivered` instead of double-posting.
      idempotent: false,
      fieldsSchema: discordWebhookPayloadSchema,
      map(event, { config }) {
        const mappedName =
          config.eventMap && Object.hasOwn(config.eventMap, event.event_name) ? config.eventMap[event.event_name] : event.event_name;
        if (mappedName === null || mappedName === undefined) {
          return { kind: "skip", reason: "event skipped by eventMap" };
        }

        const money = selectDestinationMoney(event, config.money);
        if (money.kind === "skip") return money;

        const rawHeadline = `${config.titlePrefix ? `${config.titlePrefix} ` : ""}${mappedName}`.replace(/[\r\n\t]+/g, " ").trim();
        const title = truncateUtf16Safe(escapeDiscordMentions(rawHeadline || event.event_name), MAX_DISCORD_TITLE_CHARS);

        const rawFields: Array<{ label: string; value: string; code?: boolean; inline?: boolean }> = [
          { label: "Source", value: `${event.source} (${event.environment})`, inline: true },
          { label: "Event ID", value: event.event_id, code: true, inline: true },
        ];

        const includeUserId = Boolean(
          event.identity.user_id && (config.includeUserEmail || !containsEmailAddress(event.identity.user_id)),
        );
        if (includeUserId && event.identity.user_id) {
          rawFields.push({ label: "User", value: event.identity.user_id, code: true, inline: true });
        }
        if (config.includeUserEmail && event.traits.email) {
          rawFields.push({ label: "Email", value: event.traits.email, inline: true });
        }

        const props = money.event.properties;
        if (typeof props.order_id === "string" && props.order_id) {
          rawFields.push({ label: "Order", value: props.order_id, code: true, inline: true });
        }
        if (typeof props.value_minor === "number" && Number.isSafeInteger(props.value_minor) && typeof props.currency === "string" && CURRENCY_CODE_RE.test(props.currency)) {
          const cur = props.currency.toUpperCase();
          rawFields.push({ label: "Value", value: `${cur} ${formatMinor(props.value_minor, cur)}`, inline: true });
        }
        if (typeof props.retl_sync === "string" && props.retl_sync) {
          const change = typeof props.retl_change === "string" ? ` (${props.retl_change})` : "";
          rawFields.push({ label: "Reverse ETL", value: `${props.retl_sync}${change}`, inline: true });
        }
        if (typeof props.group_id === "string" && props.group_id) {
          rawFields.push({ label: "Group", value: props.group_id, code: true, inline: true });
        }

        for (const key of config.includeProperties ?? []) {
          if (!config.includeUserEmail && isEmailPropertyKey(key)) continue;
          if (!Object.hasOwn(props, key)) continue;
          const val = formatScalarRaw(props[key]);
          if (val === undefined) continue;
          if (!config.includeUserEmail && containsEmailAddress(val)) continue;
          rawFields.push({ label: key, value: val, inline: false });
        }

        const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
        let remainingTotal = MAX_DISCORD_EMBED_TOTAL_CHARS - title.length - DISCORD_FOOTER_TEXT.length;
        for (const entry of rawFields) {
          if (fields.length >= MAX_DISCORD_EMBED_FIELDS) break;
          if (!config.includeUserEmail && (containsEmailAddress(entry.label) || containsEmailAddress(entry.value))) {
            continue;
          }
          const probe = makeEmbedField(entry.label, entry.value, { code: entry.code, inline: entry.inline });
          const minNeeded = probe.name.length + (entry.code ? 3 : 1);
          if (remainingTotal < minNeeded) break;
          const maxValueChars = Math.min(MAX_DISCORD_FIELD_VALUE_CHARS, remainingTotal - probe.name.length);
          const bounded = maxValueChars < probe.value.length
            ? makeEmbedField(entry.label, entry.value, { code: entry.code, inline: entry.inline, maxValueChars })
            : probe;
          fields.push(bounded);
          remainingTotal -= bounded.name.length + bounded.value.length;
        }

        const matchInputs: string[] = [];
        if (includeUserId) matchInputs.push("uid");
        if (config.includeUserEmail && event.traits.email) matchInputs.push("em");

        const safeUsername = config.username
          ? truncateUtf16Safe(escapeDiscordMentions(config.username.replace(/[\r\n\t]+/g, " ").trim()), 80)
          : undefined;

        const payload: DiscordWebhookPayload = {
          ...(safeUsername ? { username: safeUsername } : {}),
          allowed_mentions: { parse: [] },
          embeds: [
            {
              title,
              ...(config.embedColor !== undefined ? { color: config.embedColor } : {}),
              timestamp: event.occurred_at,
              fields,
              footer: { text: DISCORD_FOOTER_TEXT },
            },
          ],
        };

        return { kind: "item", vendorEventName: mappedName, matchInputs, payload };
      },
      async perform(items, ctx) {
        if (items.length === 0) return { http: [], outcomes: [] };
        if (items.length > 1) throw new Error(`discord sends one event per request (maxBatchSize 1), got ${items.length}`);
        const item = items[0]!;
        const summary = { event_id: item.eventId, vendor_event: item.vendorEventName };
        const rawUrl = ctx.credentials.webhook_url;

        if (!rawUrl) {
          if (ctx.testMode) {
            return {
              dryRun: true,
              http: [{ method: "POST", url: "https://discord.com/api/webhooks/REDACTED/REDACTED", durationMs: 0, request: summary }],
              outcomes: okAll(1),
            };
          }
          return {
            http: [],
            outcomes: [{ ok: false, error: { message: "missing Discord webhook_url", code: "discord_reauth" } }],
          };
        }

        const urlProblem = discordWebhookUrlProblem(rawUrl);
        if (urlProblem) {
          return {
            http: [],
            outcomes: [{ ok: false, error: { message: urlProblem, code: "discord_invalid_webhook_url" } }],
          };
        }

        const redactedUrl = redactDiscordWebhookUrl(rawUrl);
        if (ctx.testMode) {
          return {
            dryRun: true,
            http: [{ method: "POST", url: redactedUrl, durationMs: 0, request: summary }],
            outcomes: okAll(1),
          };
        }

        const executeUrl = `${rawUrl}?wait=true`;
        const res = await request({
          fetch: ctx.fetch,
          method: "POST",
          url: executeUrl,
          json: item.payload,
          timeoutMs: 10_000,
          signal: ctx.signal,
          summary,
          excerptChars: 0,
        });
        res.record.url = redactedUrl;
        res.record.responseExcerpt = safeDiscordExcerpt(res.status, res.text);

        if (res.error) {
          return {
            http: [res.record],
            outcomes: [
              {
                ok: false,
                error: {
                  ...res.error,
                  message: "Discord webhook request failed",
                },
              },
            ],
          };
        }
        if (res.status !== undefined && res.status >= 300 && res.status < 400) {
          return {
            http: [res.record],
            outcomes: [{ ok: false, error: { message: `HTTP ${res.status} redirect refused`, status: res.status, code: "redirect_refused" } }],
          };
        }
        if (res.status !== undefined && res.status >= 200 && res.status < 300) {
          return { http: [res.record], outcomes: okAll(1) };
        }
        if (res.status === 429) {
          return {
            http: [res.record],
            outcomes: [
              {
                ok: false,
                error: {
                  message: "Discord webhook rate limited (HTTP 429)",
                  status: 429,
                  code: "discord_retry",
                  retryAfterMs: discordRetryDelayMs(res.headers, res.text),
                },
              },
            ],
          };
        }
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          return {
            http: [res.record],
            outcomes: [
              {
                ok: false,
                error: {
                  message: `Discord webhook rejected (HTTP ${res.status})`,
                  status: res.status,
                  code: "discord_reauth",
                },
              },
            ],
          };
        }
        if (res.status === 400) {
          return {
            http: [res.record],
            outcomes: [
              {
                ok: false,
                error: {
                  message: "Discord webhook payload rejected (HTTP 400)",
                  status: 400,
                  code: "discord_drop",
                },
              },
            ],
          };
        }

        return { http: [res.record], outcomes: [{ ok: false, error: httpError(res) }] };
      },
    },
  },
});
