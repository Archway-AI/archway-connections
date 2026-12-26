import { classifyByStatus, failAll, httpError, okAll, request } from "@archwayai/connections-sdk";
import type { DestinationAdapter } from "@archwayai/connections-sdk";
import { allowsIntegration, effectiveScope, EventName } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { z } from "zod";

export const SEGMENT_TARGETS = {
  Amplitude: "amplitude",
  "Actions Amplitude": "amplitude",
  "Facebook Conversions API (Actions)": "meta",
  "Google Analytics 4": "ga4",
  HubSpot: "hubspot",
  Klaviyo: "klaviyo",
  "Klaviyo (Actions)": "klaviyo",
  PostHog: "posthog",
  "Slack (Actions)": "slack",
  Webhooks: "webhook",
  "Webhooks (Actions)": "webhook",
} as const;

type Target = keyof typeof SEGMENT_TARGETS;
const target = z.enum(Object.keys(SEGMENT_TARGETS) as Target[]);
export const segmentConfig = z.strictObject({
  region: z.enum(["us", "eu"]).default("us"),
  eventMap: z.record(EventName, z.string().trim().min(1).max(256)).optional(),
  targets: z.array(target).min(1).max(target.options.length).refine(
    names => new Set(names.map(name => SEGMENT_TARGETS[name])).size === names.length,
    "Choose one Segment integration per destination type",
  ),
});
export type SegmentConfig = z.infer<typeof segmentConfig>;

const endpoints = {
  us: "https://api.segment.io/v1/batch",
  eu: "https://eu1.api.segmentapis.com/v1/batch",
};

function segmentTraits({ extra, first_name, last_name, city, region, country, postal_code, birthdate, ...rest }: ArchwayEvent["traits"]) {
  const address = { city, state: region, country, postalCode: postal_code };
  return {
    ...extra, ...rest, firstName: first_name, lastName: last_name, birthday: birthdate,
    ...(Object.values(address).some(v => v !== undefined) && { address }),
  };
}

function segmentContext({ context, identity }: ArchwayEvent) {
  const { page_url, page_path, title, referrer, device, library, campaign, locale, timezone, ip } = context;
  return {
    library, campaign, locale, timezone, ip, userAgent: context.user_agent,
    ...(page_url || page_path || title || referrer ? { page: { url: page_url, path: page_path, title, referrer } } : {}),
    ...(device && {
      device: { id: device.id, type: device.platform },
      ...(device.app_version && { app: { version: device.app_version } }),
      ...(device.os_version && { os: { name: device.platform, version: device.os_version } }),
    }),
    ...(identity.session_id && { sessionId: identity.session_id }),
    ...(Object.keys(context.click_ids).length > 0 && { archway: { click_ids: context.click_ids } }),
    consent: { categoryPreferences: { Analytics: true, Advertising: true } },
  };
}

function fields(event: ArchwayEvent, eventMap: SegmentConfig["eventMap"]) {
  const properties = event.properties;
  switch (event.type) {
    case "track": {
      const override = eventMap && Object.hasOwn(eventMap, event.event_name) ? eventMap[event.event_name] : undefined;
      return { event: override ?? event.segment_event ?? event.event_name, properties };
    }
    case "identify":
      return { traits: segmentTraits(event.traits) };
    case "group":
      if (typeof properties.group_id !== "string" || !properties.group_id.trim()) return;
      return { groupId: properties.group_id, traits: segmentTraits(event.traits) };
    case "alias":
      if (!event.identity.user_id || typeof properties.previous_id !== "string" || !properties.previous_id.trim()) return;
      return { previousId: properties.previous_id };
    case "page":
    case "screen":
      return {
        ...(typeof properties.name === "string" && { name: properties.name }),
        ...(typeof properties.category === "string" && { category: properties.category }),
        properties,
      };
    case "consent":
      return;
  }
}

const maxEventBytes = 32_000;
const maxBatchSize = 15;

export const segmentAdapter: DestinationAdapter<SegmentConfig> = {
  type: "segment",
  label: "Segment HTTP API",
  credentialKeys: ["write_key"],
  configSchema: segmentConfig,
  category: "marketing",
  ordering: "person",
  limits: { maxBatchSize, requestsPerSecond: 50 },
  map(event, { config }) {
    const c = event.consent;
    const purposes = [c.analytics_storage, c.ad_storage, c.ad_user_data, c.ad_personalization];
    if (effectiveScope(c) !== "marketing" || purposes.some(p => p !== undefined && p !== "granted")) {
      return { kind: "skip", reason: "Segment forwarding requires marketing consent" };
    }
    if (!allowsIntegration(event.integrations, "segment")) return { kind: "skip", reason: "Segment excluded" };
    const allowed = config.targets.filter(name => allowsIntegration(event.integrations, SEGMENT_TARGETS[name]));
    if (allowed.length === 0) return { kind: "skip", reason: "No eligible Segment destination" };

    const { user_id: userId, instance_id: anonymousId } = event.identity;
    if (!userId && !anonymousId) return { kind: "skip", reason: "Segment requires userId or anonymousId" };
    if (event.event_id.length > 100) return { kind: "skip", reason: "Segment messageId exceeds 100 characters" };
    const payload = fields(event, config.eventMap);
    if (!payload) return { kind: "skip", reason: "Unsupported or incomplete Segment message" };
    const item = {
      type: event.type, messageId: event.event_id, timestamp: event.occurred_at,
      ...(event.sent_at && { sentAt: event.sent_at }),
      ...(userId && { userId }), ...(anonymousId && { anonymousId }),
      integrations: { All: false, ...Object.fromEntries(allowed.map(name => [name, true])) },
      context: segmentContext(event),
      ...payload,
    };
    if (Buffer.byteLength(JSON.stringify(item)) >= maxEventBytes) {
      return { kind: "skip", reason: "Segment event exceeds payload limit" };
    }
    const matchInputs = [];
    if (userId) matchInputs.push("uid");
    if (anonymousId) matchInputs.push("iid");
    return { kind: "item", vendorEventName: payload.event ?? event.type, matchInputs, item };
  },
  async send(items, ctx) {
    const count = items.length;
    if (!count) return { outcomes: [], http: [] };
    if (count > maxBatchSize) throw new RangeError("Segment batch exceeds limit");
    const url = endpoints[ctx.config.region];
    const summary = { count };
    if (ctx.testMode) {
      return { dryRun: true, outcomes: okAll(count), http: [{ method: "POST", url, durationMs: 0, request: summary }] };
    }
    const key = ctx.credentials.write_key;
    if (!key) return { http: [], outcomes: failAll(count, { message: "Missing Segment write key", status: 401 }) };
    const res = await request({
      fetch: ctx.fetch, method: "POST", url, signal: ctx.signal,
      headers: { authorization: "Basic " + Buffer.from(key + ":").toString("base64") },
      json: { batch: items.map(m => m.item) },
      summary, excerptChars: 0,
    });
    const error = res.error
      ? { ...res.error, message: "Segment request failed" }
      : res.status === 200 ? undefined : httpError(res);
    return { http: [res.record], outcomes: error ? failAll(count, error) : okAll(count) };
  },
  classify: classifyByStatus,
};
