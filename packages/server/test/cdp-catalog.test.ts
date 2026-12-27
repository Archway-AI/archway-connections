import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH } from "@archwayai/connections-cdp";
import { validateDataGraphStorage } from "../src/cdp/data-graph.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const variant = (variant_id: string, over: Record<string, unknown> = {}) => ({ variant_id, title: `Variant ${variant_id}`, price_minor: 1000, currency: "USD", ...over });
const shoe = (variants: unknown[] = [variant("shoe-9", { sku: "SHOE-9", inventory_qty: 0 }), variant("shoe-10", { sku: "SHOE-10", price_minor: 1200, inventory_qty: 3 })]) =>
  ({ product_id: "shoe", title: "Runner", categories: ["shoes"], product_url: "https://shop.example/shoe", variants });
const hat = { product_id: "hat", title: "Cap", status: "draft", variants: [variant("hat-1", { price_minor: 500 })] };

describe("product catalog on Postgres 18", () => {
  let clock = "2026-12-20T12:00:00.000Z";
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  const api = (method: string, path: string, body?: unknown, slug = w.slug) =>
    t.call(method, `/admin/v1/workspaces/${slug}/cdp${path}`, { admin: true, body });
  const upsert = (products: unknown[], slug?: string) => api("POST", "/catalog/upsert", { products }, slug);
  const emitted = async () => (await t.db.$client.query<{ event_name: string; identity: unknown; properties: Record<string, unknown> }>(
    `SELECT event_name, payload -> 'identity' AS identity, payload -> 'properties' AS properties FROM events
     WHERE workspace_id = $1 AND event_name IN ('price_dropped', 'back_in_stock_ready') ORDER BY occurred_at, event_name`, [w.workspaceId])).rows;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => new Date(clock) });
    w = await seedWorkspace(t);
  });
  after(() => t.drop());

  it("stores products with their variants and lists them a page at a time", async () => {
    const created = await upsert([shoe(), hat]);
    assert.equal(created.status, 200, created.text);
    assert.deepEqual(created.json, {
      products: { created: 2, updated: 0, unchanged: 0 },
      variants: { created: 3, updated: 0, unchanged: 0, removed: 0 },
      events: { price_dropped: 0, back_in_stock_ready: 0 },
    });
    const first = await api("GET", "/catalog/products?limit=1");
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.json.products.map((p: { product_id: string }) => p.product_id), ["hat"]);
    assert.equal(typeof first.json.next_cursor, "string");
    const second = await api("GET", `/catalog/products?limit=1&cursor=${first.json.next_cursor}`);
    const [product] = second.json.products;
    assert.equal(second.json.next_cursor, null);
    assert.equal(product.product_id, "shoe");
    assert.equal(product.price_minor, 1000);
    assert.equal(product.currency, "USD");
    assert.deepEqual(product.categories, ["shoes"]);
    assert.equal(product.updated_at, clock);
    assert.deepEqual(product.variants.map((v: { variant_id: string; inventory_qty: number | null }) => [v.variant_id, v.inventory_qty]), [["shoe-10", 3], ["shoe-9", 0]]);
    const drafts = await api("GET", "/catalog/products?status=draft");
    assert.deepEqual(drafts.json.products.map((p: { product_id: string }) => p.product_id), ["hat"]);
  });

  it("changes nothing when the same catalog is sent again", async () => {
    clock = "2026-12-20T13:00:00.000Z";
    const again = await upsert([shoe(), hat]);
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(again.json.products, { created: 0, updated: 0, unchanged: 2 });
    assert.deepEqual(again.json.variants, { created: 0, updated: 0, unchanged: 3, removed: 0 });
    const listed = await api("GET", "/catalog/products");
    assert.deepEqual(listed.json.products.map((p: { updated_at: string }) => p.updated_at), ["2026-12-20T12:00:00.000Z", "2026-12-20T12:00:00.000Z"]);
    assert.deepEqual(await emitted(), []);
  });

  it("emits price_dropped and back_in_stock_ready once per change, through the ingest path, naming no person", async () => {
    clock = "2026-12-21T09:00:00.000Z";
    const changed = shoe([variant("shoe-9", { sku: "SHOE-9", price_minor: 800, inventory_qty: 4 }), variant("shoe-10", { sku: "SHOE-10", price_minor: 1300, inventory_qty: 3 })]);
    const res = await upsert([changed, { ...hat, variants: [variant("hat-1", { price_minor: 100 })] }]);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.events, { price_dropped: 1, back_in_stock_ready: 1 });
    assert.deepEqual(res.json.variants, { created: 0, updated: 3, unchanged: 0, removed: 0 });
    const events = await emitted();
    assert.deepEqual(events.map((e) => e.event_name), ["back_in_stock_ready", "price_dropped"]);
    for (const event of events) assert.deepEqual(event.identity, { instance_id: null, session_id: null, user_id: null });
    const drop = events.find((e) => e.event_name === "price_dropped")!;
    assert.equal(drop.properties.previous_price_minor, 1000);
    assert.deepEqual(drop.properties.items, [{
      item_id: "shoe", variant_id: "shoe-9", sku: "SHOE-9", name: "Runner", variant: "Variant shoe-9", price_minor: 800, quantity: 1,
    }]);
    assert.equal(drop.properties.product_url, "https://shop.example/shoe");
    const listed = await api("GET", "/catalog/products");
    assert.equal(listed.json.products.find((p: { product_id: string }) => p.product_id === "shoe").price_minor, 800);

    clock = "2026-12-21T10:00:00.000Z";
    const replay = await upsert([changed]);
    assert.deepEqual(replay.json.events, { price_dropped: 0, back_in_stock_ready: 0 });
    assert.equal((await emitted()).length, 2);
  });

  it("replaces a product's variant set and keeps workspaces apart", async () => {
    const replaced = await upsert([shoe([variant("shoe-9", { sku: "SHOE-9", price_minor: 800, inventory_qty: 4 })])]);
    assert.deepEqual(replaced.json.variants, { created: 0, updated: 0, unchanged: 1, removed: 1 });
    const listed = await api("GET", "/catalog/products");
    assert.deepEqual(listed.json.products.find((p: { product_id: string }) => p.product_id === "shoe").variants.map((v: { variant_id: string }) => v.variant_id), ["shoe-9"]);

    const other = await seedWorkspace(t, { slug: "catalog-other" });
    assert.deepEqual((await api("GET", "/catalog/products", undefined, other.slug)).json, { products: [], next_cursor: null });
    const theirs = await upsert([shoe([variant("shoe-9", { price_minor: 1 })])], other.slug);
    assert.deepEqual(theirs.json.products, { created: 1, updated: 0, unchanged: 0 });
    const ours = await api("GET", "/catalog/products");
    assert.equal(ours.json.products.find((p: { product_id: string }) => p.product_id === "shoe").price_minor, 800);
  });

  it("refuses malformed, ambiguous and oversized requests without writing", async () => {
    const before = (await api("GET", "/catalog/products")).json;
    const refused: unknown[] = [
      { products: [] },
      { products: [shoe(), shoe()] },
      { products: [shoe([variant("x1"), variant("x2", { currency: "EUR" })])] },
      { products: [shoe([variant("x1", { colour: "red" })])] },
      { products: [shoe([variant("x1", { price_minor: -5 })])] },
      { products: Array.from({ length: 101 }, (_, i) => ({ product_id: `p${i}`, title: "P", variants: [variant(`v${i}`)] })) },
      { products: [shoe()], extra: true },
    ];
    for (const body of refused) assert.equal((await api("POST", "/catalog/upsert", body)).status, 400, JSON.stringify(body).slice(0, 80));
    const huge = { products: [{ ...shoe(), description: "x".repeat(10_000), variants: [variant("big")] }] };
    const tooLarge = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/catalog/upsert`, { admin: true, raw: JSON.stringify(huge).padEnd(5 * 1024 * 1024, " ") });
    assert.equal(tooLarge.status, 413);
    for (const query of ["limit=0", "limit=101", "cursor=***", "status=deleted", "other=1"]) {
      assert.equal((await api("GET", `/catalog/products?${query}`)).status, 400, query);
    }
    assert.deepEqual((await api("GET", "/catalog/products")).json, before);
    assert.equal((await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/catalog/upsert`, { body: { products: [hat] } })).status, 401);
  });

  it("gives the default Data Graph's catalog model a real table", async () => {
    assert.equal(await validateDataGraphStorage(t.db, DEFAULT_COMMERCE_SCHEMA_GRAPH), true);
  });
});
