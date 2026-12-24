import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MappedItem, MapResult } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { brazeAdapter, BrazeConfig, brazeEndpointProblem } from "./index.ts";

const FIXTURES = new URL("../../fixtures/braze/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = BrazeConfig.parse({ restEndpoint: "https://rest.iad-01.braze.com" });
const KEY = "braze_secret_key_value_9999";

function event(over: Record<string, unknown> = {}): ArchwayEvent {
  const r = parseEvent(
    {
      event_id: "purchase_2001",
      event_name: "purchase",
      occurred_at: "2026-12-06T11:59:00Z",
      identity: { user_id: "user_2001" },
      traits: { email: "jane.doe@example.com" },
      properties: { order_id: "2001", currency: "USD", value_minor: 12345, revenue_minor: 10000, order_total_minor: 13500 },
      ...over,
    },
    { consent: { scope: "marketing" }, now: NOW },
  );
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

const mapWith = (e: ArchwayEvent, cfg = config): MapResult => brazeAdapter.map(e, { config: cfg, testMode: false, now: NOW });
const payloadOf = (m: MapResult): Record<string, unknown> => {
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  return ((m as { item: { payload: Record<string, unknown> } }).item).payload;
};
const asMapped = (e: ArchwayEvent, cfg = config): MappedItem => {
  const m = mapWith(e, cfg);
  if (m.kind !== "item") throw new Error(m.reason);
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
};

describe("braze contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(brazeAdapter, c));
});

describe("braze actions", () => {
  it("routes identify to attributes, purchases to purchases and other track events to events", () => {
    assert.equal(mapWith(event({ type: "identify", event_name: "identify", properties: {} })).kind, "item");
    assert.equal((mapWith(event()) as { vendorEventName: string }).vendorEventName, "purchase");
    assert.equal((mapWith(event({ event_name: "sign_up", properties: {} })) as { vendorEventName: string }).vendorEventName, "sign_up");
    const renamed = BrazeConfig.parse({ restEndpoint: "https://rest.iad-01.braze.com", eventMap: { sign_up: "Signed Up", lead: null } });
    assert.equal(payloadOf(mapWith(event({ event_name: "sign_up", properties: {} }), renamed)).name, "Signed Up");
    assert.equal(mapWith(event({ event_name: "lead", properties: {} }), renamed).kind, "skip");
  });

  it("a purchase that the money mapping skips never falls through to a custom event", () => {
    const cfg = BrazeConfig.parse({ restEndpoint: "https://rest.iad-01.braze.com", money: { purchase: "revenue", refund: "legacy" } });
    const m = mapWith(event({ properties: { order_id: "1", currency: "USD", value_minor: 100 } }), cfg);
    assert.equal(m.kind, "skip");
    assert.match((m as { reason: string }).reason, /revenue_minor/);
  });

  it("applies MoneyMappingSchema to purchase price: legacy, revenue, order_total; refund to the refund event", () => {
    const price = (money?: Record<string, string>) =>
      payloadOf(mapWith(event(), BrazeConfig.parse({ restEndpoint: "https://rest.iad-01.braze.com", ...(money ? { money } : {}) }))).price;
    assert.equal(price(), 123.45);
    assert.equal(price({ purchase: "revenue", refund: "legacy" }), 100);
    assert.equal(price({ purchase: "order_total", refund: "legacy" }), 135);
    const refundCfg = BrazeConfig.parse({ restEndpoint: "https://rest.iad-01.braze.com", money: { purchase: "legacy", refund: "refund" } });
    const refund = payloadOf(mapWith(event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } }), refundCfg));
    assert.equal((refund.properties as Record<string, unknown>).value_minor, 400);
  });

  it("enforces marketing consent and needs a user id or email", () => {
    assert.equal(mapWith(event({ consent: { scope: "analytics" } })).kind, "skip");
    assert.equal(mapWith(event({ identity: { user_id: null }, traits: {} })).kind, "skip");
  });

  it("declares person ordering and marks events and purchases as not idempotent", () => {
    assert.equal(brazeAdapter.ordering, "person");
    assert.equal(brazeAdapter.idempotent!(asMapped(event())), false);
    assert.equal(brazeAdapter.idempotent!(asMapped(event({ event_name: "sign_up", properties: {} }))), false);
    assert.equal(brazeAdapter.idempotent!(asMapped(event({ type: "identify", event_name: "identify", properties: {} }))), true);
  });
});

describe("braze send and classify", () => {
  it("testMode is a dry run with zero requests", async () => {
    const rec = recordingFetch([]);
    const res = await brazeAdapter.send([asMapped(event())], { config, credentials: { api_key: KEY }, testMode: true, fetch: rec.fetch, now: NOW });
    assert.equal(rec.requests.length, 0);
    assert.equal(res.dryRun, true);
    assert.ok(!JSON.stringify(res.http).includes(KEY));
  });

  const cases: { status: number; headers?: Record<string, string>; want: string; retryAfterMs?: number }[] = [
    { status: 401, want: "reauth" },
    { status: 403, want: "reauth" },
    { status: 429, headers: { "retry-after": "30" }, want: "retry", retryAfterMs: 30000 },
    { status: 500, want: "retry" },
    { status: 400, want: "drop" },
  ];
  for (const c of cases) {
    it(`HTTP ${c.status} -> ${c.want}, with no secret or PII in the record`, async () => {
      const rec = recordingFetch([{ status: c.status, headers: c.headers, body: { message: `bad key ${KEY} for user_2001 jane.doe@example.com` } }]);
      const res = await brazeAdapter.send([asMapped(event())], { config, credentials: { api_key: KEY }, testMode: false, fetch: rec.fetch, now: NOW });
      const out = res.outcomes[0]!;
      assert.ok(!out.ok);
      if (out.ok) return;
      assert.equal(brazeAdapter.classify(out.error), c.want);
      if (c.retryAfterMs !== undefined) assert.equal(out.error.retryAfterMs, c.retryAfterMs);
      const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
      for (const secret of [KEY, "user_2001", "jane.doe@example.com"]) assert.ok(!dumped.includes(secret), `${secret} leaked`);
    });
  }
});

describe("braze SSRF guard", () => {
  it("accepts only bare https Braze instance origins", () => {
    for (const ok of ["https://rest.iad-01.braze.com", "https://rest.fra-02.braze.eu", "https://rest.au-01.braze.com"]) {
      assert.equal(BrazeConfig.safeParse({ restEndpoint: ok }).success, true, ok);
      assert.equal(brazeEndpointProblem({ restEndpoint: ok }), undefined, ok);
    }
    for (const bad of [
      "http://rest.iad-01.braze.com",
      "https://rest.iad-01.braze.com/",
      "https://rest.iad-01.braze.com.evil.example",
      "https://evil.example/rest.iad-01.braze.com",
      "https://user:pass@rest.iad-01.braze.com",
      "https://rest.iad-01.braze.com:8443",
      "https://169.254.169.254",
      "https://rest.iad-01.braze.co",
    ]) {
      assert.equal(BrazeConfig.safeParse({ restEndpoint: bad }).success, false, bad);
      assert.ok(brazeEndpointProblem({ restEndpoint: bad }), bad);
    }
  });

  it("send() re-checks a stored config and refuses a tampered endpoint without any request", async () => {
    const rec = recordingFetch([]);
    const tampered = { ...config, restEndpoint: "https://metadata.google.internal" };
    const res = await brazeAdapter.send([asMapped(event())], { config: tampered, credentials: { api_key: KEY }, testMode: false, fetch: rec.fetch, now: NOW });
    assert.equal(rec.requests.length, 0);
    const out = res.outcomes[0]!;
    assert.ok(!out.ok && brazeAdapter.classify(out.error) === "drop");
  });
});
