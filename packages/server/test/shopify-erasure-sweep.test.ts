// The second pass of a Shopify customer redaction against a real ClickHouse. Skipped when ClickHouse is not reachable.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { chQuery, chRows, chTime } from "@archwayai/connections-destinations";
import { createTestClickHouse, SKIP_MESSAGE } from "@archwayai/connections-destinations/clickhouse/testing";
import { personKeys } from "@archwayai/connections-spec";
import { createApp } from "../src/app.ts";
import { clickHouseErasureSink, workerOptionsFromEnv } from "../src/config.ts";
import { backfillEvents } from "../src/sinks/backfill.ts";
import { eraseFromClickHouse, exportDeliveryLog } from "../src/sinks/clickhouse-log.ts";
import { runShopifyErasures } from "../src/sources/shopify-shell-erasure.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { drain, ERASURE_SWEEP_DELAY_MS } from "../src/worker.ts";
import { createTestApp, fakeAdapter, fixtureCredentials, type TestApp } from "./helpers.ts";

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
    t = await createTestApp({
      cdpEnabled: true, credentials: fixtureCredentials({ CONNECTIONS_SHOP_FAKE_ANALYTICS_TOKEN: "tok_a", CONNECTIONS_SHOP_FAKE_MARKETING_TOKEN: "tok_m" }),
      adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics"), fake_marketing: fakeAdapter("fake_marketing", "marketing") },
    });
    app = createApp({ ...t.deps, shopifyShellSecret: SECRET, shopifyAppProfiles: true });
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

  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  /** A store whose buyers share one browser, with what its pixel and its Shopify webhooks send. */
  const sharedStore = async (shopId: number, destinations: string[]) => {
    const store = { shopId: String(shopId), shopDomain: `shared-${shopId}.myshopify.com` };
    const key = ((await (await post("provision", { ...store, installationGeneration: 1 })).json()) as { pixel: { publishableKey: string } }).pixel.publishableKey;
    const { workspace_id: workspaceId, slug } = (await t.pool.query(
      "select h.workspace_id, w.slug from shopify_shops h join workspaces w on w.id = h.workspace_id where h.shop_id = $1", [store.shopId])).rows[0];
    for (const type of destinations) {
      const made = await t.call("POST", `/admin/v1/workspaces/${slug}/destinations`, { admin: true, body: { type, name: type, config: {}, credential_ref: "shop", enabled: true } });
      assert.equal(made.status, 201, made.text);
    }
    const analytics = { scope: "analytics", analytics_storage: "granted", ad_storage: "denied" };
    const pixel = async (event: object) => {
      const res = await app.request("/v1/batch", { method: "POST", body: JSON.stringify({ writeKey: key, events: [{ occurred_at: ago(120_000), clientId: "shared_browser", data: {}, consent: analytics, ...event }] }) });
      assert.equal(res.status, 202, await res.clone().text());
      assert.equal(((await res.json()) as { accepted: number }).accepted, 1);
    };
    const completed = (order: string, over: object = {}) => pixel({ event_id: `purchase_${order}`, event_name: "checkout_completed", occurred_at: ago(30_000),
      data: { checkout: { token: `tok-${order}`, currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: order } } }, ...over });
    const order = async (topic: string, body: object) => {
      const res = await post("order-event", { ...store, installationGeneration: 1, topic, body: JSON.stringify(body) });
      const result = (await res.json()) as { status: string };
      assert.ok(result.status === "accepted" || result.status === "duplicate", JSON.stringify(result));
    };
    const paid = (id: string, customer: number, over: object = {}) => order("orders/paid",
      { id: Number(id), currency: "USD", total_price: "25.00", processed_at: ago(60_000), checkout_token: `tok-${id}`, customer: { id: customer }, line_items: [], ...over });
    const refunded = (id: string) => order("order_transactions/create",
      { id: Number(`9${id}`), order_id: Number(id), kind: "refund", status: "success", amount: "5.00", currency: "USD", processed_at: ago(1000) });
    return { store, workspaceId: workspaceId as string, slug: slug as string, pixel, completed, paid, refunded };
  };

  // Buyer A and buyer B share one browser. B's anonymous pixel checkout and B's paid order have one event id.
  const runs = [
    { name: "runs through", cdp: true, merged: false, stop: undefined },
    { name: "both orders reach the server before the browser", cdp: true, merged: false, stop: undefined, orderFirst: true },
    { name: "orders first, ClickHouse rows merged, no identity graph", cdp: false, merged: true, stop: undefined, orderFirst: true },
    { name: "runs through, ClickHouse rows merged, no identity graph", cdp: false, merged: true, stop: undefined },
    { name: "stops between the ClickHouse log delete and the event delete", cdp: true, merged: true, stop: "between-deletes" },
    { name: "stops after ClickHouse, before the Postgres delete", cdp: true, merged: false, stop: "after-sink" },
  ] as const;
  for (const [i, run] of runs.entries()) {
    it(`redacting one buyer of a shared browser keeps the other's order, refund and totals: ${run.name}`, async () => {
      // The identity graph gives the shared browser to the first buyer who used it.
      const live = { ...t.deps, shopifyAppProfiles: true, cdpEnabled: run.cdp };
      app = createApp({ ...live, shopifyShellSecret: SECRET });
      const { store, workspaceId, pixel, completed, paid, refunded } = await sharedStore(2100 + i, ["fake_analytics"]);
      // Order numbers are this run's own. `pruned` is B's older order, which only ClickHouse still holds.
      const [mine, theirs, pruned] = [`55${i}`, `77${i}`, `66${i}`];
      await pixel({ event_id: `view_${i}_0001`, event_name: "page_viewed" });
      for (const [order, customer] of [[mine, 7001], [theirs, 7002]] as const) {
        if ("orderFirst" in run) await paid(order, customer);
        await completed(order);
        if (!("orderFirst" in run)) await paid(order, customer);
      }
      await refunded(theirs);
      await drain(live);
      const target = ch!.target;
      await backfillEvents(t.deps.db, target, { workspaceId });
      await exportDeliveryLog(t.deps.db, target, { settleMs: 0, fromId: 0 });
      await chQuery(target, `INSERT INTO events (workspace_id, event_id, event_name, type, occurred_at, received_at, source, environment, trust, consent_scope, person_keys, value_minor, version)
        VALUES ('${workspaceId}', 'purchase_${pruned}', 'purchase', 'track', now64() - INTERVAL 200 DAY, now64() - INTERVAL 200 DAY, 'shopify', 'production', 2, 'analytics', ['uid:7002', 'iid:shared_browser'], 900, 1)`);
      if (run.merged) await chQuery(target, "OPTIMIZE TABLE events FINAL");

      // Event id, buyer and value of every row, and the delivery log, in each database.
      const inClickHouse = async () => ({
        events: await chRows(target, `SELECT event_id, user_id, value_minor FROM events FINAL WHERE workspace_id = '${workspaceId}' ORDER BY event_id`),
        log: (await chRows(target, `SELECT DISTINCT delivery_id, event_id FROM delivery_log WHERE workspace_id = '${workspaceId}' ORDER BY event_id, delivery_id`)).map((r) => r.join(" ")),
      });
      const inPostgres = async () => ({
        events: (await t.pool.query("select event_id, payload->'identity'->>'user_id' as user_id, payload->'properties'->>'value_minor' as value from events where workspace_id = $1 order by event_id", [workspaceId])).rows
          .map((r) => [r.event_id as string, (r.user_id ?? "\\N") as string, (r.value ?? "\\N") as string]),
        log: (await t.pool.query("select distinct delivery_id, event_id from delivery_log where workspace_id = $1 order by event_id, delivery_id", [workspaceId])).rows.map((r) => `${r.delivery_id} ${r.event_id}`),
      });
      const total = (list: string[][]) => list.reduce((sum, [id, , value]) => sum + (id!.startsWith("refund_") ? -1 : id!.startsWith("purchase_") ? 1 : 0) * Number(value), 0);
      const before = await inPostgres();
      // The server's order and refund. An order that arrived first names no buyer, so they are told by their trust.
      const kept = (await t.pool.query("select event_id, payload->'identity'->>'user_id' as user_id, payload->'properties'->>'value_minor' as value from events where workspace_id = $1 and trust = 2 and event_id like $2 order by event_id", [workspaceId, `%_${theirs}%`])).rows
        .map((r) => [r.event_id as string, (r.user_id ?? "\\N") as string, (r.value ?? "\\N") as string]);
      assert.equal(kept.length, 2, JSON.stringify(before.events));
      // Before anything is erased the copy holds B's server rows, merged or not.
      const theirCopy = await chRows(target, `SELECT event_id FROM events FINAL WHERE workspace_id = '${workspaceId}' AND trust = 2 AND (position(event_id, '${theirs}') > 0 OR event_id = 'purchase_${pruned}') ORDER BY event_id`);
      assert.deepEqual(theirCopy.map(([id]) => id), [`purchase_${pruned}`, `purchase_${theirs}`, `refund_${theirs}_9${theirs}`]);
      // Each line is a delivery ID, which is random, and an event ID.
      const theirLog = before.log.filter((line) => line.split(" ")[1]!.includes(theirs));
      assert.ok(theirLog.length >= 2, "the other buyer's deliveries are logged");

      let stopped = false;
      const stopOnce = () => {
        if (stopped) return;
        stopped = true;
        throw new Error("stopped");
      };
      const interrupted: typeof fetch = async (input, init) => {
        if (run.stop === "between-deletes" && String(init?.body).startsWith("DELETE FROM events")) stopOnce();
        return fetch(input, init);
      };
      const env = { url: target.url, user: target.user, password: target.password, database: target.database };
      const deps = { ...live, erasureSinks: [{ name: "clickhouse", erase: async (input: Parameters<ReturnType<typeof clickHouseErasureSink>["erase"]>[0]) => {
        await eraseFromClickHouse({ ...env, fetch: interrupted }, input);
        if (run.stop === "after-sink") stopOnce();
      } }] };
      const at = (minutes: number) => ({ ...deps, now: () => new Date(Date.now() + minutes * 60_000) });
      const redact = () => post("redact-customer", { ...store, body: JSON.stringify({ customer: { id: 7001 }, orders_to_redact: [Number(mine)] }) });
      const older = [`purchase_${pruned}`, "\\N", "900"];
      // The identity graph's own record of orders.
      const commerce = async () => (await t.pool.query("select to_jsonb(o) as row from commerce_orders o where workspace_id = $1 order by 1", [workspaceId])).rows
        .filter((r) => r.row.order_id === theirs).map((r) => r.row);
      const theirOrders = await commerce();
      const check = async (when: string) => {
        const [pg, copy] = [await inPostgres(), await inClickHouse()];
        assert.deepEqual(pg.events, kept, `Postgres events ${when}`);
        assert.deepEqual(copy.events, [older, ...kept], `ClickHouse events ${when}`);
        assert.equal(total(pg.events), 2000, `Postgres totals ${when}`);
        assert.equal(total(copy.events), 2900, `ClickHouse totals ${when}`);
        assert.deepEqual(pg.log, theirLog, `Postgres delivery log ${when}`);
        assert.deepEqual(copy.log, theirLog, `ClickHouse delivery log ${when}`);
        assert.deepEqual(await commerce(), theirOrders, `commerce orders ${when}`);
      };

      await redact();
      if (run.stop) {
        assert.deepEqual(await runShopifyErasures(deps), { done: 0, failed: 1 });
        assert.ok(stopped);
        assert.deepEqual(await runShopifyErasures(at(2)), { done: 1, failed: 0 });
      } else assert.deepEqual(await runShopifyErasures(deps), { done: 1, failed: 0 });
      await check("after the first pass");
      assert.deepEqual(await runShopifyErasures(at(60)), { done: 1, failed: 0 });
      await check("after the second pass");
      await redact();
      assert.deepEqual(await runShopifyErasures(deps), { done: 1, failed: 0 });
      assert.deepEqual(await runShopifyErasures(at(60)), { done: 1, failed: 0 });
      await check("after a repeated request");
    });
  }

  const later = [
    { cdp: true, orderFirst: false }, { cdp: true, orderFirst: true },
    { cdp: false, orderFirst: false }, { cdp: false, orderFirst: true },
  ];
  for (const [i, { cdp, orderFirst }] of later.entries()) {
    it(`after a redaction the other buyer refunds, browses and buys again: identity graph ${cdp ? "on" : "off"}, ${orderFirst ? "order" : "browser"} first`, async () => {
      const live = { ...t.deps, shopifyAppProfiles: true, cdpEnabled: cdp };
      app = createApp({ ...live, shopifyShellSecret: SECRET });
      const { store, workspaceId, pixel, completed, paid, refunded } = await sharedStore(2200 + i, ["fake_analytics", "fake_marketing"]);
      const [mine, theirs, next] = [`52${i}`, `72${i}`, `82${i}`];
      const buy = async (order: string, customer: number, over: { pixel?: object; order?: object } = {}) => {
        if (orderFirst) await paid(order, customer, over.order);
        await completed(order, over.pixel);
        if (!orderFirst) await paid(order, customer, over.order);
      };
      await pixel({ event_id: `later_view_${i}_1`, event_name: "page_viewed" });
      // The same body again later: Shopify sends a webhook more than once.
      const mineBody = { email: "buyer-a@example.com", processed_at: ago(60_000) };
      await buy(mine, 7001, { order: mineBody });
      await buy(theirs, 7002);
      await drain(live);
      const target = ch!.target;
      await backfillEvents(t.deps.db, target, { workspaceId });

      const env = { DATABASE_URL: "postgres://unused", CLICKHOUSE_URL: target.url, CLICKHOUSE_USER: target.user, CLICKHOUSE_PASSWORD: target.password, CLICKHOUSE_DATABASE: target.database };
      const deps = { ...live, erasureSinks: [clickHouseErasureSink(env)] };
      await post("redact-customer", { ...store, body: JSON.stringify({ customer: { id: 7001, email: "buyer-a@example.com" }, orders_to_redact: [Number(mine)] }) });
      assert.deepEqual(await runShopifyErasures(deps), { done: 1, failed: 0 });
      const marketing = { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" };
      // Late events of the shared browser: the buyer's checkout from before the redaction, and a page view after it.
      await completed(mine);
      await pixel({ event_id: `later_view_${i}_3`, event_name: "page_viewed", occurred_at: new Date().toISOString(), consent: marketing });
      await drain(live);
      await backfillEvents(t.deps.db, target, { workspaceId });
      const late = async () => ({
        postgres: (await t.pool.query("select event_id from events where workspace_id = $1 and trust < 2 and event_id = any($2) order by event_id", [workspaceId, [`purchase_${mine}`, `later_view_${i}_3`]])).rows.map((r) => r.event_id),
        clickhouse: (await chRows(target, `SELECT DISTINCT event_id FROM events WHERE workspace_id = '${workspaceId}' AND trust < 2 AND event_id IN ('purchase_${mine}', 'later_view_${i}_3') ORDER BY event_id`)).map(([id]) => id),
      });
      assert.deepEqual(await late(), { postgres: [`later_view_${i}_3`, `purchase_${mine}`], clickhouse: [`later_view_${i}_3`, `purchase_${mine}`] });
      assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(Date.now() + 60 * 60_000) }), { done: 1, failed: 0 });
      assert.deepEqual(await late(), { postgres: [`later_view_${i}_3`], clickhouse: [`later_view_${i}_3`] });
      const commerce = async () => (await t.pool.query("select to_jsonb(o) as row from commerce_orders o where workspace_id = $1 order by 1", [workspaceId])).rows
        .map((r) => r.row as Record<string, unknown>).filter((row) => row.order_id === theirs);
      const theirCommerce = await commerce();

      const sentBefore = t.vendor.requests.length;
      await refunded(theirs);
      await pixel({ event_id: `later_view_${i}_2`, event_name: "page_viewed" });
      // With marketing consent, and a household email the erased buyer also gave.
      // Newer than every analytics choice this browser stated before.
      await buy(next, 7002, { pixel: { consent: marketing, occurred_at: ago(2000) }, order: { email: "buyer-a@example.com", processed_at: ago(1000) } });
      // A discount code can be personal.
      await paid(mine, 7001, { ...mineBody, discount_applications: [{ type: "discount_code", code: "FORBUYERA" }] });
      await drain(live);

      const told = (type: string) => t.vendor.requests.slice(sentBefore).filter((r) => r.url.includes(`/${type}?`))
        .flatMap((r) => (JSON.parse(r.body) as { items: { id: string }[] }).items.map((item) => item.id)).sort();
      assert.deepEqual(told("fake_marketing").filter((id) => id.startsWith("purchase_")), [`purchase_${next}`]);
      assert.ok(told("fake_analytics").includes(`refund_${theirs}_9${theirs}`), "the refund reaches analytics");
      assert.ok(!told("fake_marketing").concat(told("fake_analytics")).includes(`purchase_${mine}`), "the erased order is sent nowhere");

      // The identity graph holds nothing of the erased buyer again, and its record of the other's order has the refund.
      const graph = await t.pool.query("select 1 from cdp_identities where workspace_id = $1 and id_value_norm = any($2)",
        [workspaceId, ["7001", ...personKeys({ identity: { instance_id: null, session_id: null, user_id: null }, traits: { email: "buyer-a@example.com" } }).map((k) => k.slice(3))]]);
      assert.equal(graph.rowCount, 0);
      // The graph's order record is written when an order is paid and holds no refunds, so it stays; the refund is in the graph's events.
      assert.deepEqual((await commerce()).slice(0, theirCommerce.length), theirCommerce);
      if (cdp) {
        assert.deepEqual(theirCommerce.map((row) => row.total_minor), [2500]);
        const refunds = await t.pool.query("select 1 from cdp_events c where c.workspace_id = $1 and to_jsonb(c)::text like $2", [workspaceId, `%refund_${theirs}_9${theirs}%`]);
        assert.ok(refunds.rowCount, "the refund is in the graph");
      }

      // The server's orders and refunds: event id, buyer, value, consent.
      const stored = (await t.pool.query(
        `select event_id, payload->'identity'->>'user_id' as buyer, payload->'properties'->>'value_minor' as value, consent_scope, person_keys, customer_ref, checkout_ref, payload from events
         where workspace_id = $1 and trust = 2 order by event_id`, [workspaceId])).rows;
      assert.deepEqual(stored.map((r) => [r.event_id, r.value]), [[`purchase_${mine}`, "2500"], [`purchase_${theirs}`, "2500"], [`purchase_${next}`, "2500"], [`refund_${theirs}_9${theirs}`, "500"]]);
      const [again, , bought] = stored;
      assert.deepEqual([again.buyer, again.consent_scope, again.person_keys], [null, "unknown", []], "only the money of the erased order comes back");
      assert.deepEqual([again.customer_ref, again.checkout_ref, again.payload.properties.checkout_id], [null, null, undefined]);
      assert.deepEqual([again.payload.properties.coupon, again.payload.properties.discount_codes], [undefined, undefined]);
      // An order that arrives first is stored before any consent, without its customer ID.
      assert.deepEqual([bought.buyer, bought.consent_scope], [orderFirst ? null : "7002", "marketing"]);
      assert.ok(bought.person_keys.includes("iid:shared_browser"), "the shared browser is not blocked");
      assert.equal(bought.payload.traits.email, undefined);

      // The hash of the erased buyer's email, the address and the customer ID.
      const erasedKeys = [...personKeys({ identity: { instance_id: null, session_id: null, user_id: null }, traits: { email: "buyer-a@example.com" } }), "uid:7001", "buyer-a@"];
      const copy = [[`purchase_${theirs}`, "2500", "analytics"], [`purchase_${next}`, "2500", "marketing"], [`refund_${theirs}_9${theirs}`, "500", "analytics"]];
      // The copy that was redacted, after its next backfill, and an empty one filled from the start.
      const rebuilt = await createTestClickHouse();
      try {
        for (const [database, label] of [[target, "the redacted copy"], [rebuilt!.target, "a full backfill"]] as const) {
          await backfillEvents(t.deps.db, database, { workspaceId });
          const rows = await chRows(database, `SELECT event_id, value_minor, consent_scope FROM events FINAL WHERE workspace_id = '${workspaceId}' AND trust = 2 ORDER BY event_id`);
          assert.deepEqual(rows, copy, label);
          const all = JSON.stringify([
            (await t.pool.query("select payload, person_keys from events where workspace_id = $1", [workspaceId])).rows,
            await chRows(database, `SELECT person_keys, user_id, properties_json FROM events WHERE workspace_id = '${workspaceId}'`),
          ]);
          for (const erased of erasedKeys) assert.ok(!all.includes(erased), `${erased} in ${label}`);
        }
      } finally {
        await rebuilt!.drop();
      }
    });
  }

  it("keeps nothing of a buyer the general erasure removed, when the shop sends their order again", async () => {
    const live = { ...t.deps, shopifyAppProfiles: true, cdpEnabled: false };
    app = createApp({ ...live, shopifyShellSecret: SECRET });
    const { slug, workspaceId, paid, refunded } = await sharedStore(2300, []);
    const erased = await t.call("POST", `/admin/v1/workspaces/${slug}/erasures`, { admin: true, body: { user_id: "7001" } });
    assert.equal(erased.status, 200, erased.text);
    await paid("9301", 7001);
    await refunded("9301");
    const rows = (await t.pool.query("select event_id, payload->'properties'->>'value_minor' as value, person_keys, customer_ref, checkout_ref from events where workspace_id = $1 order by event_id", [workspaceId])).rows;
    assert.deepEqual(rows.map((r) => [r.event_id, r.value]), [["purchase_9301", "2500"], ["refund_9301_99301", "500"]]);
    for (const r of rows) assert.deepEqual([r.person_keys, r.customer_ref, r.checkout_ref], [[], null, null]);
  });

  for (const [i, cdp] of [true, false].entries()) {
    it(`keeps the refusal the other buyer stated on a shared browser: identity graph ${cdp ? "on" : "off"}`, async () => {
      const live = { ...t.deps, shopifyAppProfiles: true, cdpEnabled: cdp };
      app = createApp({ ...live, shopifyShellSecret: SECRET });
      const { store, workspaceId, pixel, completed, paid, refunded } = await sharedStore(2400 + i, ["fake_marketing"]);
      const [mine, theirs] = [`53${i}`, `73${i}`];
      const marketing = { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" };
      // A is the first on the browser, so the identity graph gives it to A.
      await completed(mine);
      await paid(mine, 7001);
      await completed(theirs, { consent: marketing, occurred_at: ago(60_000) });
      await paid(theirs, 7002);
      await pixel({ event_id: `refusal_${i}_0001`, type: "consent", event_name: "consent_updated", occurred_at: ago(10_000), data: undefined });
      await drain(live);
      const refusals = async () => (await t.pool.query("select 1 from consent_withdrawals where workspace_id = $1 and person_key = 'iid:shared_browser'", [workspaceId])).rowCount;
      assert.equal(await refusals(), 1);
      const env = { DATABASE_URL: "postgres://unused", CLICKHOUSE_URL: ch!.target.url, CLICKHOUSE_USER: ch!.target.user, CLICKHOUSE_PASSWORD: ch!.target.password, CLICKHOUSE_DATABASE: ch!.target.database };
      const deps = { ...live, erasureSinks: [clickHouseErasureSink(env)] };
      await post("redact-customer", { ...store, body: JSON.stringify({ customer: { id: 7001 }, orders_to_redact: [Number(mine)] }) });
      assert.deepEqual(await runShopifyErasures(deps), { done: 1, failed: 0 });
      assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(Date.now() + 60 * 60_000) }), { done: 1, failed: 0 });
      assert.equal(await refusals(), 1, "the browser's refusal stays");
      const sentBefore = t.vendor.requests.length;
      await refunded(theirs);
      await drain(live);
      assert.deepEqual(t.vendor.requests.slice(sentBefore).filter((r) => r.url.includes("/fake_marketing?")), []);
    });
  }
});
