import { ATTENTIVE_SOURCE_CONNECTOR, mapAttentiveConnectorEvent, verifyAttentiveConnectorSignature } from "./attentive.ts";
import { GORGIAS_SOURCE_CONNECTOR, mapGorgiasConnectorEvent, verifyGorgiasConnectorSignature } from "./gorgias.ts";
import { HUBSPOT_SOURCE_CONNECTOR, mapHubspotConnectorEvent, verifyHubspotConnectorSignature } from "./hubspot.ts";
import { KLAVIYO_SOURCE_CONNECTOR, mapKlaviyoConnectorEvent, verifyKlaviyoConnectorSignature } from "./klaviyo.ts";
import { RECHARGE_SOURCE_CONNECTOR, mapRechargeConnectorEvent, verifyRechargeConnectorSignature } from "./recharge.ts";
import { STRIPE_SOURCE_CONNECTOR, mapStripeConnectorEvent, verifyStripeConnectorSignature } from "./stripe.ts";
import { LOOP_SOURCE_CONNECTOR, mapLoopConnectorEvent, verifyLoopConnectorSignature } from "./loop-subscriptions.ts";
import { mapMetaLeadAdsConnectorEvent, META_LEAD_ADS_SOURCE_CONNECTOR, verifyMetaLeadAdsConnectorSignature } from "./meta-lead-ads.ts";
import { mapOkendoConnectorEvent, OKENDO_SOURCE_CONNECTOR, verifyOkendoConnectorSignature } from "./okendo.ts";
import { mapSkioConnectorEvent, SKIO_SOURCE_CONNECTOR, verifySkioConnectorSignature } from "./skio.ts";
import { mapSmileConnectorEvent, SMILE_SOURCE_CONNECTOR, verifySmileConnectorSignature } from "./smile-loyalty.ts";
import { mapTiktokLeadAdsConnectorEvent, TIKTOK_LEAD_ADS_SOURCE_CONNECTOR, verifyTiktokLeadAdsConnectorSignature } from "./tiktok-lead-ads.ts";
import { mapYotpoConnectorEvent, verifyYotpoConnectorSignature, YOTPO_SOURCE_CONNECTOR } from "./yotpo.ts";
import type { ConnectorMapInput, ConnectorMapResult, ConnectorVerifyInput, ConnectorVerifyResult, SourceConnectorProvider, SourceConnectorSpec } from "./types.ts";

export * from "./types.ts";
export * from "./cursor-replay.ts";
export { HUBSPOT_SOURCE_CONNECTOR, mapHubspotConnectorEvent, verifyHubspotConnectorSignature };
export { RECHARGE_SOURCE_CONNECTOR, mapRechargeConnectorEvent, verifyRechargeConnectorSignature };
export { KLAVIYO_SOURCE_CONNECTOR, mapKlaviyoConnectorEvent, verifyKlaviyoConnectorSignature };
export { ATTENTIVE_SOURCE_CONNECTOR, mapAttentiveConnectorEvent, verifyAttentiveConnectorSignature };
export { GORGIAS_SOURCE_CONNECTOR, mapGorgiasConnectorEvent, verifyGorgiasConnectorSignature };
export { STRIPE_SOURCE_CONNECTOR, mapStripeConnectorEvent, verifyStripeConnectorSignature };
export { SKIO_SOURCE_CONNECTOR, mapSkioConnectorEvent, verifySkioConnectorSignature, SKIO_SIGNATURE_HEADER } from "./skio.ts";
export { LOOP_SOURCE_CONNECTOR, mapLoopConnectorEvent, verifyLoopConnectorSignature, LOOP_SIGNATURE_HEADER } from "./loop-subscriptions.ts";
export { OKENDO_SOURCE_CONNECTOR, mapOkendoConnectorEvent, verifyOkendoConnectorSignature, OKENDO_SIGNATURE_HEADER } from "./okendo.ts";
export { YOTPO_SOURCE_CONNECTOR, mapYotpoConnectorEvent, verifyYotpoConnectorSignature, YOTPO_SIGNATURE_HEADER } from "./yotpo.ts";
export { SMILE_SOURCE_CONNECTOR, mapSmileConnectorEvent, verifySmileConnectorSignature, SMILE_SIGNATURE_HEADER } from "./smile-loyalty.ts";
export {
  META_LEAD_ADS_SOURCE_CONNECTOR, mapMetaLeadAdsConnectorEvent, verifyMetaLeadAdsConnectorSignature, verifyMetaLeadAdsHandshake, splitMetaSecret,
  META_SIGNATURE_HEADER, META_SECRET_SEPARATOR,
} from "./meta-lead-ads.ts";
export type { MetaHandshakeInput, MetaHandshakeResult } from "./meta-lead-ads.ts";
export { TIKTOK_LEAD_ADS_SOURCE_CONNECTOR, mapTiktokLeadAdsConnectorEvent, verifyTiktokLeadAdsConnectorSignature, TIKTOK_SIGNATURE_HEADER } from "./tiktok-lead-ads.ts";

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
  skio: { spec: SKIO_SOURCE_CONNECTOR, verify: verifySkioConnectorSignature, map: mapSkioConnectorEvent },
  loop_subscriptions: { spec: LOOP_SOURCE_CONNECTOR, verify: verifyLoopConnectorSignature, map: mapLoopConnectorEvent },
  okendo: { spec: OKENDO_SOURCE_CONNECTOR, verify: verifyOkendoConnectorSignature, map: mapOkendoConnectorEvent },
  yotpo: { spec: YOTPO_SOURCE_CONNECTOR, verify: verifyYotpoConnectorSignature, map: mapYotpoConnectorEvent },
  smile_loyalty: { spec: SMILE_SOURCE_CONNECTOR, verify: verifySmileConnectorSignature, map: mapSmileConnectorEvent },
  meta_lead_ads: { spec: META_LEAD_ADS_SOURCE_CONNECTOR, verify: verifyMetaLeadAdsConnectorSignature, map: mapMetaLeadAdsConnectorEvent },
  tiktok_lead_ads: { spec: TIKTOK_LEAD_ADS_SOURCE_CONNECTOR, verify: verifyTiktokLeadAdsConnectorSignature, map: mapTiktokLeadAdsConnectorEvent },
});

export const DECLARATIVE_SOURCE_CONNECTORS: readonly SourceConnectorSpec[] = Object.freeze(Object.values(CONNECTORS).map((c) => c.spec));

/** Undefined for a name that is not a provider, including inherited keys such as `constructor`. */
export const getSourceConnectorSpec = (provider: string): SourceConnectorSpec | undefined =>
  Object.hasOwn(CONNECTORS, provider) ? CONNECTORS[provider as SourceConnectorProvider].spec : undefined;

export const verifyConnectorWebhook = (provider: SourceConnectorProvider, input: ConnectorVerifyInput): ConnectorVerifyResult =>
  CONNECTORS[provider].verify(input);

export const mapConnectorWebhook = (provider: SourceConnectorProvider, input: ConnectorMapInput): ConnectorMapResult =>
  CONNECTORS[provider].map(input);
