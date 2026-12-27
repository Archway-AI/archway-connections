import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MappedItem, MapResult } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { normalizeTikTokEmail, normalizeTikTokPhone, tiktokAdapter, TikTokConfig } from "./index.ts";
import type { TikTokEvent } from "./index.ts";

const FIXTURES = new URL("../../fixtures/tiktok/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = TikTokConfig.parse({ pixelCode: "CARCHWAY0PIXEL0001", defaultCountry: "US" });
const TOKEN = "tt_secret_token_value_9999";

function event(over: Record<string, unknown> = {}): ArchwayEvent {
  const r = parseEvent(
    {
      event_id: "purchase_2001",
      event_name: "purchase",
      occurred_at: "2026-12-06T11:59:00Z",
      identity: { instance_id: "inst_1", user_id: "user_1" },
      traits: { email: "jane.doe@example.com", phone: "(512) 555-0199", country: "US" },
      context: { page_url: "https://shop.example/thanks", ip: "198.51.100.10", user_agent: "Mozilla/5.0 Test", click_ids: { ttclid: "ttclid_abc", ttp: "ttp_cookie_1" } },
      properties: { order_id: "2001", currency: "USD", value_minor: 12345, revenue_minor: 10000, order_total_minor: 13500 },
      ...over,
    },
    { consent: { scope: "marketing" }, now: NOW },
  );
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

const mapWith = (e: ArchwayEvent, cfg = config): MapResult => tiktokAdapter.map(e, { config: cfg, testMode: false, now: NOW });
const itemOf = (m: MapResult): TikTokEvent => {
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  return (m as { item: TikTokEvent }).item;
};
const asMapped = (e: ArchwayEvent, cfg = config): MappedItem => {
  const m = mapWith(e, cfg);
  assert.equal(m.kind, "item");
  if (m.kind !== "item") throw new Error("skip");
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
};

describe("tiktok contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(tiktokAdapter, c));
});

describe("tiktok normalization", () => {
  it("lowercases and trims email, formats phone as E.164", () => {
    assert.equal(normalizeTikTokEmail("  Jane@Example.COM "), "jane@example.com");
    assert.equal(normalizeTikTokEmail("nope"), undefined);
    assert.equal(normalizeTikTokPhone("(512) 555-0199", "US"), "+15125550199");
  });
});

describe("tiktok map and route", () => {
  it("maps standard events, eventMap renames and null skips", () => {
    assert.equal(itemOf(mapWith(event({ event_name: "product_added", properties: {} }))).event, "AddToCart");
    const cfg = TikTokConfig.parse({ pixelCode: "CARCHWAY0PIXEL0001", eventMap: { product_added: null, waitlist_joined: "JoinWaitlist" } });
    assert.equal(mapWith(event({ event_name: "product_added", properties: {} }), cfg).kind, "skip");
    assert.equal(itemOf(mapWith(event({ event_name: "waitlist_joined", properties: {} }), cfg)).event, "JoinWaitlist");
    assert.equal(mapWith(event({ event_name: "custom_unmapped", properties: {} })).kind, "skip");
  });

  it("route() returns exactly what map() decides, without building payloads", () => {
    const configs = [
      config,
      TikTokConfig.parse({ pixelCode: "CARCHWAY0PIXEL0001", eventMap: { page_view: "Pageview", lead: null } }),
      TikTokConfig.parse({ pixelCode: "CARCHWAY0PIXEL0001", money: { purchase: "order_total", refund: "refund" } }),
    ];
    const events = [
      event(),
      event({ event_name: "page_view", properties: {} }),
      event({ event_name: "lead", properties: {} }),
      event({ event_name: "custom_unmapped", properties: {} }),
      event({ properties: { order_id: "2001", currency: "USD", value_minor: 100 } }),
      event({ identity: { instance_id: null, user_id: null }, traits: {}, context: { user_agent: "UA only", click_ids: {} } }),
      event({ consent: { scope: "marketing", ad_storage: "granted", analytics_storage: "granted", ad_user_data: "denied" } }),
      event({ consent: { scope: "analytics" } }),
      event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } }),
    ];
    for (const cfg of configs) {
      for (const [idx, e] of events.entries()) {
        const m = mapWith(e, cfg);
        const want = m.kind === "skip" ? m : { kind: "item", matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
        assert.deepEqual(tiktokAdapter.route!(e, { config: cfg, testMode: false, now: NOW }), want, `event #${idx}`);
      }
    }
  });

  it("applies MoneyMappingSchema: legacy, revenue, order_total and refund", () => {
    const value = (money?: Record<string, string>, e = event()) =>
      itemOf(mapWith(e, TikTokConfig.parse({ pixelCode: "CARCHWAY0PIXEL0001", ...(money ? { money } : {}) }))).properties?.value;
    assert.equal(value(), 123.45);
    assert.equal(value({ purchase: "revenue", refund: "legacy" }), 100);
    assert.equal(value({ purchase: "order_total", refund: "legacy" }), 135);
    const refund = event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } });
    assert.equal(value({ purchase: "legacy", refund: "refund" }, refund), 4);
    assert.equal(value(undefined, refund), 5);
    const noRevenue = event({ properties: { order_id: "2001", currency: "USD", value_minor: 100 } });
    const skipped = mapWith(noRevenue, TikTokConfig.parse({ pixelCode: "CARCHWAY0PIXEL0001", money: { purchase: "revenue", refund: "legacy" } }));
    assert.equal(skipped.kind, "skip");
    assert.match((skipped as { reason: string }).reason, /revenue_minor/);
  });

  it("enforces consent: skips below marketing scope, including a denied ad_user_data purpose or GPC", () => {
    for (const consent of [
      { scope: "analytics" },
      { scope: "marketing", ad_storage: "granted", analytics_storage: "granted", ad_user_data: "denied" },
      { scope: "marketing", gpc: true },
    ]) {
      const m = mapWith(event({ consent }));
      assert.equal(m.kind, "skip", JSON.stringify(consent));
      assert.match((m as { reason: string }).reason, /consent/);
    }
  });

  it("skips when no usable match key exists (user agent alone)", () => {
    const m = mapWith(event({ identity: { instance_id: null, user_id: null }, traits: {}, context: { user_agent: "UA only", click_ids: {} } }));
    assert.equal(m.kind, "skip");
  });
});

describe("tiktok send and classify", () => {
  it("testMode without a test_event_code is a dry run with zero requests", async () => {
    const rec = recordingFetch([]);
    const res = await tiktokAdapter.send([asMapped(event())], { config, credentials: { access_token: TOKEN }, testMode: true, fetch: rec.fetch, now: NOW });
    assert.equal(rec.requests.length, 0);
    assert.equal(res.dryRun, true);
    assert.deepEqual(res.outcomes, [{ ok: true }]);
  });

  const cases: { status: number; headers?: Record<string, string>; want: string; retryAfterMs?: number }[] = [
    { status: 401, want: "reauth" },
    { status: 403, want: "reauth" },
    { status: 429, headers: { "retry-after": "7" }, want: "retry", retryAfterMs: 7000 },
    { status: 500, want: "retry" },
    { status: 503, want: "retry" },
    { status: 400, want: "drop" },
  ];
  for (const c of cases) {
    it(`HTTP ${c.status} -> ${c.want}, with no secret or PII in the record`, async () => {
      const e = event();
      const echoed = `token ${TOKEN} ip 198.51.100.10 ua Mozilla/5.0 Test click ttclid_abc`;
      const rec = recordingFetch([{ status: c.status, headers: c.headers, body: { code: 40002, message: echoed } }]);
      const res = await tiktokAdapter.send([asMapped(e)], { config, credentials: { access_token: TOKEN }, testMode: false, fetch: rec.fetch, now: NOW });
      const out = res.outcomes[0]!;
      assert.equal(out.ok, false);
      if (out.ok) return;
      assert.equal(tiktokAdapter.classify(out.error), c.want);
      if (c.retryAfterMs !== undefined) assert.equal(out.error.retryAfterMs, c.retryAfterMs);
      const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
      for (const secret of [TOKEN, "198.51.100.10", "Mozilla/5.0 Test", "ttclid_abc", "jane.doe@example.com"]) assert.ok(!dumped.includes(secret), `${secret} leaked`);
    });
  }

  it("HTTP 200 with an auth body code reauths, with a request error code drops", async () => {
    for (const [code, want] of [[40105, "reauth"], [40002, "drop"], [50002, "retry"]] as const) {
      const rec = recordingFetch([{ status: 200, body: { code, message: "x" } }]);
      const res = await tiktokAdapter.send([asMapped(event())], { config, credentials: { access_token: TOKEN }, testMode: false, fetch: rec.fetch, now: NOW });
      const out = res.outcomes[0]!;
      assert.ok(!out.ok && tiktokAdapter.classify(out.error) === want, `code ${code}`);
    }
  });

  it("network errors retry", () => {
    assert.equal(tiktokAdapter.classify({ message: "reset", network: true }), "retry");
  });
});

describe("tiktok config validation", () => {
  it("rejects identifiers that could change the request target and unknown money modes", () => {
    for (const bad of [
      { pixelCode: "../../evil" },
      { pixelCode: "https://evil.example" },
      { pixelCode: "ABCD", testEventCode: "TEST 1" },
      { pixelCode: "ABCD", eventSource: "offline" },
      { pixelCode: "ABCD", money: { purchase: "gross", refund: "legacy" } },
    ]) assert.equal(TikTokConfig.safeParse(bad).success, false, JSON.stringify(bad));
  });
});
