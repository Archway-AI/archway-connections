import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import {
  catalogVariantEvents, CatalogUpsertSchema, MAX_CATALOG_PRODUCTS, MAX_CATALOG_VARIANTS, productListPrice,
} from "../src/cdp/catalog-model.ts";
import type { CatalogProduct, StoredVariant } from "../src/cdp/catalog-model.ts";

const AT = "2026-12-20T12:00:00.000Z";
const variant = (variant_id: string, over: Record<string, unknown> = {}) => ({ variant_id, title: "Default", price_minor: 1000, currency: "USD", ...over });
const product = (product_id: string, variants: unknown[], over: Record<string, unknown> = {}) => ({ product_id, title: `Product ${product_id}`, variants, ...over });
const parse = (products: unknown[]) => CatalogUpsertSchema.parse({ products }).products;
const stored = (entries: [string, StoredVariant][]) => new Map(entries);
const was = (price_minor: number, inventory_qty: number | null = null, currency = "USD"): StoredVariant => ({ price_minor, currency, inventory_qty });

describe("catalog upsert shape", () => {
  it("accepts a product with variants and fills defaults", () => {
    const [p] = parse([product("p1", [variant("v1", { sku: "SKU-1", inventory_qty: 0, image_url: "https://cdn.example/v1.jpg" })])]);
    assert.equal(p!.status, "active");
    assert.deepEqual(p!.categories, []);
    assert.equal(p!.variants[0]!.status, "active");
    assert.equal(p!.variants[0]!.inventory_qty, 0);
  });

  it("rejects duplicates, mixed currencies, unknown keys, bad values and oversized batches", () => {
    const rejected: unknown[][] = [
      [product("p1", [variant("v1")]), product("p1", [variant("v2")])],
      [product("p1", [variant("v1")]), product("p2", [variant("v1")])],
      [product("p1", [variant("v1"), variant("v2", { currency: "EUR" })])],
      [product("p1", [variant("v1", { colour: "red" })])],
      [product("p1", [variant("v1")], { extra: true })],
      [product("p1", [variant("v1", { price_minor: -1 })])],
      [product("p1", [variant("v1", { price_minor: 1.5 })])],
      [product("p1", [variant("v1", { currency: "usd" })])],
      [product("p1", [variant("v1", { image_url: "javascript:alert(1)" })])],
      [product("p1", [variant("v1", { status: "deleted" })])],
      [product("p1", [])],
      [product("p\u0000", [variant("v1")])],
      [],
      Array.from({ length: MAX_CATALOG_PRODUCTS + 1 }, (_, i) => product(`p${i}`, [variant(`v${i}`)])),
      Array.from({ length: 5 }, (_, p) => product(`p${p}`, Array.from({ length: MAX_CATALOG_VARIANTS / 5 + 1 }, (_, v) => variant(`v${p}-${v}`)))),
    ];
    for (const products of rejected) assert.equal(CatalogUpsertSchema.safeParse({ products }).success, false, JSON.stringify(products).slice(0, 120));
    assert.equal(CatalogUpsertSchema.safeParse({ products: [product("p1", [variant("v1")])], extra: 1 }).success, false);
  });

  it("prices a product at its lowest active variant", () => {
    const [p] = parse([product("p1", [variant("v1", { price_minor: 500, status: "draft" }), variant("v2", { price_minor: 900 }), variant("v3", { price_minor: 700 })])]);
    assert.equal(productListPrice(p!), 700);
    const [none] = parse([product("p2", [variant("v4", { status: "archived" })])]);
    assert.equal(productListPrice(none!), null);
  });
});

describe("catalog variant events", () => {
  const events = (products: CatalogProduct[], before: Map<string, StoredVariant>) =>
    catalogVariantEvents(products, before, AT).map((e) => [e.event_name, (e.properties.items as { variant_id: string }[])[0]!.variant_id]);

  it("emits price_dropped only for a lower price in the same currency on a stored, active variant", () => {
    const products = parse([product("p1", [
      variant("down", { price_minor: 900 }), variant("up", { price_minor: 1100 }), variant("same"),
      variant("new", { price_minor: 1 }), variant("draft", { price_minor: 1, status: "draft" }),
    ]), product("p2", [variant("eur", { price_minor: 1, currency: "EUR" })]), product("p3", [variant("hidden", { price_minor: 1 })], { status: "draft" })]);
    const before = stored([["down", was(1000)], ["up", was(1000)], ["same", was(1000)], ["draft", was(1000)], ["eur", was(1000)], ["hidden", was(1000)]]);
    assert.deepEqual(events(products, before), [["price_dropped", "down"]]);
  });

  it("emits back_in_stock_ready only when tracked inventory goes from zero or less to more than zero", () => {
    const products = parse([product("p1", [
      variant("zero", { inventory_qty: 5 }), variant("oversold", { inventory_qty: 1 }), variant("more", { inventory_qty: 7 }),
      variant("untracked", { inventory_qty: 5 }), variant("stopped", {}), variant("still_out", { inventory_qty: 0 }),
    ])]);
    const before = stored([
      ["zero", was(1000, 0)], ["oversold", was(1000, -2)], ["more", was(1000, 5)],
      ["untracked", was(1000, null)], ["stopped", was(1000, 0)], ["still_out", was(1000, -1)],
    ]);
    assert.deepEqual(events(products, before), [["back_in_stock_ready", "zero"], ["back_in_stock_ready", "oversold"]]);
  });

  it("emits both events for one variant and builds events the ingest path accepts", () => {
    const [p] = parse([product("p1", [variant("v1", { sku: "SKU-1", price_minor: 800, compare_at_minor: 1000, inventory_qty: 3, product_url: "https://shop.example/p1" })], { image_url: "https://cdn.example/p1.jpg" })]);
    const emitted = catalogVariantEvents([p!], stored([["v1", was(1000, 0)]]), AT);
    assert.deepEqual(emitted.map((e) => e.event_name), ["price_dropped", "back_in_stock_ready"]);
    const [drop, restock] = emitted;
    assert.equal(restock!.properties.inventory_qty, 3);
    assert.equal(restock!.properties.previous_inventory_qty, 0);
    const [parsedDrop, ...rest] = emitted.map((event) => parseEvent(event, { source: "server", consent: { scope: "analytics" } }));
    for (const parsed of [parsedDrop, ...rest]) assert.equal(parsed!.ok, true, JSON.stringify(parsed));
    // What the ingest path stores, links included: the spec's item drops keys it does not know.
    assert.deepEqual(parsedDrop!.ok && parsedDrop!.event.properties, {
      currency: "USD", previous_price_minor: 1000, compare_at_minor: 1000,
      product_url: "https://shop.example/p1", image_url: "https://cdn.example/p1.jpg",
      items: [{ item_id: "p1", variant_id: "v1", sku: "SKU-1", name: "Product p1", variant: "Default", price_minor: 800, quantity: 1 }],
    });
    assert.equal(drop!.event_name, "price_dropped");
  });

  it("names each change once: the same change at the same time has the same id, a later one a new id", () => {
    const [p] = parse([product("p1", [variant("v1", { price_minor: 900 })])]);
    const before = stored([["v1", was(1000)]]);
    const first = catalogVariantEvents([p!], before, AT)[0]!.event_id;
    assert.equal(catalogVariantEvents([p!], before, AT)[0]!.event_id, first);
    assert.notEqual(catalogVariantEvents([p!], before, "2026-12-21T12:00:00.000Z")[0]!.event_id, first);
    assert.match(first, /^catalog_price_dropped_[0-9a-f]{40}$/);
  });
});
