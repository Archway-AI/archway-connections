import type { DestinationAdapter } from "@archwayai/connections-sdk";
import { clickhouseAdapter } from "./clickhouse/index.ts";
import { ga4Adapter } from "./ga4/index.ts";
import { googleAdsAdapter } from "./google-ads/index.ts";
import { googleAdsDataManagerAdapter } from "./google-ads-data-manager/index.ts";
import { hubspotAdapter } from "./hubspot/index.ts";
import { klaviyoAdapter } from "./klaviyo/index.ts";
import { metaAdapter } from "./meta/index.ts";
import { posthogAdapter } from "./posthog/index.ts";
import { redditAdsAdapter } from "./reddit-ads/index.ts";
import { segmentAdapter } from "./segment/index.ts";
import { slackAdapter } from "./slack/index.ts";
import { webhookAdapter } from "./webhook/index.ts";
import { xAdsAdapter } from "./x-ads/index.ts";

export * from "./clickhouse/index.ts";
export * from "./hubspot/index.ts";
export * from "./posthog/index.ts";
export * from "./reddit-ads/index.ts";
export * from "./segment/index.ts";
export * from "./slack/index.ts";
export * from "./webhook/index.ts";
export * from "./x-ads/index.ts";
export { ga4Adapter, googleAdsAdapter, googleAdsDataManagerAdapter, klaviyoAdapter, metaAdapter };

/** Every destination type the service can deliver to, by its `type`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const ADAPTERS: Record<string, DestinationAdapter<any>> = {
  [metaAdapter.type]: metaAdapter,
  [ga4Adapter.type]: ga4Adapter,
  [googleAdsAdapter.type]: googleAdsAdapter,
  [googleAdsDataManagerAdapter.type]: googleAdsDataManagerAdapter,
  [klaviyoAdapter.type]: klaviyoAdapter,
  [clickhouseAdapter.type]: clickhouseAdapter,
  [webhookAdapter.type]: webhookAdapter,
  [segmentAdapter.type]: segmentAdapter,
  [slackAdapter.type]: slackAdapter,
  [posthogAdapter.type]: posthogAdapter,
  [hubspotAdapter.type]: hubspotAdapter,
  [redditAdsAdapter.type]: redditAdsAdapter,
  [xAdsAdapter.type]: xAdsAdapter,
};
