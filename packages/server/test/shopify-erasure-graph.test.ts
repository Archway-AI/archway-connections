// A Shopify customer redaction with the identity graph on, with no ClickHouse: what goes, and what another buyer keeps.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { it, type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { runShopifyErasures } from "../src/sources/shopify-shell-erasure.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { drain } from "../src/worker.ts";
import { createTestApp } from "./helpers.ts";

const SECRET = "shopify-shell-test-secret-0123456789abcdef";
const store = { shopId: "3001", shopDomain: "graph-store.myshopify.com" };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const emailOf = (customer: number) => `buyer-${customer}@example.com`;
const later = (minutes: number) => () => new Date(Date.now() + minutes * 60_000);

async function setup(ctx: TestContext, cdpEnabled: boolean) {
  const t = await createTestApp({ cdpEnabled });
  ctx.after(() => t.drop());
  const app = createApp({ ...t.deps, shopifyShellSecret: SECRET });
  const post = async (action: string, body: object) => {
    const path = `/v1/host/shopify/shell/${action}`;
    const raw = JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString("hex");
    const res = await app.request(path, { method: "POST", body: raw, headers: {
      "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce,
      "x-archway-signature": signShopifyShellRequest(SECRET, { path, timestamp, nonce, body: raw }),
    } });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as { pixel: { publishableKey: string } };
  };
  const key = (await post("provision", { ...store, installationGeneration: 1 })).pixel.publishableKey;
  const marketing = { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" };
  const pixel = async (event: object) => {
    const res = await app.request("/v1/batch", { method: "POST", body: JSON.stringify({ writeKey: key, events: [{ occurred_at: ago(120_000), clientId: "shared_browser", data: {}, consent: marketing, ...event }] }) });
    assert.equal(res.status, 202, await res.clone().text());
  };
  const completed = (order: string, over: object = {}) => pixel({ event_id: `purchase_${order}`, event_name: "checkout_completed", occurred_at: ago(30_000),
    data: { checkout: { token: `tok-${order}`, currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: order } } }, ...over });
  const paid = (order: string, customer: number) => post("order-event", { ...store, installationGeneration: 1, topic: "orders/paid",
    body: JSON.stringify({ id: Number(order), currency: "USD", total_price: "25.00", processed_at: ago(60_000), checkout_token: `tok-${order}`, email: emailOf(customer), customer: { id: customer }, line_items: [] }) });
  const redact = (customer: number, orders?: string[]) => post("redact-customer", { ...store,
    body: JSON.stringify({ customer: { id: customer }, ...(orders ? { orders_to_redact: orders.map(Number) } : {}) }) });
  const rows = async (query: string, values: unknown[] = []) => (await t.pool.query(query, values)).rows as Record<string, unknown>[];
  return { t, pixel, completed, paid, redact, rows };
}

const runs = [false, true].flatMap((orderFirst) => [false, true].flatMap((listed) =>
  [7001, 7002].map((erased) => ({ orderFirst, listed, erased }))));

for (const { orderFirst, listed, erased } of runs) {
  it(`identity graph: redacting buyer ${erased === 7001 ? "one" : "two"} of a shared browser, ${orderFirst ? "order" : "browser"} first, ${listed ? "with" : "without"} an order list`, async (ctx) => {
    const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
    const orders = { 7001: "551", 7002: "772" } as const;
    await pixel({ event_id: "view_0001", event_name: "page_viewed" });
    for (const customer of [7001, 7002] as const) {
      if (orderFirst) await paid(orders[customer], customer);
      await completed(orders[customer]);
      if (!orderFirst) await paid(orders[customer], customer);
    }
    await drain(t.deps);
    const kept = erased === 7001 ? 7002 : 7001;
    const [gone, theirs] = [orders[erased as 7001 | 7002], orders[kept]];
    const emailHash = createHash("sha256").update(emailOf(erased)).digest("hex");
    const snapshot = async () => ({
      events: await rows("select event_id, event_name, properties from cdp_events where event_id = $1", [`purchase_${theirs}`]),
      orders: await rows("select order_id, total_minor, currency, status from commerce_orders where order_id = $1", [theirs]),
      identities: await rows("select id_type, id_value_norm, profile_id from cdp_identities where id_value_norm = $1", [String(kept)]),
      profiles: await rows("select p.profile_id from cdp_profiles p join cdp_identities i using (workspace_id, profile_id) where i.id_value_norm = $1", [String(kept)]),
    });
    const before = await snapshot();
    assert.equal(before.events.length, 1, "the graph holds the other buyer's order");
    assert.equal(before.orders.length, 1);

    await redact(erased, listed ? [gone] : undefined);
    for (const now of [t.deps.now, later(60)]) {
      assert.deepEqual(await runShopifyErasures({ ...t.deps, ...(now ? { now } : {}) }), { done: 1, failed: 0 });
      assert.deepEqual(await snapshot(), before, "the other buyer's rows");
      assert.deepEqual(await rows("select 1 from cdp_events where event_id = any($1)", [[`purchase_${gone}`]]), [], "cdp_events");
      assert.deepEqual(await rows("select 1 from commerce_orders where order_id = $1", [gone]), [], "commerce_orders");
      assert.deepEqual(await rows("select 1 from cdp_identities where id_value_norm = any($1)", [[String(erased), emailHash]]), [], "cdp_identities");
      // Every table of the graph: no row left under a profile that is gone, and no profile left with nothing on it.
      const tables = await rows("select table_name from information_schema.columns where table_schema = 'public' and column_name = 'profile_id'");
      for (const { table_name } of tables) {
        if (table_name === "cdp_identity_edges") continue;
        assert.deepEqual(await rows(`select 1 from "${table_name}" x where profile_id is not null and not exists (select 1 from cdp_profiles p where p.profile_id = x.profile_id)`), [], `${table_name} points at a removed profile`);
      }
      assert.deepEqual(await rows(`select profile_id from cdp_profiles p where not exists (select 1 from cdp_events c where c.profile_id = p.profile_id)
        and not exists (select 1 from commerce_orders c where c.profile_id = p.profile_id)
        and not exists (select 1 from cdp_identities i where i.profile_id = p.profile_id and i.priority < 40)`), [], "empty profiles");
      const held = JSON.stringify(await Promise.all(["cdp_profiles", "cdp_identities", "cdp_events", "commerce_orders", "cdp_consent_ledger", "cdp_channel_endpoints"]
        .map((table) => rows(`select to_jsonb(x) as row from ${table} x`))));
      for (const trace of [emailOf(erased), emailHash, `"${erased}"`, `purchase_${gone}`, `"${gone}"`, `tok-${gone}`]) assert.ok(!held.includes(trace), `${trace} is still held`);
    }
  });
}

for (const orderFirst of [false, true]) {
  it(`identity graph: a buyer alone on a browser leaves nothing, ${orderFirst ? "order" : "browser"} first, without an order list`, async (ctx) => {
    const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
    await pixel({ event_id: "view_0001", event_name: "page_viewed" });
    if (orderFirst) await paid("551", 7001);
    await completed("551");
    if (!orderFirst) await paid("551", 7001);
    await drain(t.deps);
    await redact(7001);
    assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
    for (const table of ["events", "cdp_profiles", "cdp_identities", "cdp_events", "commerce_orders", "cdp_consent_ledger", "cdp_channel_endpoints"]) {
      assert.deepEqual(await rows(`select to_jsonb(x) as row from ${table} x`), [], table);
    }
  });
}

it("a redaction by customer ID alone removes the pixel's checkout row of an order stored with that ID and no browser", async (ctx) => {
  const { t, completed, paid, redact, rows } = await setup(ctx, false);
  await completed("551", { clientId: undefined });
  await paid("551", 7001);
  await drain(t.deps);
  assert.equal((await rows("select 1 from events")).length, 2);
  await redact(7001);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select event_id, trust from events"), []);
});

it("sweeps what a browser sends late from Postgres when there is no other copy", async (ctx) => {
  const { t, pixel, completed, paid, redact, rows } = await setup(ctx, false);
  await completed("551");
  await paid("551", 7001);
  await drain(t.deps);
  await redact(7001);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
  await pixel({ event_id: "late_view_0001", event_name: "page_viewed" });
  assert.equal((await rows("select 1 from events")).length, 1);
  assert.deepEqual(await runShopifyErasures({ ...t.deps, now: later(60) }), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select event_id from events"), []);
  assert.deepEqual(await rows("select 1 from shopify_erasures"), []);
});
