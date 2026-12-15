import assert from "node:assert/strict";
import { test } from "node:test";
import type { AudienceIR } from "./audience-ir.ts";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH } from "./privacy-firewall.ts";
import { compileWarehouseAudience, EXTERNAL_WAREHOUSE_KINDS } from "./warehouse-audience.ts";

const workspaceId = "11111111-1111-4111-a111-111111111111";
const binding = { namespace: ["analytics", "customer_views"] } as const;
const graph = DEFAULT_COMMERCE_SCHEMA_GRAPH;
const audience = (root: AudienceIR["root"]): AudienceIR => ({ version: "audience-ir/1", workspaceId, parentModel: "person", root });

test("Mode 3 binds typed values and workspace scope in every dialect, including nested Data Graph relations", () => {
  const untrusted = "quoted' -- never SQL";
  const ir = audience({ kind: "group", op: "and", children: [
    { kind: "property", property: "country", op: "eq", value: untrusted },
    { kind: "relation", relation: "orders", quantifier: { op: "at_least", count: 2 },
      where: { kind: "property", property: "total_minor", op: "gt", value: 500 } },
  ] });
  const expected = { bigquery: "@p1", snowflake: "?", databricks: ":p1" };
  for (const dialect of EXTERNAL_WAREHOUSE_KINDS) {
    const query = compileWarehouseAudience(dialect, ir, graph, binding);
    assert.ok(query.sql.includes(expected[dialect]));
    assert.equal(query.sql.includes(untrusted), false);
    assert.equal(query.sql.includes(workspaceId), false);
    assert.match(query.sql, /cdp_profiles/);
    assert.match(query.sql, /commerce_orders/);
    assert.match(query.sql, /LEFT JOIN \(SELECT .*COUNT\(\*\).*GROUP BY/);
    assert.match(query.sql, /workspace_id.*=.*workspace_id/);
    assert.match(query.sql, /COALESCE/);
    if (dialect === "snowflake") {
      assert.deepEqual(query.parameters.map(({ type, value }) => [type, value]), [
        ["string", workspaceId], ["integer", 500], ["string", workspaceId], ["string", untrusted], ["integer", 2],
      ]);
      continue;
    }
    assert.deepEqual(query.parameters.map(({ type, value }) => [type, value]), [
      ["string", workspaceId], ["string", untrusted], ["integer", 500], ["integer", 2],
    ]);
  }
});

test("Mode 3 refuses unknown and private fields, unsafe identifiers, and local-only consent rules", () => {
  const compile = (root: AudienceIR["root"]) => compileWarehouseAudience("bigquery", audience(root), graph, binding);
  assert.throws(() => compile({ kind: "property", property: "email", op: "eq", value: "test@example.test" }), /privacy|blocked|registered/i);
  assert.throws(() => compile({ kind: "property", property: "unknown_field", op: "exists" }), /registered/);
  assert.throws(() => compile({ kind: "property", property: "country", op: "eq", value: 123 }), /string/);
  assert.throws(() => compile({ kind: "consent", channel: "ads", status: "granted" }), /not supported/);
  assert.throws(() => compileWarehouseAudience("bigquery", audience({ kind: "property", property: "country", op: "exists" }), graph, {
    namespace: ["analytics`;DELETE", "data"],
  }), /identifier/);
});

test("warehouse contains lowercases the column and bound needle without treating wildcards as patterns", () => {
  const value = "MiXeD_%'";
  const ir = audience({ kind: "property", property: "country", op: "contains", value });
  for (const dialect of EXTERNAL_WAREHOUSE_KINDS) {
    const { sql, parameters } = compileWarehouseAudience(dialect, ir, graph, binding);
    if (dialect === "snowflake") assert.match(sql, /POSITION\(LOWER\(\?\), LOWER\(p\."country"\)\) > 0/);
    if (dialect === "bigquery") assert.match(sql, /STRPOS\(LOWER\(p\.\x60country\x60\), LOWER\(@p2\)\) > 0/);
    if (dialect === "databricks") assert.match(sql, /INSTR\(LOWER\(p\.\x60country\x60\), LOWER\(:p2\)\) > 0/);
    assert.equal(parameters[1]?.value, value);
    assert.equal(sql.includes(value), false);
  }
});
