import { currencyExponent, toMajor } from "../../../../packages/spec/src/money.ts";
import type { DataGraphSnapshot } from "./types.ts";

const INTEGER_FMT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const PERCENT_FMT = new Intl.NumberFormat("en-US", {
  style: "percent",
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});

export function profileDisplayName(profile: {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly profile_id: string;
}, fallback = `${profile.profile_id.slice(0, 8)}…${profile.profile_id.slice(-4)}`): string {
  const name = [profile.attributes["first_name"], profile.attributes["last_name"]]
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter(Boolean)
    .join(" ");
  return name || fallback;
}

export function formatCalendarDate(iso: string | null | undefined, includeYear = true): string {
  const date = iso ? new Date(iso) : null;
  if (!date || !Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    month: "short",
    day: "numeric",
    ...(includeYear ? { year: "numeric" as const } : {}),
    ...(iso?.length === 10 ? { timeZone: "UTC" } : {}),
  }).format(date).replaceAll(" ", "\u00a0");
}

export function formatSensitiveFields(graph: DataGraphSnapshot["graph"] | undefined): string {
  const groups = Object.values(graph?.models ?? {}).map(model => model?.columns);
  groups.push(graph?.traits, graph?.eventProperties);
  let sensitive = 0;
  let known = 0;
  let unknown = 0;
  for (const fields of groups) {
    for (const field of Object.values(fields ?? {})) {
      const classification = field?.sensitivity;
      if (classification === "pii" || classification === "secret") {
        sensitive++;
        known++;
      } else if (classification === "public" || classification === "internal") {
        known++;
      } else {
        unknown++;
      }
    }
  }
  if (!known) return "Not known";
  const summary = `${formatCount(sensitive)} of ${formatCount(known)} ${sensitive === 1 ? "is" : "are"} personal or secret`;
  return unknown ? `${formatCount(unknown)} unknown · ${summary}` : summary;
}

export function formatCount(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return INTEGER_FMT.format(Math.trunc(value));
}

export function formatRate(rate: number | null | undefined): string {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) return "-";
  return PERCENT_FMT.format(rate);
}

export function formatSuccessRate(delivered: number, failed: number): string {
  if (!Number.isFinite(delivered) || !Number.isFinite(failed)) return "-";
  const total = Math.max(0, delivered) + Math.max(0, failed);
  if (total === 0) return "-";
  return PERCENT_FMT.format(Math.max(0, delivered) / total);
}

export function formatCurrencyMinor(
  minor: number | null | undefined,
  currency: string | null | undefined,
): string {
  if (typeof minor !== "number" || !Number.isFinite(minor)) return "-";
  const code = currency?.trim().toUpperCase();
  if (!code || !/^[A-Z]{3}$/.test(code) || !Number.isSafeInteger(minor)) return "-";
  const digits = currencyExponent(code);
  return new Intl.NumberFormat("en-US", {
    style: "currency", currency: code,
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  }).format(toMajor(minor, code));
}

export function formatCurrencyEstimate(minor: number, currency: string): string {
  if (!Number.isFinite(minor) || !/^[A-Z]{3}$/i.test(currency)) return "-";
  const code = currency.toUpperCase();
  const digits = currencyExponent(code);
  if (minor !== 0 && Math.abs(minor) < 0.001) {
    return `${minor < 0 ? "Negative" : "Positive"}, less than ${formatCurrencyMinor(1, code)}`;
  }
  return new Intl.NumberFormat("en-US", {
    style: "currency", currency: code,
    minimumFractionDigits: digits, maximumFractionDigits: digits + 3,
  }).format(minor / 10 ** digits);
}

export function formatProfileDate(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "—";
  const date = new Date(iso);
  const calendarOnly = iso.length === 10;
  if (!calendarOnly && date.toDateString() === now.toDateString()) {
    return `Today, ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
  const year = calendarOnly ? date.getUTCFullYear() : date.getFullYear();
  return formatCalendarDate(iso, year !== now.getFullYear()).replace("Sept", "Sep");
}

export function formatRelativeTime(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return "-";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "-";
  const diffSec = Math.round((nowMs - ts) / 1000);
  const seconds = Math.abs(diffSec);
  if (diffSec >= 0 && seconds < 45) return "just now";
  const relative = new Intl.RelativeTimeFormat("en", { style: "long" });
  if (seconds < 60) return relative.format(diffSec > 0 ? -seconds : seconds, "second");
  const direction = diffSec < 0 ? 1 : -1;
  if (seconds < 3600) {
    const minutes = Math.round(seconds / 60);
    return diffSec < 0 ? `in ${minutes} min` : `${minutes} min ago`;
  }
  if (seconds < 86400) return relative.format(direction * Math.round(seconds / 3600), "hour");
  if (seconds < 86400 * 30) return relative.format(direction * Math.round(seconds / 86400), "day");
  return formatCalendarDate(iso);
}

export function formatTimestamp(iso: string | null | undefined): string {
  const date = new Date(iso ?? "");
  if (!Number.isFinite(date.getTime())) return "Not known";
  const now = new Date();
  const time = `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (date.toDateString() === now.toDateString()) return time;
  const day = date.toLocaleDateString("en-GB", {
    day: "numeric", month: "short",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" as const } : {}),
  });
  return `${day}, ${time}`;
}

export function humanizeSourceKind(kind: string): string {
  switch (kind.toLowerCase()) {
    case "engine":
      return "Shopify Engine";
    case "http":
      return "HTTP API";
    case "pixel":
      return "Web Pixel";
    case "reverse_etl":
      return "Warehouse Sync";
    case "canonical_import":
      return "Canonical Import";
    case "connector_stripe":
      return "Connector · Stripe";
    case "connector_hubspot":
      return "Connector · HubSpot";
    case "connector_recharge":
      return "Connector · Recharge";
    case "connector_klaviyo":
      return "Connector · Klaviyo";
    case "connector_attentive":
      return "Connector · Attentive";
    case "connector_gorgias":
      return "Connector · Gorgias";
    case "stripe":
      return "Webhook · Stripe";
    case "shopify":
      return "Webhook · Shopify";
    case "klaviyo":
      return "Webhook · Klaviyo";
    case "zendesk":
      return "Webhook · Zendesk";
    case "gorgias":
      return "Webhook · Gorgias";
    case "appsflyer":
      return "Webhook · AppsFlyer";
    case "adjust":
      return "Webhook · Adjust";
    case "branch":
      return "Webhook · Branch";
    case "airbridge":
      return "Webhook · Airbridge";
    case "twilio":
      return "Webhook · Twilio";
    case "sendgrid":
      return "Webhook · SendGrid";
    case "resend":
      return "Webhook · Resend";
    case "postmark":
      return "Webhook · Postmark";
    case "webhook":
      return "Webhook";
    default:
      return kind
        .split(/[_-]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" ");
  }
}

export function humanizeSourceName(name: string, kind: string): string {
  const trimmed = name.trim();
  if (!trimmed) return humanizeSourceKind(kind);
  switch (trimmed) {
    case "__archway_shopify_engine":
      return "Shopify Engine";
    case "__archway_shopify_pixel":
      return "Shopify Web Pixel";
    case "__archway_canonical_backfill":
      return "Canonical Import";
    case "__archway_in_app_system":
      return "In-App System";
    default:
      if (trimmed.startsWith("retl:")) {
        return trimmed.slice(5) || "Warehouse Sync";
      }
      if (trimmed.startsWith("__archway_")) {
        return trimmed
          .slice("__archway_".length)
          .split("_")
          .filter(Boolean)
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
          .join(" ");
      }
      return trimmed;
  }
}

export function humanizeDestinationType(type: string): string {
  switch (type.toLowerCase()) {
    case "meta_capi":
      return "Meta Conversions API";
    case "google_ads":
      return "Google Ads";
    case "ga4":
      return "Google Analytics 4";
    case "ga4_mp":
      return "GA4 Measurement Protocol";
    case "tiktok_events":
      return "TikTok Events API";
    case "snapchat_ads":
    case "snap_capi":
      return "Snapchat Conversions API";
    case "pinterest_ads":
    case "pinterest_capi":
      return "Pinterest Conversions API";
    case "linkedin_ads":
      return "LinkedIn Conversions API";
    case "microsoft_ads":
      return "Microsoft Ads";
    case "amplitude":
      return "Amplitude";
    case "mixpanel":
      return "Mixpanel";
    case "customer_io":
      return "Customer.io";
    case "klaviyo":
      return "Klaviyo";
    case "hubspot":
      return "HubSpot";
    case "salesforce":
      return "Salesforce";
    case "braze":
      return "Braze";
    case "segment":
      return "Segment Bridge";
    case "webhook":
      return "Webhook";
    case "clickhouse":
      return "ClickHouse";
    case "bigquery_sink":
    case "bigquery":
      return "BigQuery";
    case "snowflake_sink":
    case "snowflake":
      return "Snowflake";
    case "databricks_sink":
    case "databricks":
      return "Databricks";
    case "object_storage_sink":
      return "Object Storage (S3 / GCS / R2)";
    case "s3":
      return "Amazon S3";
    case "gcs":
      return "Google Cloud Storage";
    default:
      return type
        .split(/[_-]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" ");
  }
}

export function humanizeConsentScope(scope: string): string {
  switch (scope.toLowerCase()) {
    case "marketing":
      return "Marketing";
    case "analytics":
      return "Analytics";
    case "service":
      return "Service";
    case "denied":
      return "Denied";
    case "unknown":
      return "Unknown";
    case "none":
      return "None";
    default:
      return scope;
  }
}

export interface Day0Step {
  readonly id: "source" | "events" | "destination";
  readonly title: string;
  readonly description: string;
  readonly completed: boolean;
  readonly href: string;
  readonly actionLabel: string;
}

export interface Day0LifecycleState {
  readonly isDay0: boolean;
  readonly completedCount: number;
  readonly totalSteps: number;
  readonly summary: string;
  readonly steps: readonly Day0Step[];
}

export function deriveDay0Lifecycle(
  counts:
    | {
        readonly sources_active: number;
        readonly events_total: number;
        readonly destinations_enabled?: number | undefined;
      }
    | null
    | undefined,
): Day0LifecycleState {
  const sourcesActive = counts?.sources_active ?? 0;
  const eventsTotal = counts?.events_total ?? 0;
  const destinationsEnabled = counts?.destinations_enabled ?? 0;

  const steps: readonly Day0Step[] = [
    {
      id: "source",
      title: "Connect a source",
      description:
        "Register a Shopify Engine, Web Pixel, HTTP API, or webhook source to receive storefront and commerce signals.",
      completed: sourcesActive > 0,
      href: "/sources",
      actionLabel: "View sources",
    },
    {
      id: "events",
      title: "Verify live events",
      description: "Inspect masked payloads, consent scopes, and order traces in the Live Event Debugger.",
      completed: eventsTotal > 0,
      href: "/debugger",
      actionLabel: "Open Debugger",
    },
    {
      id: "destination",
      title: "Connect a destination",
      description:
        "Enable downstream delivery to ad platforms, analytics, or CRM destinations with match-input monitoring.",
      completed: destinationsEnabled > 0,
      href: "/destinations",
      actionLabel: "View destinations",
    },
  ];

  const isDay0 = sourcesActive === 0 || eventsTotal === 0;
  const completedCount = steps.filter((s) => s.completed).length;
  const summary = isDay0
    ? `Setup in progress · ${completedCount} of ${steps.length} steps complete`
    : `Pipeline active · ${formatCount(sourcesActive)} active ${sourcesActive === 1 ? "source" : "sources"} · ${formatCount(eventsTotal)} ${eventsTotal === 1 ? "event" : "events"}`;

  return {
    isDay0,
    completedCount,
    totalSteps: steps.length,
    summary,
    steps,
  };
}

export { eventLabel } from "../../../../packages/studio/src/model/operator-labels.ts";

export function formatElapsed(milliseconds: number | null | undefined): string {
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds) || milliseconds < 0) return "—";
  if (milliseconds < 1000) return `${formatCount(milliseconds)} ms`;
  if (milliseconds < 60_000) return `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(milliseconds / 1000)} s`;
  if (milliseconds < 3_600_000) return `${formatCount(Math.round(milliseconds / 60_000))} min`;
  return `${formatCount(Math.round(milliseconds / 3_600_000))} h`;
}
