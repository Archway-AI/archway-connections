import { erasePerson } from "../src/lifecycle.ts";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { parseEvent } from "@archwayai/connections-spec";
import { createApp } from "../src/app.ts";
import * as schema from "../src/db/schema.ts";
import { defaultsFor, storeAndRoute } from "../src/ingest.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const path = (workspace: string) => `/admin/v1/workspaces/${workspace}/tracking-plans`;
const rules = {
  allow_unlisted_events: false,
  events: {
    custom_offer_view: {
      strip_unknown_properties: true,
      properties: {
        variant: { type: "string", required: true, enum: ["control", "treatment"] },
        quantity: { type: "integer" }, metadata: {},
      },
    },
  },
};
const demo = (over: Record<string, unknown> = {}) => evt({ event_name: "custom_offer_view", properties: { variant: "control" }, ...over });

describe("workspace tracking plans", () => {
  let t: TestApp;
  let cdp: TestApp;
  let now = new Date("2026-12-06T12:00:00Z");
  const adapters = { analytics: fakeAdapter("analytics", "analytics") };
  const workspace = (app: TestApp, slug: string) =>
    seedWorkspace(app, { slug, scope: "marketing", destinations: [{ type: "analytics", name: "test" }] });
  const put = (app: TestApp, slug: string, mode: "observe" | "quarantine" | "drop", extra = {}) =>
    app.call("PUT", path(slug), { admin: true, body: { name: "offers", enforcement_mode: mode, rules, ...extra } });
  const send = async (app: TestApp, key: string, events: unknown[]) => {
    const response = await app.call("POST", "/v1/b", { key, body: { batch: events } });
    assert.equal(response.status, 202, response.text);
    return response.json.results;
  };

  before(async () => {
    t = await createTestApp({ adapters, now: () => now });
    cdp = await createTestApp({ adapters, now: () => now, cdpEnabled: true });
  });
  after(async () => { await Promise.all([t?.drop(), cdp?.drop()]); });

  it("authenticates management, scopes reads by workspace, and rejects ambiguous UUID slugs", async () => {
    const a = await workspace(t, "contracts-management");
    const b = await workspace(t, "contracts-neighbor");
    assert.equal((await t.call("GET", path(a.slug), { key: a.writeKey })).status, 401);
    assert.equal((await t.call("PUT", path(a.slug), { body: {} })).status, 401);
    assert.equal((await t.call("GET", path("missing-workspace") + "/violations", { admin: true })).status, 404);

    const created = await put(t, a.slug, "observe");
    assert.equal(created.status, 200, created.text);
    assert.equal(created.json.version, 1);
    assert.equal(created.json.status, "active");
    assert.deepEqual((await t.call("GET", path(a.workspaceId), { admin: true })).json.tracking_plans, [created.json]);
    assert.deepEqual((await t.call("GET", path(b.slug), { admin: true })).json.tracking_plans, []);
    const collision = await t.call("POST", "/admin/v1/workspaces", {
      admin: true, body: { slug: a.workspaceId, name: "UUID-shaped slug" },
    });
    assert.equal(collision.status, 201, collision.text);
    assert.equal((await t.call("GET", path(a.workspaceId), { admin: true })).status, 404);
  });

  it("serializes concurrent activations and keeps repeated PUT requests idempotent", async () => {
    const w = await workspace(t, "contracts-activation");
    const created = await Promise.all(["offer_a", "offer_b", "offer_c"].map((name) => put(t, w.slug, "observe", { name })));
    assert.ok(created.every((response) => response.status === 200));
    const read = await t.call("GET", path(w.slug), { admin: true });
    const plans = read.json.tracking_plans as { name: string; version: number; status: string }[];
    assert.equal(plans.filter((plan) => plan.status === "disabled").length, 2);
    const active = plans.find((plan) => plan.status === "active");
    assert.ok(active);
    const repeated = await put(t, w.slug, "observe", { name: active.name });
    assert.equal(repeated.json.version, active.version);
  });

  it("validates bounded rules without echoing operator-controlled keys or values", async () => {
    const w = await workspace(t, "contracts-validation");
    const pii = "property-value@example.test";
    for (const invalidRules of [
      { ...rules, [pii]: true },
      { events: { [pii]: {} } },
      { events: { custom_offer_view: { properties: { [pii]: { type: "string" } } } } },
      { events: { custom_offer_view: { max_per_minute: 0 } } },
      JSON.parse('{"events":{"__proto__":{}}}'),
      JSON.parse('{"events":{"custom_offer_view":{"properties":{"__proto__":{}}}}}'),
      { events: { custom_offer_view: { properties: { variant: { type: "boolean", enum: [pii] } } } } },
      { events: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`custom_${i}`, {}])) },
    ]) {
      const result = await put(t, w.slug, "observe", { rules: invalidRules });
      assert.equal(result.status, 400, result.text);
      assert.equal(result.text.includes(pii), false);
    }
    assert.equal((await t.call("GET", path(w.slug) + "/violations?limit=101", { admin: true })).status, 400);
    assert.equal((await t.call("PUT", path(w.slug), {
      admin: true, body: { name: "offers", enforcement_mode: "observe", rules_json: rules },
    })).status, 200);
    const off = await t.db.execute(sql`SELECT to_regclass('cdp_events') AS table_name`);
    assert.deepEqual(off.rows, [{ table_name: null }]);
  });

  it("queries only one plan for a full batch and runs ingress guard before plan enforcement", async () => {
    const w = await workspace(t, "contracts-hot-path");
    const queries: string[] = [];
    const db = drizzle(t.db.$client, { schema, logger: { logQuery(query) { queries.push(query); } } });
    const app = createApp({
      ...t.deps, db,
      ingressGuard: { dropBotUserAgents: false, dropEventNames: new Set(["noisy_content_impression"]), sampleRates: {} },
    });
    const post = async (events: unknown[]) => app.request("/v1/batch", {
      method: "POST",
      headers: { authorization: `Bearer ${w.writeKey}`, "content-type": "application/json" },
      body: JSON.stringify({ events }),
    });
    const clean = await post(Array.from({ length: 100 }, () => demo()));
    assert.equal(clean.status, 202);
    assert.equal((await clean.json() as { accepted: number }).accepted, 100);
    assert.equal(queries.filter((query) => query.includes('"tracking_plans"')).length, 1);
    assert.ok(queries.every((query) => !query.includes('"tracking_plan_windows"') && !query.includes('"tracking_plan_violations"')));

    assert.equal((await put(t, w.slug, "drop")).status, 200);
    queries.length = 0;
    const noisy = await post([demo({ event_name: "noisy_content_impression" })]);
    assert.equal(noisy.status, 202);
    assert.equal((await noisy.json() as { results: { status: string }[] }).results[0]?.status, "dropped_guardrail");
    assert.ok(queries.every((query) => !query.includes('"tracking_plans"')));
  });

  it("observes drift without altering the event and keeps producer data out of redacted telemetry", async () => {
    const w = await workspace(t, "contracts-observe");
    const neighbor = await workspace(t, "contracts-observe-neighbor");
    assert.equal((await put(t, w.slug, "observe")).status, 200);
    const rawId = "private_customer_5551234567";
    const rawName = "custom_patient_5551234567";
    const propertyKey = "someone@example.test";
    const propertyValue = "value@example.test";
    const outcomes = await send(t, w.writeKey, [
      demo({ event_id: rawId, properties: { variant: "wrong", quantity: 1.25, [propertyKey]: propertyValue } }),
      demo({ event_name: rawName }),
    ]);
    assert.deepEqual(outcomes.map((outcome: { status: string }) => outcome.status), ["accepted", "accepted"]);
    const payload = await t.db.execute<{ properties: unknown }>(sql`SELECT payload -> 'properties' AS properties FROM events WHERE event_id = ${rawId}`);
    assert.deepEqual(payload.rows[0]?.properties, { variant: "wrong", quantity: 1.25, [propertyKey]: propertyValue });
    const read = await t.call("GET", path(w.slug) + "/violations", { admin: true });
    const persisted = await t.db.execute(sql`SELECT * FROM tracking_plan_violations WHERE workspace_id = ${w.workspaceId}`);
    for (const marker of [rawId, rawName, propertyKey, propertyValue, "wrong", "quantity"]) {
      assert.equal(read.text.includes(marker), false);
      assert.equal(JSON.stringify(persisted.rows).includes(marker), false);
    }
    assert.deepEqual(new Set(read.json.violations.map((row: { rule_code: string }) => row.rule_code)),
      new Set(["invalid_property_type", "invalid_property_enum", "unlisted_property", "unlisted_event"]));
    assert.ok(read.json.violations.every((row: { action_taken: string }) => row.action_taken === "observed"));
    assert.equal((await t.call("GET", path(w.slug) + "/violations?limit=1", { admin: true })).json.violations.length, 1);
    assert.deepEqual((await t.call("GET", path(neighbor.slug) + "/violations", { admin: true })).json, { violations: [] });
  });

  it("changes modes, strips unlisted properties and blocks invalid events before storage, routing or CDP", async () => {
    const w = await workspace(cdp, "contracts-enforce");
    const created = await put(cdp, w.slug, "quarantine");
    assert.equal(created.status, 200);
    const good = demo({ properties: { variant: "treatment", quantity: 2, metadata: { region: "test" }, unlisted: "secret" } });
    const bad = demo({ properties: { quantity: "invalid" } });
    const outcomes = await send(cdp, w.writeKey, [good, bad]);
    assert.deepEqual(outcomes.map((outcome: { status: string }) => outcome.status), ["accepted", "quarantined_contract"]);
    const updated = await put(cdp, w.slug, "drop");
    assert.equal(updated.json.id, created.json.id);
    assert.equal(updated.json.version, 2);
    const dropped = demo({ properties: { variant: false } });
    assert.equal((await send(cdp, w.writeKey, [dropped]))[0].status, "dropped_contract");
    const expected = [{ event_id: good.event_id }];
    const stored = await cdp.db.execute<{ event_id: string; properties: unknown }>(sql`
      SELECT event_id, payload -> 'properties' AS properties FROM events WHERE workspace_id = ${w.workspaceId}`);
    assert.deepEqual(stored.rows, [{ ...expected[0], properties: { variant: "treatment", quantity: 2, metadata: { region: "test" } } }]);
    const projected = await cdp.db.execute(sql`SELECT event_id FROM cdp_events WHERE workspace_id = ${w.workspaceId}`);
    assert.deepEqual(projected.rows, expected);
    const routed = await cdp.db.execute(sql`SELECT event_id FROM deliveries WHERE workspace_id = ${w.workspaceId}`);
    assert.deepEqual(routed.rows, expected);
    const disabled = await put(cdp, w.slug, "drop", { status: "disabled" });
    assert.equal(disabled.json.version, 3);
    assert.equal((await send(cdp, w.writeKey, [dropped]))[0].status, "accepted");
  });

  it("enforces caps atomically across concurrent batches and resets by source, event and received minute", async () => {
    const w = await workspace(t, "contracts-caps");
    const response = await put(t, w.slug, "drop", { rules: { events: {
      custom_offer_view: { max_per_minute: 3 },
      custom_another_view: { max_per_minute: 1 },
    } } });
    assert.equal(response.status, 200);
    const responses = await Promise.all(Array.from({ length: 8 }, () => send(t, w.writeKey, [demo(), demo()])));
    const statuses = responses.flat().map((result: { status: string }) => result.status);
    assert.equal(statuses.filter((status) => status === "accepted").length, 3);
    assert.equal(statuses.filter((status) => status === "dropped_contract").length, 13);
    const source = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, { admin: true, body: { kind: "http", name: "other" } });
    assert.equal((await send(t, source.json.write_key, [demo()]))[0].status, "accepted");
    assert.equal((await send(t, w.writeKey, [demo({ event_name: "custom_another_view" })]))[0].status, "accepted");
    now = new Date(now.getTime() + 60_000);
    assert.equal((await send(t, w.writeKey, [demo()]))[0].status, "accepted");
  });

  it("does not bypass the plan if normal batch storage fails and ingestion retries individual events", async () => {
    const w = await workspace(t, "contracts-fallback");
    assert.equal((await put(t, w.slug, "drop")).status, 200);
    await t.db.execute(sql`ALTER TABLE events ADD CONSTRAINT test_force_fallback CHECK (event_id <> 'force_fallback')`);
    const good = demo();
    const bad = demo({ properties: {} });
    const results = await send(t, w.writeKey, [demo({ event_id: "force_fallback" }), good, bad]);
    assert.deepEqual(results.map((result: { status: string }) => result.status), ["rejected", "accepted", "dropped_contract"]);
    const rows = await t.db.execute(sql`SELECT event_id FROM events WHERE workspace_id = ${w.workspaceId}`);
    assert.deepEqual(rows.rows, [{ event_id: good.event_id }]);
    assert.equal((await t.call("GET", path(w.slug) + "/violations", { admin: true })).json.violations.length, 1);
  });

  it("preserves consent withdrawals even when the active contract rejects the event", async () => {
    const w = await workspace(cdp, "contracts-withdrawal");
    const firstId = randomUUID();
    assert.equal((await send(cdp, w.writeKey, [demo({ event_id: firstId })]))[0].status, "accepted");
    assert.equal((await put(cdp, w.slug, "drop")).status, 200);
    const withdrawal = evt({ event_name: "custom_other", occurred_at: "2026-12-06T10:05:00Z", consent: { scope: "denied" } });
    assert.equal((await send(cdp, w.writeKey, [withdrawal]))[0].status, "dropped_contract");
    const prior = await cdp.db.execute(sql`SELECT status FROM deliveries WHERE workspace_id = ${w.workspaceId} AND event_id = ${firstId}`);
    assert.deepEqual(prior.rows, [{ status: "blocked_consent" }]);
    const canonical = await cdp.call("POST", "/v1/consent", {
      key: w.writeKey, body: { identity: { instance_id: "cid_1" }, consent: { scope: "denied" } },
    });
    assert.equal(canonical.status, 202, canonical.text);
    assert.equal(canonical.json.results[0].status, "dropped_contract");

    const analytics = await cdp.call("POST", "/v1/consent", {
      key: w.writeKey,
      body: { identity: { instance_id: "cid_1" }, consent: { scope: "analytics" }, properties: { forbidden: "secret" } },
    });
    assert.equal(analytics.status, 202, analytics.text);
    assert.equal(analytics.json.results[0].status, "dropped_contract");
    const evidence = await cdp.db.execute<{ channel: string; status: string }>(sql`
      SELECT channel, status FROM cdp_consent_ledger WHERE workspace_id = ${w.workspaceId} AND source = 'v1_consent'`);
    assert.equal(evidence.rows.filter((row) => row.channel === "analytics" && row.status === "unsubscribed").length, 1);
    // Cookie consent governs in-app and ads. It writes no row on messaging channels such as email.
    assert.equal(evidence.rows.filter((row) => row.channel === "in_app" && row.status === "unsubscribed").length, 2);
    assert.equal(evidence.rows.some((row) => row.channel === "email"), false);
    assert.ok(evidence.rows.every((row) => row.status === "unsubscribed"));
    const projected = await cdp.db.execute(sql`SELECT event_name FROM cdp_events WHERE workspace_id = ${w.workspaceId}`);
    assert.deepEqual(projected.rows, [{ event_name: "custom_offer_view" }]);
  });

  it("strips optional group properties while preserving the canonical account identity", async () => {
    const w = await workspace(cdp, "contracts-group-identity");
    assert.equal((await put(cdp, w.slug, "drop", { rules: { events: { group: { strip_unknown_properties: true } } } })).status, 200);
    const response = await cdp.call("POST", "/v1/group", {
      key: w.writeKey, body: { groupId: "account_one", identity: { instance_id: "group_person" }, properties: {
        domain: "company.example.test", household_id: "household_one", organization_id: "company_other",
      } },
    });
    assert.equal(response.status, 202, response.text);
    assert.equal(response.json.results[0].status, "accepted");
    const stored = await cdp.db.execute(sql`SELECT payload -> 'properties' AS properties FROM events WHERE workspace_id = ${w.workspaceId}`);
    assert.deepEqual(stored.rows, [{ properties: { group_id: "account_one" } }]);
    const accounts = await cdp.db.execute(sql`SELECT external_id FROM cdp_accounts WHERE workspace_id = ${w.workspaceId}`);
    assert.deepEqual(accounts.rows, [{ external_id: "account_one" }]);
  });

  it("enforces tracking plans when callers use the single-event storage entry point", async () => {
    const w = await workspace(t, "contracts-storage-entry");
    assert.equal((await put(t, w.slug, "drop")).status, 200);
    const [source] = await t.db.select().from(schema.sources)
      .where(and(eq(schema.sources.workspaceId, w.workspaceId), eq(schema.sources.id, w.httpSourceId)));
    assert.ok(source);
    const parsed = parseEvent(demo({ properties: {} }), defaultsFor(source, {}, t.deps));
    assert.ok(parsed.ok);
    const outcome = await storeAndRoute(t.deps, source, parsed.event);
    assert.equal(outcome.status, "dropped_contract");
  });

  it("enforces the same workspace plan for verified engine webhooks", async () => {
    const w = await workspace(t, "contracts-engine");
    assert.equal((await put(t, w.slug, "quarantine")).status, 200);
    const body = JSON.stringify({ id: 123456, created_at: now.toISOString(), currency: "USD", total_price: "12.00", financial_status: "paid" });
    const sent = await t.call("POST", "/v1/sources/engine", { raw: body, headers: {
      "x-shopify-shop-domain": `${w.slug}.example.com`,
      "x-shopify-hmac-sha256": createHmac("sha256", w.engineSecret).update(body).digest("base64"),
      "x-shopify-topic": "orders/paid",
    } });
    assert.equal(sent.status, 202, sent.text);
    assert.equal(sent.json.status, "quarantined_contract");
  });

  for (const mode of ["quarantine", "drop", "observe"] as const) {
    it(`keeps a signed order whose discount code breaks a plan in ${mode} mode`, async () => {
      const w = await workspace(t, `contracts-codes-${mode}`);
      const plan = await put(t, w.slug, mode, { rules: { events: { purchase: { properties: {
        coupon: { type: "string", enum: ["WELCOME10"] }, discount_codes: { type: "string" }, order_id: { type: "string" },
      } } } } });
      assert.equal(plan.status, 200, plan.text);
      const paid = async (id: number, code: string, currency = "USD") => {
        const body = JSON.stringify({ id, created_at: now.toISOString(), currency, total_price: "12.00", financial_status: "paid", discount_applications: [{ type: "discount_code", code }] });
        const sent = await t.call("POST", "/v1/sources/engine", { raw: body, headers: {
          "x-shopify-shop-domain": `${w.slug}.example.com`,
          "x-shopify-hmac-sha256": createHmac("sha256", w.engineSecret).update(body).digest("base64"),
          "x-shopify-topic": "orders/paid",
        } });
        assert.equal(sent.status, 202, sent.text);
        const [row] = await t.db.select().from(schema.events).where(and(eq(schema.events.workspaceId, w.workspaceId), eq(schema.events.eventId, `purchase_${id}`)));
        const { coupon, discount_codes, value_minor } = (row!.payload as { properties: Record<string, unknown> }).properties;
        return { coupon, discount_codes, value_minor };
      };
      const kept = mode === "observe" ? { coupon: "OTHER5", discount_codes: ["OTHER5"] } : { coupon: undefined, discount_codes: undefined };
      assert.deepEqual(await paid(71, "OTHER5"), { ...kept, value_minor: 1200 });
      assert.equal((await paid(72, "WELCOME10")).coupon, "WELCOME10");

      // The plan still decides about a purchase that the merchant's own server sends.
      const [own] = await send(t, w.writeKey, [evt({ event_name: "purchase", properties: { order_id: "o-1", currency: "USD", value_minor: 1200, coupon: "OTHER5" } })]);
      assert.equal(own.status, { quarantine: "quarantined_contract", drop: "dropped_contract", observe: "accepted" }[mode]);
    });
  }
});

it("applies a live device withdrawal when the denied identity also names an erased user", async ctx => {
  const t = await createTestApp({ cdpEnabled: true, adapters: { analytics: fakeAdapter("analytics", "analytics") } });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing", destinations: [{ type: "analytics", name: "test" }] });
  const user_id = randomUUID();
  await erasePerson(t.deps, w.workspaceId, { user_id });
  const live = evt({ identity: { instance_id: "live_device" } });
  const sent = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [live] } });
  assert.equal(sent.json.accepted, 1);
  const plan = await t.call("PUT", path(w.slug), { admin: true, body: { name: "offers", enforcement_mode: "drop", rules } });
  assert.equal(plan.status, 200);
  const withdrawal = await t.call("POST", "/v1/consent", {
    key: w.writeKey, body: { identity: { user_id, instance_id: "live_device" }, consent: { scope: "denied" }, occurred_at: "2026-12-06T10:05:00Z" },
  });
  assert.equal(withdrawal.status, 202, withdrawal.text);
  const delivery = await t.db.execute(sql`SELECT status FROM deliveries WHERE event_id=${live.event_id}`);
  assert.deepEqual(delivery.rows, [{ status: "blocked_consent" }]);
  assert.equal((await t.db.execute(sql`SELECT 1 FROM cdp_consent_ledger WHERE channel='ads' AND status='unsubscribed'`)).rowCount, 1);
  assert.equal((await t.db.execute(sql`SELECT 1 FROM consent_withdrawals WHERE person_key=${"uid:" + user_id}`)).rowCount, 0);
});
