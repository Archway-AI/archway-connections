const INTEGER_FMT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const PERCENT_FMT = new Intl.NumberFormat("en-US", {
  style: "percent",
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});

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
  currency: string | null | undefined = "USD",
): string {
  if (typeof minor !== "number" || !Number.isFinite(minor)) return "-";
  const code =
    typeof currency === "string" && /^[A-Z]{3}$/i.test(currency.trim())
      ? currency.trim().toUpperCase()
      : "USD";
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(minor / 100);
  } catch {
    return `${(minor / 100).toFixed(2)} ${code}`;
  }
}

export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "-";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "-";
  const diffSec = Math.round((nowMs - ts) / 1000);
  if (diffSec < 0) {
    const abs = Math.abs(diffSec);
    if (abs < 60) return `in ${abs}s`;
    if (abs < 3600) return `in ${Math.round(abs / 60)}m`;
    if (abs < 86400) return `in ${Math.round(abs / 3600)}h`;
    return `in ${Math.round(abs / 86400)}d`;
  }
  if (diffSec < 45) return "just now";
  if (diffSec < 3600) return `${Math.round(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.round(diffSec / 3600)}h ago`;
  if (diffSec < 86400 * 30) return `${Math.round(diffSec / 86400)}d ago`;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(ts));
}

export function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "-";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "-";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(ts));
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
      description:
        "Inspect masked payloads, consent scopes, and order traces in the Live Event Debugger.",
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
