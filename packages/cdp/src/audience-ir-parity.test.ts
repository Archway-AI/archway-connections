import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertAudienceIrBounds, AudienceCompileError, AudienceIRSchema, ClickHouseWarehouseDriver, classifyPortabilityTier, PostgresWarehouseDriver,
} from "./audience-ir.ts";
import type { AudienceIR, CompileAudienceOptions } from "./audience-ir.ts";
import { DataGraphSchema } from "./data-graph.ts";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH } from "./privacy-firewall.ts";
import type { SchemaColumn, SchemaGraph } from "./privacy-firewall.ts";
import { compileWarehouseAudience } from "./warehouse-audience.ts";

const WS = "0190a000-0000-7000-8000-000000000001";
const LIST = "0190a000-0000-7000-8000-0000000000dd";
const NOW = "2026-12-20T12:00:00.000Z";
const HOSTILE = "x' OR 1=1 --";

// The default graph plus the profile attributes a merchant would register for these operators.
const column = (name: string, valueType: SchemaColumn["valueType"]): SchemaColumn => ({ name, valueType, privacy: "approved" });
const customers = DEFAULT_COMMERCE_SCHEMA_GRAPH.models.customers!;
const PROFILES: SchemaGraph = {
  ...DEFAULT_COMMERCE_SCHEMA_GRAPH,
  models: {
    ...DEFAULT_COMMERCE_SCHEMA_GRAPH.models,
    customers: { ...customers, columns: { ...customers.columns, tags: column("tags", "jsonb"), last_seen_at: column("last_seen_at", "timestamp"), birthday: column("birthday", "timestamp") } },
  },
};

const ir = (root: unknown, parentModel = "customers") => ({ version: "audience-ir/1", workspaceId: WS, parentModel, root }) as AudienceIR;
const parses = (root: unknown) => AudienceIRSchema.safeParse(ir(root)).success;
const pg = new PostgresWarehouseDriver();
const compilePg = (root: unknown, options: CompileAudienceOptions = {}, graph: SchemaGraph = PROFILES, parent = "customers") =>
  pg.compileAudience(ir(root, parent), graph, { nowIso: NOW, ...options });
const event = (over: Record<string, unknown>) => ({
  kind: "event", eventName: "purchase", quantifier: { op: ">=", value: 1 }, window: { kind: "last_days", days: 30 }, ...over,
});
const prop = (property: string, op: string, value?: unknown) => ({ kind: "property", property, op, value });

const field = (name: string, valueType: string) => ({ name, valueType, sensitivity: "public", allowed_uses: ["segmentation", "personalization", "external_destination"] });
const GOVERNED: SchemaGraph = DataGraphSchema.parse({
  parentModel: "person",
  models: { person: { name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id", columns: { profile_id: field("profile_id", "uuid") } } },
});

describe("AudienceIR campaigns-parity shapes", () => {
  it("accepts aggregates, nested paths, list and custom-object references, and the new operators", () => {
    const accepted = [
      event({ aggregate: "sum", aggregateField: "value_minor", quantifier: { op: ">=", value: 125_000.5 } }),
      event({ aggregate: "count" }),
      event({ propertyFilters: [{ key: "items[].sku", op: "eq", value: "SKU-1" }, { key: "shipping.address_kind", op: "exists" }] }),
      { kind: "list_ref", listId: LIST, member: false },
      { kind: "object", slug: "appointments", exists: true, where: [{ key: "starts_at", op: "in_last_hours", value: 24 }, { key: "doctor.tags[]", op: "eq", value: "x" }] },
      { kind: "object", slug: "pets", exists: false },
      prop("nickname", "starts_with", "Ad"), prop("nickname", "ends_with", "a"), prop("nickname", "not_contains", "b"),
      prop("last_seen_at", "in_last_hours", 6), prop("signup_at", "more_than_days_ago", 0), prop("birthday", "birthday_in_next_days", 366),
      prop("tags", "array_contains", "vip"), prop("tags", "array_contains", 3), prop("tags", "array_contains", true),
    ];
    for (const root of accepted) assert.equal(parses(root), true, JSON.stringify(root));
  });

  it("rejects malformed aggregates, paths, operator values, list ids and object slugs", () => {
    const rejected = [
      event({ aggregate: "sum" }),
      event({ aggregate: "count", aggregateField: "value_minor" }),
      event({ aggregate: "median", aggregateField: "value_minor" }),
      event({ aggregate: "avg", aggregateField: "items[].price" }),
      event({ quantifier: { op: ">=", value: 1.5 } }),
      ...["items[]." , "Items[].sku", "a..b", "a[0].b", "a[]b", ".a", "a.b.c.d.e.f.g.h.i", "a[][]"].map((key) =>
        event({ propertyFilters: [{ key, op: "exists" }] })),
      prop("nickname", "starts_with", ""), prop("nickname", "ends_with", 3), prop("nickname", "not_contains", undefined),
      prop("seen", "in_last_hours", 0), prop("seen", "in_last_hours", 1.5), prop("seen", "more_than_days_ago", -1),
      prop("birthday", "birthday_in_next_days", 367), prop("tags", "array_contains", { a: 1 }), prop("tags", "array_contains", null),
      { kind: "list_ref", listId: "not-a-uuid", member: true },
      { kind: "list_ref", listId: LIST },
      { kind: "object", slug: "Bad-Slug", exists: true },
      { kind: "object", slug: "pets", exists: true, where: [{ key: "a b", op: "eq", value: 1 }] },
    ];
    for (const root of rejected) assert.equal(parses(root), false, JSON.stringify(root));
  });

  it("binds every user-supplied value, path and list id as a parameter", () => {
    const compiled = compilePg({ kind: "group", op: "and", children: [
      prop("first_name", "starts_with", HOSTILE), prop("first_name", "ends_with", HOSTILE), prop("first_name", "not_contains", HOSTILE),
      prop("tags", "array_contains", HOSTILE),
      event({ aggregate: "max", aggregateField: "value_minor", propertyFilters: [{ key: "items[].sku", op: "eq", value: HOSTILE }] }),
      { kind: "list_ref", listId: LIST, member: true },
      { kind: "object", slug: "appointments", exists: true, where: [{ key: "notes", op: "contains", value: HOSTILE }] },
    ] });
    for (const literal of [HOSTILE, LIST, "items", "sku", "appointments", "value_minor"]) {
      assert.equal(compiled.sql.includes(literal), false, `${literal} is inlined into SQL`);
    }
    assert.ok(compiled.params.includes(LIST));
    assert.ok(compiled.params.includes("appointments"));
    assert.ok(compiled.params.some((p) => typeof p === "string" && p.includes(HOSTILE.replace("%", "\\%"))));
  });

  it("escapes LIKE wildcards in starts_with, ends_with and not_contains", () => {
    const compiled = compilePg({ kind: "group", op: "and", children: [
      prop("first_name", "starts_with", "50%_"), prop("first_name", "ends_with", "a\\b"), prop("first_name", "not_contains", "%"),
    ] });
    assert.ok(compiled.params.includes("50\\%\\_%"));
    assert.ok(compiled.params.includes("%a\\\\b"));
    assert.ok(compiled.params.includes("%\\%%"));
  });

  it("compiles an explicit count aggregate exactly like the pre-extension event condition", () => {
    assert.deepEqual(compilePg(event({ aggregate: "count" })), compilePg(event({})));
  });

  it("refuses operators that have no meaning on the chosen field", () => {
    assert.throws(() => compilePg(prop("profile_id", "in_last_hours", 6)), /timestamp field/);
    assert.throws(() => compilePg(prop("profile_id", "array_contains", "x")), /JSON field/);
    const nested = (root: unknown) => ({ kind: "relation", relation: "orders", quantifier: { op: "at_least", count: 1 }, where: root });
    assert.throws(() => compilePg(nested({ kind: "list_ref", listId: LIST, member: true })), /parent profile/);
    assert.throws(() => compilePg(nested({ kind: "object", slug: "pets", exists: true })), /parent profile/);
  });
});

describe("AudienceIR campaigns-parity privacy and portability", () => {
  it("applies the event-property firewall to every nested path segment and to the aggregate field", () => {
    for (const key of ["items[].email", "customer.phone", "raw_email.domain"]) {
      assert.throws(() => compilePg(event({ propertyFilters: [{ key, op: "exists" }] })), AudienceCompileError, key);
    }
    assert.throws(() => compilePg(event({ aggregate: "sum", aggregateField: "raw_email" })), AudienceCompileError);
    assert.throws(() => compilePg(event({ propertyFilters: [{ key: "items[].sku", op: "eq", value: "a" }] }), { context: "external_sync" }), AudienceCompileError);
  });

  it("refuses custom objects for every external use and lists for governed external use", () => {
    const object = { kind: "object", slug: "appointments", exists: true };
    for (const context of ["external_sync", "external_destination", "warehouse_export"] as const) {
      assert.throws(() => compilePg(object, { context }), AudienceCompileError);
      assert.throws(() => compilePg({ kind: "list_ref", listId: LIST, member: true }, { context }, GOVERNED, "person"), AudienceCompileError);
    }
    assert.doesNotThrow(() => compilePg(object, { context: "internal_personalization" }));
    assert.doesNotThrow(() => compilePg({ kind: "list_ref", listId: LIST, member: true }, { context: "segmentation" }, GOVERNED, "person"));
  });

  it("is refused by ClickHouse and external warehouses rather than compiled with different meaning", () => {
    const postgresOnly = [
      { kind: "list_ref", listId: LIST, member: true },
      { kind: "object", slug: "appointments", exists: true },
      prop("country", "starts_with", "U"),
      event({ aggregate: "sum", aggregateField: "value_minor" }),
      event({ propertyFilters: [{ key: "items[].sku", op: "eq", value: "a" }] }),
      event({ propertyFilters: [{ key: "category", op: "ends_with", value: "s" }] }),
    ];
    const ch = new ClickHouseWarehouseDriver();
    const binding = { namespace: ["analytics", "customer_views"] } as const;
    for (const root of postgresOnly) {
      assert.throws(() => ch.compileAudience(ir(root), DEFAULT_COMMERCE_SCHEMA_GRAPH, { nowIso: NOW }), /PostgreSQL driver/, JSON.stringify(root));
      assert.throws(() => compileWarehouseAudience("bigquery", ir(root, "person"), DEFAULT_COMMERCE_SCHEMA_GRAPH, binding, { nowIso: NOW }),
        /not supported in warehouse mode|support only count|must be registered/, JSON.stringify(root));
    }
    // The same graph and drivers still compile the portable forms.
    assert.doesNotThrow(() => ch.compileAudience(ir(prop("country", "contains", "U")), DEFAULT_COMMERCE_SCHEMA_GRAPH, { nowIso: NOW }));
    assert.doesNotThrow(() => compileWarehouseAudience("bigquery", ir(event({ propertyFilters: [{ key: "category", op: "eq", value: "s" }] }), "person"), DEFAULT_COMMERCE_SCHEMA_GRAPH, binding, { nowIso: NOW }));
  });

  it("counts list and custom-object conditions against the subquery bound and keeps new operators out of shopify_core", () => {
    const lists = Array.from({ length: 11 }, () => ({ kind: "list_ref", listId: LIST, member: true }));
    assert.throws(() => assertAudienceIrBounds(ir({ kind: "group", op: "and", children: lists })), AudienceCompileError);
    const objects = Array.from({ length: 11 }, () => ({ kind: "object", slug: "pets", exists: true }));
    assert.throws(() => assertAudienceIrBounds(ir({ kind: "group", op: "and", children: objects })), AudienceCompileError);
    const tooMany = { kind: "object", slug: "pets", exists: true, where: [{ key: "a", op: "in", value: Array(101).fill("x") }] };
    assert.throws(() => assertAudienceIrBounds(ir(tooMany)), AudienceCompileError);
    assert.equal(classifyPortabilityTier(ir(prop("country", "eq", "US"))), "shopify_core");
    assert.equal(classifyPortabilityTier(ir(prop("country", "starts_with", "U"))), "archway_cdp");
  });
});
