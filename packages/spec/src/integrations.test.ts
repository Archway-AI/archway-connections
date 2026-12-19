import assert from "node:assert/strict";
import { it } from "node:test";
import { allowsIntegration, applyBatchIntegrations, parseEvent } from "./index.ts";

function policy(integrations: unknown) {
  const result = parseEvent({ type: "page", messageId: "page_0001", integrations });
  assert.ok(result.ok);
  return result.event.integrations;
}

it("keeps the default routing and maps known boolean exceptions to canonical adapter types", () => {
  assert.equal(allowsIntegration(policy(undefined), "custom"), true);
  assert.equal(allowsIntegration(policy({ All: true, Salesforce: false }), "ga4"), true);
  const only = policy({ All: false, "Google Analytics 4": true, "Facebook Conversions API": true, "Google Ads Data Manager": true, "TikTok Conversions": true });
  assert.deepEqual(only, { All: false, ga4: true, meta: true, google_ads_data_manager: true, tiktok: true });
  assert.equal(allowsIntegration(only, "custom"), false);
  assert.equal(allowsIntegration(only, "google_ads"), false);
  assert.deepEqual(policy({ "Google Ads": false }), { google_ads: false, google_ads_data_manager: false });
  const pixels = { "Google Ads (Gtag)": false, "TikTok Pixel": false, "Facebook Pixel": false, "Reddit Pixel": false, "X Pixel": false };
  assert.deepEqual(policy({ ...pixels, tiktok: true, google_ads_data_manager: true, reddit_ads: true, x_ads: true }), {
    google_ads: false, google_ads_data_manager: false, tiktok: false, meta: false, reddit_ads: false, x_ads: false,
  });
  assert.deepEqual(policy({ All: false, "Reddit Conversions API": true, "X Conversions API": true }), { All: false, reddit_ads: true, x_ads: true });
  assert.deepEqual(policy({ All: false, "Google Ads": true, "Facebook Pixel": true, "TikTok Pixel": true, "Reddit Pixel": true, "Twitter Pixel": true }), { All: false });
});

it("prefers denials over conflicting aliases and fails closed for unrepresentable restrictions", () => {
  assert.deepEqual(policy({ meta: false, "Facebook Conversions API": true }), { meta: false });
  assert.deepEqual(policy({ Klaviyo: true, klaviyo: false }), { klaviyo: false });
  for (const raw of [null, 42, [], { unrecognized: false }, { TikTok: "false" }, { All: {} }]) {
    assert.deepEqual(policy(raw), { All: false });
  }
  assert.deepEqual(applyBatchIntegrations([{ integrations: { All: false, Klaviyo: true } }], { All: true, Klaviyo: false }), [{ integrations: { All: false } }]);
});

it("keeps the original Segment track name with its canonical meaning and honors explicit cloud opt-outs", () => {
  assert.deepEqual(policy({ "Segment.io": false, "Actions Amplitude": false, "Slack (Actions)": false, "BigQuery": false, "Webhook": false }),
    { segment: false, amplitude: false, slack: false, bigquery: false, webhook: false });
  const result = parseEvent({ messageId: "test_12345", event: "Added To Wishlist", type: "track", segment_event: "Paid" });
  assert.ok(result.ok);
  assert.equal(result.event.segment_event, "Added To Wishlist");
  const native = parseEvent({ event_id: "canonical_1", event_name: "wish", segment_event: "Paid" });
  assert.ok(native.ok);
  assert.equal(native.event.segment_event, undefined);
});
