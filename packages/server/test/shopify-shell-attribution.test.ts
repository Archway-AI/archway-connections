// A paid order that arrives through the Shopify app's signed bridge gets its attribution fact, as one that arrives on the engine route does.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { attrs, CID } from "./attribution-harness.ts";
import type { ReadRow } from "./attribution-harness.ts";
import { createTestApp, type TestApp } from "./helpers.ts";

const SECRET = "shopify-shell-test-secret-0123456789abcdef";
const SHOP = { shopId: "3001", shopDomain: "attribution-store.myshopify.com" };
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
    const raw = JSON.stringify({ ...SHOP, installationGeneration: 1, ...body });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString("hex");
    const res = await app.request(path, {
      method: "POST", body: raw,
      headers: { "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce, "x-archway-signature": signShopifyShellRequest(SECRET, { path, timestamp, nonce, body: raw }) },
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const paid = (body: string) => post("order-event", { topic: "orders/paid", body });
  /** What the attribution app reads of one order. */
  const read = async (orderId: string) => {
    const res = await t.call("GET", `/admin/v1/workspaces/shopify-${SHOP.shopId}/order-attribution?limit=500`, { admin: true });
    assert.equal(res.status, 200, res.text);
    return (res.json.rows as ReadRow[]).find((r) => r.order_id === orderId);
  };

  before(async () => {
    t = await createTestApp();
    app = createApp({ ...t.deps, shopifyShellSecret: SECRET });
    assert.equal((await post("provision", {})).status, 200);
  });
  after(() => t.drop());

  it("stores the visitor, touches and click ids of a consented order", async () => {
    assert.equal((await paid(order("5001", { note_attributes: cart("marketing") }))).json.status, "accepted");
    const fact = await read("5001");
    assert.ok(fact, "the order has an attribution fact");
    assert.deepEqual([fact.visitor_id, fact.consent_scope, fact.click_ids, fact.touches], [CID, "marketing", { gclid: "g1" }, [TOUCH]]);
  });
});
