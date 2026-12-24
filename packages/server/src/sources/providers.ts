import type { SourceConnectorProvider } from "@archwayai/connections-sdk";

export const WEBHOOK_PROVIDERS = ["shopify", "stripe", "zendesk", "gorgias", "appsflyer", "adjust", "branch", "airbridge"] as const;
export type WebhookProvider = typeof WEBHOOK_PROVIDERS[number];

export function isWebhookProvider(kind: string): kind is WebhookProvider {
  return WEBHOOK_PROVIDERS.some(provider => provider === kind);
}

export const webhookAad = (workspaceId: string, sourceId: string, provider: WebhookProvider) =>
  `webhook:${workspaceId}:${sourceId}:${provider}`;

export const CONNECTOR_SOURCE_KINDS = ["connector_stripe", "connector_hubspot", "connector_recharge"] as const;
export type ConnectorSourceKind = typeof CONNECTOR_SOURCE_KINDS[number];

export function connectorProviderOfKind(kind: string): SourceConnectorProvider | undefined {
  switch (kind) {
    case "connector_stripe": return "stripe";
    case "connector_hubspot": return "hubspot";
    case "connector_recharge": return "recharge";
    default: return undefined;
  }
}
