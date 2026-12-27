import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MappedItem, MapResult } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { normalizePinterestPhone, pinterestAdsAdapter, PinterestAdsConfig } from "./index.ts";
import type { PinterestEvent } from "./index.ts";

const FIXTURES = new URL("../../fixtures/pinterest_ads/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = PinterestAdsConfig.parse({ adAccountId: "549755885175", defaultCountry: "US" });
const TOKEN = "pina_secret_token_value_9999";

function event(over: Record<string, unknown> = {}): ArchwayEvent {
  const r = parseEvent(
    {
      event_id: "purchase_2001",
      event_name: "purchase",
      occurred_at: "2026-12-06T11:59:00Z",
      identity: { instance_id: "inst_1", user_id: "user_1" },
      traits: { email: "jane.doe@example.com", phone: "(512) 555-0199", city: "Austin", region: "TX", postal_code: "78701", country: "US" },
      context: { page_url: "https://shop.example/thanks", ip: "198.51.100.10", user_agent: "Mozilla/5.0 Test", click_ids: { epik: "epik_abc_123" } },
      properties: { order_id: "2001", currency: "USD", value_minor: 12345, revenue_minor: 10000, order_total_minor: 13500 },
      ...over,
    },
    { consent: { scope: "marketing" }, now: NOW },
  );
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

const mapWith = (e: ArchwayEvent, cfg = config): MapResult => pinterestAdsAdapter.map(e, { config: cfg, testMode: false, now: NOW });
const itemOf = (m: MapResult): PinterestEvent => {
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  return (m as { item: PinterestEvent }).item;
};
const asMapped = (e: ArchwayEvent, cfg = config): MappedItem => {
  const m = mapWith(e, cfg);
  if (m.kind !== "item") throw new Error(m.reason);
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
};
const cfgWith = (over: Record<string, unknown>) => PinterestAdsConfig.parse({ adAccountId: "549755885175", ...over });

describe("pinterest_ads contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(pinterestAdsAdapter, c));
});

describe("pinterest_ads map and route", () => {
  it("formats phone as digits with country code", () => {
    assert.equal(normalizePinterestPhone("(512) 555-0199", "US"), "15125550199");
  });

  it("maps standard events, eventMap overrides and null skips", () => {
    assert.equal(itemOf(mapWith(event({ event_name: "product_added", properties: {} }))).event_name, "add_to_cart");
    const cfg = cfgWith({ eventMap: { product_added: null, waitlist_joined: "custom" } });
    assert.equal(mapWith(event({ event_name: "product_added", properties: {} }), cfg).kind, "skip");
    assert.equal(itemOf(mapWith(event({ event_name: "waitlist_joined", properties: {} }), cfg)).event_name, "custom");
    assert.equal(mapWith(event({ event_name: "refund", properties: { order_id: "1", currency: "USD", value_minor: 1 } })).kind, "skip");
  });

  it("route() returns exactly what map() decides", () => {
    const configs = [config, cfgWith({ eventMap: { lead: null, custom_unmapped: "custom" } }), cfgWith({ money: { purchase: "order_total", refund: "refund" } })];
    const events = [
      event(),
      event({ event_name: "page_view", properties: {} }),
      event({ event_name: "lead", properties: {} }),
      event({ event_name: "custom_unmapped", properties: {} }),
      event({ properties: { order_id: "2001", currency: "USD", value_minor: 100 } }),
      event({ identity: { instance_id: null, user_id: null }, traits: {}, context: { ip: "198.51.100.10", click_ids: { epik: "e" } } }),
      event({ identity: { instance_id: null, user_id: null }, traits: {}, context: { ip: "198.51.100.10", user_agent: "UA", click_ids: {} } }),
      event({ consent: { scope: "analytics" } }),
    ];
    for (const cfg of configs) {
      for (const [idx, e] of events.entries()) {
        const m = mapWith(e, cfg);
        const want = m.kind === "skip" ? m : { kind: "item", matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
        assert.deepEqual(pinterestAdsAdapter.route!(e, { config: cfg, testMode: false, now: NOW }), want, `event #${idx}`);
      }
    }
  });

  it("applies MoneyMappingSchema: legacy, revenue, order_total; refunds are not a Pinterest event by default", () => {
    const value = (money?: Record<string, string>, e = event(), extra: Record<string, unknown> = {}) =>
      itemOf(mapWith(e, cfgWith({ ...(money ? { money } : {}), ...extra }))).custom_data?.value;
    assert.equal(value(), "123.45");
    assert.equal(value({ purchase: "revenue", refund: "legacy" }), "100");
    assert.equal(value({ purchase: "order_total", refund: "legacy" }), "135");
    const refund = event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } });
    assert.equal(value({ purchase: "legacy", refund: "refund" }, refund, { eventMap: { refund: "custom" } }), "4");
    const skipped = mapWith(event({ properties: { order_id: "2001", currency: "USD", value_minor: 100 } }), cfgWith({ money: { purchase: "revenue", refund: "legacy" } }));
    assert.equal(skipped.kind, "skip");
  });

  it("enforces consent below marketing scope and needs a documented match key", () => {
    assert.equal(mapWith(event({ consent: { scope: "analytics" } })).kind, "skip");
    assert.equal(mapWith(event({ consent: { scope: "marketing", ad_storage: "granted", analytics_storage: "granted", ad_user_data: "denied" } })).kind, "skip");
    // An epik click id and an IP without a user agent is not a documented match key.
    const m = mapWith(event({ identity: { instance_id: null, user_id: null }, traits: {}, context: { ip: "198.51.100.10", click_ids: { epik: "e" } } }));
    assert.equal(m.kind, "skip");
  });
});

describe("pinterest_ads send and classify", () => {
  const cases: { status: number; headers?: Record<string, string>; want: string; retryAfterMs?: number }[] = [
    { status: 401, want: "reauth" },
    { status: 403, want: "reauth" },
    { status: 429, headers: { "retry-after": "3" }, want: "retry", retryAfterMs: 3000 },
    { status: 500, want: "retry" },
    { status: 400, want: "drop" },
    { status: 422, want: "drop" },
  ];
  for (const c of cases) {
    it(`HTTP ${c.status} -> ${c.want}, with no secret or PII in the record`, async () => {
      const echoed = `token ${TOKEN} ip 198.51.100.10 ua Mozilla/5.0 Test epik epik_abc_123`;
      const rec = recordingFetch([{ status: c.status, headers: c.headers, body: { code: 1, message: echoed } }]);
      const res = await pinterestAdsAdapter.send([asMapped(event())], { config, credentials: { access_token: TOKEN }, testMode: false, fetch: rec.fetch, now: NOW });
      const out = res.outcomes[0]!;
      assert.ok(!out.ok);
      if (out.ok) return;
      assert.equal(pinterestAdsAdapter.classify(out.error), c.want);
      if (c.retryAfterMs !== undefined) assert.equal(out.error.retryAfterMs, c.retryAfterMs);
      const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
      for (const secret of [TOKEN, "198.51.100.10", "Mozilla/5.0 Test", "epik_abc_123"]) assert.ok(!dumped.includes(secret), `${secret} leaked`);
    });
  }

  it("network errors retry", () => assert.equal(pinterestAdsAdapter.classify({ message: "reset", network: true }), "retry"));
});

describe("pinterest_ads config validation", () => {
  it("rejects non-numeric ad accounts, unknown event names and action sources", () => {
    for (const bad of [
      { adAccountId: "../1" },
      { adAccountId: "api.evil.example" },
      { adAccountId: "1", eventMap: { purchase: "Purchase" } },
      { adAccountId: "1", actionSource: "email" },
    ]) assert.equal(PinterestAdsConfig.safeParse(bad).success, false, JSON.stringify(bad));
  });
});
