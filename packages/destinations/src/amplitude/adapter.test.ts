import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MappedItem, MapResult } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { amplitudeAdapter, AmplitudeConfig } from "./index.ts";
import type { AmplitudeEvent } from "./index.ts";

const FIXTURES = new URL("../../fixtures/amplitude/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = AmplitudeConfig.parse({});
const KEY = "amp_secret_api_key_value_9999";

function event(over: Record<string, unknown> = {}): ArchwayEvent {
  const r = parseEvent(
    {
      event_id: "purchase_2001",
      event_name: "purchase",
      occurred_at: "2026-12-06T11:59:00Z",
      identity: { user_id: "user_2001", instance_id: "device-2001" },
      properties: { order_id: "2001", currency: "USD", value_minor: 12345, revenue_minor: 10000, order_total_minor: 13500 },
      ...over,
    },
    { consent: { scope: "analytics" }, now: NOW },
  );
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

const mapWith = (e: ArchwayEvent, cfg = config): MapResult => amplitudeAdapter.map(e, { config: cfg, testMode: false, now: NOW });
const payloadOf = (m: MapResult): AmplitudeEvent => {
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  return ((m as { item: { payload: AmplitudeEvent } }).item).payload;
};
const asMapped = (e: ArchwayEvent, cfg = config): MappedItem => {
  const m = mapWith(e, cfg);
  if (m.kind !== "item") throw new Error(m.reason);
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
};

describe("amplitude contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(amplitudeAdapter, c));
});

describe("amplitude actions", () => {
  it("uses event_id as insert_id and maps eventMap renames and skips", () => {
    assert.equal(payloadOf(mapWith(event())).insert_id, "purchase_2001");
    const cfg = AmplitudeConfig.parse({ eventMap: { purchase: "Order Completed", page_view: null } });
    assert.equal(payloadOf(mapWith(event(), cfg)).event_type, "Order Completed");
    assert.equal(mapWith(event({ type: "page", event_name: "page_view", properties: {} }), cfg).kind, "skip");
  });

  it("applies MoneyMappingSchema to revenue: legacy, revenue, order_total and refund", () => {
    const revenue = (money?: Record<string, string>, e = event()) => payloadOf(mapWith(e, AmplitudeConfig.parse(money ? { money } : {}))).revenue;
    assert.equal(revenue(), 123.45);
    assert.equal(revenue({ purchase: "revenue", refund: "legacy" }), 100);
    assert.equal(revenue({ purchase: "order_total", refund: "legacy" }), 135);
    const refund = event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } });
    const p = payloadOf(mapWith(refund, AmplitudeConfig.parse({ money: { purchase: "legacy", refund: "refund" } })));
    assert.equal(p.revenue, -4);
    assert.equal(p.revenueType, "refund");
    assert.equal(revenue(undefined, refund), -5);
    assert.equal(mapWith(event({ properties: { order_id: "1", currency: "USD", value_minor: 1 } }), AmplitudeConfig.parse({ money: { purchase: "revenue", refund: "legacy" } })).kind, "skip");
  });

  it("enforces analytics consent and needs a 5+ character user or device id", () => {
    assert.equal(mapWith(event({ consent: { scope: "unknown" } })).kind, "skip");
    assert.equal(mapWith(event({ consent: { scope: "denied" } })).kind, "skip");
    assert.equal(mapWith(event({ identity: { user_id: "u1", instance_id: "d1" } })).kind, "skip");
    assert.deepEqual((mapWith(event({ identity: { user_id: null, instance_id: "device-1" } })) as { matchInputs: string[] }).matchInputs, ["device_id"]);
  });
});

describe("amplitude send and classify", () => {
  it("testMode is a dry run, and the API key never reaches the record", async () => {
    const rec = recordingFetch([]);
    const res = await amplitudeAdapter.send([asMapped(event())], { config, credentials: { api_key: KEY }, testMode: true, fetch: rec.fetch, now: NOW });
    assert.equal(rec.requests.length, 0);
    assert.equal(res.dryRun, true);
    assert.ok(!JSON.stringify(res.http).includes(KEY));
  });

  const cases: { status: number; headers?: Record<string, string>; want: string; retryAfterMs?: number }[] = [
    { status: 401, want: "reauth" },
    { status: 403, want: "reauth" },
    { status: 429, headers: { "retry-after": "15" }, want: "retry", retryAfterMs: 15000 },
    { status: 500, want: "retry" },
    { status: 400, want: "drop" },
  ];
  for (const c of cases) {
    it(`HTTP ${c.status} -> ${c.want}, with no secret or id in the record`, async () => {
      const rec = recordingFetch([{ status: c.status, headers: c.headers, body: { code: c.status, error: `key ${KEY} user user_2001 device device-2001` } }]);
      const res = await amplitudeAdapter.send([asMapped(event())], { config, credentials: { api_key: KEY }, testMode: false, fetch: rec.fetch, now: NOW });
      const out = res.outcomes[0]!;
      assert.ok(!out.ok);
      if (out.ok) return;
      assert.equal(amplitudeAdapter.classify(out.error), c.want);
      if (c.retryAfterMs !== undefined) assert.equal(out.error.retryAfterMs, c.retryAfterMs);
      const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
      for (const secret of [KEY, "user_2001", "device-2001"]) assert.ok(!dumped.includes(secret), `${secret} leaked`);
    });
  }
});

describe("amplitude config validation", () => {
  it("accepts only the documented regions", () => {
    assert.equal(AmplitudeConfig.safeParse({ region: "in" }).success, false);
    assert.equal(AmplitudeConfig.safeParse({ region: "https://evil.example" }).success, false);
    assert.equal(AmplitudeConfig.safeParse({ region: "eu" }).success, true);
  });
});
