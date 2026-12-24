import { ATTENTIVE_SOURCE_CONNECTOR, mapAttentiveConnectorEvent, verifyAttentiveConnectorSignature } from "./attentive.ts";
import { GORGIAS_SOURCE_CONNECTOR, mapGorgiasConnectorEvent, verifyGorgiasConnectorSignature } from "./gorgias.ts";
import { HUBSPOT_SOURCE_CONNECTOR, mapHubspotConnectorEvent, verifyHubspotConnectorSignature } from "./hubspot.ts";
import { KLAVIYO_SOURCE_CONNECTOR, mapKlaviyoConnectorEvent, verifyKlaviyoConnectorSignature } from "./klaviyo.ts";
import { RECHARGE_SOURCE_CONNECTOR, mapRechargeConnectorEvent, verifyRechargeConnectorSignature } from "./recharge.ts";
import { STRIPE_SOURCE_CONNECTOR, mapStripeConnectorEvent, verifyStripeConnectorSignature } from "./stripe.ts";
import type { ConnectorMapInput, ConnectorMapResult, ConnectorVerifyInput, ConnectorVerifyResult, SourceConnectorProvider, SourceConnectorSpec } from "./types.ts";

export * from "./types.ts";
export * from "./cursor-replay.ts";
export { HUBSPOT_SOURCE_CONNECTOR, mapHubspotConnectorEvent, verifyHubspotConnectorSignature };
export { RECHARGE_SOURCE_CONNECTOR, mapRechargeConnectorEvent, verifyRechargeConnectorSignature };
export { KLAVIYO_SOURCE_CONNECTOR, mapKlaviyoConnectorEvent, verifyKlaviyoConnectorSignature };
export { ATTENTIVE_SOURCE_CONNECTOR, mapAttentiveConnectorEvent, verifyAttentiveConnectorSignature };
export { GORGIAS_SOURCE_CONNECTOR, mapGorgiasConnectorEvent, verifyGorgiasConnectorSignature };
export { STRIPE_SOURCE_CONNECTOR, mapStripeConnectorEvent, verifyStripeConnectorSignature };

type Connector = {
  spec: SourceConnectorSpec;
  verify: (input: ConnectorVerifyInput) => ConnectorVerifyResult;
  map: (input: ConnectorMapInput) => ConnectorMapResult;
};

const CONNECTORS: Readonly<Record<SourceConnectorProvider, Connector>> = Object.freeze({
  stripe: { spec: STRIPE_SOURCE_CONNECTOR, verify: verifyStripeConnectorSignature, map: mapStripeConnectorEvent },
  hubspot: { spec: HUBSPOT_SOURCE_CONNECTOR, verify: verifyHubspotConnectorSignature, map: mapHubspotConnectorEvent },
  recharge: { spec: RECHARGE_SOURCE_CONNECTOR, verify: verifyRechargeConnectorSignature, map: mapRechargeConnectorEvent },
  klaviyo: { spec: KLAVIYO_SOURCE_CONNECTOR, verify: verifyKlaviyoConnectorSignature, map: mapKlaviyoConnectorEvent },
  attentive: { spec: ATTENTIVE_SOURCE_CONNECTOR, verify: verifyAttentiveConnectorSignature, map: mapAttentiveConnectorEvent },
  gorgias: { spec: GORGIAS_SOURCE_CONNECTOR, verify: verifyGorgiasConnectorSignature, map: mapGorgiasConnectorEvent },
});

export const DECLARATIVE_SOURCE_CONNECTORS: readonly SourceConnectorSpec[] = Object.freeze(Object.values(CONNECTORS).map((c) => c.spec));

/** Undefined for a name that is not a provider, including inherited keys such as `constructor`. */
export const getSourceConnectorSpec = (provider: string): SourceConnectorSpec | undefined =>
  Object.hasOwn(CONNECTORS, provider) ? CONNECTORS[provider as SourceConnectorProvider].spec : undefined;

export const verifyConnectorWebhook = (provider: SourceConnectorProvider, input: ConnectorVerifyInput): ConnectorVerifyResult =>
  CONNECTORS[provider].verify(input);

export const mapConnectorWebhook = (provider: SourceConnectorProvider, input: ConnectorMapInput): ConnectorMapResult =>
  CONNECTORS[provider].map(input);
