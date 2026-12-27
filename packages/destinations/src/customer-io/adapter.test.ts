import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MappedItem, MapResult } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { customerIoAdapter, CustomerIoConfig, eventUlid } from "./index.ts";

const FIXTURES = new URL("../../fixtures/customer_io/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = CustomerIoConfig.parse({});
const CREDS = { site_id: "site_secret_9999", api_key: "cio_secret_key_value_9999" };
const BASIC = Buffer.from(`${CREDS.site_id}:${CREDS.api_key}`).toString("base64");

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

const mapWith = (e: ArchwayEvent, cfg = config): MapResult => customerIoAdapter.map(e, { config: cfg, testMode: false, now: NOW });
const payloadOf = (m: MapResult): Record<string, unknown> => {
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  return ((m as { item: { payload: Record<string, unknown> } }).item).payload;
};
const asMapped = (e: ArchwayEvent, cfg = config): MappedItem => {
  const m = mapWith(e, cfg);
  if (m.kind !== "item") throw new Error(m.reason);
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
};

describe("customer_io contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(customerIoAdapter, c));
});

describe("customer_io actions", () => {
  it("derives a stable, valid ULID per event", () => {
    const a = eventUlid("purchase_2001", "2026-12-06T11:59:00Z");
    assert.match(a, /^[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(eventUlid("purchase_2001", "2026-12-06T11:59:00Z"), a);
    assert.notEqual(eventUlid("purchase_2002", "2026-12-06T11:59:00Z"), a);
    assert.equal(payloadOf(mapWith(event())).id, a);
  });

  it("maps identify, track and group; group needs a group_id", () => {
    assert.equal(payloadOf(mapWith(event({ type: "identify", event_name: "identify", properties: {} }))).action, "identify");
    assert.equal(payloadOf(mapWith(event())).action, "event");
    const group = payloadOf(mapWith(event({ type: "group", event_name: "group", properties: { group_id: "acme" } }), CustomerIoConfig.parse({ objectTypeId: "2" })));
    assert.deepEqual(group.identifiers, { object_type_id: "2", object_id: "acme" });
    assert.equal(mapWith(event({ type: "group", event_name: "group", properties: {} })).kind, "skip");
    const cfg = CustomerIoConfig.parse({ eventMap: { purchase: "Order Placed", sign_up: null } });
    assert.equal(payloadOf(mapWith(event(), cfg)).name, "Order Placed");
    assert.equal(mapWith(event({ event_name: "sign_up", properties: {} }), cfg).kind, "skip");
  });

  it("applies MoneyMappingSchema to value_minor: legacy, revenue, order_total and refund", () => {
    const value = (money?: Record<string, string>, e = event()) =>
      (payloadOf(mapWith(e, CustomerIoConfig.parse(money ? { money } : {}))).attributes as Record<string, unknown>).value_minor;
    assert.equal(value(), 12345);
    assert.equal(value({ purchase: "revenue", refund: "legacy" }), 10000);
    assert.equal(value({ purchase: "order_total", refund: "legacy" }), 13500);
    const refund = event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } });
    assert.equal(value({ purchase: "legacy", refund: "refund" }, refund), 400);
    assert.equal(mapWith(event({ properties: { order_id: "1", currency: "USD", value_minor: 1 } }), CustomerIoConfig.parse({ money: { purchase: "revenue", refund: "legacy" } })).kind, "skip");
  });

  it("enforces marketing consent, needs a person, and orders by person", () => {
    assert.equal(mapWith(event({ consent: { scope: "analytics" } })).kind, "skip");
    assert.equal(mapWith(event({ identity: { user_id: null }, traits: {} })).kind, "skip");
    assert.equal(customerIoAdapter.ordering, "person");
  });
});

describe("customer_io send and classify", () => {
  it("testMode is a dry run with zero requests", async () => {
    const rec = recordingFetch([]);
    const res = await customerIoAdapter.send([asMapped(event())], { config, credentials: CREDS, testMode: true, fetch: rec.fetch, now: NOW });
    assert.equal(rec.requests.length, 0);
    assert.equal(res.dryRun, true);
  });

  const cases: { status: number; headers?: Record<string, string>; want: string; retryAfterMs?: number }[] = [
    { status: 401, want: "reauth" },
    { status: 403, want: "reauth" },
    { status: 429, headers: { "retry-after": "4" }, want: "retry", retryAfterMs: 4000 },
    { status: 500, want: "retry" },
    { status: 400, want: "drop" },
  ];
  for (const c of cases) {
    it(`HTTP ${c.status} -> ${c.want}, with no secret or PII in the record`, async () => {
      const rec = recordingFetch([{ status: c.status, headers: c.headers, body: { meta: { error: `auth ${BASIC} ${CREDS.api_key} for user_2001 jane.doe@example.com` } } }]);
      const res = await customerIoAdapter.send([asMapped(event())], { config, credentials: CREDS, testMode: false, fetch: rec.fetch, now: NOW });
      const out = res.outcomes[0]!;
      assert.ok(!out.ok);
      if (out.ok) return;
      assert.equal(customerIoAdapter.classify(out.error), c.want);
      if (c.retryAfterMs !== undefined) assert.equal(out.error.retryAfterMs, c.retryAfterMs);
      const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
      for (const secret of [BASIC, CREDS.api_key, CREDS.site_id, "user_2001", "jane.doe@example.com"]) assert.ok(!dumped.includes(secret), `${secret} leaked`);
    });
  }
});

describe("customer_io config validation", () => {
  it("accepts the documented regions and numeric object type ids only", () => {
    for (const bad of [{ region: "au" }, { region: "https://evil.example" }, { objectTypeId: "../1" }, { objectTypeId: "company" }]) {
      assert.equal(CustomerIoConfig.safeParse(bad).success, false, JSON.stringify(bad));
    }
  });
});
