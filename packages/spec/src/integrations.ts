import { z } from "zod";

// Accepted Segment names and canonical Archway adapter types. Never persist producer-supplied names or settings.
const aliases = {
  All: [],
  segment: ["Segment.io", "Segment"],
  amplitude: ["Amplitude", "Amplitude (Actions)", "Actions Amplitude"],
  bigquery: ["BigQuery", "Google BigQuery"],
  ga4: ["GA4", "Google Analytics 4", "Google Analytics 4 (Actions)", "Actions Google Analytics 4", "Google Analytics 4 Cloud"],
  meta: ["Meta", "Facebook Conversions API", "Facebook Conversions API (Actions)"],
  reddit_ads: ["Reddit", "Reddit Ads", "Reddit Conversions API", "Reddit Conversions API (Actions)"],
  x_ads: ["X Ads", "Twitter Ads", "X Conversions API", "Twitter Conversions API"],
  tiktok: ["TikTok", "TikTok Conversions", "TikTok Conversions (Actions)"],
  google_ads: [],
  google_ads_data_manager: ["Google Ads Data Manager"],
  klaviyo: ["Klaviyo", "Klaviyo (Actions)"],
  clickhouse: ["ClickHouse"],
  webhook: ["Webhook", "Webhooks", "Webhooks (Actions)"],
  slack: ["Slack", "Slack (Actions)", "Actions Slack"],
  posthog: ["PostHog"],
  hubspot: ["HubSpot"],
  salesforce: ["Salesforce"], // Segment's default opt-out
};

type Key = keyof typeof aliases;
const keys = Object.keys(aliases) as Key[];
const names = new Map<string, Key>();
for (const key of keys) {
  names.set(key, key);
  for (const alias of aliases[key]) names.set(alias, key);
}

// A browser pixel or a generic vendor name can veto related transports, never opt them in.
const googleAds: Key[] = ["google_ads", "google_ads_data_manager"];
const denyOnly = new Map<string, Key[]>([
  ["Google Ads", googleAds],
  ["Google Ads (Actions)", googleAds],
  ["Google Ads (Gtag)", googleAds],
  ["TikTok Pixel", ["tiktok"]],
  ["Facebook Pixel", ["meta"]],
  ["Reddit Pixel", ["reddit_ads"]],
  ["Twitter Pixel", ["x_ads"]],
  ["X Pixel", ["x_ads"]],
]);

export const Integrations = z.partialRecord(z.enum(keys), z.boolean());
type Policy = z.infer<typeof Integrations>;

export function normalizeIntegrations(raw: unknown): Policy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { All: false };
  const policy: Policy = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "boolean") return { All: false };
    const veto = denyOnly.get(name);
    if (veto) {
      if (!value) for (const key of veto) policy[key] = false;
      continue;
    }
    const key = names.get(name);
    if (!key && !value) return { All: false };
    if (key) policy[key] = value && policy[key] !== false;
  }
  return policy;
}

export function allowsIntegration(policy: Policy | undefined, type: string): boolean {
  if (!policy) return true;
  return Object.hasOwn(policy, type) ? policy[type as Key]! : policy.All ?? true;
}

/** A batch can narrow routing but cannot lift a restriction on an individual message. */
export function applyBatchIntegrations(events: unknown[], raw: unknown): unknown[] {
  if (raw === undefined) return events;
  const batch = normalizeIntegrations(raw);
  return events.map((event) => {
    if (!event || typeof event !== "object" || Array.isArray(event)) return event;
    const own = "integrations" in event ? normalizeIntegrations(event.integrations) : {};
    const integrations: Policy = { All: (batch.All ?? true) && (own.All ?? true) };
    for (const key of keys) {
      const allowed = allowsIntegration(batch, key) && allowsIntegration(own, key);
      if (allowed !== integrations.All) integrations[key] = allowed;
    }
    return { ...event, integrations };
  });
}
