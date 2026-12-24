// A paid order that arrives through the Shopify app's signed bridge gets its attribution fact, as one that arrives on the engine route does.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.ts";
import { runShopifyErasures } from "../src/sources/shopify-shell-erasure.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { attrs, CID } from "./attribution-harness.ts";
import type { ReadRow } from "./attribution-harness.ts";
import { createTestApp, type TestApp } from "./helpers.ts";

const SECRET = "shopify-shell-test-secret-0123456789abcdef";
const SHOP = { shopId: "3001", shopDomain: "attribution-store.myshopify.com" };
const OTHER = { shopId: "3002", shopDomain: "other-store.myshopify.com" };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const PROCESSED_AT = ago(60_000);
const TOUCHED_AT = ago(3_600_000);
const touches = { v: 1, truncated: false, items: [{ ts: TOUCHED_AT, us: "example", um: "paid", uc: "spring", aid: "ad_123", lp: "/p", ref: "https://ads.example.test/x?y=1", dir: 0 }] };
const TOUCH = { at: TOUCHED_AT, direct: false, utm_source: "example", utm_medium: "paid", utm_campaign: "spring", ad_id: "ad_123", landing_path: "/p", referrer_origin: "https://ads.example.test" };
const cart = (consent: string) => attrs(consent, { touches });

const order = (id: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "__ID__", order_number: 1001, currency: "USD", total_price: "25.00", processed_at: PROCESSED_AT, checkout_token: `co_${id}`,
    email: "buyer@example.com", customer: { id: 7001, email: "buyer@example.com" },
    order_status_url: `https://${SHOP.shopDomain}/orders/x/authenticate?key=order-access-key`,
    line_items: [{ product_id: 5, variant_id: 6, quantity: 1, price: "25.00" }], ...over,
  }).replace('"__ID__"', id);

describe("attribution of a paid order from the Shopify app", () => {
  let t: TestApp;
  let app: ReturnType<typeof createApp>;

  const post = async (action: string, body: object) => {
    const path = `/v1/host/shopify/shell/${action}`;
    const raw = JSON.stringify({ ...SHOP, ...(action === "redact-customer" ? {} : { installationGeneration: 1 }), ...body });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString("hex");
    const res = await app.request(path, {
      method: "POST", body: raw,
      headers: { "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce, "x-archway-signature": signShopifyShellRequest(SECRET, { path, timestamp, nonce, body: raw }) },
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const paid = (body: string, shop = SHOP) => post("order-event", { ...shop, topic: "orders/paid", body });
  const rows = async (sql: string, params: unknown[] = []) => (await t.pool.query(sql, params)).rows;
  /** What the attribution app reads of one order. */
  const read = async (orderId: string) => {
    const res = await t.call("GET", `/admin/v1/workspaces/shopify-${SHOP.shopId}/order-attribution?limit=500`, { admin: true });
    assert.equal(res.status, 200, res.text);
    return (res.json.rows as ReadRow[]).find((r) => r.order_id === orderId);
  };

  before(async () => {
    t = await createTestApp();
    app = createApp({ ...t.deps, shopifyShellSecret: SECRET });
    for (const shop of [SHOP, OTHER]) assert.equal((await post("provision", shop)).status, 200);
  });
  after(() => t.drop());

  it("stores the visitor, touches and click ids of a consented order", async () => {
    assert.equal((await paid(order("5001", { note_attributes: cart("marketing") }))).json.status, "accepted");
    const fact = await read("5001");
    assert.ok(fact, "the order has an attribution fact");
    assert.deepEqual([fact.visitor_id, fact.consent_scope, fact.click_ids, fact.touches], [CID, "marketing", { gclid: "g1" }, [TOUCH]]);
  });

  it("keeps the touches and their ad id at analytics, without click ids", async () => {
    assert.equal((await paid(order("5002", { note_attributes: cart("analytics") }))).json.status, "accepted");
    const fact = await read("5002");
    assert.deepEqual([fact?.visitor_id, fact?.consent_scope, fact?.click_ids, fact?.touches], [CID, "analytics", {}, [TOUCH]]);
  });

  it("stores the order and none of the cart's values when the shopper refused or was not asked", async () => {
    for (const [id, note_attributes] of [["5003", cart("denied")], ["5004", cart("marketing").filter((a) => a.name !== "__archway_consent")]] as const) {
      assert.equal((await paid(order(id, { note_attributes }))).json.status, "accepted");
      assert.equal((await rows("select * from events where event_id = $1", [`purchase_${id}`])).length, 1);
      const stored = JSON.stringify([await rows("select * from order_attribution where order_id = $1", [id]), await rows("select * from events where event_id = $1", [`purchase_${id}`])]);
      assert.doesNotMatch(stored, /ad_123|g1"|cid_attr_1/);
    }
    assert.equal(await read("5003"), undefined);
    const unasked = await read("5004");
    assert.deepEqual([unasked?.visitor_id, unasked?.touches, unasked?.click_ids], [null, [], {}]);
  });

  it("keeps one readable fact when the app sends the same order again", async () => {
    const body = order("5005", { note_attributes: cart("marketing") });
    assert.equal((await paid(body)).json.status, "accepted");
    const first = await read("5005");
    assert.equal((await paid(body)).json.status, "duplicate");
    assert.ok(first);
    assert.deepEqual(await read("5005"), first);
    assert.equal((await rows("select * from order_attribution where order_id = '5005'")).length, 1);
  });

  it("keeps the order when attribution fails, asks for it again, and records the fact on the retry", async () => {
    const body = order("5006", { note_attributes: cart("marketing") });
    await rows("create or replace function fail_attribution() returns trigger language plpgsql as $$ begin raise exception 'attribution write refused'; end $$");
    await rows("create trigger fail_attribution before insert on order_attribution for each row execute function fail_attribution()");
    try {
      const failed = await paid(body);
      assert.deepEqual([failed.status, failed.json], [503, { error: "retry" }]);
    } finally {
      await rows("drop trigger fail_attribution on order_attribution");
    }
    assert.equal((await rows("select * from events where event_id = 'purchase_5006'")).length, 1);
    assert.equal(await read("5006"), undefined);
    assert.equal((await paid(body)).json.status, "duplicate");
    assert.equal((await read("5006"))?.visitor_id, CID);
    assert.equal((await rows("select * from events where event_id = 'purchase_5006'")).length, 1);
  });

  it("records every order that the bridge stores: one paid weeks after it was placed, one that had to be made to fit, and one with an id above 2^53", async () => {
    const processed_at = ago(30 * 86_400_000);
    const earlier = { ...touches, items: [{ ...touches.items[0], ts: ago(31 * 86_400_000) }] };
    const long = Array.from({ length: 250 }, (_, i) => ({ product_id: i + 1, quantity: 1, price: "0.10", title: "x".repeat(600) }));
    for (const [id, over] of [
      ["5007", { processed_at, note_attributes: attrs("marketing", { touches: earlier }) }],
      ["5008", { line_items: long, note_attributes: cart("marketing") }],
      ["9007199254740993", { note_attributes: cart("marketing") }],
    ] as const) {
      assert.equal((await paid(order(id, over))).json.status, "accepted", id);
      assert.equal((await read(id))?.touches.length, 1, id);
    }
  });

  it("writes nothing for an order of another store", async () => {
    const body = order("5009", { order_status_url: `https://${SHOP.shopDomain}/${SHOP.shopId}/orders/x/authenticate?key=k`, note_attributes: cart("marketing") });
    assert.equal((await paid(body, OTHER)).json.error, "order_shop_mismatch");
    for (const table of ["order_attribution", "attribution_links", "attribution_refusals"]) {
      assert.equal((await rows(`select a.* from ${table} a join shopify_shops s on s.workspace_id = a.workspace_id where s.shop_id = $1`, [OTHER.shopId])).length, 0, table);
    }
  });

  it("a customer redaction deletes the fact and keeps it from coming back, and a shop redaction deletes the facts of the shop", async () => {
    const body = order("5010", { customer: { id: 7010, email: "redacted@example.com" }, email: "redacted@example.com", note_attributes: attrs("marketing", { cid: "cid_redacted", touches }) });
    await paid(body);
    assert.ok(await read("5010"));
    await post("redact-customer", { body: JSON.stringify({ customer: { id: 7010, email: "redacted@example.com" }, orders_to_redact: [5010] }) });
    assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
    assert.equal((await rows("select * from order_attribution where order_id = '5010'")).length, 0);
    await paid(body);
    assert.equal(await read("5010"), undefined, "a late copy of the order does not bring it back");

    assert.equal((await paid(order("6001", { note_attributes: cart("marketing") }), OTHER)).json.status, "accepted");
    const [{ workspace_id }] = await rows("select workspace_id from shopify_shops where shop_id = $1", [OTHER.shopId]);
    const factsOfOther = () => rows("select * from order_attribution where workspace_id = $1", [workspace_id]);
    assert.equal((await factsOfOther()).length, 1);
    await post("redact-shop", OTHER);
    assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
    assert.equal((await factsOfOther()).length, 0);
  });
});
