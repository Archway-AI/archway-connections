// Product catalog routes: batched idempotent upsert, keyset listing, and the price-drop and back-in-stock events a write causes.
import { parseEvent } from "@archwayai/connections-spec";
import { and, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { enforceTrackingPlan } from "../contracts/enforce.ts";
import { activeTrackingPlan } from "../contracts/plans.ts";
import { sources } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { defaultsFor, storeAndRouteIn } from "../ingest.ts";
import type { SourceRow } from "../ingest.ts";
import { catalogVariantEvents, CatalogUpsertSchema, productListPrice } from "./catalog-model.ts";
import type { CatalogEventName, CatalogProduct, StoredVariant } from "./catalog-model.ts";

const CATALOG_SYSTEM_SOURCE_NAME = "__archway_cdp_catalog";
const CATALOG_MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CURSOR_LENGTH = 400;

const ListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
  status: z.enum(["active", "draft", "archived"]).optional(),
});

const encodeCursor = (productId: string) => Buffer.from(productId, "utf8").toString("base64url");
function decodeCursor(cursor: string): string | undefined {
  const productId = Buffer.from(cursor, "base64url").toString("utf8");
  return productId.length > 0 && encodeCursor(productId) === cursor ? productId : undefined;
}

export interface CatalogUpsertResult {
  readonly products: { readonly created: number; readonly updated: number; readonly unchanged: number };
  readonly variants: { readonly created: number; readonly updated: number; readonly unchanged: number; readonly removed: number };
  readonly events: Record<CatalogEventName, number>;
}

/** Registers the catalog routes under `/workspaces/:ws/cdp/catalog`. */
export function mountCatalogRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
): void {
  admin.use("/workspaces/:ws/cdp/catalog/upsert", bodyLimit({
    maxSize: CATALOG_MAX_BODY_BYTES,
    onError: (c) => c.json({ error: "payload_too_large" }, 413),
  }));

  admin.post("/workspaces/:ws/cdp/catalog/upsert", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = CatalogUpsertSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues.slice(0, 20) }, 400);
    const nowIso = nowOf(deps).toISOString();
    return c.json(await inTransaction(deps, (tx) => upsertCatalog(tx, w.id, body.data.products, nowIso)));
  });

  admin.get("/workspaces/:ws/cdp/catalog/products", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const query = ListQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: "invalid_query", issues: query.error.issues }, 400);
    const after = query.data.cursor === undefined ? null : decodeCursor(query.data.cursor);
    if (after === undefined) return c.json({ error: "invalid_query", detail: "cursor" }, 400);
    const rows = await deps.db.execute<ProductRow>(sql`
      SELECT p.product_id, p.title, p.description, p.status, p.vendor, p.categories, p.image_url, p.product_url,
             p.price_minor::text AS price_minor, p.currency, p.created_at, p.updated_at,
             coalesce((
               SELECT jsonb_agg(jsonb_build_object(
                 'variant_id', v.variant_id, 'sku', v.sku, 'title', v.title, 'status', v.status,
                 'price_minor', v.price_minor, 'compare_at_minor', v.compare_at_minor, 'currency', v.currency,
                 'inventory_qty', v.inventory_qty, 'image_url', v.image_url, 'product_url', v.product_url
               ) ORDER BY v.variant_id)
               FROM commerce_product_variants v
               WHERE v.workspace_id = p.workspace_id AND v.product_id = p.product_id
             ), '[]'::jsonb) AS variants
      FROM commerce_products p
      WHERE p.workspace_id = ${w.id}::uuid
        AND (${after}::text IS NULL OR p.product_id > ${after}::text)
        AND (${query.data.status ?? null}::text IS NULL OR p.status = ${query.data.status ?? null}::text)
      ORDER BY p.product_id
      LIMIT ${query.data.limit + 1}`);
    const page = rows.rows.slice(0, query.data.limit);
    const last = page[page.length - 1];
    return c.json({
      products: page.map(productJson),
      next_cursor: rows.rows.length > query.data.limit && last ? encodeCursor(last.product_id) : null,
    });
  });
}

type ProductRow = {
  product_id: string;
  title: string;
  description: string | null;
  status: string;
  vendor: string | null;
  categories: string[];
  image_url: string | null;
  product_url: string | null;
  price_minor: string | null;
  currency: string;
  created_at: Date | string;
  updated_at: Date | string;
  variants: Record<string, unknown>[];
};

const isoOf = (value: Date | string) => new Date(value).toISOString();
const productJson = (row: ProductRow) => ({
  ...row,
  price_minor: row.price_minor === null ? null : Number(row.price_minor),
  created_at: isoOf(row.created_at),
  updated_at: isoOf(row.updated_at),
});

type ChangeRow = { inserted: boolean };
const tally = (rows: readonly ChangeRow[], total: number) => {
  const created = rows.filter((row) => row.inserted).length;
  return { created, updated: rows.length - created, unchanged: total - rows.length };
};

/**
 * Writes a batch under a per-workspace lock, so the stored values each change is measured against cannot move during
 * the write. Only rows whose values differ are updated, which makes a replay a no-op that emits nothing.
 */
async function upsertCatalog(tx: Deps, workspaceId: string, products: readonly CatalogProduct[], nowIso: string): Promise<CatalogUpsertResult> {
  await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`connections:catalog:${workspaceId}`}, 0))`);
  const productIds = products.map((product) => product.product_id);
  const variants = products.flatMap((product) => product.variants.map((variant) => ({ ...variant, product_id: product.product_id })));
  const variantIds = variants.map((variant) => variant.variant_id);

  const previous = await tx.db.execute<{ variant_id: string; price_minor: string; currency: string; inventory_qty: number | null }>(sql`
    SELECT variant_id, price_minor::text AS price_minor, currency, inventory_qty FROM commerce_product_variants
    WHERE workspace_id = ${workspaceId}::uuid AND variant_id = ANY(${sql.param(variantIds)}::text[])`);
  const stored = new Map<string, StoredVariant>(previous.rows.map((row) => [row.variant_id, {
    price_minor: Number(row.price_minor), currency: row.currency, inventory_qty: row.inventory_qty,
  }]));

  const productRows = products.map((product) => ({
    product_id: product.product_id,
    title: product.title,
    description: product.description ?? null,
    status: product.status,
    vendor: product.vendor ?? null,
    categories: product.categories,
    image_url: product.image_url ?? null,
    product_url: product.product_url ?? null,
    price_minor: productListPrice(product),
    currency: product.variants[0]!.currency,
  }));
  const productChanges = await tx.db.execute<ChangeRow>(sql`
    INSERT INTO commerce_products AS cp
      (workspace_id, product_id, title, description, status, vendor, categories, image_url, product_url, price_minor, currency, created_at, updated_at)
    SELECT ${workspaceId}::uuid, r.product_id, r.title, r.description, r.status, r.vendor, r.categories, r.image_url, r.product_url,
           r.price_minor, r.currency, ${nowIso}::timestamptz, ${nowIso}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(productRows)}::jsonb) AS r(
      product_id text, title text, description text, status text, vendor text, categories jsonb,
      image_url text, product_url text, price_minor bigint, currency text)
    ON CONFLICT (workspace_id, product_id) DO UPDATE SET
      title = excluded.title, description = excluded.description, status = excluded.status, vendor = excluded.vendor,
      categories = excluded.categories, image_url = excluded.image_url, product_url = excluded.product_url,
      price_minor = excluded.price_minor, currency = excluded.currency, updated_at = excluded.updated_at
    WHERE (cp.title, cp.description, cp.status, cp.vendor, cp.categories, cp.image_url, cp.product_url, cp.price_minor, cp.currency)
      IS DISTINCT FROM (excluded.title, excluded.description, excluded.status, excluded.vendor, excluded.categories,
                        excluded.image_url, excluded.product_url, excluded.price_minor, excluded.currency)
    RETURNING (xmax = 0) AS inserted`);

  const variantRows = variants.map((variant) => ({
    variant_id: variant.variant_id,
    product_id: variant.product_id,
    sku: variant.sku ?? null,
    title: variant.title,
    status: variant.status,
    price_minor: variant.price_minor,
    compare_at_minor: variant.compare_at_minor ?? null,
    currency: variant.currency,
    inventory_qty: variant.inventory_qty ?? null,
    image_url: variant.image_url ?? null,
    product_url: variant.product_url ?? null,
  }));
  const variantChanges = await tx.db.execute<ChangeRow>(sql`
    INSERT INTO commerce_product_variants AS cv
      (workspace_id, variant_id, product_id, sku, title, status, price_minor, compare_at_minor, currency, inventory_qty,
       image_url, product_url, created_at, updated_at)
    SELECT ${workspaceId}::uuid, r.variant_id, r.product_id, r.sku, r.title, r.status, r.price_minor, r.compare_at_minor, r.currency,
           r.inventory_qty, r.image_url, r.product_url, ${nowIso}::timestamptz, ${nowIso}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(variantRows)}::jsonb) AS r(
      variant_id text, product_id text, sku text, title text, status text, price_minor bigint, compare_at_minor bigint,
      currency text, inventory_qty integer, image_url text, product_url text)
    ON CONFLICT (workspace_id, variant_id) DO UPDATE SET
      product_id = excluded.product_id, sku = excluded.sku, title = excluded.title, status = excluded.status,
      price_minor = excluded.price_minor, compare_at_minor = excluded.compare_at_minor, currency = excluded.currency,
      inventory_qty = excluded.inventory_qty, image_url = excluded.image_url, product_url = excluded.product_url,
      updated_at = excluded.updated_at
    WHERE (cv.product_id, cv.sku, cv.title, cv.status, cv.price_minor, cv.compare_at_minor, cv.currency, cv.inventory_qty,
           cv.image_url, cv.product_url)
      IS DISTINCT FROM (excluded.product_id, excluded.sku, excluded.title, excluded.status, excluded.price_minor,
                        excluded.compare_at_minor, excluded.currency, excluded.inventory_qty, excluded.image_url, excluded.product_url)
    RETURNING (xmax = 0) AS inserted`);

  const removed = await tx.db.execute(sql`
    DELETE FROM commerce_product_variants
    WHERE workspace_id = ${workspaceId}::uuid AND product_id = ANY(${sql.param(productIds)}::text[])
      AND NOT (variant_id = ANY(${sql.param(variantIds)}::text[]))`);

  const events = await emitCatalogEvents(tx, workspaceId, catalogVariantEvents(products, stored, nowIso));
  return {
    products: tally(productChanges.rows, products.length),
    variants: { ...tally(variantChanges.rows, variants.length), removed: removed.rowCount ?? 0 },
    events,
  };
}

/** Stores the events in the write's transaction, so a catalog change and its events commit or roll back together. */
async function emitCatalogEvents(
  tx: Deps,
  workspaceId: string,
  raw: ReturnType<typeof catalogVariantEvents>,
): Promise<Record<CatalogEventName, number>> {
  const counts: Record<CatalogEventName, number> = { price_dropped: 0, back_in_stock_ready: 0 };
  if (raw.length === 0) return counts;
  const source = await catalogSource(tx, workspaceId);
  if (!source) return counts;
  const items = raw.map((event) => {
    const parsed = parseEvent(event, defaultsFor(source, {}, tx));
    if (!parsed.ok) throw new Error(`Catalog event ${event.event_name} does not parse: ${JSON.stringify(parsed.issues)}`);
    return { event: parsed.event, stated: false };
  });
  const plan = await activeTrackingPlan(tx, workspaceId);
  const assessed = plan ? await enforceTrackingPlan(tx, source, plan, items, nowOf(tx)) : items;
  for (const item of assessed) {
    if ("blocked" in item && item.blocked) continue;
    const result = await storeAndRouteIn(tx, source, item.event, false);
    if (result.status === "accepted") counts[item.event.event_name as CatalogEventName] += 1;
  }
  return counts;
}

/**
 * The workspace's catalog system source, created on first use. A disabled source means catalog events are not wanted.
 * This repeats the few lines of the materializer's private cohort-source helper rather than editing materializer.ts.
 */
async function catalogSource(tx: Deps, workspaceId: string): Promise<SourceRow | undefined> {
  await tx.db
    .insert(sources)
    .values({ workspaceId, kind: "reverse_etl", name: CATALOG_SYSTEM_SOURCE_NAME, defaultConsentScope: "analytics", environment: "production" })
    .onConflictDoNothing({ target: [sources.workspaceId, sources.name] });
  const [source] = await tx.db
    .select()
    .from(sources)
    .where(and(eq(sources.workspaceId, workspaceId), eq(sources.name, CATALOG_SYSTEM_SOURCE_NAME)))
    .limit(1);
  if (!source) throw new Error("Failed to resolve the workspace catalog system source.");
  return source.disabledAt ? undefined : source;
}
