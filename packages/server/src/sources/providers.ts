import type { SourceConnectorProvider } from "@archwayai/connections-sdk";

export const WEBHOOK_PROVIDERS = ["shopify", "stripe", "zendesk", "gorgias", "appsflyer", "adjust", "branch", "airbridge"] as const;
export type WebhookProvider = typeof WEBHOOK_PROVIDERS[number];

export function isWebhookProvider(kind: string): kind is WebhookProvider {
  return WEBHOOK_PROVIDERS.some(provider => provider === kind);
}

export const webhookAad = (workspaceId: string, sourceId: string, provider: WebhookProvider) =>
  `webhook:${workspaceId}:${sourceId}:${provider}`;

export const CONNECTOR_SOURCE_KINDS = [
  "connector_stripe",
  "connector_hubspot",
  "connector_recharge",
  "connector_klaviyo",
  "connector_attentive",
  "connector_gorgias",
  "connector_skio",
  "connector_loop_subscriptions",
  "connector_okendo",
  "connector_yotpo",
  "connector_smile_loyalty",
  "connector_meta_lead_ads",
  "connector_tiktok_lead_ads",
] as const;
export type ConnectorSourceKind = typeof CONNECTOR_SOURCE_KINDS[number];

export function connectorProviderOfKind(kind: string): SourceConnectorProvider | undefined {
  switch (kind) {
    case "connector_stripe": return "stripe";
    case "connector_hubspot": return "hubspot";
    case "connector_recharge": return "recharge";
    case "connector_klaviyo": return "klaviyo";
    case "connector_attentive": return "attentive";
    case "connector_gorgias": return "gorgias";
    case "connector_skio": return "skio";
    case "connector_loop_subscriptions": return "loop_subscriptions";
    case "connector_okendo": return "okendo";
    case "connector_yotpo": return "yotpo";
    case "connector_smile_loyalty": return "smile_loyalty";
    case "connector_meta_lead_ads": return "meta_lead_ads";
    case "connector_tiktok_lead_ads": return "tiktok_lead_ads";
    default: return undefined;
  }
}
