// Product catalog request shapes and the variant changes that become price_dropped and back_in_stock_ready events.
import { createHash } from "node:crypto";
import { z } from "zod";

export const MAX_CATALOG_PRODUCTS = 100;
export const MAX_CATALOG_VARIANTS_PER_PRODUCT = 250;
export const MAX_CATALOG_VARIANTS = 1000;

const MAX_MINOR = Number.MAX_SAFE_INTEGER;
const noNul = (value: string) => !value.includes("\u0000");
const catalogId = z.string().min(1).max(256).refine(noNul, "must not contain NUL");
const catalogText = (max: number) => z.string().min(1).max(max).refine(noNul, "must not contain NUL");
const webUrl = z.url({ protocol: /^https?$/ }).max(2048);
const minor = z.number().int().min(0).max(MAX_MINOR);
const CatalogStatus = z.enum(["active", "draft", "archived"]);

/** A variant row. Omitting `inventory_qty` means inventory is not tracked. */
export const CatalogVariantSchema = z.strictObject({
  variant_id: catalogId,
  sku: catalogText(256).optional(),
  title: catalogText(500),
  status: CatalogStatus.default("active"),
  price_minor: minor,
  compare_at_minor: minor.optional(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  inventory_qty: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
  image_url: webUrl.optional(),
  product_url: webUrl.optional(),
});

/** A product with its complete variant set: variants stored for the product but absent here are removed. */
export const CatalogProductSchema = z.strictObject({
  product_id: catalogId,
  title: catalogText(500),
  description: catalogText(10_000).optional(),
  status: CatalogStatus.default("active"),
  vendor: catalogText(200).optional(),
  categories: z.array(catalogText(200)).max(50).default([]),
  image_url: webUrl.optional(),
  product_url: webUrl.optional(),
  variants: z.array(CatalogVariantSchema).min(1).max(MAX_CATALOG_VARIANTS_PER_PRODUCT),
});

export const CatalogUpsertSchema = z.strictObject({
  products: z.array(CatalogProductSchema).min(1).max(MAX_CATALOG_PRODUCTS),
}).superRefine((body, ctx) => {
  const productIds = new Set<string>();
  const variantIds = new Set<string>();
  let variants = 0;
  body.products.forEach((product, p) => {
    if (productIds.has(product.product_id)) ctx.addIssue({ code: "custom", path: ["products", p, "product_id"], message: "Each product_id appears once per request." });
    productIds.add(product.product_id);
    const currency = product.variants[0]?.currency;
    product.variants.forEach((variant, v) => {
      variants += 1;
      if (variantIds.has(variant.variant_id)) ctx.addIssue({ code: "custom", path: ["products", p, "variants", v, "variant_id"], message: "Each variant_id appears once per request." });
      variantIds.add(variant.variant_id);
      if (variant.currency !== currency) ctx.addIssue({ code: "custom", path: ["products", p, "variants", v, "currency"], message: "All variants of a product use one currency." });
    });
  });
  if (variants > MAX_CATALOG_VARIANTS) ctx.addIssue({ code: "custom", path: ["products"], message: `A request holds at most ${MAX_CATALOG_VARIANTS} variants.` });
});

export type CatalogProduct = z.infer<typeof CatalogProductSchema>;
export type CatalogVariant = z.infer<typeof CatalogVariantSchema>;

/** What a stored variant looked like before this upsert. */
export interface StoredVariant {
  readonly price_minor: number;
  readonly currency: string;
  readonly inventory_qty: number | null;
}

/** The product's list price: the lowest active variant price, or null when no variant is active. */
export function productListPrice(product: CatalogProduct): number | null {
  const prices = product.variants.filter((variant) => variant.status === "active").map((variant) => variant.price_minor);
  return prices.length > 0 ? Math.min(...prices) : null;
}

export type CatalogEventName = "price_dropped" | "back_in_stock_ready";

/** A raw track event for the internal ingest path. It names no person: subscribers are found downstream. */
export interface CatalogEvent {
  readonly event_id: string;
  readonly type: "track";
  readonly event_name: CatalogEventName;
  readonly occurred_at: string;
  readonly properties: Record<string, unknown>;
}

/**
 * The events an upsert causes. Only a variant that is active on an active product, and that was stored before, can emit:
 * price_dropped when its price falls in the same currency, and back_in_stock_ready when tracked inventory goes from
 * zero or less to more than zero. A first upsert, an untracked inventory and a currency change emit nothing.
 */
export function catalogVariantEvents(
  products: readonly CatalogProduct[],
  stored: ReadonlyMap<string, StoredVariant>,
  occurredAt: string,
): CatalogEvent[] {
  const events: CatalogEvent[] = [];
  for (const product of products) {
    if (product.status !== "active") continue;
    for (const variant of product.variants) {
      const before = stored.get(variant.variant_id);
      if (!before || variant.status !== "active") continue;
      const productUrl = variant.product_url ?? product.product_url;
      const imageUrl = variant.image_url ?? product.image_url;
      const item = {
        item_id: product.product_id,
        variant_id: variant.variant_id,
        ...(variant.sku !== undefined ? { sku: variant.sku } : {}),
        name: product.title,
        variant: variant.title,
        price_minor: variant.price_minor,
      };
      // The links sit beside the item: the spec's Item schema keeps only the keys it names.
      const links = {
        ...(productUrl !== undefined ? { product_url: productUrl } : {}),
        ...(imageUrl !== undefined ? { image_url: imageUrl } : {}),
      };
      const emit = (name: CatalogEventName, change: string, properties: Record<string, unknown>) => events.push({
        event_id: catalogEventId(name, variant.variant_id, change, occurredAt),
        type: "track",
        event_name: name,
        occurred_at: occurredAt,
        properties: { currency: variant.currency, items: [item], ...links, ...properties },
      });
      if (before.currency === variant.currency && variant.price_minor < before.price_minor) {
        emit("price_dropped", `${before.price_minor}>${variant.price_minor}`, {
          previous_price_minor: before.price_minor,
          ...(variant.compare_at_minor !== undefined ? { compare_at_minor: variant.compare_at_minor } : {}),
        });
      }
      const quantity = variant.inventory_qty;
      if (before.inventory_qty !== null && before.inventory_qty <= 0 && quantity !== undefined && quantity > 0) {
        emit("back_in_stock_ready", `${before.inventory_qty}>${quantity}`, { inventory_qty: quantity, previous_inventory_qty: before.inventory_qty });
      }
    }
  }
  return events;
}

/** One id per variant, change and time, so a replayed write of the same change is stored once. */
function catalogEventId(name: CatalogEventName, variantId: string, change: string, occurredAt: string): string {
  const digest = createHash("sha256").update(JSON.stringify([name, variantId, change, occurredAt])).digest("hex").slice(0, 40);
  return `catalog_${name}_${digest}`;
}
