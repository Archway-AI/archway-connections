// Signed generic HTTP webhook destination: delivers post-consent canonical events to any HTTPS endpoint (or explicitly allowlisted dev origin)
// with replay-resistant HMAC-SHA256 signatures (`t=<unix>,v1=<hex>`) and deterministic delivery idempotency keys.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { ConsentScope, Context, effectiveScope, Environment, EventId, EventSource, EventType, signWebhookBody, Traits, verifyWebhookSignature } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { classifyByStatus, failAll, httpError, okAll, redactUrl, request } from "@archwayai/connections-sdk";
import type { ActionManifest, DeliveryError, DestinationAdapter, MapContext, MappedItem, MapResult, SendResult } from "@archwayai/connections-sdk";
import { z } from "zod";

const RESERVED_HEADERS = new Set([
  "host",
  "content-type",
  "content-length",
  "transfer-encoding",
  "connection",
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-archway-timestamp",
  "x-archway-delivery-id",
]);

const HEADER_NAME = /^[A-Za-z0-9-]+$/;
const NO_CRLF = /^[^\r\n]*$/;

export const webhookConfig = z
  .object({
    url: z.string().min(1).max(2048),
    mode: z.enum(["batch", "single"]).default("batch"),
    /** Privacy-by-default: raw traits are omitted unless explicitly opted in (and always post-consent-gate). */
    includeTraits: z.boolean().default(false),
    /** Optional non-secret custom headers. Auth/secret headers are rejected here; use `signing_secret` via CredentialSource. */
    headers: z.record(z.string().regex(HEADER_NAME).max(64), z.string().regex(NO_CRLF).max(512)).optional(),
    signatureHeader: z.string().regex(HEADER_NAME).max(64).default("x-archway-signature"),
    eventMap: z.record(z.string(), z.string().nullable()).optional(),
  })
  .superRefine((cfg, ctx) => {
    const sigLower = cfg.signatureHeader.toLowerCase();
    if (RESERVED_HEADERS.has(sigLower)) {
      ctx.addIssue({ code: "custom", path: ["signatureHeader"], message: `signatureHeader cannot use reserved header ${cfg.signatureHeader}` });
    }
    if (!cfg.headers) return;
    const entries = Object.entries(cfg.headers);
    if (entries.length > 16) ctx.addIssue({ code: "custom", path: ["headers"], message: "at most 16 custom headers are allowed" });
    for (const [key] of entries) {
      const lower = key.toLowerCase();
      if (RESERVED_HEADERS.has(lower) || lower === sigLower) {
        ctx.addIssue({ code: "custom", path: ["headers", key], message: `header ${key} is reserved and cannot be set in config` });
      }
    }
  });

export type WebhookConfig = z.infer<typeof webhookConfig>;

export const webhookEventPayloadSchema = z.object({
  event_id: EventId,
  event_name: z.string().min(1).max(128),
  type: EventType,
  occurred_at: z.iso.datetime({ offset: true }),
  source: EventSource,
  environment: Environment,
  workspace_id: z.string().max(128).optional(),
  consent_scope: ConsentScope,
  identity: z.object({
    instance_id: z.string().min(1).max(128).nullable(),
    session_id: z.string().min(1).max(128).nullable(),
    user_id: z.string().min(1).max(128).nullable(),
  }),
  context: Context.unwrap().omit({ ip: true }),
  properties: z.record(z.string(), z.unknown()),
  traits: Traits.optional(),
});

export type WebhookEventPayload = {
  event_id: string;
  event_name: string;
  type: ArchwayEvent["type"];
  occurred_at: string;
  source: ArchwayEvent["source"];
  environment: ArchwayEvent["environment"];
  workspace_id?: string;
  consent_scope: string;
  identity: ArchwayEvent["identity"];
  context: Omit<ArchwayEvent["context"], "ip">;
  properties: ArchwayEvent["properties"];
  traits?: ArchwayEvent["traits"];
};

const originOf = (value: string): string | undefined => {
  try {
    const u = new URL(value);
    return u.origin === "null" ? undefined : u.origin;
  } catch {
    return undefined;
  }
};

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isPrivateIpv6(rawHost: string): boolean {
  const host = rawHost.toLowerCase();
  if (host === "::" || host === "::1") return true;
  // IPv4-mapped IPv6 in dotted (`::ffff:127.0.0.1`) or normalized hex (`::ffff:7f00:1`) form.
  const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (mappedDotted) return isPrivateIpv4(mappedDotted[1]!);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  if (host.startsWith("64:ff9b:")) return true; // NAT64 well-known prefix
  const firstGroup = host.split(":")[0];
  if (firstGroup) {
    const first = parseInt(firstGroup, 16);
    if (!Number.isNaN(first)) {
      if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
      if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
      if ((first & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
    }
  }
  return false;
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || host === "metadata" || host === "metadata.google.internal") return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return true;
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const ipVersion = isIP(unbracketed);
  if (ipVersion === 4) return isPrivateIpv4(unbracketed);
  if (ipVersion === 6) return isPrivateIpv6(unbracketed);
  return false;
}

/**
 * Validates a webhook target URL against SSRF rules:
 *   - Must be a valid http(s) URL with no embedded username/password.
 *   - Exact origins listed in `CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS` (comma-separated) are permitted (including `http:` for local dev/tests).
 *   - When `CONNECTIONS_WEBHOOK_STRICT_ALLOWLIST=1`, ONLY origins listed in `CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS` are permitted.
 *   - Otherwise, requires `https:` and refuses loopback, link-local, metadata, CGNAT, RFC1918, ULA, and `.local`/`.internal`/`.localhost` hosts.
 */
export function webhookUrlProblem(url: string, env: Record<string, string | undefined> = process.env): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "webhook url is not a valid http(s) url";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "webhook url must use https (or an allowlisted http origin)";
  if (parsed.username || parsed.password) return "webhook url must not include embedded credentials";
  const origin = parsed.origin;
  if (!origin || origin === "null") return "webhook url is not a valid http(s) url";

  const allowed = (env.CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((v) => originOf(v.trim()))
    .filter((o): o is string => o !== undefined);

  if (allowed.includes(origin)) return undefined;
  if (env.CONNECTIONS_WEBHOOK_STRICT_ALLOWLIST === "1") {
    return `webhook url ${origin} is not in CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS`;
  }
  if (parsed.protocol !== "https:") return `webhook url ${origin} must use https unless its origin is in CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS`;
  if (isBlockedHostname(parsed.hostname)) return `webhook url host ${parsed.hostname} is private or reserved`;
  return undefined;
}

/** Deterministic idempotency token for a webhook delivery batch or single event. */
export function webhookDeliveryId(items: { workspaceId?: string; eventId: string; trust?: number }[]): string {
  const lines = items.map((i) => `${i.workspaceId ?? ""}:${i.eventId}:${i.trust ?? 1}`).sort();
  return `whd_${createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 32)}`;
}

export { signWebhookBody, verifyWebhookSignature };

const SINGLE_MODE_ITEMS = new WeakSet<WebhookEventPayload>();

export function mapWebhook(event: ArchwayEvent, ctx: MapContext<WebhookConfig>): MapResult {
  const mappedName = ctx.config.eventMap && event.event_name in ctx.config.eventMap ? ctx.config.eventMap[event.event_name] : event.event_name;
  if (mappedName === null || mappedName === undefined) return { kind: "skip", reason: "event skipped by eventMap" };
  const { ip: _ip, ...safeContext } = event.context;
  const payload: WebhookEventPayload = {
    event_id: event.event_id,
    event_name: mappedName,
    type: event.type,
    occurred_at: event.occurred_at,
    source: event.source,
    environment: event.environment,
    ...(event.tenant_id ? { workspace_id: event.tenant_id } : {}),
    consent_scope: effectiveScope(event.consent),
    identity: event.identity,
    context: safeContext,
    properties: event.properties,
    ...(ctx.config.includeTraits ? { traits: event.traits } : {}),
  };
  if (ctx.config.mode === "single") SINGLE_MODE_ITEMS.add(payload);
  const matchInputs: string[] = [];
  if (event.identity.user_id) matchInputs.push("uid");
  if (event.identity.instance_id) matchInputs.push("iid");
  if (ctx.config.includeTraits && event.traits.email) matchInputs.push("em");
  if (ctx.config.includeTraits && event.traits.phone) matchInputs.push("ph");
  return { kind: "item", vendorEventName: mappedName, matchInputs, item: payload };
}

async function sendOneRequest(
  rawBody: string,
  deliveryId: string,
  ts: number,
  summary: Record<string, unknown>,
  ctx: Parameters<DestinationAdapter<WebhookConfig>["send"]>[1],
) {
  const signature = signWebhookBody(rawBody, ctx.credentials.signing_secret!, ts);
  const headers: Record<string, string> = {
    ...(ctx.config.headers ?? {}),
    "content-type": "application/json",
    "x-archway-timestamp": String(ts),
    "x-archway-delivery-id": deliveryId,
    [ctx.config.signatureHeader.toLowerCase()]: signature,
  };
  const res = await request({
    fetch: ctx.fetch,
    method: "POST",
    url: ctx.config.url,
    headers,
    rawBody,
    timeoutMs: 15_000,
    signal: ctx.signal,
    summary,
    excerptChars: 200,
  });
  if (res.error) return { record: res.record, outcome: { ok: false as const, error: res.error } };
  if (res.status !== undefined && res.status >= 200 && res.status < 300) return { record: res.record, outcome: { ok: true as const } };
  if (res.status !== undefined && res.status >= 300 && res.status < 400) {
    return {
      record: res.record,
      outcome: { ok: false as const, error: { message: `HTTP ${res.status} redirect refused`, status: res.status, code: "redirect_refused" } satisfies DeliveryError },
    };
  }
  return { record: res.record, outcome: { ok: false as const, error: { ...httpError(res) } satisfies DeliveryError } };
}

async function send(items: MappedItem[], ctx: Parameters<DestinationAdapter<WebhookConfig>["send"]>[1]): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const payloads = items.map((i) => i.item as WebhookEventPayload);
  const deliveryId = webhookDeliveryId(payloads.map((p) => ({ workspaceId: p.workspace_id, eventId: p.event_id, trust: p.source === "server" || p.source === "shopify_checkout" ? 2 : 1 })));
  const summary = { mode: ctx.config.mode, count: payloads.length, delivery_id: deliveryId, events: payloads.map((p) => p.event_id) };

  const problem = webhookUrlProblem(ctx.config.url);
  if (problem) return { http: [], outcomes: failAll(items.length, { message: problem, code: "url_not_allowed" }) };
  if (ctx.testMode) return { dryRun: true, http: [{ method: "POST", url: redactUrl(ctx.config.url), durationMs: 0, request: summary }], outcomes: okAll(items.length) };

  const ts = Math.floor(ctx.now.getTime() / 1000);
  if (ctx.config.mode === "single") {
    const http: SendResult["http"] = [];
    const outcomes: SendResult["outcomes"] = [];
    for (const payload of payloads) {
      const id = webhookDeliveryId([{ workspaceId: payload.workspace_id, eventId: payload.event_id, trust: payload.source === "server" || payload.source === "shopify_checkout" ? 2 : 1 }]);
      const rawBody = JSON.stringify({ delivery_id: id, sent_at: ctx.now.toISOString(), event: payload });
      const one = await sendOneRequest(rawBody, id, ts, { mode: "single", count: 1, delivery_id: id, events: [payload.event_id] }, ctx);
      http.push(one.record);
      outcomes.push(one.outcome);
    }
    return { http, outcomes };
  }

  const rawBody = JSON.stringify({ delivery_id: deliveryId, sent_at: ctx.now.toISOString(), events: payloads });
  const res = await sendOneRequest(rawBody, deliveryId, ts, summary, ctx);
  return { http: [res.record], outcomes: items.map(() => res.outcome) };
}

export const webhookAdapter: DestinationAdapter<WebhookConfig> & { readonly actions: ActionManifest[] } = {
  type: "webhook",
  label: "Webhook",
  category: "analytics",
  limits: { maxBatchSize: 100, requestsPerSecond: 20 },
  credentialKeys: ["signing_secret"],
  configSchema: webhookConfig,
  actions: [
    {
      key: "deliver_events",
      name: "Deliver Signed Webhook",
      description: "Delivers post-consent canonical events to an HTTPS endpoint signed with replay-resistant HMAC-SHA256.",
      fields_schema: z.toJSONSchema(webhookEventPayloadSchema, { unrepresentable: "any" }) as Record<string, unknown>,
      dynamic_fields: [],
    },
  ],
  map: mapWebhook,
  // Single-mode events each get their own group key so the worker applies per-request rate limiting, consent/erasure checks, and fresh timestamps.
  groupKey: (item) => {
    const payload = item.item as WebhookEventPayload;
    return SINGLE_MODE_ITEMS.has(payload) ? `single:${item.eventId}` : (payload.workspace_id ?? "");
  },
  send,
  classify: (error) => (error.code === "url_not_allowed" ? "reauth" : error.code === "redirect_refused" ? "drop" : classifyByStatus(error)),
  configProblem: (config) => webhookUrlProblem(config.url),
};
