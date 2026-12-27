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
  await t.runtimeDb.execute(sql`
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
  await t.db.execute(sql`
    UPDATE cdp_related.offers SET amount = 21 WHERE workspace_id = ${w.workspaceId} AND offer_id = ${offer}
  `);
  const selected = await call("POST", "traits/compute", { asOf: AS_OF, profileIds: [profile] });
  assert.equal(selected.status, 200, selected.text);
  assert.deepEqual(await readTraits(t, w.workspaceId, profile), { cached: { offer_sum: 21 }, saved: { offer_sum: 21 } });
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

test("rejects PostgreSQL-incompatible ISO timestamps before entering materialization", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const call = admin(t, w.slug);
  const profile = randomUUID();
  await t.db.execute(sql`INSERT INTO cdp_profiles (workspace_id, profile_id, created_at)
    VALUES (${w.workspaceId}, ${profile}, '2026-01-01')`);
  await t.db.execute(sql`INSERT INTO commerce_orders (workspace_id, profile_id, order_id, status, currency, total_minor, created_at)
    VALUES (${w.workspaceId}, ${profile}, 'order-a', 'paid', 'USD', 42, ${AS_OF})`);
  const orderTrait = {
    ...definition, key: "order_total", source_kind: "data_graph",
    event_name: undefined, entity_name: "orders", property_path: "total_minor",
  };
  const timestampFilter = (value: string) => ({ conditions: [{ field: "created_at", op: "eq", value }] });
  const valid = { ...orderTrait, filter_json: timestampFilter("2026-06-26T15:59:00+15:59") };
  assert.equal((await call("POST", "traits", valid)).status, 200);
  assert.equal((await call("POST", "traits/compute", { asOf: AS_OF })).status, 200);
  assert.deepEqual((await readTraits(t, w.workspaceId, profile)).saved, { order_total: 42 });

  await ctx.test("invalid request timestamps return bad input", async () => {
    const response = await call("POST", "traits/compute", { asOf: "0000-01-01T00:00:00Z" });
    assert.equal(response.status, 400, response.text);
    assert.equal(response.json.error, "invalid_trait_compute_options");
  });
  const invalid = ["0000-01-01T00:00:00Z", "2026-06-26T00:00:00+16:00", "2026-06-26T00:00:00-16:00"];
  await ctx.test("invalid timestamp filters are refused during creation or replacement", async () => {
    for (const value of invalid) {
      const response = await call("POST", "traits", { ...orderTrait, filter_json: timestampFilter(value) });
      assert.equal(response.status, 400, response.text);
      assert.equal(response.json.error, "invalid_trait_definition");
    }
  });
  await ctx.test("invalid stored filters clear values and leave the key unavailable", async () => {
    for (const value of invalid) {
      assert.equal((await call("POST", "traits", valid)).status, 200);
      assert.equal((await call("POST", "traits/compute", { asOf: AS_OF })).status, 200);
      await t.db.execute(sql`UPDATE cdp_computed_traits SET filter_json = ${JSON.stringify(timestampFilter(value))}::jsonb
        WHERE workspace_id = ${w.workspaceId}::uuid AND key = 'order_total'`);
      const response = await call("POST", "traits/compute", { asOf: AS_OF });
      assert.equal(response.status, 200, response.text);
      assert.deepEqual(response.json.skipped, ["order_total"]);
      assert.deepEqual(await readTraits(t, w.workspaceId, profile), { cached: {}, saved: {} });
      const noValue = await call("POST", "audiences/compile", { ir: {
        version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
        root: { kind: "trait", trait: "order_total", op: "not_exists" },
      } });
      assert.equal(noValue.status, 400, noValue.text);
    }
  });
});

test("unavailable managed keys cannot republish a custom graph audience based on missing values", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true, now: () => new Date(COMPUTED_AT) });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const call = admin(t, w.slug);
  const [profile, previouslyCached] = [randomUUID(), randomUUID()];
  await t.db.execute(sql`INSERT INTO cdp_profiles (workspace_id, profile_id, created_at, traits_cache)
    VALUES (${w.workspaceId}, ${profile}, '2026-01-01', '{"imported_rank":7}'),
      (${w.workspaceId}, ${previouslyCached}, '2026-01-01', '{"order_total":42}')`);
  const field = (name: string, valueType: string) =>
    ({ name, valueType, sensitivity: "public", allowed_uses: ["segmentation", "personalization"] });
  const graph = {
    parentModel: "person",
    models: {
      person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: { profile_id: field("profile_id", "uuid") },
        relations: [{
          name: "orders", targetModel: "orders", parentKey: "profile_id", foreignKey: "profile_id", cardinality: "1:N",
        }],
      },
      orders: {
        name: "orders", kind: "related", tableName: "commerce_orders", primaryKey: "order_id",
        columns: {
          profile_id: field("profile_id", "uuid"), order_id: field("order_id", "string"),
          created_at: field("created_at", "timestamp"), total_minor: field("total_minor", "integer"),
        },
      },
    },
    traits: { order_total: field("order_total", "integer"), imported_rank: field("imported_rank", "integer") },
  };
  assert.equal((await call("PUT", "data-graph", { graph })).status, 200);
  const missingOrderTotal = {
    version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "person",
    root: { kind: "trait", trait: "order_total", op: "not_exists" },
  };
  const audience = await call("POST", "audiences", { name: "No computed value", ir: missingOrderTotal });
  assert.equal(audience.status, 201, audience.text);
  const audienceId = String(audience.json.audience_id);
  const readAudienceState = async () => (await t.db.execute<{ graph_usable: boolean; is_member: boolean }>(sql`
    SELECT a.graph_usable, coalesce(p.audiences_cache ->> ${audienceId} = 'true', false) AS is_member
    FROM cdp_audiences a JOIN cdp_profiles p USING (workspace_id)
    WHERE a.workspace_id = ${w.workspaceId}::uuid AND a.audience_id = ${audienceId}::uuid AND p.profile_id = ${profile}::uuid
  `)).rows[0]!;
  const materialize = async () => {
    const materialized = await call("POST", "materialize", {});
    assert.equal(materialized.status, 200, materialized.text);
  };
  const requireBlocked = async () => {
    await materialize();
    assert.deepEqual(await readAudienceState(), { graph_usable: false, is_member: false });
    assert.equal((await call("POST", "audiences/compile", { ir: missingOrderTotal })).status, 400);
  };

  await materialize();
  assert.deepEqual(await readAudienceState(), { graph_usable: true, is_member: true });
  const trait = {
    key: "order_total", name: "Order total", source_kind: "data_graph",
    entity_name: "orders", property_path: "total_minor", aggregation: "sum", window: "lifetime",
  };
  await ctx.test("first definition invalidates old values and referencing memberships before computing", async () => {
    assert.equal((await call("POST", "traits", trait)).status, 200);
    assert.deepEqual((await readTraits(t, w.workspaceId, previouslyCached)).saved, {});
    const inspected = await call("GET", `profiles/${previouslyCached}`);
    assert.equal(inspected.status, 200, inspected.text);
    assert.equal(Object.hasOwn(inspected.json.traits, "order_total"), false);
    assert.deepEqual(await readAudienceState(), { graph_usable: false, is_member: false });
    await requireBlocked();
  });

  const computed = await call("POST", "traits/compute", { asOf: AS_OF });
  assert.equal(computed.status, 200, computed.text);
  await materialize();
  assert.deepEqual(await readAudienceState(), { graph_usable: true, is_member: true });
  await ctx.test("disabling persists across a subsequent materialization", async () => {
    assert.equal((await call("POST", "traits", { ...trait, enabled: false })).status, 200);
    await requireBlocked();
  });
  await ctx.test("deletion leaves a managed key unavailable without changing graph configuration", async () => {
    assert.equal((await call("DELETE", "traits/order_total")).status, 200);
    await requireBlocked();
    const raw = await call("GET", "data-graph");
    assert.deepEqual(raw.json.graph.traits.order_total, graph.traits.order_total);
    const unmanaged = await call("POST", "audiences/resolve", { ir: {
      ...missingOrderTotal, root: { kind: "trait", trait: "imported_rank", op: "eq", value: 7 },
    } });
    assert.equal(unmanaged.status, 200, unmanaged.text);
    assert.deepEqual(unmanaged.json.profile_ids, [profile]);
  });
});

test("selected profiles agree with a clean rebuild after duplicate orders, late refunds, suppression and time zone changes", async ctx => {
  const asOf = "2026-11-03T12:00:00.000Z";
  let clock = new Date(asOf);
  const t = await createTestApp({ cdpEnabled: true, now: () => clock });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const call = admin(t, w.slug);
  const compute = async (profileIds?: string[]) => {
    const result = await call("POST", "traits/compute", { asOf, profileIds });
    assert.equal(result.status, 200, result.text);
    return result.json;
  };
  const changeZone = async (zone: string) => {
    const sessions = await Promise.all(Array.from({ length: Math.max(1, t.runtimePool.totalCount) }, () => t.runtimePool.connect()));
    try {
      for (const session of sessions) {
        await session.query("SELECT set_config('TimeZone', $1, false)", [zone]);
        assert.equal((await session.query("SHOW TIME ZONE")).rows[0].TimeZone, zone);
      }
    } finally {
      for (const session of sessions) session.release();
    }
  };
  const track = async (event_id: string, user_id: string, occurred_at: string, value_minor: number) => {
    const event = await t.call("POST", "/v1/track", {
      key: w.writeKey, body: {
        event_id, event_name: "order_adjustment", occurred_at, properties: { value_minor },
        identity: { user_id }, consent: { scope: "marketing" },
      },
    });
    assert.equal(event.status, 202, event.text);
    const { rows } = await t.pool.query("SELECT profile_id FROM cdp_events WHERE workspace_id=$1 AND event_id=$2", [w.workspaceId, event_id]);
    return rows[0].profile_id as string;
  };
  const trait = { ...definition, event_name: "order_adjustment" };
  assert.equal((await call("POST", "traits", trait)).status, 200);
  const buyer = await track("evt_first", "buyer", "2026-10-27T08:00:00-04:00", 1000);
  const other = await track("evt_other", "other", "2026-11-02T08:00:00Z", 300);
  const revoked = await track("evt_revoked", "revoked", "2026-11-02T09:00:00Z", 400);
  const values = (id: string) => readTraits(t, w.workspaceId, id);
  const fresh = async (id: string) => (await t.pool.query(
    "SELECT computed_at FROM cdp_profile_computed_traits WHERE workspace_id=$1 AND profile_id=$2 AND trait_key='purchase_total'",
    [w.workspaceId, id],
  )).rows[0]?.computed_at.toISOString();
  const ready = async () => (await t.pool.query(
    "SELECT ready FROM cdp_managed_trait_keys WHERE workspace_id=$1 AND key='purchase_total'", [w.workspaceId],
  )).rows[0].ready;
  for (const profileIds of [[], ["invalid"], Array(1001).fill(buyer)]) {
    assert.equal((await call("POST", "traits/compute", { profileIds })).status, 400);
  }
  const unready = await compute([buyer]);
  assert.deepEqual(unready.requires_full_refresh, ["purchase_total"]);
  assert.equal(unready.persisted, 0);
  assert.equal(await ready(), false);
  await changeZone("America/New_York");
  assert.equal((await compute()).persisted, 3);
  assert.equal(await ready(), true);
  assert.equal(await fresh(other), asOf);
  const before = await values(other);
  assert.deepEqual((await values(buyer)).saved, { purchase_total: 1000 });

  clock = new Date("2026-11-03T12:05:00Z");
  await track("evt_first", "buyer", "2026-10-27T08:00:00-04:00", 1000);
  await track("evt_expired", "buyer", "2026-10-27T07:59:59-04:00", 9000);
  await track("evt_second", "buyer", "2026-11-01T01:10:00-05:00", 500);
  assert.equal((await compute([buyer, buyer.toUpperCase()])).persisted, 1);
  assert.deepEqual((await values(buyer)).saved, { purchase_total: 1500 });
  await track("evt_late_refund", "buyer", "2026-11-01T01:30:00-04:00", -250);
  await t.pool.query("UPDATE cdp_profiles SET suppressed_at=now() WHERE workspace_id=$1 AND profile_id=$2", [w.workspaceId, revoked]);
  await changeZone("Asia/Kathmandu");
  const partial = await compute([buyer, revoked]);
  assert.equal(partial.persisted, 1);
  assert.deepEqual(partial.skipped, []);
  assert.equal(await fresh(buyer), clock.toISOString());
  assert.equal(await fresh(other), asOf);
  assert.deepEqual(await values(other), before);
  const updated = await values(buyer);
  assert.deepEqual(updated.saved, { purchase_total: 1250 });
  assert.deepEqual(updated.cached, { purchase_total: 1250 });
  assert.deepEqual(await values(revoked), { saved: {}, cached: {} });

  // A definition the graph can no longer authorize must clear values even outside this selection.
  await t.pool.query("UPDATE cdp_computed_traits SET property_path='unknown_field' WHERE workspace_id=$1 AND key='purchase_total'", [w.workspaceId]);
  const invalid = await compute([buyer]);
  assert.deepEqual(invalid.skipped, ["purchase_total"]);
  assert.deepEqual(invalid.requires_full_refresh, []);
  assert.equal(await ready(), false);
  for (const id of [buyer, other]) assert.deepEqual(await values(id), { saved: {}, cached: {} });
  assert.equal((await call("POST", "traits", trait)).status, 200);
  assert.equal((await compute([buyer])).persisted, 0);
  await changeZone("UTC");
  assert.equal((await compute()).persisted, 2);
  assert.deepEqual(await values(buyer), updated);
  assert.deepEqual(await values(other), before);
  assert.deepEqual(await values(revoked), { saved: {}, cached: {} });
  ctx.diagnostic("New York and Kathmandu selected updates matched the UTC rebuild. Duplicate and expired orders contributed zero. The late refund changed 1500 to 1250. The other profile kept its original refresh time and the suppressed profile lost its value.");
});
