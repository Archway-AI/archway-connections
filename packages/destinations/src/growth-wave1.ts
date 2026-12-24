// Growth wave 1: commerce and growth destinations. Kept out of index.ts on purpose, so the integration wave can register
// GROWTH_WAVE1_ADAPTERS in ADAPTERS with one import and one spread.
import type { DestinationAdapter } from "@archwayai/connections-sdk";
import { amplitudeAdapter } from "./amplitude/index.ts";
import { brazeAdapter } from "./braze/index.ts";
import { customerIoAdapter } from "./customer-io/index.ts";
import { linkedinAdsAdapter } from "./linkedin-ads/index.ts";
import { microsoftAdsAdapter } from "./microsoft-ads/index.ts";
import { mixpanelAdapter } from "./mixpanel/index.ts";
import { pinterestAdsAdapter } from "./pinterest-ads/index.ts";
import { snapchatAdsAdapter } from "./snapchat-ads/index.ts";
import { tiktokAdapter } from "./tiktok/index.ts";

export * from "./amplitude/index.ts";
export * from "./braze/index.ts";
export * from "./customer-io/index.ts";
export * from "./linkedin-ads/index.ts";
export * from "./microsoft-ads/index.ts";
export * from "./mixpanel/index.ts";
export * from "./pinterest-ads/index.ts";
export * from "./snapchat-ads/index.ts";
export * from "./tiktok/index.ts";

/** The wave-1 growth destinations by `type`, in the same shape as ADAPTERS. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const GROWTH_WAVE1_ADAPTERS: Record<string, DestinationAdapter<any>> = {
  [tiktokAdapter.type]: tiktokAdapter,
  [pinterestAdsAdapter.type]: pinterestAdsAdapter,
  [snapchatAdsAdapter.type]: snapchatAdsAdapter,
  [linkedinAdsAdapter.type]: linkedinAdsAdapter,
  [microsoftAdsAdapter.type]: microsoftAdsAdapter,
  [brazeAdapter.type]: brazeAdapter,
  [amplitudeAdapter.type]: amplitudeAdapter,
  [mixpanelAdapter.type]: mixpanelAdapter,
  [customerIoAdapter.type]: customerIoAdapter,
};
