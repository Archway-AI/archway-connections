import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.ts";
import { pruneOnce } from "../src/lifecycle.ts";
import { Metrics, renderMetrics } from "../src/metrics.ts";
import { runShopifyErasures } from "../src/sources/shopify-shell-erasure.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { createTestApp, type TestApp } from "./helpers.ts";

const SECRET = "shopify-shell-test-secret-0123456789abcdef";
const PREFIX = "/v1/host/shopify/shell";
const A = { shopId: "1001", shopDomain: "alpha-store.myshopify.com" };
const B = { shopId: "1002", shopDomain: "beta-store.myshopify.com" };
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const INSTALLED = 1;
const REINSTALLED = 2;

const order = (id: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "__ID__", number: 1, order_number: 1001, currency: "USD", total_price: "25.00", processed_at: minutesAgo(1),
    email: "buyer@example.com", customer: { id: 7001, email: "buyer@example.com" },
    order_status_url: "https://alpha-store.myshopify.com/orders/x/authenticate?key=order-access-key",
    line_items: [{ product_id: 5, variant_id: 6, quantity: 1, price: "25.00" }], ...over,
  }).replace('"__ID__"', id);

const transaction = (orderId: string, transactionId: string, over: { kind?: string; status?: string } = {}) =>
  `{"id":${transactionId},"order_id":${orderId},"kind":"${over.kind ?? "refund"}","status":"${over.status ?? "success"}","amount":"5.00","currency":"USD","processed_at":"${minutesAgo(1)}"}`;

describe("Shopify app bridge", () => {
  let t: TestApp;
  let app: ReturnType<typeof createApp>;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    app = createApp({ ...t.deps, shopifyShellSecret: SECRET, shopifyAppProfiles: true });
  });
  after(() => t.drop());

  const post = async (action: string, body: unknown, o: { secret?: string; timestamp?: number; nonce?: string; on?: typeof app } = {}) => {
    const path = `${PREFIX}/${action}`;
    // Every action but customer redaction/data-request names the installation it is about.
    const sent = action === "redact-customer" || action === "data-request" ? body : { installationGeneration: INSTALLED, ...(body as object) };
    const raw = JSON.stringify(sent);
    const timestamp = String(o.timestamp ?? Math.floor(Date.now() / 1000));
    const nonce = o.nonce ?? randomBytes(16).toString("hex");
    const signature = signShopifyShellRequest(o.secret ?? SECRET, { path, timestamp, nonce, body: raw });
    const res = await (o.on ?? app).request(path, {
      method: "POST", body: raw,
      headers: { "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce, "x-archway-signature": signature },
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, string | number> };
  };
  const paid = (s: typeof A, body: string) => post("order-event", { ...s, topic: "orders/paid", body });
  const refunded = (s: typeof A, body: string) => post("order-event", { ...s, topic: "order_transactions/create", body });
  const rows = async (sql: string, params: unknown[] = []) => (await t.pool.query(sql, params)).rows;
  const eventsOf = (s: typeof A) =>
    rows(
      `select e.event_id, e.event_name, e.consent_scope, e.occurred_at, e.payload from events e
       join shopify_shops h on h.workspace_id = e.workspace_id where h.shop_id = $1 order by e.event_id`,
      [s.shopId],
    );
  const workspaceOf = async (s: typeof A) => (await rows("select workspace_id from shopify_shops where shop_id = $1", [s.shopId]))[0]?.workspace_id as string;

  it("is off when the secret is unset", async () => {
    const res = await post("provision", A, { on: createApp(t.deps) });
    assert.equal(res.status, 404);
  });

  it("refuses a bad signature, a stale signature, a replay and another path's signature", async () => {
    assert.equal((await post("provision", A, { secret: "x".repeat(40) })).status, 401);
    assert.equal((await post("provision", A, { timestamp: Math.floor(Date.now() / 1000) - 600 })).json.error, "stale_timestamp");
    const fixed = { timestamp: Math.floor(Date.now() / 1000), nonce: "a".repeat(32) };
    assert.equal((await post("uninstall", A, fixed)).status, 200);
    assert.equal((await post("uninstall", A, fixed)).json.error, "replayed_request");
    assert.equal((await rows("select * from shopify_shops")).length, 0);
    assert.equal((await post("nothing-here", A)).status, 404);
  });

  it("answers an order for a store with no workspace with an error and stores nothing", async () => {
    const res = await paid(A, order("500"));
    assert.equal(res.status, 404);
    assert.equal(res.json.error, "shop_not_provisioned");
    assert.equal((await rows("select * from events")).length, 0);
  });

  it("provisions one workspace and source per shop, repeatably and under concurrency", async () => {
    const results = await Promise.all([post("provision", A), post("provision", A), post("provision", A)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
    assert.equal(new Set(results.map((r) => r.json.workspaceId)).size, 1);
    assert.equal((await post("provision", B)).json.status, "created");
    assert.equal((await rows("select * from workspaces")).length, 2);
    assert.deepEqual(await rows("select kind, name, default_consent_scope from sources where workspace_id = $1 order by name", [await workspaceOf(A)]), [
      { kind: "engine", name: "__archway_shopify_app", default_consent_scope: "unknown" },
      { kind: "pixel", name: "__archway_shopify_pixel", default_consent_scope: "unknown" },
    ]);
  });

  it("never adopts a workspace it did not create", async () => {
    const made = await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "manual", name: "manual", shop_domain: "manual.myshopify.com" } });
    assert.equal(made.status, 201);
    const res = await post("provision", { shopId: "1003", shopDomain: "manual.myshopify.com" });
    assert.equal(res.status, 409);
    assert.equal(res.json.error, "workspace_conflict");
    assert.equal((await rows("select * from sources where workspace_id = $1", [made.json.id])).length, 0);
  });

  it("keeps two stores apart", async () => {
    assert.equal((await paid(A, order("900"))).status, 200);
    assert.equal((await paid(B, order("900", { total_price: "40.00" }))).status, 200);
    const [a, b] = [await eventsOf(A), await eventsOf(B)];
    assert.deepEqual(a.map((e) => [e.event_id, e.payload.properties.value_minor]), [["purchase_900", 2500]]);
    assert.equal(a[0]!.payload.properties.order_number, "1001", "the number the merchant sees, not Shopify's own count");
    assert.deepEqual(b.map((e) => [e.event_id, e.payload.properties.value_minor]), [["purchase_900", 4000]]);
  });

  it("accepts a delivery ten minutes late, keeps the order's own date, and does not mark the buyer consented", async () => {
    const processedAt = minutesAgo(10);
    const res = await paid(A, order("901", { processed_at: processedAt }));
    assert.equal(res.json.status, "accepted");
    const row = (await eventsOf(A)).find((e) => e.event_id === "purchase_901")!;
    assert.equal(row.occurred_at.toISOString(), processedAt);
    assert.equal(row.consent_scope, "unknown");
    const stored = JSON.stringify(row.payload);
    assert.ok(!stored.includes("buyer@example.com"), "identity is gated without consent");
    assert.ok(!stored.includes("order-access-key"), "the order status URL is not stored");
    const old = await paid(A, order("902", { processed_at: "2026-01-02T03:04:05.000Z" }));
    assert.equal(old.json.status, "accepted", "the order date never decides freshness");
  });

  it("stores one event for a duplicate delivery", async () => {
    const body = order("903");
    assert.equal((await paid(A, body)).json.status, "accepted");
    assert.equal((await paid(A, body)).json.status, "duplicate");
    assert.equal((await eventsOf(A)).filter((e) => e.event_id === "purchase_903").length, 1);
  });

  it("keeps large numeric IDs exactly, for a paid order and its refund", async () => {
    const id = "9007199254740993";
    assert.equal((await paid(A, order(id))).json.status, "accepted");
    assert.equal((await refunded(A, transaction(id, "9007199254740995"))).json.status, "accepted");
    const stored = (await eventsOf(A)).filter((e) => e.event_id.includes(id));
    assert.deepEqual(stored.map((e) => [e.event_id, e.event_name, e.payload.properties.value_minor]), [
      [`purchase_${id}`, "purchase", 2500],
      [`refund_${id}_9007199254740995`, "refund", 500],
    ]);
  });

  it("refuses topics other than a paid order and a refund, and records a payload that does not map", async () => {
    assert.equal((await post("order-event", { ...A, topic: "customers/create", body: "{}" })).status, 400);
    const res = await paid(A, '{"currency":"USD"}');
    assert.equal(res.status, 200);
    assert.equal(res.json.code, "unmapped_payload");
    assert.equal((await rows("select * from engine_rejections where code = 'unmapped_payload'")).length, 1);
  });

  it("counts a refund only once its transaction has settled", async () => {
    await paid(A, order("950"));
    for (const [n, over] of [["1", { status: "failure" }], ["2", { status: "pending" }], ["3", { kind: "sale" }]] as const) {
      assert.equal((await refunded(A, transaction("950", n, over))).json.status, "ignored");
    }
    // The same transaction, announced again when it settles.
    const settled = transaction("950", "2");
    assert.equal((await refunded(A, settled)).json.status, "accepted");
    assert.equal((await refunded(A, settled)).json.status, "duplicate");
    assert.deepEqual((await eventsOf(A)).filter((e) => e.event_id.startsWith("refund_950_")).map((e) => e.event_id), ["refund_950_2"]);
  });

  it("refuses one store's signed body sent as another store", async () => {
    const named = order("960", { order_status_url: `https://alpha-store.myshopify.com/${A.shopId}/orders/x/authenticate?key=k` });
    assert.equal((await paid(B, named)).json.error, "order_shop_mismatch", "the status URL names the other shop");
    assert.equal((await paid(A, named)).json.status, "accepted");
    const unnamed = transaction("960", "77");
    assert.equal((await refunded(A, unnamed)).json.status, "accepted");
    assert.equal((await refunded(B, unnamed)).json.error, "order_shop_mismatch", "a body already seen for the other shop");
    assert.ok(!(await eventsOf(B)).some((e) => e.event_id.includes("960")));
  });

  it("disables on uninstall and enables again on reinstall", async () => {
    assert.equal((await post("uninstall", B)).status, 200);
    const refused = await paid(B, order("904"));
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error, "source_disabled");
    // Another app process still holding the uninstalled installation must not enable it.
    assert.equal((await post("provision", B)).json.error, "stale_installation");
    assert.equal((await paid(B, order("904"))).json.error, "source_disabled");
    assert.equal((await post("provision", { ...B, installationGeneration: REINSTALLED })).status, 200);
    assert.equal((await paid(B, order("904"))).json.status, "accepted");
  });

  it("does not store an order that arrives while an uninstall is committing", async () => {
    const holder = await t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("update sources set disabled_at = now() where workspace_id = $1", [await workspaceOf(B)]);
      const delivery = paid(B, order("905"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await holder.query("commit");
      assert.equal((await delivery).json.error, "source_disabled");
    } finally {
      holder.release();
    }
    assert.equal((await eventsOf(B)).filter((e) => e.event_id === "purchase_905").length, 0);
    await post("provision", { ...B, installationGeneration: 3 });
  });

  it("limits by shop, so one busy store does not stop another", async () => {
    const C = { shopId: "1004", shopDomain: "gamma-store.myshopify.com" };
    await post("provision", C);
    await t.pool.query("update sources set rate_limit_per_minute = 1 where workspace_id = $1", [await workspaceOf(C)]);
    assert.equal((await paid(C, order("1"))).status, 200);
    assert.equal((await paid(C, order("2"))).status, 429);
    assert.equal((await paid(A, order("906"))).status, 200);
  });

  it("stores a customer redaction, answers, and erases the orders stored without identity", async () => {
    assert.ok((await eventsOf(A)).some((e) => e.event_id === "purchase_901"));
    const body = JSON.stringify({ customer: { id: 7001, email: "buyer@example.com" }, orders_to_redact: [901] });
    const res = await post("redact-customer", { ...A, body });
    assert.deepEqual([res.status, res.json.status], [200, "accepted"]);
    const stored = JSON.stringify(await rows("select * from shopify_erasures"));
    assert.ok(!stored.includes("buyer@example.com"), "the stored request is sealed");
    assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
    assert.ok(!(await eventsOf(A)).some((e) => e.event_id === "purchase_901"));
    assert.ok((await eventsOf(B)).length > 0);
    assert.equal((await rows("select * from shopify_erasures where first_pass_at is null")).length, 0);
    assert.equal((await post("redact-customer", { shopId: "4040", shopDomain: "none.myshopify.com", body })).json.status, "skipped_unknown_shop");
  });

  const later = (minutes: number) => ({ now: () => new Date(Date.now() + minutes * 60_000) });
  /** A copy outside Postgres that records what it was asked, and can fail or stop half way. */
  const fakeSink = () => {
    const calls: unknown[] = [];
    const state = { failing: false, gate: undefined as Promise<void> | undefined, entered: () => {} };
    const step = async () => {
      state.entered();
      await state.gate;
      if (state.failing) throw new Error("sink down");
    };
    const deps = {
      ...t.deps,
      erasureSinks: [{
        name: "fake",
        erase: async (input: { orderIds?: readonly string[] }) => { await step(); calls.push(input.orderIds); },
        eraseWorkspace: async () => { await step(); calls.push("workspace"); },
      }],
    };
    return { calls, state, deps };
  };

  for (const [when, shopId] of [["before", "1031"], ["after", "1032"]] as const) {
    it(`nets a buyer-currency refund when the consented browser event arrives ${when} the order`, async () => {
      const shop = { shopId, shopDomain: `consent-${when}.myshopify.com` };
      await post("provision", shop);
      const slug = (await rows("select w.slug from workspaces w join shopify_shops h on h.workspace_id = w.id where h.shop_id = $1", [shopId]))[0]!.slug;
      const web = await t.call("POST", `/admin/v1/workspaces/${slug}/sources`, { admin: true, body: { kind: "http", name: "web", default_consent_scope: "unknown" } });
      const browser = () => t.call("POST", "/v1/track", { key: web.json.write_key, body: {
        event_id: `web_${shopId}`, event_name: "purchase", source: "web", occurred_at: minutesAgo(1),
        identity: { user_id: "7001" }, consent: { scope: "marketing" },
        properties: { order_id: shopId, currency: "EUR", value_minor: 300 },
      } });
      if (when === "before") assert.equal((await browser()).status, 202);
      await paid(shop, order(shopId, {
        total_price: "4.00", order_status_url: undefined,
        total_price_set: { shop_money: { amount: "4.00", currency_code: "USD" }, presentment_money: { amount: "3.00", currency_code: "EUR" } },
      }));
      if (when === "after") assert.equal((await browser()).status, 202);
      await refunded(shop, `{"id":${shopId}9,"order_id":${shopId},"kind":"refund","status":"success","amount":"1.50","currency":"EUR","processed_at":"${new Date().toISOString()}"}`);
      const scores = await t.call("POST", `/admin/v1/workspaces/${slug}/cdp/scores/compute`, { admin: true, body: { currency: "USD" } });
      assert.deepEqual([scores.json.calibration.gamma, scores.json.unconvertedRefunds], [100, 0], scores.text);
    });
  }

  for (const [when, shopId] of [["before", "1041"], ["after", "1042"]] as const) {
    it(`stores the entered discount codes, without an email address, when the consented pixel checkout arrives ${when} the order`, async () => {
      const shop = { shopId, shopDomain: `codes-${when}.myshopify.com` };
      const { publishableKey } = (await post("provision", shop)).json.pixel as unknown as { publishableKey: string };
      const token = `tok-codes-${when}`;
      const pixel = async () => {
        const res = await app.request("/v1/batch", { method: "POST", body: JSON.stringify({ writeKey: publishableKey, events: [{
          event_id: `purchase_${shopId}`, event_name: "checkout_completed", occurred_at: minutesAgo(1), clientId: "browser-codes",
          consent: { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" },
          data: { checkout: { token, currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: shopId } } },
        }] }) });
        assert.equal(res.status, 202, await res.text());
      };
      const stored = async () => (await eventsOf(shop)).find((e) => e.event_id === `purchase_${shopId}` && e.payload.properties.items?.length)!;
      // As in the samples of https://shopify.dev/docs/api/admin-rest/latest/resources/order (retrieved 2026-12-24).
      const long = "L".repeat(200);
      const body = order(shopId, {
        checkout_token: token, order_status_url: undefined,
        discount_applications: ["buyer@example.com", long, "TenOff"].map((code) => ({ type: "discount_code", code }))
          .concat({ type: "manual", code: "STAFF" }),
      });
      const codes = { coupon: "TenOff", discount_codes: [long, "TenOff"] };
      if (when === "before") await pixel();
      assert.equal((await paid(shop, body)).json.status, "accepted");
      if (when === "after") {
        const unconsented = await stored();
        assert.equal(unconsented.consent_scope, "unknown");
        const { coupon, discount_codes, value_minor, order_total_minor } = unconsented.payload.properties;
        assert.deepEqual({ coupon, discount_codes, value_minor, order_total_minor }, { ...codes, value_minor: 2500, order_total_minor: 2500 });
        await pixel();
      }
      const merged = await stored();
      assert.equal(merged.consent_scope, "marketing", "the pixel completed the order");
      assert.deepEqual({ coupon: merged.payload.properties.coupon, discount_codes: merged.payload.properties.discount_codes }, codes);
    });
  }

  it("keeps a redaction until the copies outside Postgres are erased", async () => {
    const { calls, state, deps } = fakeSink();
    const D = { shopId: "1005", shopDomain: "delta-store.myshopify.com" };
    await post("provision", D);
    // Order 31337 is not in Postgres, as after retention pruning.
    await post("redact-customer", { ...D, body: JSON.stringify({ customer: {}, orders_to_redact: [31337] }) });
    state.failing = true;
    assert.deepEqual(await runShopifyErasures(deps), { done: 0, failed: 1 });
    assert.deepEqual(await runShopifyErasures(deps), { done: 0, failed: 0 }, "it backs off");
    state.failing = false;
    assert.deepEqual(await runShopifyErasures({ ...deps, ...later(2) }), { done: 1, failed: 0 });
    assert.deepEqual(calls, [["31337"]]);
  });

  it("sweeps the copies outside Postgres again, after writers that were already running", async () => {
    const { calls, state, deps } = fakeSink();
    const H = { shopId: "1019", shopDomain: "swept-store.myshopify.com" };
    await runShopifyErasures({ ...deps, ...later(60) }); // sweeps left by earlier tests
    calls.length = 0;
    await post("provision", H);
    await post("redact-customer", { ...H, body: JSON.stringify({ customer: {}, orders_to_redact: [5] }) });
    await post("redact-shop", H);
    assert.deepEqual(await runShopifyErasures(deps), { done: 2, failed: 0 });
    assert.equal(await workspaceOf(H), undefined);
    const first = calls.splice(0);
    // A copy written now, by a worker that held a claimed batch, is only removed by the next pass.
    assert.deepEqual(await runShopifyErasures({ ...deps, ...later(20) }), { done: 0, failed: 0 });
    assert.match(await renderMetrics(t.db, new Metrics()), /^connections_shopify_erasures_pending 0$/m);
    state.failing = true;
    assert.deepEqual(await runShopifyErasures({ ...deps, ...later(31) }), { done: 1, failed: 1 }, "the redaction of a gone store has nothing left");
    assert.match(await renderMetrics(t.db, new Metrics()), /^connections_shopify_erasures_pending 1$/m);
    state.failing = false;
    assert.deepEqual(await runShopifyErasures({ ...deps, ...later(120) }), { done: 1, failed: 0 });
    assert.ok(first.includes("workspace") && calls.includes("workspace"));
    assert.deepEqual(await rows("select * from shopify_erasures where shop_id = $1", [H.shopId]), []);
  });

  it("keeps an order whose discount code breaks the workspace's tracking plan", async () => {
    const shop = { shopId: "1043", shopDomain: "codes-plan.myshopify.com" };
    await post("provision", shop);
    const plan = await t.call("PUT", `/admin/v1/workspaces/${await workspaceOf(shop)}/tracking-plans`, { admin: true, body: {
      name: "codes", enforcement_mode: "quarantine", rules: { events: { purchase: { properties: { coupon: { enum: ["WELCOME10"] }, discount_codes: { type: "string" } } } } },
    } });
    assert.equal(plan.status, 200, plan.text);
    const sent = await paid(shop, order("1043", { order_status_url: undefined, discount_applications: [{ type: "discount_code", code: "OTHER5" }] }));
    assert.equal(sent.json.status, "accepted");
    const { coupon, discount_codes, value_minor } = (await eventsOf(shop)).find((e) => e.event_id === "purchase_1043")!.payload.properties;
    assert.deepEqual({ coupon, discount_codes, value_minor }, { coupon: undefined, discount_codes: undefined, value_minor: 2500 });
  });

  it("sweeps only the copies for a customer, so a newer order from the same buyer stays", async () => {
    const { calls, deps } = fakeSink();
    const J = { shopId: "1020", shopDomain: "lambda-store.myshopify.com" };
    await post("provision", J);
    await post("redact-customer", { ...J, body: JSON.stringify({ customer: { id: 7001 }, orders_to_redact: [61] }) });
    await runShopifyErasures({ ...deps, ...later(60) });
    const receipts = async () => (await rows("select count(*)::int as n from erasure_receipts where workspace_id = $1", [await workspaceOf(J)]))[0]!.n;
    const before = await receipts();
    await paid(J, order("62", { order_status_url: undefined }));
    calls.length = 0;
    await runShopifyErasures({ ...deps, ...later(120) });
    assert.ok(calls.some((ids) => Array.isArray(ids) && ids.includes("61")), JSON.stringify(calls));
    assert.ok((await eventsOf(J)).some((e) => e.event_id === "purchase_62"));
    assert.equal(await receipts(), before);
    assert.deepEqual(await rows("select * from shopify_erasures where shop_id = $1", [J.shopId]), []);
  });

  it("takes no provision or order while a store is being erased, and works again afterwards", async () => {
    const { state, deps } = fakeSink();
    const E = { shopId: "1006", shopDomain: "epsilon-store.myshopify.com" };
    const first = (await post("provision", E)).json.workspaceId;
    await post("uninstall", E);
    await t.pool.query("insert into destinations (workspace_id, type, name, enabled) values ($1, 'ga4', 'ga4', true)", [first]);
    assert.equal((await post("redact-shop", E)).json.status, "accepted");
    assert.deepEqual(await rows("select enabled from destinations where workspace_id = $1", [first]), [{ enabled: false }]);

    let open!: () => void;
    state.gate = new Promise<void>((resolve) => { open = resolve; });
    const inSink = new Promise<void>((resolve) => { state.entered = resolve; });
    const erasure = runShopifyErasures(deps);
    await inSink;
    // The reported sequence: erasure paused in the copy, then the store is installed again and sells.
    const reinstalled = { ...E, installationGeneration: REINSTALLED };
    for (const res of [await post("provision", reinstalled), await paid(reinstalled, order("31"))]) {
      assert.deepEqual([res.status, res.json.error], [503, "shop_erasing"]);
    }
    assert.equal((await post("redact-shop", E)).json.status, "accepted", "a repeated request adds nothing");
    open();
    assert.deepEqual(await erasure, { done: 1, failed: 0 });

    const again = await post("provision", reinstalled);
    assert.equal(again.json.status, "created");
    assert.notEqual(again.json.workspaceId, first);
    assert.equal((await paid(reinstalled, order("31"))).json.status, "accepted");
    assert.deepEqual(await runShopifyErasures(deps), { done: 0, failed: 0 });
    assert.equal((await eventsOf(E)).length, 1);
  });

  it("resumes an erasure whose process died", async () => {
    const { deps, state } = fakeSink();
    const F = { shopId: "1007", shopDomain: "zeta-store.myshopify.com" };
    await post("provision", F);
    await post("redact-shop", F);
    state.gate = new Promise<void>(() => {});
    const inSink = new Promise<void>((resolve) => { state.entered = resolve; });
    void runShopifyErasures(deps);
    await inSink;
    assert.deepEqual(await runShopifyErasures(t.deps), { done: 0, failed: 0 }, "the lease holds");
    assert.deepEqual(await runShopifyErasures({ ...t.deps, ...later(20) }), { done: 1, failed: 0 });
    assert.equal(await workspaceOf(F), undefined);
    assert.equal((await post("provision", F)).json.status, "created");
  });

  it("refuses an uninstall or a redaction about an earlier installation", async () => {
    const G = { shopId: "1008", shopDomain: "eta-store.myshopify.com" };
    await post("provision", G);
    const newer = { ...G, installationGeneration: REINSTALLED };
    // The first order of the new installation asks to be provisioned, which records it.
    assert.equal((await paid(newer, order("41"))).json.error, "shop_not_provisioned");
    await post("provision", newer);
    assert.equal((await post("provision", G)).json.error, "stale_installation");
    for (const action of ["uninstall", "redact-shop"]) {
      assert.equal((await post(action, G)).json.error, "stale_installation");
    }
    assert.equal((await paid(newer, order("41"))).json.status, "accepted");
    assert.equal((await rows("select * from shopify_erasures where first_pass_at is null")).length, 0);
  });

  it("keeps a store disabled when the uninstalled installation was never announced", async () => {
    const H = { shopId: "1009", shopDomain: "theta-store.myshopify.com" };
    await post("provision", H);
    const newer = { ...H, installationGeneration: REINSTALLED };
    assert.equal((await post("uninstall", newer)).status, 200);
    assert.equal((await post("provision", newer)).json.error, "stale_installation");
    assert.equal((await paid(H, order("51"))).json.error, "source_disabled");
    assert.equal((await post("provision", { ...H, installationGeneration: 3 })).status, 200);
    for (const installationGeneration of [0, 1.5, "1", undefined]) {
      assert.equal((await post("provision", { ...H, installationGeneration })).status, 400, String(installationGeneration));
    }
  });

  it("reports unfinished erasures to operators", async () => {
    const gauges = async (now: Date) => (await renderMetrics(t.deps.db, new Metrics(), now)).match(/^connections_shopify_erasure\S* \S+$/gm);
    assert.deepEqual(await gauges(new Date()), ["connections_shopify_erasures_pending 0", "connections_shopify_erasure_oldest_age_seconds 0"]);
    const I = { shopId: "1010", shopDomain: "iota-store.myshopify.com" };
    await post("provision", I);
    await post("redact-shop", I);
    const [pending, age] = (await gauges(new Date(Date.now() + 3_600_000)))!;
    assert.equal(pending, "connections_shopify_erasures_pending 1");
    assert.ok(Number(age!.split(" ")[1]) >= 3599, age);
    await runShopifyErasures(t.deps);
  });

  it("prunes order body hashes only after Shopify has long stopped retrying", async () => {
    const held = async () => (await rows("select 1 from shopify_order_bodies")).length;
    const before = await held();
    assert.ok(before > 0);
    const days = (n: number) => ({ ...t.deps, ...later(n * 24 * 60) });
    await pruneOnce(days(29));
    assert.equal(await held(), before);
    await pruneOnce(days(31), undefined, { batch: 1 });
    assert.equal(await held(), 0);
  });

  it("keeps a paid order that has more lines, longer text or worse characters than an event takes", async () => {
    const line = (i: number) => ({ product_id: 1000 + i, variant_id: 2000 + i, sku: `SKU-${i}`, title: `Item ${i}`, quantity: 1, price: "1.00" });
    const lines = Array.from({ length: 250 }, (_, i) => line(i));
    const nul = String.fromCharCode(0);
    const half = String.fromCharCode(0xd800);
    Object.assign(lines[0]!, { title: `${"x".repeat(511)}\u{1f600}`, sku: "s".repeat(200) });
    Object.assign(lines[1]!, { title: `Bad${nul}name${half}`, quantity: 5_000_000 });
    const body = order("8801", {
      total_price: "250.00", line_items: lines, email: `${"e".repeat(330)}@example.com`,
      customer: { id: 7001, first_name: `Jo${nul}${"o".repeat(150)}`, last_name: `Smith${half}` },
    });
    const res = await paid(A, body);
    assert.equal(res.status, 200);
    assert.equal(res.json.status, "accepted", JSON.stringify(res.json));
    const [stored] = (await eventsOf(A)).filter((e) => e.event_id === "purchase_8801");
    const { properties } = stored.payload;
    assert.equal(properties.value_minor, 25000);
    assert.equal(properties.order_total_minor, 25000);
    assert.equal(properties.items.length, 200);
    assert.equal(properties.items_truncated, true);
    assert.equal(properties.items_total, 250);
    assert.equal(properties.items[0].name, "x".repeat(511), "no half of a pair is left");
    assert.equal(properties.items[0].sku, undefined, "a cut SKU would name another");
    assert.equal(properties.items[1].name, "Badname\ufffd");
    assert.equal(properties.items[1].quantity, 100_000);
    const refund = await refunded(A, transaction("8801", "88011"));
    assert.equal(refund.json.status, "accepted", JSON.stringify(refund.json));
  });

  it("writes an alertable line, with no buyer data, for every order or refund it rejects", async () => {
    const lines: Record<string, unknown>[] = [];
    const on = createApp({ ...t.deps, shopifyShellSecret: SECRET, log: (line) => lines.push(line) });
    const send = (topic: string, body: string) => post("order-event", { ...A, topic, body }, { on });
    const rejected = () => lines.filter((l) => l.msg === "shopify_order_rejected");
    const unpriced = await send("orders/paid", order("8802", { total_price: "not money" }));
    assert.equal(unpriced.json.status, "rejected");
    const mixed = await send("order_transactions/create", `{"id":88021,"order_id":8802,"kind":"refund","status":"success","amount":"-5.00","currency":"USD"}`);
    assert.equal(mixed.json.status, "rejected");
    assert.equal((await send("orders/paid", "not json")).status, 400);
    assert.deepEqual(rejected().map((l) => [l.level, l.shopId, l.topic, l.code]), [
      ["error", A.shopId, "orders/paid", "invalid_event"],
      ["error", A.shopId, "order_transactions/create", "refund_invalid_amount"],
      ["error", A.shopId, "orders/paid", "invalid_order_body"],
    ]);
    assert.ok(!JSON.stringify(lines).includes("example.com"));
    assert.equal((await send("orders/paid", order("8803"))).json.status, "accepted");
    assert.equal(rejected().length, 3);
  });

  it("exports only the requested shopper's events across customer id and orders_requested, excluding other shoppers and other stores", async () => {
    const K = { shopId: "1091", shopDomain: "kappa-export.myshopify.com" };
    const L = { shopId: "1092", shopDomain: "lambda-export.myshopify.com" };
    await post("provision", K);
    await post("provision", L);

    await paid(K, order("91001", { customer: { id: 8801, email: "shopper-a@example.com" } }));
    await paid(K, order("91002", { customer: { id: 8802, email: "shopper-b@example.com" } }));
    await paid(L, order("91001", { customer: { id: 8801, email: "shopper-a@example.com" } }));

    const res = await post("data-request", {
      ...K,
      body: JSON.stringify({
        customer: { id: 8801, email: "shopper-a@example.com" },
        orders_requested: [91001],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, "ok");
    const exported = res.json.events as unknown as Array<{ eventId: string }>;
    assert.deepEqual(exported.map((e) => e.eventId), ["purchase_91001"]);
    assert.equal(res.json.truncated, false);

    // Unknown shop returns skipped_unknown_shop with empty events.
    const unknown = await post("data-request", {
      shopId: "40499",
      shopDomain: "unknown-export.myshopify.com",
      body: JSON.stringify({ customer: { id: 8801 }, orders_requested: [91001] }),
    });
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.json, { status: "skipped_unknown_shop", events: [], truncated: false });

    // Malformed body returns 400.
    assert.equal((await post("data-request", { ...K, body: "not-json" })).status, 400);

    // After redact-customer runs, data-request returns empty events for shopper A while shopper B & shop L stay intact.
    await post("redact-customer", {
      ...K,
      body: JSON.stringify({ customer: { id: 8801, email: "shopper-a@example.com" }, orders_to_redact: [91001] }),
    });
    await runShopifyErasures(t.deps);
    const afterRedact = await post("data-request", {
      ...K,
      body: JSON.stringify({ customer: { id: 8801, email: "shopper-a@example.com" }, orders_requested: [91001] }),
    });
    assert.equal(afterRedact.status, 200);
    assert.deepEqual(afterRedact.json.events, []);
    const otherShopRes = await post("data-request", {
      ...L,
      body: JSON.stringify({ customer: { id: 8801, email: "shopper-a@example.com" }, orders_requested: [91001] }),
    });
    assert.equal((otherShopRes.json.events as unknown as Array<{ eventId: string }>).length, 1);
  });

  it("erases a whole store and nothing else", async () => {
    const workspaceId = await workspaceOf(A);
    const before = (await eventsOf(B)).length;
    assert.equal((await post("redact-shop", A)).json.status, "accepted");
    await runShopifyErasures(t.deps);
    const tables = await rows("select table_name from information_schema.columns where column_name = 'workspace_id' and table_schema = 'public'");
    for (const { table_name } of tables) {
      assert.equal((await rows(`select 1 from "${table_name}" where workspace_id::text = $1 limit 1`, [workspaceId])).length, 0, table_name);
    }
    assert.equal((await rows("select 1 from workspaces where id = $1", [workspaceId])).length, 0);
    assert.equal((await rows("select 1 from shopify_order_bodies where shop_workspace_id = $1", [workspaceId])).length, 0);
    assert.equal((await eventsOf(B)).length, before);
    assert.equal((await post("redact-shop", A)).json.status, "skipped_unknown_shop");
    assert.equal((await post("provision", A)).json.status, "created");
  });
});
