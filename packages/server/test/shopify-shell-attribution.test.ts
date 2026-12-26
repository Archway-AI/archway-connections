// A paid order that arrives through the Shopify app's signed bridge gets its attribution fact, as one that arrives on the engine route does.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.ts";
import { pruneAttribution } from "../src/order-attribution.ts";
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
    assert.equal(await read("5004"), undefined);
    assert.deepEqual(await rows("select scope from order_attribution where order_id in ('5003', '5004')"), [{ scope: "none" }], "only the order that stated nothing has a row");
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

  it("leaves no orphaned attribution fact when a shop uninstalls between attribution commit and purchase ingestion", async () => {
    const raceShop = { shopId: "3003", shopDomain: "race-uninstall-store.myshopify.com" };
    assert.equal((await post("provision", raceShop)).status, 200);
    const [{ workspace_id: raceWs }] = await rows("select workspace_id from shopify_shops where shop_id = $1", [raceShop.shopId]);
    // Pause right after the attribution transaction commits (before purchase ingestion acquires shop/source locks)
    // and run `uninstall` concurrently, proving the bridge reconciles and removes any unaccepted `order_attribution` fact.
    let uninstallTriggered = false;
    const uninstallPromiseBox: { p?: Promise<unknown> } = {};
    // Install a clean hook via a second app instance whose `attributionAfterRefusals` triggers uninstall right after
    // attribution commits (wait: uninstall waits on `shopify_shops FOR UPDATE` until attribution releases `FOR SHARE`!).
    const raceApp = createApp({
      ...t.deps,
      shopifyShellSecret: SECRET,
      attributionAfterRefusals: async () => {
        if (uninstallTriggered) return;
        uninstallTriggered = true;
        // Fire uninstall concurrently while attribution holds `shopify_shops FOR SHARE`; uninstall blocks until
        // attribution commits, then immediately disables the source BEFORE purchase ingestion runs!
        const path = "/v1/host/shopify/shell/uninstall";
        const raw = JSON.stringify({ ...raceShop, installationGeneration: 1 });
        const timestamp = String(Math.floor(Date.now() / 1000));
        const nonce = randomBytes(16).toString("hex");
        uninstallPromiseBox.p = Promise.resolve(raceApp.request(path, {
          method: "POST",
          body: raw,
          headers: { "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce, "x-archway-signature": signShopifyShellRequest(SECRET, { path, timestamp, nonce, body: raw }) },
        })).then(async (res) => ({ status: res.status, json: await res.json() }));
        // Give uninstall time to enqueue on `shopify_shops FOR UPDATE` before attribution commits and hands off!
        await new Promise((r) => setTimeout(r, 40));
      },
    });
    const orderPath = "/v1/host/shopify/shell/order-event";
    const orderRaw = JSON.stringify({ ...raceShop, installationGeneration: 1, topic: "orders/paid", body: order("7001", { note_attributes: cart("marketing"), order_status_url: `https://${raceShop.shopDomain}/orders/x/authenticate?key=k` }) });
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString("hex");
    const res = await raceApp.request(orderPath, {
      method: "POST",
      body: orderRaw,
      headers: { "content-type": "application/json", "x-archway-timestamp": ts, "x-archway-nonce": nonce, "x-archway-signature": signShopifyShellRequest(SECRET, { path: orderPath, timestamp: ts, nonce, body: orderRaw }) },
    });
    const orderJson = (await res.json()) as Record<string, unknown>;
    await uninstallPromiseBox.p;
    assert.equal(uninstallTriggered, true);
    // Uninstall queued on `shopify_shops FOR UPDATE` while attribution held `FOR SHARE`, so Postgres grants the lock
    // to uninstall immediately on attribution commit before purchase ingestion can take `FOR SHARE` -> 409 source_disabled,
    // and the bridge reconciles away the newly inserted unaccepted `order_attribution` fact and its links!
    assert.equal(res.status, 409, JSON.stringify(orderJson));
    assert.equal(orderJson.error, "source_disabled");
    assert.equal((await rows("select 1 from events where workspace_id = $1 and event_id = 'purchase_7001'", [raceWs])).length, 0);
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7001'", [raceWs])).length, 0, "no orphaned order_attribution fact may survive when purchase is rejected as source_disabled");
    assert.equal((await rows("select 1 from attribution_links where workspace_id = $1", [raceWs])).length, 0, "no orphaned attribution_links may survive");

    // Reinstall and verify the order can be resent cleanly with no stale row blocking it.
    assert.equal((await post("provision", { ...raceShop, installationGeneration: 2 })).status, 200);
    const resent = await post("order-event", { ...raceShop, installationGeneration: 2, topic: "orders/paid", body: order("7001", { note_attributes: cart("marketing"), order_status_url: `https://${raceShop.shopDomain}/orders/x/authenticate?key=k` }) });
    assert.equal(resent.status, 200);
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7001'", [raceWs])).length, 1);

    // Scenario 2: A trust-1 pixel `purchase_observed` event sharing `event_id = 'purchase_7002'` must NOT retain an
    // orphaned `order_attribution` row or its links when uninstall races with orders/paid!
    const prov2 = await post("provision", { ...raceShop, installationGeneration: 2 });
    const pixelKey = (prov2.json.pixel as { publishableKey: string }).publishableKey;
    const pixRes = await app.request("/v1/batch", {
      method: "POST",
      body: JSON.stringify({
        writeKey: pixelKey,
        events: [{
          event_id: "purchase_7002",
          event_name: "checkout_completed",
          clientId: "visitor-pixel-7002",
          occurred_at: new Date(Date.now() - 5_000).toISOString(),
          consent: { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" },
          data: { checkout: { token: "tok-7002", currencyCode: "USD", totalPrice: { amount: 20, currencyCode: "USD" }, order: { id: "7002" } } },
        }],
      }),
    });
    assert.equal(pixRes.status, 202);
    assert.equal((await rows("select trust, event_name from events where workspace_id = $1 and event_id = 'purchase_7002'", [raceWs]))[0]?.trust, 1);

    let uninstallTriggered2 = false;
    const uninstallBox2: { p?: Promise<unknown> } = {};
    const raceApp2 = createApp({
      ...t.deps,
      shopifyShellSecret: SECRET,
      attributionAfterRefusals: async () => {
        if (uninstallTriggered2) return;
        uninstallTriggered2 = true;
        const path = "/v1/host/shopify/shell/uninstall";
        const raw = JSON.stringify({ ...raceShop, installationGeneration: 2 });
        const timestamp = String(Math.floor(Date.now() / 1000));
        const nonce = randomBytes(16).toString("hex");
        uninstallBox2.p = Promise.resolve(raceApp2.request(path, {
          method: "POST",
          body: raw,
          headers: { "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce, "x-archway-signature": signShopifyShellRequest(SECRET, { path, timestamp, nonce, body: raw }) },
        })).then(async (r) => ({ status: r.status, json: await r.json() }));
        await new Promise((r) => setTimeout(r, 40));
      },
    });
    const orderRaw2 = JSON.stringify({ ...raceShop, installationGeneration: 2, topic: "orders/paid", body: order("7002", { checkout_token: "tok-7002", note_attributes: cart("marketing"), order_status_url: `https://${raceShop.shopDomain}/orders/x/authenticate?key=k` }) });
    const ts2 = String(Math.floor(Date.now() / 1000));
    const nonce2 = randomBytes(16).toString("hex");
    const res2 = await raceApp2.request(orderPath, {
      method: "POST",
      body: orderRaw2,
      headers: { "content-type": "application/json", "x-archway-timestamp": ts2, "x-archway-nonce": nonce2, "x-archway-signature": signShopifyShellRequest(SECRET, { path: orderPath, timestamp: ts2, nonce: nonce2, body: orderRaw2 }) },
    });
    await uninstallBox2.p;
    assert.equal(res2.status, 409);
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7002'", [raceWs])).length, 0, "trust-1 pixel observation must never retain an orphaned bridge order_attribution row");
    assert.equal((await rows("select 1 from attribution_links where workspace_id = $1 and anchor_hash = encode(sha256(convert_to('erasure:order:7002', 'UTF8')), 'hex')", [raceWs])).length, 0, "trust-1 pixel observation must not retain orphaned order 7002 links");
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7001'", [raceWs])).length, 1, "previously accepted order 7001 must remain untouched");

    // Scenario 3: Simulate interrupted cleanup leaving orphaned facts + links on the disabled shop; verify BOTH
    // retry-while-disabled AND background `pruneAttribution` reconcile them while preserving accepted order 7001!
    await rows(
      `insert into order_attribution (workspace_id, order_id, scope, visitor_id, touches, click_ids, order_hash, ordered_at, received_at)
       values ($1, '7003', 'marketing', 'v-7003', '[]'::jsonb, '{}'::jsonb, encode(sha256(convert_to('erasure:order:7003', 'UTF8')), 'hex'), now(), now()),
              ($1, '7004', 'marketing', 'v-7004', '[]'::jsonb, '{}'::jsonb, encode(sha256(convert_to('erasure:order:7004', 'UTF8')), 'hex'), now(), now())`,
      [raceWs],
    );
    await rows(
      `insert into attribution_links (workspace_id, anchor_hash, key_hash, day)
       values ($1, encode(sha256(convert_to('erasure:order:7003', 'UTF8')), 'hex'), 'k-7003', current_date),
              ($1, encode(sha256(convert_to('erasure:order:7004', 'UTF8')), 'hex'), 'k-7004', current_date)`,
      [raceWs],
    );
    const retryDisabled = await post("order-event", { ...raceShop, installationGeneration: 2, topic: "orders/paid", body: order("7003", { note_attributes: cart("marketing"), order_status_url: `https://${raceShop.shopDomain}/orders/x/authenticate?key=k` }) });
    assert.equal(retryDisabled.status, 409);
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7003'", [raceWs])).length, 0, "retry while disabled must reconcile orphaned order 7003");
    assert.equal((await rows("select 1 from attribution_links where workspace_id = $1 and key_hash = 'k-7003'", [raceWs])).length, 0);

    const pruned = await pruneAttribution(t.deps, { factsBefore: new Date(0), refusalsBefore: new Date(0), batch: 100 });
    assert.ok(pruned.facts >= 1);
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7004'", [raceWs])).length, 0, "pruneAttribution must reconcile orphaned order 7004 on disabled shop");
    assert.equal((await rows("select 1 from attribution_links where workspace_id = $1 and key_hash = 'k-7004'", [raceWs])).length, 0);
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7001'", [raceWs])).length, 1, "accepted order 7001 must survive pruneAttribution");

    // Scenario 4: Fact savepoint fails (writing fallback cart links) AND shop uninstalls before purchase ingestion ->
    // fallback links are cleaned up immediately on deactivation!
    assert.equal((await post("provision", { ...raceShop, installationGeneration: 3 })).status, 200);
    await rows(`
      create or replace function fail_fact_7005() returns trigger as $$
      begin
        if new.order_id = '7005' then raise exception 'injected_fact_savepoint_failure'; end if;
        return new;
      end;
      $$ language plpgsql;
      drop trigger if exists trg_fail_fact_7005 on order_attribution;
      create trigger trg_fail_fact_7005 before insert on order_attribution
        for each row execute function fail_fact_7005();
    `);
    try {
      let uninstallTriggered3 = false;
      const uninstallBox3: { p?: Promise<unknown> } = {};
      const raceApp3 = createApp({
        ...t.deps,
        shopifyShellSecret: SECRET,
        attributionAfterRefusals: async () => {
          if (uninstallTriggered3) return;
          uninstallTriggered3 = true;
          const path = "/v1/host/shopify/shell/uninstall";
          const raw = JSON.stringify({ ...raceShop, installationGeneration: 3 });
          const timestamp = String(Math.floor(Date.now() / 1000));
          const nonce = randomBytes(16).toString("hex");
          uninstallBox3.p = Promise.resolve(raceApp3.request(path, {
            method: "POST",
            body: raw,
            headers: { "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce, "x-archway-signature": signShopifyShellRequest(SECRET, { path, timestamp, nonce, body: raw }) },
          })).then(async (r) => ({ status: r.status, json: await r.json() }));
          await new Promise((r) => setTimeout(r, 40));
        },
      });
      const orderRaw5 = JSON.stringify({ ...raceShop, installationGeneration: 3, topic: "orders/paid", body: order("7005", { checkout_token: "tok-7005", note_attributes: cart("marketing"), order_status_url: `https://${raceShop.shopDomain}/orders/x/authenticate?key=k` }) });
      const ts5 = String(Math.floor(Date.now() / 1000));
      const nonce5 = randomBytes(16).toString("hex");
      const res5 = await raceApp3.request(orderPath, {
        method: "POST",
        body: orderRaw5,
        headers: { "content-type": "application/json", "x-archway-timestamp": ts5, "x-archway-nonce": nonce5, "x-archway-signature": signShopifyShellRequest(SECRET, { path: orderPath, timestamp: ts5, nonce: nonce5, body: orderRaw5 }) },
      });
      await uninstallBox3.p;
      assert.equal(res5.status, 409);
      assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7005'", [raceWs])).length, 0);
      assert.equal((await rows("select 1 from attribution_links where workspace_id = $1 and anchor_hash in (encode(sha256(convert_to('erasure:order:7005', 'UTF8')), 'hex'), encode(sha256(convert_to('erasure:checkout:tok-7005', 'UTF8')), 'hex'))", [raceWs])).length, 0, "fallback links from failed fact savepoint must be removed on deactivation");
    } finally {
      await rows("drop trigger if exists trg_fail_fact_7005 on order_attribution; drop function if exists fail_fact_7005();");
    }

    // Scenario 5: Interrupted cleanup leaving ONLY fallback links (no fact!) -> reconciled by BOTH pruneAttribution
    // AND shop reactivation (`provision` before prune)!
    await rows(
      `insert into attribution_links (workspace_id, anchor_hash, key_hash, day)
       values ($1, encode(sha256(convert_to('erasure:order:7006', 'UTF8')), 'hex'), 'k-fb-7006', current_date),
              ($1, encode(sha256(convert_to('erasure:checkout:tok-7006', 'UTF8')), 'hex'), 'k-fb-7006', current_date)`,
      [raceWs],
    );
    const prunedFallback = await pruneAttribution(t.deps, { factsBefore: new Date(0), refusalsBefore: new Date(0), batch: 100 });
    assert.ok(prunedFallback.links >= 2);
    assert.equal((await rows("select 1 from attribution_links where workspace_id = $1 and key_hash = 'k-fb-7006'", [raceWs])).length, 0, "pruneAttribution must clean up recent orphaned fallback-only links on disabled shop");

    // Re-seed an orphaned fact + fallback link on disabled shop and reactivate via `provision` BEFORE prune -> cleaned on reactivation!
    await rows(
      `insert into order_attribution (workspace_id, order_id, scope, visitor_id, touches, click_ids, order_hash, ordered_at, received_at)
       values ($1, '7007', 'marketing', 'v-7007', '[]'::jsonb, '{}'::jsonb, encode(sha256(convert_to('erasure:order:7007', 'UTF8')), 'hex'), now(), now())`,
      [raceWs],
    );
    await rows(
      `insert into attribution_links (workspace_id, anchor_hash, key_hash, day)
       values ($1, encode(sha256(convert_to('erasure:order:7007', 'UTF8')), 'hex'), 'k-reprov-7007', current_date),
              ($1, encode(sha256(convert_to('erasure:order:7008', 'UTF8')), 'hex'), 'k-reprov-7008', current_date)`,
      [raceWs],
    );
    assert.equal((await post("provision", { ...raceShop, installationGeneration: 4 })).status, 200);
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7007'", [raceWs])).length, 0, "reactivation via provision must reconcile orphaned fact 7007");
    assert.equal((await rows("select 1 from attribution_links where workspace_id = $1 and key_hash in ('k-reprov-7007', 'k-reprov-7008')", [raceWs])).length, 0, "reactivation via provision must reconcile orphaned links");
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7001'", [raceWs])).length, 1, "accepted order 7001 must survive reactivation reconciliation");

    // Scenario 6: Multi-page backlog (> PRUNE_PAGE = 500) of orphaned facts (501) AND fallback links (504) on a
    // disabled shop must be drained completely by `provision` before reactivation clears `disabledAt`.
    assert.equal((await post("uninstall", { ...raceShop, installationGeneration: 4 })).status, 200);
    await rows(
      `insert into order_attribution (workspace_id, order_id, scope, visitor_id, touches, click_ids, order_hash, ordered_at, received_at)
       select $1, '80' || lpad(g::text, 4, '0'), 'marketing', 'v-bulk-' || g, '[]'::jsonb, '{}'::jsonb,
              encode(sha256(convert_to('erasure:order:80' || lpad(g::text, 4, '0'), 'UTF8')), 'hex'), now(), now()
       from generate_series(1, 501) as g`,
      [raceWs],
    );
    await rows(
      `insert into attribution_links (workspace_id, anchor_hash, key_hash, day)
       select $1, encode(sha256(convert_to('erasure:order:90' || lpad(g::text, 4, '0'), 'UTF8')), 'hex'),
              'k-bulk-fb-' || g, current_date
       from generate_series(1, 504) as g`,
      [raceWs],
    );
    assert.equal((await post("provision", { ...raceShop, installationGeneration: 5 })).status, 200);
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id like '80%'", [raceWs])).length, 0, "provision must drain all 501 orphaned facts across multiple pages");
    assert.equal((await rows("select 1 from attribution_links where workspace_id = $1 and key_hash like 'k-bulk-fb-%'", [raceWs])).length, 0, "provision must drain all 504 orphaned fallback links across multiple pages");
    assert.equal((await rows("select 1 from order_attribution where workspace_id = $1 and order_id = '7001'", [raceWs])).length, 1, "accepted order 7001 must survive multi-page reactivation drain");
  });
});
