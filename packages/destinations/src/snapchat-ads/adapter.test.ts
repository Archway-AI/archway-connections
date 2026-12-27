import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MappedItem, MapResult } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { normalizeSnapPhone, snapchatAdsAdapter, SnapchatAdsConfig } from "./index.ts";
import type { SnapEvent } from "./index.ts";

const FIXTURES = new URL("../../fixtures/snapchat_ads/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const PIXEL = "6f0b3c2a-1d4e-4f5a-9b8c-7d6e5f4a3b2c";
const config = SnapchatAdsConfig.parse({ pixelId: PIXEL, defaultCountry: "US" });
const TOKEN = "snap_secret_token_value_9999";

function event(over: Record<string, unknown> = {}): ArchwayEvent {
  const r = parseEvent(
    {
      event_id: "purchase_2001",
      event_name: "purchase",
      occurred_at: "2026-12-06T11:59:00Z",
      identity: { instance_id: "inst_1", user_id: "user_1" },
      traits: { email: "jane.doe@example.com", phone: "(512) 555-0199", country: "US" },
      context: { page_url: "https://shop.example/thanks", ip: "198.51.100.10", user_agent: "Mozilla/5.0 Test", click_ids: { sccid: "snap_click_abc" } },
      properties: { order_id: "2001", currency: "USD", value_minor: 12345, revenue_minor: 10000, order_total_minor: 13500 },
      ...over,
    },
    { consent: { scope: "marketing" }, now: NOW },
  );
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

const mapWith = (e: ArchwayEvent, cfg = config): MapResult => snapchatAdsAdapter.map(e, { config: cfg, testMode: false, now: NOW });
const itemOf = (m: MapResult): SnapEvent => {
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  return (m as { item: SnapEvent }).item;
};
const asMapped = (e: ArchwayEvent, cfg = config): MappedItem => {
  const m = mapWith(e, cfg);
  if (m.kind !== "item") throw new Error(m.reason);
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
};
const cfgWith = (over: Record<string, unknown>) => SnapchatAdsConfig.parse({ pixelId: PIXEL, ...over });

describe("snapchat_ads contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(snapchatAdsAdapter, c));
});

describe("snapchat_ads map and route", () => {
  it("formats phone as digits with country code", () => assert.equal(normalizeSnapPhone("(512) 555-0199", "US"), "15125550199"));

  it("maps standard events, eventMap overrides and null skips; reads ScCid from the URL", () => {
    assert.equal(itemOf(mapWith(event({ event_name: "product_added", properties: {} }))).event_name, "ADD_CART");
    const cfg = cfgWith({ eventMap: { product_added: null, lead: "CUSTOM_EVENT_1" } });
    assert.equal(mapWith(event({ event_name: "product_added", properties: {} }), cfg).kind, "skip");
    assert.equal(itemOf(mapWith(event({ event_name: "lead", properties: {} }), cfg)).event_name, "CUSTOM_EVENT_1");
    const fromUrl = itemOf(mapWith(event({ context: { page_url: "https://a.example/?sccid=url_click", click_ids: {} } })));
    assert.equal(fromUrl.user_data.sc_click_id, "url_click");
  });

  it("route() returns exactly what map() decides", () => {
    const configs = [config, cfgWith({ eventMap: { page_view: null, custom_unmapped: "CUSTOM_EVENT_2" } }), cfgWith({ money: { purchase: "order_total", refund: "refund" } })];
    const events = [
      event(),
      event({ event_name: "page_view", properties: {} }),
      event({ event_name: "custom_unmapped", properties: {} }),
      event({ event_name: "lead", properties: {} }),
      event({ properties: { order_id: "2001", currency: "USD", value_minor: 100 } }),
      event({ identity: { instance_id: null, user_id: null }, traits: {}, context: { ip: "198.51.100.10", click_ids: {} } }),
      event({ consent: { scope: "analytics" } }),
    ];
    for (const cfg of configs) {
      for (const [idx, e] of events.entries()) {
        const m = mapWith(e, cfg);
        const want = m.kind === "skip" ? m : { kind: "item", matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
        assert.deepEqual(snapchatAdsAdapter.route!(e, { config: cfg, testMode: false, now: NOW }), want, `event #${idx}`);
      }
    }
  });

  it("applies MoneyMappingSchema: legacy, revenue, order_total and refund", () => {
    const value = (money?: Record<string, string>, e = event(), extra: Record<string, unknown> = {}) =>
      itemOf(mapWith(e, cfgWith({ ...(money ? { money } : {}), ...extra }))).custom_data?.value;
    assert.equal(value(), 123.45);
    assert.equal(value({ purchase: "revenue", refund: "legacy" }), 100);
    assert.equal(value({ purchase: "order_total", refund: "legacy" }), 135);
    const refund = event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } });
    assert.equal(value({ purchase: "legacy", refund: "refund" }, refund, { eventMap: { refund: "CUSTOM_EVENT_5" } }), 4);
    assert.equal(mapWith(event({ properties: { order_id: "2001", currency: "USD", value_minor: 1 } }), cfgWith({ money: { purchase: "order_total", refund: "legacy" } })).kind, "skip");
  });

  it("enforces consent below marketing scope; an IP without a user agent is not a match key", () => {
    assert.equal(mapWith(event({ consent: { scope: "analytics" } })).kind, "skip");
    assert.equal(mapWith(event({ consent: { scope: "marketing", gpc: true } })).kind, "skip");
    assert.equal(mapWith(event({ identity: { instance_id: null, user_id: null }, traits: {}, context: { ip: "198.51.100.10", click_ids: {} } })).kind, "skip");
  });
});

describe("snapchat_ads send and classify", () => {
  const cases: { status: number; headers?: Record<string, string>; want: string; retryAfterMs?: number }[] = [
    { status: 401, want: "reauth" },
    { status: 403, want: "reauth" },
    { status: 429, headers: { "retry-after": "11" }, want: "retry", retryAfterMs: 11000 },
    { status: 502, want: "retry" },
    { status: 400, want: "drop" },
  ];
  for (const c of cases) {
    it(`HTTP ${c.status} -> ${c.want}, with no secret or PII in the record`, async () => {
      const echoed = `token ${TOKEN} ip 198.51.100.10 ua Mozilla/5.0 Test click snap_click_abc`;
      const rec = recordingFetch([{ status: c.status, headers: c.headers, body: { status: "FAILED", reason: echoed } }]);
      const res = await snapchatAdsAdapter.send([asMapped(event())], { config, credentials: { access_token: TOKEN }, testMode: false, fetch: rec.fetch, now: NOW });
      const out = res.outcomes[0]!;
      assert.ok(!out.ok);
      if (out.ok) return;
      assert.equal(snapchatAdsAdapter.classify(out.error), c.want);
      if (c.retryAfterMs !== undefined) assert.equal(out.error.retryAfterMs, c.retryAfterMs);
      const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
      for (const secret of [TOKEN, "198.51.100.10", "Mozilla/5.0 Test", "snap_click_abc"]) assert.ok(!dumped.includes(secret), `${secret} leaked`);
    });
  }

  it("never puts the token in the URL", async () => {
    const rec = recordingFetch([{ status: 200, body: { status: "SUCCESS" } }]);
    await snapchatAdsAdapter.send([asMapped(event())], { config, credentials: { access_token: TOKEN }, testMode: false, fetch: rec.fetch, now: NOW });
    assert.ok(!rec.requests[0]!.url.includes(TOKEN));
  });
});

describe("snapchat_ads config validation", () => {
  it("rejects a pixel id that is not a UUID and lower-case event names", () => {
    for (const bad of [{ pixelId: "../events" }, { pixelId: "evil.example" }, { pixelId: PIXEL, eventMap: { purchase: "purchase" } }, { pixelId: PIXEL, actionSource: "web" }]) {
      assert.equal(SnapchatAdsConfig.safeParse(bad).success, false, JSON.stringify(bad));
    }
  });
});
