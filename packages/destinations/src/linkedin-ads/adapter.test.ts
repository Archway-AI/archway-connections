import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MappedItem, MapResult } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { linkedinAdsAdapter, LinkedInAdsConfig } from "./index.ts";
import type { LinkedInConversionEvent } from "./index.ts";

const FIXTURES = new URL("../../fixtures/linkedin_ads/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = LinkedInAdsConfig.parse({ conversions: { purchase: "111", lead: "222", refund: "333" } });
const TOKEN = "li_secret_token_value_9999";
const FAT = "0d7c2a1e-5b4f-4c3d-9e8f-1a2b3c4d5e6f";

function event(over: Record<string, unknown> = {}): ArchwayEvent {
  const r = parseEvent(
    {
      event_id: "purchase_2001",
      event_name: "purchase",
      occurred_at: "2026-12-06T11:59:00Z",
      traits: { email: "jane.doe@example.com", first_name: "Jane", last_name: "Doe", country: "US" },
      context: { page_url: `https://shop.example/thanks?li_fat_id=${FAT}` },
      properties: { order_id: "2001", currency: "USD", value_minor: 12345, revenue_minor: 10000, order_total_minor: 13500 },
      ...over,
    },
    { consent: { scope: "marketing" }, now: NOW },
  );
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

const mapWith = (e: ArchwayEvent, cfg = config): MapResult => linkedinAdsAdapter.map(e, { config: cfg, testMode: false, now: NOW });
const itemOf = (m: MapResult): LinkedInConversionEvent => {
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  return (m as { item: LinkedInConversionEvent }).item;
};
const asMapped = (e: ArchwayEvent, cfg = config): MappedItem => {
  const m = mapWith(e, cfg);
  if (m.kind !== "item") throw new Error(m.reason);
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
};
const cfgWith = (over: Record<string, unknown>) => LinkedInAdsConfig.parse({ conversions: { purchase: "111", lead: "222", refund: "333" }, ...over });

describe("linkedin_ads contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(linkedinAdsAdapter, c));
});

describe("linkedin_ads map and route", () => {
  it("maps configured conversions to URNs; eventMap overrides and null skips; unconfigured events skip", () => {
    assert.equal(itemOf(mapWith(event())).conversion, "urn:lla:llaPartnerConversion:111");
    assert.equal(itemOf(mapWith(event(), cfgWith({ eventMap: { purchase: "999" } }))).conversion, "urn:lla:llaPartnerConversion:999");
    assert.equal(mapWith(event(), cfgWith({ eventMap: { purchase: null } })).kind, "skip");
    assert.equal(mapWith(event({ event_name: "page_view", properties: {} })).kind, "skip");
  });

  it("route() returns exactly what map() decides", () => {
    const configs = [config, cfgWith({ eventMap: { lead: null } }), cfgWith({ money: { purchase: "order_total", refund: "refund" } })];
    const events = [
      event(),
      event({ event_name: "lead", properties: {} }),
      event({ event_name: "page_view", properties: {} }),
      event({ properties: { order_id: "2001", currency: "USD", value_minor: 100 } }),
      event({ traits: {}, context: {} }),
      event({ traits: { first_name: "Jane", last_name: "Doe" }, context: {} }),
      event({ consent: { scope: "analytics" } }),
      event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } }),
    ];
    for (const cfg of configs) {
      for (const [idx, e] of events.entries()) {
        const m = mapWith(e, cfg);
        const want = m.kind === "skip" ? m : { kind: "item", matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
        assert.deepEqual(linkedinAdsAdapter.route!(e, { config: cfg, testMode: false, now: NOW }), want, `event #${idx}`);
      }
    }
  });

  it("applies MoneyMappingSchema: legacy, revenue, order_total and refund", () => {
    const amount = (money?: Record<string, string>, e = event()) => itemOf(mapWith(e, cfgWith(money ? { money } : {}))).conversionValue?.amount;
    assert.equal(amount(), "123.45");
    assert.equal(amount({ purchase: "revenue", refund: "legacy" }), "100");
    assert.equal(amount({ purchase: "order_total", refund: "legacy" }), "135");
    const refund = event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } });
    assert.equal(amount({ purchase: "legacy", refund: "refund" }, refund), "4");
    assert.equal(mapWith(event({ properties: { order_id: "2001", currency: "USD", value_minor: 1 } }), cfgWith({ money: { purchase: "revenue", refund: "legacy" } })).kind, "skip");
  });

  it("enforces consent: below marketing nothing is mapped, so li_fat_id never leaves", () => {
    assert.equal(mapWith(event({ consent: { scope: "analytics" } })).kind, "skip");
    assert.equal(mapWith(event({ consent: { scope: "marketing", gpc: true } })).kind, "skip");
    assert.equal(mapWith(event({ traits: {}, context: {} })).kind, "skip");
  });
});

describe("linkedin_ads send and classify", () => {
  const cases: { status: number; headers?: Record<string, string>; want: string; retryAfterMs?: number }[] = [
    { status: 401, want: "reauth" },
    { status: 403, want: "reauth" },
    { status: 429, headers: { "retry-after": "60" }, want: "retry", retryAfterMs: 60000 },
    { status: 500, want: "retry" },
    { status: 400, want: "drop" },
  ];
  for (const c of cases) {
    it(`HTTP ${c.status} -> ${c.want}, with no secret or PII in the record`, async () => {
      const echoed = `token ${TOKEN} fat ${FAT} name Jane Doe`;
      const rec = recordingFetch([{ status: c.status, headers: c.headers, body: { status: c.status, message: echoed } }]);
      const res = await linkedinAdsAdapter.send([asMapped(event())], { config, credentials: { access_token: TOKEN }, testMode: false, fetch: rec.fetch, now: NOW });
      const out = res.outcomes[0]!;
      assert.ok(!out.ok);
      if (out.ok) return;
      assert.equal(linkedinAdsAdapter.classify(out.error), c.want);
      if (c.retryAfterMs !== undefined) assert.equal(out.error.retryAfterMs, c.retryAfterMs);
      const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
      for (const secret of [TOKEN, FAT]) assert.ok(!dumped.includes(secret), `${secret} leaked`);
    });
  }

  it("a 429 element inside a 200 batch answer retries only that element", async () => {
    const rec = recordingFetch([{ status: 200, body: { elements: [{ status: 201 }, { status: 429 }] } }]);
    const res = await linkedinAdsAdapter.send([asMapped(event()), asMapped(event({ event_id: "lead_2002", event_name: "lead", properties: {} }))], {
      config, credentials: { access_token: TOKEN }, testMode: false, fetch: rec.fetch, now: NOW,
    });
    assert.equal(res.outcomes[0]!.ok, true);
    const second = res.outcomes[1]!;
    assert.ok(!second.ok && linkedinAdsAdapter.classify(second.error) === "retry");
  });
});

describe("linkedin_ads config validation", () => {
  it("rejects non-numeric conversion ids and malformed API versions", () => {
    for (const bad of [
      { conversions: { purchase: "urn:lla:llaPartnerConversion:1" } },
      { conversions: { purchase: "../1" } },
      { apiVersion: "2026-11" },
      { apiVersion: "202613" },
      { eventMap: { purchase: "abc" } },
    ]) assert.equal(LinkedInAdsConfig.safeParse(bad).success, false, JSON.stringify(bad));
  });
});
