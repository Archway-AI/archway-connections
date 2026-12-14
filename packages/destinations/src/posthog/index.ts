// PostHog declarative Action destination: product analytics for SaaS, Web, Mobile, and eCommerce
// (`capture`, `identify`, `group_identify`, `alias`) via PostHog's Batch Capture API.
//
// Transport facts, read 2026-12-11:
//   POST https://us.i.posthog.com/batch/  (or https://eu.i.posthog.com/batch/ or self-hosted HTTPS)
//   Docs: https://posthog.com/docs/api/capture
//   Auth: `api_key` (Project API Key `phc_...`) in the JSON request body (never logged in summaries or excerpts).
//   Deduplication: `$insert_id` per event deduplicates retries within PostHog's ingestion window.
//   Batch limit: recommended <= 100 events/request; HTTP 200 `{ status: 1 }` on success; 401 on invalid key; 429/5xx retryable.
//   PostHog has no sandbox flag on `/batch/`, so `ctx.testMode` performs a dry run (`dryRun: true`).
import { isIP } from "node:net";
import { classifyByStatus, defineActionDestination, failAll, httpError, okAll, redactUrl, request } from "@archwayai/connections-sdk";
import type { ActionDestinationAdapter, ActionMappedItem, DeliveryError, SendContext, SendResult } from "@archwayai/connections-sdk";
import { z } from "zod";
import { stableEventUuid } from "../uuid.ts";

export const DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com";
const DEFAULT_ALLOWED_POSTHOG_ORIGINS = new Set(["https://us.i.posthog.com", "https://eu.i.posthog.com"]);

const PII_TRAIT_EXACT = new Set([
  "name",
  "fullname",
  "full_name",
  "displayname",
  "display_name",
  "firstname",
  "first_name",
  "lastname",
  "last_name",
  "givenname",
  "given_name",
  "familyname",
  "family_name",
  "middlename",
  "middle_name",
  "nickname",
  "nick_name",
  "username",
  "user_name",
  "contact_name",
  "person_name",
  "email",
  "email_address",
  "phone",
  "phone_number",
  "mobile",
  "telephone",
  "tel",
  "cell",
  "address",
  "street",
  "street_address",
  "address1",
  "address2",
  "address_line_1",
  "address_line_2",
  "city",
  "state",
  "region",
  "province",
  "zip",
  "zipcode",
  "zip_code",
  "postal",
  "postal_code",
  "country",
  "ssn",
  "social_security",
  "social_security_number",
  "dob",
  "date_of_birth",
  "birthdate",
  "birthday",
  "gender",
  "sex",
  "ip",
  "ip_address",
  "avatar",
  "photo",
  "picture",
  "tax_id",
  "passport",
  "drivers_license",
  "credit_card",
  "card_number",
  "iban",
  "bank_account",
]);

const PII_TRAIT_TOKENS = new Set([
  "email",
  "phone",
  "mobile",
  "telephone",
  "street",
  "address",
  "postal",
  "zipcode",
  "ssn",
  "birthdate",
  "birthday",
  "passport",
  "password",
  "secret",
  "token",
  "iban",
]);

function isPiiTraitKey(rawKey: string): boolean {
  const normalized = rawKey
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!normalized) return true;
  if (PII_TRAIT_EXACT.has(normalized)) return true;
  return normalized.split("_").some((token) => PII_TRAIT_TOKENS.has(token));
}

function filterExtraTraits(
  extra: Record<string, unknown> | undefined,
  includeTraits: boolean,
  allowedTraitKeys: readonly string[] | undefined,
): Record<string, unknown> {
  if (!extra) return {};
  if (includeTraits) return { ...extra };
  const allowSet = allowedTraitKeys ? new Set(allowedTraitKeys) : undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (allowSet && !allowSet.has(k)) continue;
    if (isPiiTraitKey(k)) continue;
    out[k] = v;
  }
  return out;
}

export const posthogConfig = z.object({
  /** PostHog ingest host (`https://us.i.posthog.com`, `https://eu.i.posthog.com`, or an origin listed in `CONNECTIONS_POSTHOG_ALLOWED_ORIGINS`). */
  host: z.string().min(1).max(2048).default(DEFAULT_POSTHOG_HOST),
  /** Privacy-by-default: raw PII traits (email, phone, name, address, and recognized PII keys in `traits.extra`) are omitted unless explicitly opted in. */
  includeTraits: z.boolean().default(false),
  /** Optional allowlist of non-PII `traits.extra` keys forwarded when `includeTraits` is false. */
  allowedTraitKeys: z.array(z.string().min(1).max(64)).max(64).optional(),
  /** Default PostHog group type for `group` events when `properties.group_type` is not provided. */
  defaultGroupType: z.string().min(1).max(64).regex(/^[a-z][a-z0-9_-]*$/).default("company"),
  /** Optional event name overrides for `capture`; map an event name to `null` to skip it. */
  eventMap: z.record(z.string(), z.string().nullable()).optional(),
});

export type PostHogConfig = z.infer<typeof posthogConfig>;

export const posthogEventSchema = z.object({
  uuid: z.uuid(),
  event: z.string().min(1).max(200),
  distinct_id: z.string().min(1).max(200),
  timestamp: z.string().min(1),
  properties: z.record(z.string(), z.unknown()),
});

export type PostHogEventPayload = z.infer<typeof posthogEventSchema>;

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
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(rawHost: string): boolean {
  const host = rawHost.toLowerCase();
  if (host === "::" || host === "::1") return true;
  const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (mappedDotted) return isPrivateIpv4(mappedDotted[1]!);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  if (host.startsWith("64:ff9b:")) return true;
  const firstGroup = host.split(":")[0];
  if (firstGroup) {
    const first = parseInt(firstGroup, 16);
    if (!Number.isNaN(first)) {
      if ((first & 0xfe00) === 0xfc00) return true;
      if ((first & 0xffc0) === 0xfe80) return true;
      if ((first & 0xff00) === 0xff00) return true;
    }
  }
  return false;
}

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || host === "metadata" || host === "metadata.google.internal") return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return true;
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const v = isIP(unbracketed);
  if (v === 4) return isPrivateIpv4(unbracketed);
  if (v === 6) return isPrivateIpv6(unbracketed);
  return false;
}

/**
 * Validates a PostHog host URL against SSRF and DNS-rebinding attacks:
 *   - Permits exact origins explicitly listed in `CONNECTIONS_POSTHOG_ALLOWED_ORIGINS`.
 *   - Unless `CONNECTIONS_POSTHOG_STRICT_ALLOWLIST=1`, also permits official PostHog Cloud origins (`https://us.i.posthog.com`, `https://eu.i.posthog.com`).
 *   - Refuses all other hosts (including arbitrary public domains that could resolve to private/loopback IPs) unless explicitly allowlisted by the operator.
 */
export function posthogUrlProblem(rawHost: string, env: Record<string, string | undefined> = process.env): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawHost);
  } catch {
    return "posthog host is not a valid http(s) url";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "posthog host must use https (or an allowlisted http origin)";
  if (parsed.username || parsed.password) return "posthog host must not include embedded credentials";
  if (parsed.search || parsed.hash) return "posthog host must not include query parameters or fragments";
  const origin = parsed.origin;
  if (!origin || origin === "null") return "posthog host is not a valid http(s) url";

  const allowed = (env.CONNECTIONS_POSTHOG_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((v) => originOf(v.trim()))
    .filter((o): o is string => o !== undefined);

  if (allowed.includes(origin)) return undefined;
  if (env.CONNECTIONS_POSTHOG_STRICT_ALLOWLIST === "1") {
    return `posthog host ${origin} is not in CONNECTIONS_POSTHOG_ALLOWED_ORIGINS`;
  }
  if (DEFAULT_ALLOWED_POSTHOG_ORIGINS.has(origin)) return undefined;
  if (parsed.protocol !== "https:") return `posthog host ${origin} must use https unless its origin is in CONNECTIONS_POSTHOG_ALLOWED_ORIGINS`;
  if (isBlockedHost(parsed.hostname)) return `posthog host ${parsed.hostname} is private or reserved`;
  return `posthog host ${origin} must be a PostHog Cloud origin (https://us.i.posthog.com, https://eu.i.posthog.com) or listed in CONNECTIONS_POSTHOG_ALLOWED_ORIGINS`;
}

function batchEndpointOf(host: string): string {
  const base = host.replace(/\/+$/, "");
  return base.endsWith("/batch") ? `${base}/` : `${base}/batch/`;
}

function safePostHogExcerpt(text: string): string {
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as { status?: unknown; type?: unknown; code?: unknown };
    return JSON.stringify({
      ...(parsed.status !== undefined ? { status: parsed.status } : {}),
      ...(typeof parsed.type === "string" ? { type: parsed.type } : {}),
      ...(typeof parsed.code === "string" ? { code: parsed.code } : {}),
    });
  } catch {
    return `non-JSON body (${text.length} bytes)`;
  }
}

async function performBatch(items: ActionMappedItem<PostHogEventPayload>[], ctx: SendContext<PostHogConfig>): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const problem = posthogUrlProblem(ctx.config.host);
  if (problem) return { http: [], outcomes: failAll(items.length, { message: problem, code: "url_not_allowed" }) };

  const url = batchEndpointOf(ctx.config.host);
  const summary = { count: items.length, events: items.map((i) => i.eventId), vendor_events: [...new Set(items.map((i) => i.vendorEventName))] };

  if (ctx.testMode) {
    return { dryRun: true, http: [{ method: "POST", url: redactUrl(url), durationMs: 0, request: summary }], outcomes: okAll(items.length) };
  }

  const res = await request({
    fetch: ctx.fetch,
    method: "POST",
    url,
    json: {
      api_key: ctx.credentials.project_api_key!,
      batch: items.map((i) => i.payload),
    },
    timeoutMs: 15_000,
    signal: ctx.signal,
    summary,
    excerptChars: 0,
  });
  res.record.responseExcerpt = safePostHogExcerpt(res.text);

  if (res.error) return { http: [res.record], outcomes: failAll(items.length, res.error) };
  if (res.status !== undefined && res.status >= 300 && res.status < 400) {
    return {
      http: [res.record],
      outcomes: failAll(items.length, { message: `HTTP ${res.status} redirect refused`, status: res.status, code: "redirect_refused" }),
    };
  }
  if (res.status !== undefined && res.status >= 200 && res.status < 300) {
    return { http: [res.record], outcomes: okAll(items.length) };
  }
  return { http: [res.record], outcomes: failAll(items.length, httpError(res)) };
}

export const posthogAdapter: ActionDestinationAdapter<PostHogConfig> = defineActionDestination({
  type: "posthog",
  label: "PostHog",
  category: "analytics",
  limits: { maxBatchSize: 100, requestsPerSecond: 20 },
  credentialKeys: ["project_api_key"],
  configSchema: posthogConfig,
  configProblem: (config) => posthogUrlProblem(config.host),
  classify(error: DeliveryError) {
    if (error.code === "url_not_allowed") return "reauth";
    if (error.code === "redirect_refused") return "drop";
    return classifyByStatus(error);
  },
  actions: {
    identify: {
      key: "identify",
      name: "Identify Person",
      description: "Links an anonymous instance_id to a user_id and updates PostHog person properties via $identify.",
      defaultTrigger: 'type == "identify"',
      fieldsSchema: posthogEventSchema,
      map(event, { config }) {
        const distinctId = event.identity.user_id ?? event.identity.instance_id;
        if (!distinctId) return { kind: "skip", reason: "identify requires user_id or instance_id" };
        const personSet: Record<string, unknown> = filterExtraTraits(
          event.traits.extra as Record<string, unknown> | undefined,
          config.includeTraits,
          config.allowedTraitKeys,
        );
        if (config.includeTraits) {
          for (const k of ["email", "phone", "first_name", "last_name", "city", "region", "postal_code", "country"] as const) {
            if (event.traits[k] !== undefined) personSet[k] = event.traits[k];
          }
        }
        const props: Record<string, unknown> = {
          $insert_id: event.event_id,
          $lib: "@archwayai/connections",
          ...(event.identity.user_id && event.identity.instance_id && event.identity.user_id !== event.identity.instance_id
            ? { $anon_distinct_id: event.identity.instance_id }
            : {}),
          ...(Object.keys(personSet).length > 0 ? { $set: personSet } : {}),
        };
        const matchInputs: string[] = [];
        if (event.identity.user_id) matchInputs.push("uid");
        if (event.identity.instance_id) matchInputs.push("iid");
        if (config.includeTraits && event.traits.email) matchInputs.push("em");
        return {
          kind: "item",
          vendorEventName: "$identify",
          matchInputs,
          payload: {
            uuid: stableEventUuid(event.event_id, "posthog"),
            event: "$identify",
            distinct_id: distinctId,
            timestamp: event.occurred_at,
            properties: props,
          },
        };
      },
      perform: performBatch,
    },
    group_identify: {
      key: "group_identify",
      name: "Identify Group",
      description: "Updates B2B organization/account group properties in PostHog via $groupidentify.",
      defaultTrigger: 'type == "group"',
      fieldsSchema: posthogEventSchema,
      map(event, { config }) {
        const rawProps = event.properties as Record<string, unknown>;
        const groupKey = typeof rawProps.group_id === "string" && rawProps.group_id ? rawProps.group_id : undefined;
        if (!groupKey) return { kind: "skip", reason: "group event missing properties.group_id" };
        const distinctId = event.identity.user_id ?? event.identity.instance_id ?? `$group_${groupKey}`;
        const groupType = typeof rawProps.group_type === "string" && rawProps.group_type ? rawProps.group_type : config.defaultGroupType;
        const groupSet: Record<string, unknown> = filterExtraTraits(
          event.traits.extra as Record<string, unknown> | undefined,
          config.includeTraits,
          config.allowedTraitKeys,
        );
        for (const [k, v] of Object.entries(rawProps)) {
          if (k === "group_id" || k === "group_type") continue;
          groupSet[k] = v;
        }
        const matchInputs: string[] = [];
        if (event.identity.user_id) matchInputs.push("uid");
        if (event.identity.instance_id) matchInputs.push("iid");
        return {
          kind: "item",
          vendorEventName: "$groupidentify",
          matchInputs,
          payload: {
            uuid: stableEventUuid(event.event_id, "posthog"),
            event: "$groupidentify",
            distinct_id: distinctId,
            timestamp: event.occurred_at,
            properties: {
              $insert_id: event.event_id,
              $lib: "@archwayai/connections",
              $group_type: groupType,
              $group_key: groupKey,
              ...(Object.keys(groupSet).length > 0 ? { $group_set: groupSet } : {}),
            },
          },
        };
      },
      perform: performBatch,
    },
    alias: {
      key: "alias",
      name: "Create Alias",
      description: "Links a previous_id to the canonical user_id in PostHog via $create_alias.",
      defaultTrigger: 'type == "alias"',
      fieldsSchema: posthogEventSchema,
      map(event) {
        const userId = event.identity.user_id;
        const prev = (event.properties as Record<string, unknown>).previous_id;
        if (!userId || typeof prev !== "string" || !prev) {
          return { kind: "skip", reason: "alias requires user_id and properties.previous_id" };
        }
        return {
          kind: "item",
          vendorEventName: "$create_alias",
          matchInputs: ["uid"],
          payload: {
            uuid: stableEventUuid(event.event_id, "posthog"),
            event: "$create_alias",
            distinct_id: userId,
            timestamp: event.occurred_at,
            properties: {
              $insert_id: event.event_id,
              $lib: "@archwayai/connections",
              distinct_id: userId,
              alias: prev,
            },
          },
        };
      },
      perform: performBatch,
    },
    capture: {
      key: "capture",
      name: "Capture Event",
      description: "Captures track, page ($pageview), and screen ($screen) events with $insert_id deduplication.",
      defaultTrigger: 'type in ["track", "page", "screen"]',
      fieldsSchema: posthogEventSchema,
      map(event, { config }) {
        const distinctId = event.identity.user_id ?? event.identity.instance_id;
        if (!distinctId) return { kind: "skip", reason: "capture requires user_id or instance_id" };
        const defaultName = event.type === "page" ? "$pageview" : event.type === "screen" ? "$screen" : event.event_name;
        const mappedName =
          config.eventMap && Object.hasOwn(config.eventMap, event.event_name) ? config.eventMap[event.event_name] : defaultName;
        if (mappedName === null || mappedName === undefined) {
          return { kind: "skip", reason: "event skipped by eventMap" };
        }

        const props: Record<string, unknown> = {
          ...event.properties,
          $insert_id: event.event_id,
          $lib: "@archwayai/connections",
          archway_source: event.source,
          archway_environment: event.environment,
          ...(event.context.page_url ? { $current_url: event.context.page_url } : {}),
          ...(event.context.page_path ? { $pathname: event.context.page_path } : {}),
          ...(event.context.referrer ? { $referrer: event.context.referrer } : {}),
          ...(event.context.campaign?.source ? { utm_source: event.context.campaign.source } : {}),
          ...(event.context.campaign?.medium ? { utm_medium: event.context.campaign.medium } : {}),
          ...(event.context.campaign?.name ? { utm_campaign: event.context.campaign.name } : {}),
          ...(event.context.campaign?.term ? { utm_term: event.context.campaign.term } : {}),
          ...(event.context.campaign?.content ? { utm_content: event.context.campaign.content } : {}),
        };
        const matchInputs: string[] = [];
        if (event.identity.user_id) matchInputs.push("uid");
        if (event.identity.instance_id) matchInputs.push("iid");

        return {
          kind: "item",
          vendorEventName: mappedName,
          matchInputs,
          payload: {
            uuid: stableEventUuid(event.event_id, "posthog"),
            event: mappedName,
            distinct_id: distinctId,
            timestamp: event.occurred_at,
            properties: props,
          },
        };
      },
      perform: performBatch,
    },
  },
});
