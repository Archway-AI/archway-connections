import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { createTestApp, type TestApp } from "./helpers.ts";

const SECRET = "shopify-shell-test-secret-0123456789abcdef";
const PREFIX = "/v1/host/shopify/shell";
const A = { shopId: "1001", shopDomain: "alpha-store.myshopify.com" };
const B = { shopId: "1002", shopDomain: "beta-store.myshopify.com" };
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

const order = (id: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "__ID__", order_number: 1001, currency: "USD", total_price: "25.00", processed_at: minutesAgo(1),
    email: "buyer@example.com", customer: { id: 7001, email: "buyer@example.com" },
    order_status_url: "https://alpha-store.myshopify.com/1/orders/x/authenticate?key=order-access-key",
    line_items: [{ product_id: 5, variant_id: 6, quantity: 1, price: "25.00" }], ...over,
  }).replace('"__ID__"', id);

const refund = (orderId: string, refundId: string) =>
  `{"id":${refundId},"order_id":${orderId},"processed_at":"${minutesAgo(1)}","transactions":[{"kind":"refund","status":"success","amount":"5.00","currency":"USD"}]}`;

describe("Shopify app bridge", () => {
  let t: TestApp;
  let app: ReturnType<typeof createApp>;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    app = createApp({ ...t.deps, shopifyShellSecret: SECRET });
  });
  after(() => t.drop());

  const post = async (action: string, body: unknown, o: { secret?: string; timestamp?: number; nonce?: string; on?: typeof app } = {}) => {
    const path = `${PREFIX}/${action}`;
    const raw = JSON.stringify(body);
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
  const refunded = (s: typeof A, body: string) => post("order-event", { ...s, topic: "refunds/create", body });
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
    assert.deepEqual(await rows("select kind, name, default_consent_scope from sources where workspace_id = $1", [await workspaceOf(A)]), [
      { kind: "engine", name: "__archway_shopify_app", default_consent_scope: "unknown" },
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
    assert.equal((await refunded(A, refund(id, "9007199254740995"))).json.status, "accepted");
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

  it("disables on uninstall and enables again on reinstall", async () => {
    assert.equal((await post("uninstall", B)).status, 200);
    const refused = await paid(B, order("904"));
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error, "source_disabled");
    assert.equal((await post("provision", B)).status, 200);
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
    await post("provision", B);
  });

  it("limits by shop, so one busy store does not stop another", async () => {
    const C = { shopId: "1004", shopDomain: "gamma-store.myshopify.com" };
    await post("provision", C);
    await t.pool.query("update sources set rate_limit_per_minute = 1 where workspace_id = $1", [await workspaceOf(C)]);
    assert.equal((await paid(C, order("1"))).status, 200);
    assert.equal((await paid(C, order("2"))).status, 429);
    assert.equal((await paid(A, order("906"))).status, 200);
  });

  it("erases a customer's orders, including those stored without identity", async () => {
    assert.ok((await eventsOf(A)).some((e) => e.event_id === "purchase_901"));
    const body = JSON.stringify({ customer: { id: 7001, email: "buyer@example.com" }, orders_to_redact: [901] });
    const res = await post("redact-customer", { ...A, body });
    assert.equal(res.status, 200);
    assert.equal(res.json.order_events_deleted, 1);
    assert.ok(!(await eventsOf(A)).some((e) => e.event_id === "purchase_901"));
    assert.ok((await eventsOf(B)).length > 0);
    assert.equal((await post("redact-customer", { shopId: "4040", shopDomain: "none.myshopify.com", body })).json.status, "skipped_unknown_shop");
  });

  it("asks copies outside Postgres to erase by order number, and retries when one fails", async () => {
    const calls: unknown[] = [];
    let failing = true;
    const withSink = createApp({
      ...t.deps, shopifyShellSecret: SECRET,
      erasureSinks: [{
        name: "fake",
        erase: async (input) => {
          if (failing) throw new Error("sink down");
          calls.push(input.orderIds);
        },
        eraseWorkspace: async (workspaceId) => {
          if (failing) throw new Error("sink down");
          assert.equal((await rows("select 1 from workspaces where id = $1", [workspaceId])).length, 1, "the sink goes before Postgres");
          calls.push("workspace");
        },
      }],
    });
    const D = { shopId: "1005", shopDomain: "delta-store.myshopify.com" };
    await post("provision", D);
    // Order 31337 is not in Postgres, as after retention pruning.
    const body = JSON.stringify({ customer: {}, orders_to_redact: [31337] });
    assert.equal((await post("redact-customer", { ...D, body }, { on: withSink })).status, 500);
    failing = false;
    assert.equal((await post("redact-customer", { ...D, body }, { on: withSink })).status, 200);
    failing = true;
    assert.equal((await post("redact-shop", { ...D, confirmedNotLive: true }, { on: withSink })).status, 500);
    assert.ok(await workspaceOf(D), "a failed sink leaves the workspace for the retry");
    failing = false;
    assert.equal((await post("redact-shop", { ...D, confirmedNotLive: true }, { on: withSink })).status, 200);
    assert.deepEqual(calls, [["31337"], "workspace"]);
  });

  it("erases a whole uninstalled store and nothing else, and never an active one", async () => {
    const workspaceId = await workspaceOf(A);
    assert.equal((await post("redact-shop", { ...A, confirmedNotLive: false })).json.error, "shop_is_active");
    await post("uninstall", A);
    const before = (await eventsOf(B)).length;
    assert.equal((await post("redact-shop", { ...A, confirmedNotLive: false })).json.status, "redacted");
    const tables = await rows("select table_name from information_schema.columns where column_name = 'workspace_id' and table_schema = 'public'");
    for (const { table_name } of tables) {
      assert.equal((await rows(`select 1 from "${table_name}" where workspace_id::text = $1 limit 1`, [workspaceId])).length, 0, table_name);
    }
    assert.equal((await rows("select 1 from workspaces where id = $1", [workspaceId])).length, 0);
    assert.equal((await eventsOf(B)).length, before);
    assert.equal((await post("redact-shop", { ...A, confirmedNotLive: false })).json.status, "skipped_unknown_shop");
    assert.equal((await post("provision", A)).json.status, "created");
  });
});
