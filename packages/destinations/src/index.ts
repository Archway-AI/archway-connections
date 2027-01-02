import type { DestinationAdapter } from "@archwayai/connections-sdk";
import { clickhouseAdapter } from "./clickhouse/index.ts";
import { discordAdapter } from "./discord/index.ts";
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
import { GROWTH_WAVE1_ADAPTERS } from "./growth-wave1.ts";
import { WAREHOUSE_SINK_ADAPTERS } from "./warehouse-sinks/index.ts";

export * from "./clickhouse/index.ts";
export * from "./discord/index.ts";
export * from "./hubspot/index.ts";
export { klaviyoPreviewSkip, previewKlaviyoRequest, redactKlaviyoBody, type KlaviyoItem } from "./klaviyo/index.ts";
export * from "./posthog/index.ts";
export * from "./reddit-ads/index.ts";
export * from "./segment/index.ts";
export * from "./slack/index.ts";
export * from "./webhook/index.ts";
export * from "./x-ads/index.ts";
export * from "./growth-wave1.ts";
export * from "./warehouse-sinks/index.ts";
export {
  CLICK_DIAGNOSTICS,
  REQUEST_ID_PATTERN,
  REQUEST_STATUS_URL,
  clickDiagnosticOf,
  retrieveDataManagerRequestStatus,
  summarizeRequestStatus,
} from "./google-ads-data-manager/diagnostics.ts";
export type {
  ClickDiagnostic,
  DataManagerDiagnosticError,
  DataManagerDiagnosticResult,
  DataManagerDiagnosticSummary,
  DataManagerOverallStatus,
} from "./google-ads-data-manager/diagnostics.ts";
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
  [discordAdapter.type]: discordAdapter,
  [posthogAdapter.type]: posthogAdapter,
  [hubspotAdapter.type]: hubspotAdapter,
  [redditAdsAdapter.type]: redditAdsAdapter,
  [xAdsAdapter.type]: xAdsAdapter,
  ...GROWTH_WAVE1_ADAPTERS,
  ...WAREHOUSE_SINK_ADAPTERS,
};
