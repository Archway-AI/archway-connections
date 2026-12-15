import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const COMPUTED_AT = "2026-06-29T00:00:00.000Z";
const AS_OF = "2026-06-26T00:00:00.000Z";
const definition = {
  key: "purchase_total", name: "Purchase total", source_kind: "events",
  event_name: "purchase", property_path: "value_minor", aggregation: "sum", window: "7d",
};

function admin(t: TestApp, workspace: string) {
  return (method: string, route: string, body?: unknown) =>
    t.call(method, `/admin/v1/workspaces/${workspace}/cdp/${route}`, { admin: true, body });
}

async function readTraits(t: TestApp, workspace: string, profile: string) {
  const values = await t.db.execute<{ saved: unknown; cached: unknown }>(sql`
    SELECT traits_cache AS cached, coalesce((
      SELECT jsonb_object_agg(trait_key, value_json) FROM cdp_profile_computed_traits t
      WHERE t.workspace_id = p.workspace_id AND t.profile_id = p.profile_id
    ), '{}'::jsonb) AS saved
    FROM cdp_profiles p WHERE p.workspace_id = ${workspace}::uuid AND p.profile_id = ${profile}::uuid
  `);
  return values.rows[0]!;
}

test("computes all nine aggregations in Postgres, with inclusive as-of bounds and typed filters", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true, now: () => new Date(COMPUTED_AT) });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const other = await seedWorkspace(t, { slug: "other" });
  const [active, empty, suppressed, future] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, suppressed_at, created_at)
    VALUES (${w.workspaceId}, ${active}, NULL, '2026-01-01'),
      (${w.workspaceId}, ${empty}, NULL, '2026-01-01'),
      (${w.workspaceId}, ${suppressed}, '2026-01-02', '2026-01-01'),
      (${w.workspaceId}, ${future}, NULL, '2026-06-28'),
      (${other.workspaceId}, ${active}, NULL, '2026-01-01')
  `);
  await t.db.execute(sql`
    INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties)
    SELECT ${w.workspaceId}::uuid, ${active}::uuid, id, event_name, at::timestamptz, properties::jsonb
    FROM (VALUES
      ('a', 'purchase', '2026-06-19T00:00:00Z', '{"value_minor":9,"category":"eligible"}'),
      ('b', 'purchase', '2026-06-19T00:00:00Z', '{"value_minor":3,"category":"eligible"}'),
      ('c', 'purchase', '2026-06-26T00:00:00Z', '{"value_minor":3,"category":"eligible"}'),
      ('d', 'purchase', '2026-06-26T00:00:00Z', '{"value_minor":9,"category":"eligible"}'),
      ('e', 'purchase', '2026-06-18T23:59:59.999999Z', '{"value_minor":999,"category":"eligible"}'),
      ('f', 'purchase', '2026-06-26T00:00:00.000001Z', '{"value_minor":999,"category":"eligible"}'),
      ('g', 'purchase', '2026-06-25T00:00:00Z', '{"value_minor":999,"category":"ineligible"}'),
      ('h', 'purchase', '2026-06-25T00:00:00Z', '{"value_minor":"999","category":"eligible"}'),
      ('i', 'purchase', '2026-06-25T00:00:00Z', '{"value_minor":2.5,"category":"eligible"}'),
      ('j', 'custom_signal', '2026-06-25T00:00:00Z', '{"value_minor":999,"category":"eligible"}')
    ) e(id, event_name, at, properties)
    UNION ALL SELECT ${other.workspaceId}::uuid, ${active}::uuid, 'a', 'purchase',
      '2026-06-25T00:00:00Z'::timestamptz, '{"value_minor":1000,"category":"eligible"}'::jsonb
  `);
  const call = admin(t, w.slug);
  const conditions = [{ field: "category", op: "eq", value: "eligible" }];
  const expected = { count: 4, sum: 24, avg: 6, min: 3, max: 9, first: 9, last: 9, most_frequent: 3, exists: true };
  for (const aggregation of Object.keys(expected)) {
    const saved = await call("POST", "traits", {
      ...definition, key: `purchase_${aggregation}`, aggregation,
      property_path: "properties.value_minor", filter_json: { conditions },
    });
    assert.equal(saved.status, 200, saved.text);
  }
  const noProperty = await call("POST", "traits", {
    ...definition, key: "purchase_lifetime", aggregation: "count", window: "lifetime",
    property_path: undefined, filter_json: { conditions },
  });
  assert.equal(noProperty.status, 200, noProperty.text);
  const computed = await call("POST", "traits/compute", { asOf: AS_OF });
  assert.equal(computed.status, 200, computed.text);
  assert.equal(computed.json.persisted, 13);
  const expectedTraits = { ...Object.fromEntries(Object.entries(expected).map(([agg, value]) => [`purchase_${agg}`, value])), purchase_lifetime: 7 };
  assert.deepEqual(await readTraits(t, w.workspaceId, active), { cached: expectedTraits, saved: expectedTraits });
  const expectedEmpty = { purchase_count: 0, purchase_exists: false, purchase_lifetime: 0 };
  assert.deepEqual(await readTraits(t, w.workspaceId, empty), { saved: expectedEmpty, cached: expectedEmpty });
  for (const id of [suppressed, future]) {
    assert.deepEqual(await readTraits(t, w.workspaceId, id), { cached: {}, saved: {} });
  }
  assert.deepEqual(await readTraits(t, other.workspaceId, active), { cached: {}, saved: {} });

  const inspected = await call("GET", `profiles/${active}`);
  assert.equal(inspected.status, 200, inspected.text);
  assert.deepEqual(inspected.json.traits, expectedTraits);
  const audience = await call("POST", "audiences/resolve", {
    ir: {
      version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
      root: { kind: "trait", trait: "purchase_sum", op: "gte", value: 24 },
    },
  });
  assert.equal(audience.status, 200, audience.text);
  assert.deepEqual(audience.json.profile_ids, [active]);
});

test("definition updates, disablement, deletion and recompute remove stale values atomically", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const profile = randomUUID();
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, traits_cache, created_at)
    VALUES (${w.workspaceId}, ${profile}, '{"orders_count":12}', '2026-01-01')
  `);
  await t.db.execute(sql`
    INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties)
    VALUES (${w.workspaceId}, ${profile}, 'purchase-a', 'purchase', ${AS_OF}, '{"value_minor":12}')
  `);
  const call = admin(t, w.slug);
  const verify = async (value?: number) => {
    const saved = value === undefined ? {} : { purchase_total: value };
    assert.deepEqual(await readTraits(t, w.workspaceId, profile), { saved, cached: { orders_count: 12, ...saved } });
  };
  assert.equal((await call("POST", "traits", definition)).status, 200);
  assert.equal((await call("POST", "traits/compute", { asOf: AS_OF })).status, 200);
  await verify(12);
  assert.equal((await call("POST", "traits", { ...definition, name: "Renamed purchase total" })).status, 200);
  await verify(12);
  assert.equal((await call("POST", "traits/compute", { asOf: "2026-07-06T00:00:00Z" })).status, 200);
  await verify();
  assert.equal((await call("POST", "traits/compute", { asOf: AS_OF })).status, 200);
  await verify(12);
  assert.equal((await call("POST", "traits", { ...definition, aggregation: "count" })).status, 200);
  await verify();
  assert.equal((await call("POST", "traits/compute", { asOf: AS_OF })).status, 200);
  await verify(1);
  assert.equal((await call("POST", "traits", { ...definition, enabled: false })).status, 200);
  await verify();
  const listed = await call("GET", "traits");
  assert.equal(listed.status, 200, listed.text);
  assert.equal(listed.json.traits[0].enabled, false);
  assert.equal((await call("POST", "traits", definition)).status, 200);
  assert.equal((await call("POST", "traits/compute", { asOf: AS_OF })).status, 200);
  await verify(12);
  assert.equal((await call("DELETE", "traits/purchase_total")).status, 200);
  await verify();
  assert.deepEqual((await call("GET", "traits")).json.traits, []);
});

test("rejects unsafe keys, fields, and filter types, while binding hostile-looking string literals", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const call = admin(t, w.slug);
  for (const body of [
    { key: "__proto__" },
    { key: "profile_id" },
    { key: "orders_30d" },
    { key: "best_send_hour" },
    { key: "bad-key" },
    { event_name: "purchase'; --" },
    { property_path: "value_minor}') FROM workspaces; --" },
    { property_path: "properties.raw_email", aggregation: "last" },
    { property_path: "properties.contact.email", aggregation: "last" },
    { property_path: "category" },
    { filter_json: { conditions: [{ field: "raw_email", op: "exists" }] } },
    { filter_json: { conditions: [{ field: "value_minor", op: "gt", value: "0" }] } },
    { filter_json: { where: "true" } },
  ]) {
    const response = await call("POST", "traits", { ...definition, ...body });
    assert.equal(response.status, 400, response.text);
  }
  const body = {
    ...definition,
    filter_json: { conditions: [{ field: "category", op: "eq", value: "x' OR true --" }] },
  };
  assert.equal((await call("POST", "traits", body)).status, 200);
  assert.equal((await call("POST", "traits/compute", { asOf: AS_OF })).status, 200);
  assert.equal((await call("GET", "traits")).json.traits.length, 1);
});

test("governed traits require explicit result permissions and traverse scoped related entities once", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const other = await seedWorkspace(t, { slug: "other" });
  const profile = randomUUID();
  const offer = randomUUID();
  const remoteOffer = randomUUID();
  await t.db.execute(sql`
    CREATE SCHEMA IF NOT EXISTS cdp_related;
    CREATE TABLE cdp_related.offers (workspace_id uuid, offer_id uuid, created_at timestamptz, amount int, private_hint text);
    CREATE TABLE cdp_related.links (workspace_id uuid, link_id uuid, profile_id uuid, offer_id uuid);
  `);
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, created_at) VALUES (${w.workspaceId}, ${profile}, '2026-01-01');
  `);
  await t.db.execute(sql`
    INSERT INTO cdp_related.offers VALUES
      (${w.workspaceId}, ${offer}, '2026-06-19T00:00:00Z', 16, 'hidden'),
      (${w.workspaceId}, ${remoteOffer}, '2026-06-23T00:00:00Z', 48, 'hidden'),
      (${other.workspaceId}, ${offer}, '2026-06-24T00:00:00Z', 64, 'hidden');
  `);
  await t.db.execute(sql`
    INSERT INTO cdp_related.links VALUES
      (${w.workspaceId}, uuidv7(), ${profile}, ${offer}),
      (${w.workspaceId}, uuidv7(), ${profile}, ${offer}),
      (${other.workspaceId}, uuidv7(), ${profile}, ${remoteOffer});
  `);
  const field = (name: string, valueType: string, allowed_uses = ["segmentation", "personalization"]) =>
    ({ name, valueType, allowed_uses, sensitivity: "public" });
  const graph = {
    parentModel: "person",
    models: {
      person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: { profile_id: field("profile_id", "uuid") },
        relations: [{ name: "offers", targetModel: "offers", parentKey: "profile_id", foreignKey: "offer_id",
          cardinality: "N:M", through: { model: "links", sourceKey: "profile_id", targetKey: "offer_id" } }],
      },
      offers: {
        name: "offers", kind: "related", tableName: "offers", primaryKey: "offer_id",
        columns: {
          offer_id: field("offer_id", "uuid"), created_at: field("created_at", "timestamp"),
          amount: field("amount", "integer"), private_hint: field("private_hint", "string", ["segmentation"]),
        },
      },
      links: {
        name: "links", kind: "related", tableName: "links", primaryKey: "link_id",
        columns: { link_id: field("link_id", "uuid"), profile_id: field("profile_id", "uuid"), offer_id: field("offer_id", "uuid") },
      },
    },
    traits: { offer_sum: field("offer_sum", "integer"), relabeled: field("relabeled", "integer", ["segmentation", "personalization", "external_destination"]) },
  };
  const call = admin(t, w.slug);
  const put = await call("PUT", "data-graph", { graph });
  assert.equal(put.status, 200, put.text);
  const trait = { key: "offer_sum", name: "Offer amount", aggregation: "sum", window: "7d",
    source_kind: "data_graph", entity_name: "offers", property_path: "amount" };
  for (const body of [
    { ...trait, key: "unregistered" },
    { ...trait, key: "relabeled" },
    { ...trait, aggregation: "avg" },
    { ...trait, filter_json: { conditions: [{ field: "private_hint", op: "exists" }] } },
  ]) {
    const refused = await call("POST", "traits", body);
    assert.equal(refused.status, 400, refused.text);
  }
  const saved = await call("POST", "traits", trait);
  assert.equal(saved.status, 200, saved.text);
  const computed = await call("POST", "traits/compute", { asOf: AS_OF });
  assert.equal(computed.status, 200, computed.text);
  assert.deepEqual(await readTraits(t, w.workspaceId, profile), { cached: { offer_sum: 16 }, saved: { offer_sum: 16 } });
  const changed = await call("PUT", "data-graph", {
    graph: { ...graph, traits: { ...graph.traits, offer_sum: field("offer_sum", "integer", ["segmentation"]) } },
  });
  assert.equal(changed.status, 200, changed.text);
  assert.deepEqual(await readTraits(t, w.workspaceId, profile), { cached: {}, saved: {} });
  const skipped = await call("POST", "traits/compute", { asOf: AS_OF });
  assert.equal(skipped.status, 200, skipped.text);
  assert.deepEqual(skipped.json.skipped, []);
  assert.equal((await call("GET", "traits")).json.traits[0].enabled, false);
  assert.equal((await call("POST", "traits", trait)).status, 400);
  assert.deepEqual(await readTraits(t, w.workspaceId, profile), { cached: {}, saved: {} });
});
