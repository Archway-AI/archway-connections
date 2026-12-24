import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MappedItem, MapResult } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { microsoftAdsAdapter, MicrosoftAdsConfig } from "./index.ts";
import type { MicrosoftEvent } from "./index.ts";

const FIXTURES = new URL("../../fixtures/microsoft_ads/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = MicrosoftAdsConfig.parse({ tagId: "343123456", defaultCountry: "US" });
const TOKEN = "ms_secret_token_value_9999";

function event(over: Record<string, unknown> = {}): ArchwayEvent {
  const r = parseEvent(
    {
      event_id: "purchase_2001",
      event_name: "purchase",
      occurred_at: "2026-12-06T11:59:00Z",
      traits: { email: "jane.doe@example.com", phone: "(512) 555-0199", country: "US" },
      context: { page_url: "https://shop.example/thanks", ip: "198.51.100.10", user_agent: "Mozilla/5.0 Test", click_ids: { msclkid: "msclkid_abc_123" } },
      properties: { order_id: "2001", currency: "USD", value_minor: 12345, revenue_minor: 10000, order_total_minor: 13500 },
      ...over,
    },
    { consent: { scope: "marketing" }, now: NOW },
  );
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

const mapWith = (e: ArchwayEvent, cfg = config): MapResult => microsoftAdsAdapter.map(e, { config: cfg, testMode: false, now: NOW });
const itemOf = (m: MapResult): MicrosoftEvent => {
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  return (m as { item: MicrosoftEvent }).item;
};
const asMapped = (e: ArchwayEvent, cfg = config): MappedItem => {
  const m = mapWith(e, cfg);
  if (m.kind !== "item") throw new Error(m.reason);
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
};
const cfgWith = (over: Record<string, unknown>) => MicrosoftAdsConfig.parse({ tagId: "343123456", ...over });

describe("microsoft_ads contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(microsoftAdsAdapter, c));
});

describe("microsoft_ads map and route", () => {
  it("maps events through conversionNames; overrides and null skips; reads msclkid from the URL", () => {
    assert.equal(itemOf(mapWith(event())).eventName, "purchase");
    assert.equal(itemOf(mapWith(event(), cfgWith({ conversionNames: { purchase: "Online Order" } }))).eventName, "Online Order");
    assert.equal(mapWith(event(), cfgWith({ conversionNames: { purchase: null } })).kind, "skip");
    assert.equal(mapWith(event({ event_name: "custom_unmapped", properties: {} })).kind, "skip");
    const fromUrl = itemOf(mapWith(event({ traits: {}, context: { page_url: "https://a.example/?msclkid=url_click_1", click_ids: {} } })));
    assert.equal(fromUrl.userData.msclkid, "url_click_1");
  });

  it("route() returns exactly what map() decides", () => {
    const configs = [config, cfgWith({ conversionNames: { lead: null, custom_unmapped: "custom_goal" } }), cfgWith({ money: { purchase: "order_total", refund: "refund" } })];
    const events = [
      event(),
      event({ event_name: "page_view", properties: {} }),
      event({ event_name: "lead", properties: {} }),
      event({ event_name: "custom_unmapped", properties: {} }),
      event({ properties: { order_id: "2001", currency: "USD", value_minor: 100 } }),
      event({ traits: {}, context: { ip: "198.51.100.10", user_agent: "UA", click_ids: {} } }),
      event({ consent: { scope: "analytics" } }),
      event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } }),
    ];
    for (const cfg of configs) {
      for (const [idx, e] of events.entries()) {
        const m = mapWith(e, cfg);
        const want = m.kind === "skip" ? m : { kind: "item", matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
        assert.deepEqual(microsoftAdsAdapter.route!(e, { config: cfg, testMode: false, now: NOW }), want, `event #${idx}`);
      }
    }
  });

  it("applies MoneyMappingSchema: legacy, revenue, order_total and refund", () => {
    const value = (money?: Record<string, string>, e = event()) => itemOf(mapWith(e, cfgWith(money ? { money } : {}))).customData?.value;
    assert.equal(value(), 123.45);
    assert.equal(value({ purchase: "revenue", refund: "legacy" }), 100);
    assert.equal(value({ purchase: "order_total", refund: "legacy" }), 135);
    const refund = event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } });
    assert.equal(value({ purchase: "legacy", refund: "refund" }, refund), 4);
    assert.equal(mapWith(event({ properties: { order_id: "2001", currency: "USD", value_minor: 1 } }), cfgWith({ money: { purchase: "revenue", refund: "legacy" } })).kind, "skip");
  });

  it("enforces consent below marketing and needs msclkid, em or ph", () => {
    assert.equal(mapWith(event({ consent: { scope: "analytics" } })).kind, "skip");
    assert.equal(mapWith(event({ consent: { scope: "marketing", ad_storage: "denied", ad_user_data: "granted", analytics_storage: "granted" } })).kind, "skip");
    assert.equal(mapWith(event({ traits: {}, context: { ip: "198.51.100.10", user_agent: "UA", click_ids: {} } })).kind, "skip");
  });
});

describe("microsoft_ads send and classify", () => {
  const cases: { status: number; headers?: Record<string, string>; want: string; retryAfterMs?: number }[] = [
    { status: 401, want: "reauth" },
    { status: 403, want: "reauth" },
    { status: 429, headers: { "retry-after": "5" }, want: "retry", retryAfterMs: 5000 },
    { status: 500, want: "retry" },
    { status: 400, want: "drop" },
  ];
  for (const c of cases) {
    it(`HTTP ${c.status} -> ${c.want}, with no secret or PII in the record`, async () => {
      const echoed = `token ${TOKEN} ip 198.51.100.10 ua Mozilla/5.0 Test click msclkid_abc_123`;
      const rec = recordingFetch([{ status: c.status, headers: c.headers, body: { error: { message: echoed } } }]);
      const res = await microsoftAdsAdapter.send([asMapped(event())], { config, credentials: { access_token: TOKEN }, testMode: false, fetch: rec.fetch, now: NOW });
      const out = res.outcomes[0]!;
      assert.ok(!out.ok);
      if (out.ok) return;
      assert.equal(microsoftAdsAdapter.classify(out.error), c.want);
      if (c.retryAfterMs !== undefined) assert.equal(out.error.retryAfterMs, c.retryAfterMs);
      const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
      for (const secret of [TOKEN, "198.51.100.10", "Mozilla/5.0 Test", "msclkid_abc_123"]) assert.ok(!dumped.includes(secret), `${secret} leaked`);
    });
  }
});

describe("microsoft_ads config validation", () => {
  it("rejects non-numeric tag ids and goal names with path or URL characters", () => {
    for (const bad of [{ tagId: "../1" }, { tagId: "capi.evil.example" }, { tagId: "1234", conversionNames: { purchase: "a/b" } }, { tagId: "1234", conversionNames: { purchase: "https://x" } }]) {
      assert.equal(MicrosoftAdsConfig.safeParse(bad).success, false, JSON.stringify(bad));
    }
  });
});
