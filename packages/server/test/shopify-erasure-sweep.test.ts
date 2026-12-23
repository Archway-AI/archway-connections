// The second pass of a Shopify customer redaction against a real ClickHouse. Skipped when ClickHouse is not reachable.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { chQuery, chRows, chTime } from "@archwayai/connections-destinations";
import { createTestClickHouse, SKIP_MESSAGE } from "@archwayai/connections-destinations/clickhouse/testing";
import { createApp } from "../src/app.ts";
import { clickHouseErasureSink, workerOptionsFromEnv } from "../src/config.ts";
import { runShopifyErasures } from "../src/sources/shopify-shell-erasure.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { ERASURE_SWEEP_DELAY_MS } from "../src/worker.ts";
import { createTestApp, type TestApp } from "./helpers.ts";

const SECRET = "shopify-shell-test-secret-0123456789abcdef";
const shop = { shopId: "2001", shopDomain: "sweep-store.myshopify.com" };
const ch = await createTestClickHouse();

it("refuses a worker lease as long as the sweep delay", () => {
  assert.equal(workerOptionsFromEnv({ WORKER_LEASE_MS: "60000" }).leaseMs, 60000);
  assert.throws(() => workerOptionsFromEnv({ WORKER_LEASE_MS: String(ERASURE_SWEEP_DELAY_MS) }), /WORKER_LEASE_MS/);
});

describe("Shopify customer redaction sweep", { skip: ch ? false : SKIP_MESSAGE }, () => {
  let t: TestApp;
  let app: ReturnType<typeof createApp>;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    app = createApp({ ...t.deps, shopifyShellSecret: SECRET });
  });
  after(async () => {
    await t.drop();
    await ch!.drop();
  });

  const post = async (action: string, body: object) => {
    const path = `/v1/host/shopify/shell/${action}`;
    const raw = JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString("hex");
    const res = await app.request(path, {
      method: "POST", body: raw,
      headers: {
        "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce,
        "x-archway-signature": signShopifyShellRequest(SECRET, { path, timestamp, nonce, body: raw }),
      },
    });
    assert.equal(res.status, 200, await res.clone().text());
    return res;
  };

  it("finishes after a failed first pass with everything it had linked, and leaves what happened later", async () => {
    const target = ch!.target;
    await post("provision", { ...shop, installationGeneration: 1 });
    const { workspace_id: workspaceId, slug } = (await t.pool.query(
      "select h.workspace_id, w.slug from shopify_shops h join workspaces w on w.id = h.workspace_id where h.shop_id = $1", [shop.shopId])).rows[0];
    const web = await t.call("POST", `/admin/v1/workspaces/${slug}/sources`, { admin: true, body: { kind: "http", name: "web", default_consent_scope: "unknown" } });
    const earlier = new Date(Date.now() - 60_000);
    // The browser id is linked to the buyer by this event alone.
    const tracked = await t.call("POST", "/v1/track", { key: web.json.write_key, body: {
      event_id: "browser_view_0001", event_name: "page_view", occurred_at: earlier.toISOString(),
      identity: { instance_id: "linked_browser", user_id: "7001" }, consent: { scope: "marketing" },
    } });
    assert.equal(tracked.status, 202, tracked.text);

    const insert = (eventId: string, key: string, occurred: Date, received: Date) => chQuery(target,
      `INSERT INTO events (workspace_id, event_id, event_name, type, occurred_at, received_at, source, environment, trust, consent_scope, person_keys, version)
       VALUES ('${workspaceId}', '${eventId}', 'page_view', 'page', '${chTime(occurred)}', '${chTime(received)}', 'web', 'production', 1, 'analytics', ['${key}'], 1)`);
    const stored = async () => (await chRows(target, `SELECT event_id FROM events WHERE workspace_id = '${workspaceId}' ORDER BY event_id`)).map(([id]) => id);

    const env = { DATABASE_URL: "postgres://unused", CLICKHOUSE_URL: target.url, CLICKHOUSE_USER: target.user, CLICKHOUSE_PASSWORD: target.password, CLICKHOUSE_DATABASE: target.database };
    const sink = clickHouseErasureSink(env);
    let down = true;
    const deps = { ...t.deps, erasureSinks: [{ ...sink, erase: async (input: Parameters<typeof sink.erase>[0]) => {
      // Down for the person, after Postgres has already deleted the links.
      if (down && input.personKeys.length > 0) throw new Error("sink down");
      await sink.erase(input);
    } }] };
    const at = (minutes: number) => ({ ...deps, now: () => new Date(Date.now() + minutes * 60_000) });

    await post("redact-customer", { ...shop, body: JSON.stringify({ customer: { id: 7001 }, orders_to_redact: [] }) });
    assert.deepEqual(await runShopifyErasures(deps), { done: 0, failed: 1 });
    assert.equal((await t.pool.query("select 1 from events where event_id = 'browser_view_0001'")).rowCount, 0);
    // Received after the failed pass and before its retry.
    const between = new Date(Date.now() + 1);
    down = false;
    assert.deepEqual(await runShopifyErasures(at(2)), { done: 1, failed: 0 });
    const kept = (await t.pool.query("select scope_sealed from shopify_erasures")).rows[0].scope_sealed as string;
    assert.ok(!kept.includes("linked_browser"), "the scope is sealed");

    const later = new Date(Date.now() + 10 * 60_000);
    // Written late by a worker: a deleted event, and one keyed by the linked browser.
    await insert("browser_view_0001", "iid:other", earlier, later);
    await insert("late_copy_0001", "iid:linked_browser", earlier, earlier);
    // The buyer's and the browser's own newer data, including an order placed before and delivered after.
    await insert("late_order_0001", "uid:7001", earlier, later);
    await insert("between_0001", "iid:linked_browser", between, new Date(between.getTime() + 60_000));
    assert.equal((await stored()).length, 4);
    assert.deepEqual(await runShopifyErasures(at(40)), { done: 1, failed: 0 });
    assert.deepEqual(await stored(), ["between_0001", "late_order_0001"]);
    assert.equal((await t.pool.query("select 1 from shopify_erasures")).rowCount, 0);
  });

  it("erases a buyer's anonymous pixel visits from ClickHouse too, and keeps other browsers", async () => {
    const other = { shopId: "2002", shopDomain: "visit-store.myshopify.com" };
    const provisioned = await post("provision", { ...other, installationGeneration: 1 });
    const key = ((await provisioned.json()) as { pixel: { publishableKey: string } }).pixel.publishableKey;
    const workspaceId = (await t.pool.query("select workspace_id from shopify_shops where shop_id = $1", [other.shopId])).rows[0].workspace_id;
    const consent = { scope: "analytics", analytics_storage: "granted", ad_storage: "denied" };
    const send = async (eventId: string, name: string, clientId: string, data: object = {}) => {
      const res = await app.request("/v1/batch", { method: "POST", body: JSON.stringify({ writeKey: key, events: [{ event_id: eventId, event_name: name, occurred_at: new Date().toISOString(), clientId, data, consent }] }) });
      assert.equal(res.status, 202, await res.clone().text());
    };
    await send("anonymous_view_0001", "page_viewed", "buyer_browser");
    await send("other_view_0001", "page_viewed", "other_browser");
    await send("purchase_555", "checkout_completed", "buyer_browser", { checkout: { currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: "555" } } });
    for (const [eventId, browser] of [["anonymous_view_0001", "buyer_browser"], ["other_view_0001", "other_browser"], ["purchase_555", "buyer_browser"]]) {
      await chQuery(ch!.target, `INSERT INTO events (workspace_id, event_id, event_name, type, occurred_at, received_at, source, environment, trust, consent_scope, person_keys, version)
        VALUES ('${workspaceId}', '${eventId}', 'page_view', 'page', now64(), now64(), 'web', 'production', 1, 'analytics', ['iid:${browser}'], 1)`);
    }
    const env = { DATABASE_URL: "postgres://unused", CLICKHOUSE_URL: ch!.target.url, CLICKHOUSE_USER: ch!.target.user, CLICKHOUSE_PASSWORD: ch!.target.password, CLICKHOUSE_DATABASE: ch!.target.database };
    const deps = { ...t.deps, erasureSinks: [clickHouseErasureSink(env)] };
    await post("redact-customer", { ...other, body: JSON.stringify({ customer: { id: 8001 }, orders_to_redact: [555] }) });
    assert.deepEqual(await runShopifyErasures(deps), { done: 1, failed: 0 });
    const stored = async () => (await chRows(ch!.target, `SELECT event_id FROM events WHERE workspace_id = '${workspaceId}' ORDER BY event_id`)).map(([id]) => id);
    assert.deepEqual(await stored(), ["other_view_0001"]);
    assert.deepEqual((await t.pool.query("select event_id from events where workspace_id = $1", [workspaceId])).rows.map((r) => r.event_id), ["other_view_0001"]);
    assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(Date.now() + 60 * 60_000) }), { done: 1, failed: 0 });
    assert.deepEqual(await stored(), ["other_view_0001"]);
  });
});
