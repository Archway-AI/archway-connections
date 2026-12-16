export const WEBHOOK_PROVIDERS = ["shopify", "stripe", "zendesk", "gorgias", "appsflyer", "adjust", "branch", "airbridge"] as const;
export type WebhookProvider = typeof WEBHOOK_PROVIDERS[number];

export function isWebhookProvider(kind: string): kind is WebhookProvider {
  return WEBHOOK_PROVIDERS.some(provider => provider === kind);
}

export const webhookAad = (workspaceId: string, sourceId: string, provider: WebhookProvider) =>
  `webhook:${workspaceId}:${sourceId}:${provider}`;
