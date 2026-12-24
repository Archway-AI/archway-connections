import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MappedItem, MapResult } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { mixpanelAdapter, MixpanelConfig, mixpanelInsertId } from "./index.ts";
import type { MixpanelImportEvent } from "./index.ts";

const FIXTURES = new URL("../../fixtures/mixpanel/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = MixpanelConfig.parse({ projectId: "3141592" });
const CREDS = { service_account_username: "archway-sa.secret-user", service_account_secret: "mp_secret_value_9999", project_token: "mp_token_value_9999" };
const BASIC = Buffer.from(`${CREDS.service_account_username}:${CREDS.service_account_secret}`).toString("base64");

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

const mapWith = (e: ArchwayEvent, cfg = config): MapResult => mixpanelAdapter.map(e, { config: cfg, testMode: false, now: NOW });
const payloadOf = (m: MapResult): MixpanelImportEvent => {
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  return ((m as { item: { payload: MixpanelImportEvent } }).item).payload;
};
const asMapped = (e: ArchwayEvent, cfg = config): MappedItem => {
  const m = mapWith(e, cfg);
  if (m.kind !== "item") throw new Error(m.reason);
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
};

describe("mixpanel contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(mixpanelAdapter, c));
});

describe("mixpanel actions", () => {
  it("keeps a UUID event_id as $insert_id and derives a stable 36-character id otherwise", () => {
    const uuid = "0c5a2b9e-1f3d-4e6a-8b7c-9d0e1f2a3b4c";
    assert.equal(mixpanelInsertId(uuid), uuid);
    const derived = mixpanelInsertId("purchase_2001");
    assert.match(derived, /^[a-f0-9-]{36}$/);
    assert.equal(mixpanelInsertId("purchase_2001"), derived);
    assert.equal(payloadOf(mapWith(event())).properties.$insert_id, derived);
  });

  it("renames and skips through eventMap", () => {
    const cfg = MixpanelConfig.parse({ projectId: "3141592", eventMap: { purchase: "Order Completed", page_view: null } });
    assert.equal(payloadOf(mapWith(event(), cfg)).event, "Order Completed");
    assert.equal(mapWith(event({ type: "page", event_name: "page_view", properties: {} }), cfg).kind, "skip");
  });

  it("applies MoneyMappingSchema to revenue: legacy, revenue, order_total and refund", () => {
    const revenue = (money?: Record<string, string>, e = event()) => payloadOf(mapWith(e, MixpanelConfig.parse({ projectId: "3141592", ...(money ? { money } : {}) }))).properties.revenue;
    assert.equal(revenue(), 123.45);
    assert.equal(revenue({ purchase: "revenue", refund: "legacy" }), 100);
    assert.equal(revenue({ purchase: "order_total", refund: "legacy" }), 135);
    const refund = event({ event_name: "refund", properties: { order_id: "2001", currency: "USD", value_minor: 500, refund_minor: 400 } });
    assert.equal(revenue({ purchase: "legacy", refund: "refund" }, refund), 4);
    assert.equal(mapWith(event({ properties: { order_id: "1", currency: "USD", value_minor: 1 } }), MixpanelConfig.parse({ projectId: "3141592", money: { purchase: "revenue", refund: "legacy" } })).kind, "skip");
  });

  it("enforces analytics consent and needs a distinct id", () => {
    assert.equal(mapWith(event({ consent: { scope: "unknown" } })).kind, "skip");
    assert.equal(mapWith(event({ identity: { user_id: null, instance_id: null } })).kind, "skip");
  });
});

describe("mixpanel send and classify", () => {
  it("testMode is a dry run for both endpoints", async () => {
    const rec = recordingFetch([]);
    const items = [asMapped(event()), asMapped(event({ event_id: "identify_1", type: "identify", event_name: "identify", properties: {}, traits: { email: "a@example.com" } }))];
    const res = await mixpanelAdapter.send(items, { config, credentials: CREDS, testMode: true, fetch: rec.fetch, now: NOW });
    assert.equal(rec.requests.length, 0);
    assert.equal(res.dryRun, true);
    assert.equal(res.http.length, 2);
  });

  const cases: { status: number; headers?: Record<string, string>; want: string; retryAfterMs?: number }[] = [
    { status: 401, want: "reauth" },
    { status: 403, want: "reauth" },
    { status: 429, headers: { "retry-after": "2" }, want: "retry", retryAfterMs: 2000 },
    { status: 500, want: "retry" },
    { status: 400, want: "drop" },
  ];
  for (const c of cases) {
    it(`import HTTP ${c.status} -> ${c.want}, with no secret or id in the record`, async () => {
      const echoed = `bad auth ${BASIC} ${CREDS.service_account_secret} ${CREDS.service_account_username} user_2001`;
      const rec = recordingFetch([{ status: c.status, headers: c.headers, body: { code: c.status, error: echoed } }]);
      const res = await mixpanelAdapter.send([asMapped(event())], { config, credentials: CREDS, testMode: false, fetch: rec.fetch, now: NOW });
      const out = res.outcomes[0]!;
      assert.ok(!out.ok);
      if (out.ok) return;
      assert.equal(mixpanelAdapter.classify(out.error), c.want);
      if (c.retryAfterMs !== undefined) assert.equal(out.error.retryAfterMs, c.retryAfterMs);
      const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
      for (const secret of [BASIC, CREDS.service_account_secret, CREDS.service_account_username, "user_2001"]) assert.ok(!dumped.includes(secret), `${secret} leaked`);
    });
  }

  it("engage status 0 drops and never logs the project token", async () => {
    const rec = recordingFetch([{ status: 200, body: { status: 0, error: `token ${CREDS.project_token} invalid` } }]);
    const identify = asMapped(event({ event_id: "identify_1", type: "identify", event_name: "identify", properties: {}, traits: { email: "a@example.com" } }));
    const res = await mixpanelAdapter.send([identify], { config, credentials: CREDS, testMode: false, fetch: rec.fetch, now: NOW });
    const out = res.outcomes[0]!;
    assert.ok(!out.ok && mixpanelAdapter.classify(out.error) === "drop");
    assert.ok(!(JSON.stringify(res.http) + JSON.stringify(res.outcomes)).includes(CREDS.project_token));
  });
});

describe("mixpanel config validation", () => {
  it("accepts numeric project ids and the documented regions only", () => {
    for (const bad of [{ projectId: "abc" }, { projectId: "1&strict=0" }, { projectId: "1", region: "in" }, { projectId: "1", region: "https://evil.example" }]) {
      assert.equal(MixpanelConfig.safeParse(bad).success, false, JSON.stringify(bad));
    }
  });
});
