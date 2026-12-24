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
    default: return undefined;
  }
}
