import assert from "node:assert/strict";
import { it } from "node:test";
import { Hono } from "hono";
import { z } from "zod";
import type { Deps } from "../src/deps.ts";
import { mountAudienceCountRoute } from "../src/cdp/audience-count.ts";
import { mountCatalogRoutes } from "../src/cdp/catalog.ts";
import { mountCustomObjectRoutes } from "../src/cdp/custom-objects.ts";

const WS = "0190a000-0000-7000-8000-000000000001";
const IR = { version: "audience-ir/1", workspaceId: WS, parentModel: "customers", root: { kind: "property", property: "country", op: "exists" } };
const PRODUCT = { product_id: "p", title: "P", variants: [{ variant_id: "v", title: "V", price_minor: 1, currency: "USD" }] };

// The admin app's body limit (MAX_ADMIN_BODY_BYTES) is checked by cdp-catalog.test.ts through the real app.
it("refuses malformed catalog, custom-object and count requests before touching the database", async () => {
  const touched: string[] = [];
  const db = new Proxy({}, { get: (_target, key) => { touched.push(String(key)); throw new Error("database used"); } });
  const deps = { db, now: () => new Date("2026-12-20T12:00:00.000Z") } as unknown as Deps;
  const admin = new Hono();
  const workspaceOf = async (ref: string) => (ref === "shop" ? { id: WS } : undefined);
  mountCatalogRoutes(admin, deps, workspaceOf);
  mountCustomObjectRoutes(admin, deps, workspaceOf);
  mountAudienceCountRoute(admin, deps, workspaceOf, z.enum(["analytics", "internal_personalization", "external_sync"]));
  const call = async (method: string, path: string, body?: unknown, slug = "shop") => {
    const raw = typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body);
    return (await admin.request(`/workspaces/${slug}/cdp${path}`, { method, headers: { "content-type": "application/json" }, body: raw })).status;
  };

  const cases: [number, string, string, unknown?][] = [
    [404, "POST", "/catalog/upsert", { products: [PRODUCT] }],
    [400, "POST", "/catalog/upsert", { products: [] }],
    [400, "POST", "/catalog/upsert", "not json"],
    [400, "GET", "/catalog/products?limit=0"],
    [400, "GET", "/catalog/products?limit=101"],
    [400, "GET", "/catalog/products?cursor=***"],
    [400, "GET", "/catalog/products?other=1"],
    [400, "POST", "/objects/types", { slug: "Bad", name: "x", fields: {} }],
    [400, "POST", "/objects/pets/records", { records: [{ record_id: "a" }, { record_id: "a" }] }],
    [400, "GET", "/objects/pets/records?limit=0"],
    [400, "GET", "/objects/pets/records?cursor=***"],
    [404, "GET", "/profiles/not-a-uuid/objects/pets"],
    [400, "POST", "/audiences/count", {}],
    [400, "POST", "/audiences/count", { ir: IR, audience_id: "0190a000-0000-7000-8000-0000000000aa" }],
    [400, "POST", "/audiences/count", { audience_id: "0190a000-0000-7000-8000-0000000000aa", extra: true }],
    [400, "POST", "/audiences/count", { audience_id: "not-a-uuid" }],
    [400, "POST", "/audiences/count", { ir: { ...IR, root: { kind: "group", op: "and", children: Array.from({ length: 11 }, () => ({ kind: "object", slug: "pets", exists: true })) } } }],
  ];
  for (const [status, method, path, body] of cases) {
    assert.equal(await call(method, path, body, status === 404 && method === "POST" ? "missing" : "shop"), status, `${method} ${path}`);
  }
  assert.deepEqual(touched, []);
});
