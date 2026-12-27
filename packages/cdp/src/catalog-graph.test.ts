import assert from "node:assert/strict";
import { it } from "node:test";
import { dataGraphModelSchema } from "./data-graph.ts";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH } from "./privacy-firewall.ts";

it("maps the catalog model to the public commerce_products table only in its built-in shape", () => {
  const catalog = DEFAULT_COMMERCE_SCHEMA_GRAPH.models.catalog!;
  assert.equal(dataGraphModelSchema(catalog), "public");
  assert.equal(dataGraphModelSchema({ ...catalog, columns: { product_id: catalog.columns.product_id! } }), "public");
  assert.equal(dataGraphModelSchema({ ...catalog, name: "products" }), undefined);
  assert.equal(dataGraphModelSchema({ ...catalog, columns: { ...catalog.columns, cost_minor: { name: "cost_minor", valueType: "integer" } } }), undefined);
  assert.equal(dataGraphModelSchema({ ...catalog, columns: { ...catalog.columns, title: { name: "title", valueType: "integer" } } }), undefined);
});
