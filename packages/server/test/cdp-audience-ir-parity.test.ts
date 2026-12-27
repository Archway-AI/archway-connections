import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH, PostgresWarehouseDriver } from "@archwayai/connections-cdp";
import type { AudienceIR, SchemaColumn, SchemaGraph } from "@archwayai/connections-cdp";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const NOW = "2026-12-20T12:00:00.000Z";
type Name = "ada" | "bob" | "cy" | "dee";

// The default graph plus the profile attributes a merchant would register for these operators.
const column = (name: string, valueType: SchemaColumn["valueType"]): SchemaColumn => ({ name, valueType, privacy: "approved" });
const customers = DEFAULT_COMMERCE_SCHEMA_GRAPH.models.customers!;
const PROFILES: SchemaGraph = {
  ...DEFAULT_COMMERCE_SCHEMA_GRAPH,
  models: {
    ...DEFAULT_COMMERCE_SCHEMA_GRAPH.models,
    customers: {
      ...customers,
      columns: {
        ...customers.columns,
        tags: column("tags", "jsonb"),
        last_seen_at: column("last_seen_at", "timestamp"),
        signup_at: column("signup_at", "timestamp"),
        birthday: column("birthday", "timestamp"),
      },
    },
  },
};

describe("AudienceIR campaigns parity on Postgres 18", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  const ids = {} as Record<Name, string>;
  let list: string;

  const audience = (root: unknown): AudienceIR => ({ version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers", root }) as AudienceIR;
  async function matches(root: unknown, nowIso = NOW): Promise<Name[]> {
    const compiled = new PostgresWarehouseDriver().compileAudience(audience(root), PROFILES, { nowIso });
    const { rows } = await t.db.$client.query<{ profile_id: string }>(compiled.sql, [...compiled.params]);
    const names = new Map(Object.entries(ids).map(([name, id]) => [id, name as Name]));
    return rows.map((row) => names.get(row.profile_id)!).sort();
  }
  const prop = (property: string, op: string, value?: unknown) => ({ kind: "property", property, op, value });
  const event = (eventName: string, over: Record<string, unknown> = {}) =>
    ({ kind: "event", eventName, quantifier: { op: ">=", value: 1 }, window: { kind: "last_days", days: 30 }, ...over });
  const api = (method: string, path: string, body?: unknown) =>
    t.call(method, `/admin/v1/workspaces/${w.slug}/cdp${path}`, { admin: true, body });

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => new Date(NOW) });
    w = await seedWorkspace(t);
    const attributes: Record<Name, Record<string, unknown>> = {
      ada: { first_name: "Ada_100%", tags: ["vip", "beta"], last_seen_at: "2026-12-20T08:00:00Z", signup_at: "2026-01-01T00:00:00Z", birthday: "1990-12-25" },
      bob: { first_name: "Bob", tags: ["beta"], last_seen_at: "2026-12-18T12:00:00Z", signup_at: "2026-12-15T00:00:00Z", birthday: "1992-02-29" },
      cy: { first_name: "a%b_c", tags: "vip", last_seen_at: "not a time", birthday: "1985-01-02" },
      dee: {},
    };
    const pool = t.db.$client;
    for (const name of Object.keys(attributes) as Name[]) {
      ids[name] = randomUUID();
      await pool.query("INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES ($1, $2, $3)", [w.workspaceId, ids[name], attributes[name]]);
    }
    const events: [Name, string, string, Record<string, unknown>][] = [
      ["ada", "purchase", "2026-12-10T00:00:00Z", { value_minor: 1000 }],
      ["ada", "purchase", "2026-12-12T00:00:00Z", { value_minor: 3000 }],
      ["ada", "purchase", "2026-06-01T00:00:00Z", { value_minor: 90000 }],
      ["bob", "purchase", "2026-12-11T00:00:00Z", { value_minor: 500 }],
      ["cy", "purchase", "2026-12-11T00:00:00Z", { value_minor: "abc" }],
      ["ada", "order_completed", "2026-12-12T00:00:00Z", { items: [{ sku: "SKU-1", category: "shoes" }, { sku: "SKU-2", category: "hats" }] }],
      ["bob", "order_completed", "2026-12-12T00:00:00Z", { items: [{ sku: "sku-3", category: "shoes", tags: ["sale"] }] }],
      ["cy", "order_completed", "2026-12-12T00:00:00Z", { items: [{ category: "bags" }] }],
    ];
    for (const [name, eventName, at, properties] of events) {
      await pool.query(
        "INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties) VALUES ($1, $2, $3, $4, $5, $6)",
        [w.workspaceId, randomUUID(), ids[name], eventName, at, properties],
      );
    }
    const created = await api("POST", "/lists", { name: "Bob only" });
    assert.equal(created.status, 201, created.text);
    list = created.json.list_id;
    assert.equal((await api("POST", `/lists/${list}/members/add`, { profile_ids: [ids.bob] })).status, 200);
  });
  after(() => t.drop());

  it("matches starts_with, ends_with and not_contains case-insensitively with literal wildcards", async () => {
    assert.deepEqual(await matches(prop("first_name", "starts_with", "ad")), ["ada"]);
    assert.deepEqual(await matches(prop("first_name", "starts_with", "a%")), ["cy"]);
    assert.deepEqual(await matches(prop("first_name", "ends_with", "%")), ["ada"]);
    assert.deepEqual(await matches(prop("first_name", "ends_with", "_C")), ["cy"]);
    assert.deepEqual(await matches(prop("first_name", "not_contains", "B")), ["ada"]);
  });

  it("matches relative times and skips unparseable values instead of failing the query", async () => {
    assert.deepEqual(await matches(prop("last_seen_at", "in_last_hours", 6)), ["ada"]);
    assert.deepEqual(await matches(prop("last_seen_at", "in_last_hours", 72)), ["ada", "bob"]);
    assert.deepEqual(await matches(prop("signup_at", "more_than_days_ago", 30)), ["ada"]);
    assert.deepEqual(await matches(prop("signup_at", "more_than_days_ago", 0)), ["ada", "bob"]);
  });

  it("matches relative times on a physical TIMESTAMPTZ profile column as well as on JSON attributes", async () => {
    const withCreatedAt: SchemaGraph = {
      ...PROFILES,
      models: { ...PROFILES.models, customers: { ...PROFILES.models.customers!, columns: { ...PROFILES.models.customers!.columns, created_at: column("created_at", "timestamp") } } },
    };
    const pool = t.db.$client;
    await pool.query("UPDATE cdp_profiles SET created_at = $2 WHERE profile_id = $1", [ids.ada, "2026-12-20T09:00:00Z"]);
    await pool.query("UPDATE cdp_profiles SET created_at = $2 WHERE profile_id = $1", [ids.bob, "2026-10-01T00:00:00Z"]);
    await pool.query("UPDATE cdp_profiles SET created_at = $2 WHERE profile_id = $1", [ids.cy, "2026-12-19T12:00:00Z"]);
    await pool.query("UPDATE cdp_profiles SET created_at = $2 WHERE profile_id = $1", [ids.dee, "1990-12-26T00:00:00Z"]);
    const over = async (root: unknown, nowIso = NOW): Promise<Name[]> => {
      const compiled = new PostgresWarehouseDriver().compileAudience(audience(root), withCreatedAt, { nowIso });
      const { rows } = await pool.query<{ profile_id: string }>(compiled.sql, [...compiled.params]);
      const names = new Map(Object.entries(ids).map(([name, id]) => [id, name as Name]));
      return rows.map((row) => names.get(row.profile_id)!).sort();
    };
    assert.deepEqual(await over(prop("created_at", "in_last_hours", 6)), ["ada"]);
    assert.deepEqual(await over(prop("created_at", "in_last_hours", 30)), ["ada", "cy"]);
    assert.deepEqual(await over(prop("created_at", "more_than_days_ago", 30)), ["bob", "dee"]);
    assert.deepEqual(await over(prop("created_at", "birthday_in_next_days", 6), "2026-12-22T12:00:00Z"), ["dee"]);
  });

  it("matches upcoming birthdays across the year end and on February 28 outside leap years", async () => {
    assert.deepEqual(await matches(prop("birthday", "birthday_in_next_days", 7)), ["ada"]);
    assert.deepEqual(await matches(prop("birthday", "birthday_in_next_days", 14)), ["ada", "cy"]);
    assert.deepEqual(await matches(prop("birthday", "birthday_in_next_days", 0), "2026-12-25T23:00:00Z"), ["ada"]);
    assert.deepEqual(await matches(prop("birthday", "birthday_in_next_days", 3), "2027-02-25T00:00:00Z"), ["bob"]);
    assert.deepEqual(await matches(prop("birthday", "birthday_in_next_days", 3), "2028-02-25T00:00:00Z"), []);
    assert.deepEqual(await matches(prop("birthday", "birthday_in_next_days", 4), "2028-02-25T00:00:00Z"), ["bob"]);
  });

  it("matches array membership only on JSON arrays", async () => {
    assert.deepEqual(await matches(prop("tags", "array_contains", "vip")), ["ada"]);
    assert.deepEqual(await matches(prop("tags", "array_contains", "beta")), ["ada", "bob"]);
  });

  it("matches static list membership and fails closed for a list that does not exist", async () => {
    assert.deepEqual(await matches({ kind: "list_ref", listId: list, member: true }), ["bob"]);
    assert.deepEqual(await matches({ kind: "list_ref", listId: list.toUpperCase(), member: false }), ["ada", "cy", "dee"]);
    const missing = randomUUID();
    assert.deepEqual(await matches({ kind: "list_ref", listId: missing, member: true }), []);
    assert.deepEqual(await matches({ kind: "list_ref", listId: missing, member: false }), []);
  });

  it("compares event aggregates over numeric property values inside the window", async () => {
    const agg = (aggregate: string, op: string, value: number) =>
      event("purchase", { aggregate, aggregateField: "value_minor", quantifier: { op, value } });
    assert.deepEqual(await matches(agg("sum", ">=", 4000)), ["ada"]);
    assert.deepEqual(await matches(agg("sum", "<", 1000)), ["bob", "cy", "dee"]);
    assert.deepEqual(await matches(agg("avg", ">", 1500)), ["ada"]);
    assert.deepEqual(await matches(agg("avg", "<", 1000)), ["bob"]);
    assert.deepEqual(await matches(agg("max", ">=", 3000)), ["ada"]);
    assert.deepEqual(await matches(agg("min", "<=", 500)), ["bob"]);
    assert.deepEqual(await matches(event("purchase", { aggregate: "count", quantifier: { op: "=", value: 2 } })), ["ada"]);
    assert.deepEqual(await matches({ ...agg("sum", ">=", 90000), window: { kind: "all_time" } }), ["ada"]);
  });

  it("filters events on nested array paths, with negative operators meaning no element matches", async () => {
    const nested = (key: string, op: string, value?: unknown) => event("order_completed", { propertyFilters: [{ key, op, value }] });
    assert.deepEqual(await matches(nested("items[].category", "eq", "hats")), ["ada"]);
    assert.deepEqual(await matches(nested("items[].sku", "in", ["sku-3", "SKU-9"])), ["bob"]);
    assert.deepEqual(await matches(nested("items[].sku", "starts_with", "SKU-")), ["ada", "bob"]);
    assert.deepEqual(await matches(nested("items[].category", "neq", "shoes")), ["cy"]);
    assert.deepEqual(await matches(nested("items[].sku", "not_exists")), ["cy"]);
    assert.deepEqual(await matches(nested("items[].tags", "array_contains", "sale")), ["bob"]);
    assert.deepEqual(await matches(nested("items[].tags[]", "eq", "sale")), ["bob"]);
  });

  it("counts an inline or saved audience exactly, in the route's workspace, without returning profile ids", async () => {
    const ir = { ...audience(prop("first_name", "exists")), workspaceId: randomUUID() };
    const inline = await api("POST", "/audiences/count", { ir });
    assert.equal(inline.status, 200, inline.text);
    assert.deepEqual(inline.json, { as_of: NOW, count: 3 });
    const saved = await api("POST", "/audiences", { name: "On the list", ir: audience({ kind: "list_ref", listId: list, member: true }) });
    assert.equal(saved.status, 201, saved.text);
    const byId = await api("POST", "/audiences/count", { audience_id: saved.json.audience_id });
    assert.deepEqual(byId.json, { as_of: NOW, count: 1 });
    const resolved = await api("POST", "/audiences/resolve", { include_audience_ids: [saved.json.audience_id] });
    assert.equal(resolved.json.profile_ids.length, byId.json.count);
  });

  it("refuses ambiguous, unknown and privacy-refused count requests", async () => {
    const ir = audience(prop("first_name", "exists"));
    assert.equal((await api("POST", "/audiences/count", {})).status, 400);
    assert.equal((await api("POST", "/audiences/count", { ir, audience_id: randomUUID() })).status, 400);
    assert.equal((await api("POST", "/audiences/count", { ir, extra: true })).status, 400);
    assert.equal((await api("POST", "/audiences/count", { audience_id: randomUUID() })).status, 404);
    const refused = await api("POST", "/audiences/count", { ir: audience({ kind: "object", slug: "pets", exists: true }), context: "external_sync" });
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error, "count_refused");
    const other = await seedWorkspace(t, { slug: "count-other" });
    const foreign = await t.call("POST", `/admin/v1/workspaces/${other.slug}/cdp/audiences/count`, { admin: true, body: { ir } });
    assert.deepEqual(foreign.json, { as_of: NOW, count: 0 });
    assert.equal((await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/count`, { body: { ir } })).status, 401);
  });
});
