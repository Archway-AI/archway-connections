import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import type { DestinationAdapter, MapResult, RouteCheckResult } from "@archwayai/connections-sdk";
import { ga4Adapter, googleAdsAdapter, googleAdsDataManagerAdapter, metaAdapter, redditAdsAdapter, xAdsAdapter } from "./index.ts";

const NOW = new Date("2026-12-19T12:00:00.000Z");

function normalizeMap(res: MapResult): RouteCheckResult {
  if (res.kind === "skip") return res;
  return { kind: "item", matchInputs: res.matchInputs, vendorEventName: res.vendorEventName };
}

function makeEvent(over: Record<string, unknown> = {}) {
  const parsed = parseEvent(
    {
      protocol_version: "archway.event.v1",
      event_id: "01941234-5678-7abc-8def-1234567890ab",
      type: "track",
      event_name: "purchase",
      occurred_at: "2026-12-19T11:55:00.000Z",
      source: "web",
      environment: "production",
      identity: { instance_id: "inst_1", session_id: "1734567890", user_id: "user_1" },
      traits: {
        email: "Jane.Doe+vip@gmail.com",
        phone: "(512) 555-0199",
        first_name: "Jane",
        last_name: "Doe",
        birthdate: "1990-05-12",
        gender: "f",
        city: "Austin",
        region: "TX",
        postal_code: "78701",
        country: "US",
      },
      context: {
        page_url: "https://shop.example.com/checkout?fbclid=IwAR123",
        referrer: "https://google.com/",
        user_agent: "Mozilla/5.0",
        ip: "198.51.100.10",
        click_ids: { gclid: "gclid_1", fbp: "fb.1.1734567890.123456", ga: "GA1.1.123456.1734567890" },
      },
      consent: { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" },
      properties: { order_id: "ORD-1", currency: "USD", value_minor: 4999, items: [{ item_id: "sku-1", name: "Mug", quantity: 2, price_minor: 2499 }] },
      ...over,
    },
    { now: NOW, source: "web", environment: "production" },
  );
  assert.equal(parsed.ok, true, parsed.ok ? "" : JSON.stringify(parsed.issues));
  return parsed.event;
}

const FIXTURES = [
  makeEvent(),
  makeEvent({ event_name: "page_view", properties: {} }),
  makeEvent({ event_name: "search", properties: { query: "stoneware" } }),
  makeEvent({ event_name: "search", properties: {} }),
  makeEvent({ event_name: "lead", properties: { form_id: "waitlist" } }),
  makeEvent({ event_name: "checkout_step", properties: { step: "checkout_shipping_info_submitted" } }),
  makeEvent({ event_name: "checkout_step", properties: { step: "unknown_step" } }),
  makeEvent({ event_name: "custom_unmapped", properties: {} }),
  makeEvent({ occurred_at: "2026-12-01T00:00:00.000Z" }),
  makeEvent({ context: { page_url: "/relative", user_agent: "Mozilla/5.0", click_ids: {} } }),
  makeEvent({ context: { page_url: "https://shop.example.com/", user_agent: null, click_ids: {} } }),
  makeEvent({
    identity: { instance_id: null, user_id: null },
    traits: { city: "Austin", country: "US", gender: "f" },
    context: { page_url: "https://shop.example.com/", user_agent: "Mozilla/5.0", ip: null, click_ids: {} },
  }),
  makeEvent({
    identity: { instance_id: null, user_id: null },
    traits: { first_name: "Jane", gender: "f" },
    context: { page_url: "https://shop.example.com/", user_agent: "Mozilla/5.0", ip: null, click_ids: {} },
  }),
  makeEvent({
    identity: { instance_id: null, user_id: null },
    traits: {},
    context: { page_url: "https://shop.example.com/", user_agent: "Mozilla/5.0", ip: null, click_ids: { gbraid: "gb_1", ga: "bad-ga-id" } },
  }),
  makeEvent({
    consent: { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "denied", ad_personalization: "denied" },
  }),
  makeEvent({
    consent: { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "denied", ad_personalization: "denied" },
    context: { page_url: "https://shop.example.com/", user_agent: "Mozilla/5.0", click_ids: {} },
  }),
  {
    ...makeEvent(),
    properties: { order_id: "ORD-NO-VAL", currency: "USD" },
  },
];

function assertParity<C>(adapter: DestinationAdapter<C>, rawConfigs: Record<string, unknown>[]) {
  assert.ok(adapter.route, `${adapter.type} must expose route()`);
  for (const rawConfig of rawConfigs) {
    const config = adapter.configSchema.parse(rawConfig);
    for (const [idx, event] of FIXTURES.entries()) {
      const fromMap = normalizeMap(adapter.map(event, { config, testMode: false, now: NOW }));
      const fromRoute = adapter.route(event, { config, testMode: false, now: NOW });
      assert.deepEqual(fromRoute, fromMap, `${adapter.type} mismatch on fixture #${idx} (${event.event_name})`);
    }
  }
}

describe("adapter.route() parity with adapter.map()", () => {
  it("metaAdapter.route matches metaAdapter.map across all fixtures", () => {
    assertParity(metaAdapter, [
      { pixelId: "123456789012345", defaultCountry: "US" },
      { pixelId: "123456789012345", actionSource: "system_generated", eventMap: { page_view: null, custom_unmapped: "CustomEvt" } },
      { pixelId: "123456789012345", money: { purchase: "order_total", refund: "refund" } },
    ]);
  });

  it("googleAdsDataManagerAdapter.route matches map across all fixtures", () => {
    assertParity(googleAdsDataManagerAdapter, [
      { customerId: "1234567890", conversionActions: { purchase: "111", lead: "customers/1234567890/conversionActions/222" }, defaultCountry: "US" },
      { customerId: "1234567890", conversionActions: { purchase: "111", lead: "222" }, eventMap: { lead: null }, money: { purchase: "order_total", refund: "refund" } },
    ]);
  });

  it("googleAdsAdapter.route matches map across all fixtures", () => {
    assertParity(googleAdsAdapter, [
      { customerId: "1234567890", conversionActions: { purchase: "111", lead: "customers/1234567890/conversionActions/222" }, defaultCountry: "US" },
      { customerId: "1234567890", conversionActions: { purchase: "111", lead: "222" }, eventMap: { lead: null }, money: { purchase: "order_total", refund: "refund" } },
    ]);
  });

  it("ga4Adapter.route matches map across all fixtures", () => {
    assertParity(ga4Adapter, [
      { measurementId: "G-ARCHWAY123", defaultCountry: "US" },
      { measurementId: "G-ARCHWAY123", includeUserData: true, defaultCountry: "US", eventMap: { lead: null, custom_unmapped: "first_open" } },
      { measurementId: "G-ARCHWAY123", includeUserData: true, eventMap: { custom_unmapped: "bad name!" }, money: { purchase: "order_total", refund: "refund" } },
    ]);
  });

  it("redditAdsAdapter.route matches map across all fixtures", () => {
    assertParity(redditAdsAdapter, [
      { pixelId: "a2_archway123", defaultCountry: "US" },
      { pixelId: "a2_archway123", actionSource: "OTHER", eventMap: { page_view: null, custom_unmapped: "EarlyAccess" } },
      { pixelId: "a2_archway123", money: { purchase: "order_total", refund: "refund" } },
    ]);
  });

  it("xAdsAdapter.route matches map across all fixtures", () => {
    assertParity(xAdsAdapter, [
      { pixelId: "o72ky", eventIds: { purchase: "tw-o72ky-p", lead: "tw-o72ky-l", page_view: "tw-o72ky-pv" }, defaultCountry: "US" },
      { pixelId: "o72ky", eventIds: { purchase: "tw-o72ky-p", lead: "tw-o72ky-l" }, eventMap: { lead: null, custom_unmapped: "tw-o72ky-c" }, money: { purchase: "order_total", refund: "refund" } },
    ]);
  });
});
