import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { klaviyoAdapter } from "@archwayai/connections-destinations";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { deliveries, events, retlSyncState } from "../src/db/schema.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, createTestDb } from "./helpers.ts";

const definition = {
  name: "Warehouse members", driver: "postgres", connection_ref: "test_warehouse",
  query_sql: "SELECT row_id, member, email, scope FROM profiles", primary_key_column: "row_id",
  column_mapping: { user_id: "member", email: "email", consent_scope: "scope" },
  schedule_minutes: null,
};

async function setup(ctx: TestContext) {
  const env: Record<string, string> = {};
  const mapped: unknown[] = [];
  const t = await createTestApp({
    adapters: { klaviyo: {
      ...klaviyoAdapter,
      async send(items, context) {
        assert.equal(context.testMode, true);
        mapped.push(...items.map(item => item.item));
        return klaviyoAdapter.send(items, context);
      },
    } },
    credentials: new EnvCredentialSource(env),
  });
  ctx.after(() => t.drop());
  const wh = await createTestDb();
  ctx.after(() => wh.drop());
  await wh.runtimePool.query("CREATE TABLE profiles (row_id int, member text, email text, scope text)");
  await wh.runtimePool.query(`INSERT INTO profiles VALUES
    (1, 'member-1', 'one@example.test', 'marketing'), (2, 'member-2', 'two@example.test', 'denied')`);
  const ws = await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "shop", name: "Shop" } });
  env["CONNECTIONS_WS_" + ws.json.id.toUpperCase().replaceAll("-", "_") + "_TEST_WAREHOUSE_RETL_POSTGRES_URL"] = wh.runtimeUrl;
  const action = (body: object) => t.call("POST", "/admin/v1/workspaces/shop/retl/klaviyo", { admin: true, body });
  const preview = (model = definition) => action({ action: "preview", definition: model });
  const start = (revision: string, model = definition) => action({ action: "start", definition: model, revision });
  return { t, mapped, warehouse: wh.runtimePool, preview, start, run: (id: string) => action({ action: "run", id }) };
}

it("binds reviewed profile fields to the baseline and maps a postal-code-only change once", async ctx => {
  const { t, mapped, warehouse, preview, start, run } = await setup(ctx);
  await warehouse.query(`ALTER TABLE profiles ADD COLUMN family text, ADD COLUMN town text, ADD COLUMN province text,
    ADD COLUMN zip text, ADD COLUMN nation text`);
  await warehouse.query(`UPDATE profiles SET family = 'Lee', town = 'Boston', province = 'MA', zip = '02108', nation = 'US'
    WHERE row_id = 1`);
  const model = {
    ...definition, query_sql: "SELECT * FROM profiles",
    column_mapping: { ...definition.column_mapping, last_name: "family", city: "town", region: "province",
      postal_code: "zip", country: "nation" },
  };
  const review = await preview(model);
  assert.equal(review.status, 200, review.text);
  assert.doesNotMatch(review.text, /Boston|02108|Lee/);
  const overlap = { ...model.column_mapping, city: "scope" };
  assert.equal((await preview({ ...model, column_mapping: overlap })).status, 400);
  const nested = { ...model.column_mapping, city: "towns" };
  assert.equal((await preview({ ...model, column_mapping: nested, query_sql: "SELECT *, ARRAY[town] AS towns FROM profiles" })).status, 409);
  await warehouse.query("UPDATE profiles SET zip = repeat('1',33) WHERE row_id = 1");
  assert.equal((await preview(model)).status, 409);
  assert.equal((await start(review.json.revision, model)).status, 409);
  await warehouse.query("UPDATE profiles SET zip = '02108' WHERE row_id = 1");
  const remapped = { ...model.column_mapping, city: "province" };
  assert.equal((await start(review.json.revision, { ...model, column_mapping: remapped })).status, 409);
  await warehouse.query("UPDATE profiles SET zip = '02109' WHERE row_id = 1");
  assert.equal((await start(review.json.revision, model)).status, 409);
  const started = await start((await preview(model)).json.revision, model);
  assert.equal(started.status, 200, started.text);
  const config = await t.call("GET", "/admin/v1/workspaces/shop/config/export", { admin: true });
  assert.deepEqual(config.json.config.resources.retlSyncs[0].columnMapping, model.column_mapping);
  assert.deepEqual(await t.db.select().from(events), []);
  await warehouse.query("UPDATE profiles SET zip = '02110' WHERE row_id = 1");
  assert.equal((await run(started.json.id)).json.queued_for_test, 1);
  assert.equal((await run(started.json.id)).json.unchanged, 2);
  await runWorkerOnce(t.deps);
  assert.deepEqual(mapped, [{ endpoint: "profile-import", body: { data: { type: "profile", attributes: {
    external_id: "member-1", email: "one@example.test", last_name: "Lee",
    location: { city: "Boston", region: "MA", zip: "02110", country: "US" },
  } } } }]);
  assert.equal(t.vendor.requests.length, 0);
  await warehouse.query("UPDATE profiles SET scope = 'denied', family = repeat('x',101) WHERE row_id = 1");
  const withdrawn = await run(started.json.id);
  assert.equal(withdrawn.json.held_by_consent, 1);
  assert.equal(withdrawn.json.events_rejected, 0);
  assert.equal((await runWorkerOnce(t.deps)).claimed, 0);
});

it("reviews named profile properties and queues a property-only change once, preserving scalar types", async ctx => {
  const { t, mapped, warehouse, preview, start, run } = await setup(ctx);
  await warehouse.query(`ALTER TABLE profiles ADD COLUMN tier text, ADD COLUMN is_vip boolean,
    ADD COLUMN balance float8, ADD COLUMN joined timestamptz, ADD COLUMN optional text`);
  await warehouse.query(`UPDATE profiles SET tier = 'Silver', is_vip = false, balance = 12.75, joined = '2026-01-01T00:00:00Z'`);
  const model = {
    ...definition, query_sql: "SELECT * FROM profiles",
    column_mapping: { ...definition.column_mapping, traits: {
      "Loyalty tier": "tier", VIP: "is_vip", Balance: "balance", Joined: "joined", Notes: "optional",
    } },
  };
  const review = await preview(model);
  assert.equal(review.status, 200, review.text);
  assert.doesNotMatch(review.text, /Silver|12\.75/);
  const renamed = { ...definition.column_mapping, traits: { Membership: "tier" } };
  assert.equal((await start(review.json.revision, { ...model, column_mapping: renamed })).status, 409);
  await warehouse.query("UPDATE profiles SET tier = 'Gold' WHERE row_id = 1");
  assert.equal((await start(review.json.revision, model)).status, 409);
  const started = await start((await preview(model)).json.revision, model);
  assert.equal(started.status, 200, started.text);
  assert.deepEqual(await t.db.select().from(events), []);
  const config = await t.call("GET", "/admin/v1/workspaces/shop/config/export", { admin: true });
  assert.deepEqual(config.json.config.resources.retlSyncs[0].columnMapping, model.column_mapping);
  await warehouse.query("UPDATE profiles SET tier = 'Platinum' WHERE row_id = 1");
  assert.equal((await run(started.json.id)).json.queued_for_test, 1);
  assert.equal((await run(started.json.id)).json.unchanged, 2);
  await runWorkerOnce(t.deps);
  assert.deepEqual(mapped, [{ endpoint: "profile-import", body: { data: { type: "profile", attributes: {
    external_id: "member-1", email: "one@example.test",
    properties: { "Loyalty tier": "Platinum", VIP: false, Balance: 12.75, Joined: "2026-01-01T00:00:00.000Z" },
  } } } }]);
  assert.equal(t.vendor.requests.length, 0);
});

it("refuses reserved or duplicate property names, protected source columns and invalid property values", async ctx => {
  const { preview } = await setup(ctx);
  const model = (traits: unknown, value = "'Gold'") => ({
    ...definition, query_sql: `SELECT *, 'Boston' AS town, ${value} AS tier FROM profiles`,
    column_mapping: { ...definition.column_mapping, city: "town", traits },
  });
  for (const malformed of [[null], { constructor: null }, { "invalid!": 1 }]) {
    assert.equal((await preview(model(malformed))).status, 400);
  }
  for (const name of ["Email", "USER ID", "ConsentScope", "$id", "external_id", "first-name", "constructor", "__proto__",
    "prototype", "toString", "Tier ", "x".repeat(65), "vip"]) {
    assert.equal((await preview(model({ VIP: "tier", [name]: "tier" }))).status, 400, name);
  }
  for (const column of ["email", "MEMBER", "row_id", "scope", "town"]) {
    assert.equal((await preview(model({ Level: column }))).status, 400, column);
  }
  const properties = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`P${i}`, "tier"]));
  assert.equal((await preview(model(properties))).status, 400);
  delete properties.P32;
  assert.equal((await preview(model(properties, "repeat('x', 1024)"))).status, 200);
  for (const value of ["repeat('界', 1024)", "repeat(chr(1), 1024)"]) {
    assert.equal((await preview(model(properties, value))).status, 409, value);
  }
  for (const value of ["ARRAY[1]", "'NaN'::float8", "9007199254740992::float8", "repeat('x', 1025)"]) {
    assert.equal((await preview(model({ Level: "tier" }, value))).status, 409, value);
  }
});

it("withdraws a queued grant even if a different customer has invalid custom properties", async ctx => {
  const { t, warehouse, preview, start, run } = await setup(ctx);
  await warehouse.query("ALTER TABLE profiles ADD COLUMN tier jsonb");
  const model = {
    ...definition, query_sql: "SELECT * FROM profiles",
    column_mapping: { ...definition.column_mapping, traits: { Level: "tier" } },
  };
  const started = await start((await preview(model)).json.revision, model);
  assert.equal(started.status, 200);
  const { id } = started.json;
  await warehouse.query(`UPDATE profiles SET tier = '"Gold"' WHERE row_id = 1`);
  assert.equal((await run(id)).json.queued_for_test, 1);
  assert.equal((await t.db.select().from(deliveries))[0]?.status, "pending");
  await warehouse.query(`UPDATE profiles SET scope = CASE WHEN row_id = 1 THEN 'denied' ELSE 'marketing' END,
    tier = '{"malformed":true}'`);
  const rejected = await run(id);
  assert.equal(rejected.status, 409);
  assert.doesNotMatch(rejected.text, /malformed/);
  const state = await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey);
  assert.deepEqual(state.map(r => [r.lastConsentScope, r.lastIdentity]), [["denied", {}], ["denied", {}]]);
  assert.equal((await runWorkerOnce(t.deps)).claimed, 0);
  assert.equal((await t.db.select().from(deliveries))[0]?.status, "blocked_consent");
});

it("binds each warehouse key to one valid customer ID across preview and silent baseline", async ctx => {
  const { t, warehouse, preview, start, run } = await setup(ctx);
  const review = await preview();
  assert.equal(review.status, 200);
  const overlap = { ...definition.column_mapping, user_id: "scope" };
  assert.equal((await preview({ ...definition, column_mapping: overlap })).status, 400);
  assert.ok(!review.text.includes("member-1"));
  await warehouse.query("UPDATE profiles SET row_id = 3 - row_id");
  assert.equal((await start(review.json.revision)).status, 409);
  await warehouse.query("UPDATE profiles SET row_id = 3 - row_id");
  for (const value of [null, "0", "anonymous", "member-2", " member-1 "]) {
    await warehouse.query("UPDATE profiles SET member = $1 WHERE row_id = 1", [value]);
    assert.equal((await preview()).status, 409);
  }
  const booleanId = "SELECT row_id, row_id = 1 AS member, email, scope FROM profiles";
  assert.equal((await preview({ ...definition, query_sql: booleanId })).status, 409);
  await warehouse.query("UPDATE profiles SET member = 'member-1' WHERE row_id = 1");
  const started = await start(review.json.revision);
  assert.equal(started.status, 200);
  const rows = await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey);
  assert.deepEqual(rows.map(r => [r.rowKey, r.lastIdentity]), [["1", { user_id: "member-1" }], ["2", {}]]);
  assert.ok(!JSON.stringify(rows).includes("member-2"));
  assert.equal((await run(started.json.id)).json.unchanged, 2);
  assert.deepEqual(await t.db.select().from(events), []);
  await warehouse.query("UPDATE profiles SET member = 'different' WHERE row_id = 2");
  assert.equal((await run(started.json.id)).status, 409);
  await warehouse.query("UPDATE profiles SET member = 'member-2', row_id = 3 WHERE row_id = 2");
  assert.equal((await run(started.json.id)).status, 409);
  assert.deepEqual(await t.db.select().from(events), []);
});

it("uses the customer ID for delivery and preserves a withdrawal when a match becomes invalid", async ctx => {
  const { t, warehouse, preview, start, run } = await setup(ctx);
  const started = await start((await preview()).json.revision);
  assert.equal(started.status, 200);
  const { id } = started.json;
  await warehouse.query("UPDATE profiles SET email = 'new@example.test' WHERE row_id = 1");
  assert.equal((await run(id)).json.queued_for_test, 1);
  const [event] = await t.db.select().from(events);
  assert.deepEqual(event?.personKeys.filter(key => key.startsWith("uid:")), ["uid:member-1"]);
  await warehouse.query("UPDATE profiles SET member = 'unexpected' WHERE row_id = 1");
  assert.equal((await run(id)).status, 409);
  assert.equal((await t.db.select().from(events)).length, 1);
  await warehouse.query("UPDATE profiles SET scope = 'denied' WHERE row_id = 1");
  await warehouse.query("INSERT INTO profiles VALUES (1, 'member-1', 'new@example.test', 'analytics')");
  assert.equal((await run(id)).status, 409);
  assert.equal((await runWorkerOnce(t.deps)).claimed, 0);
  const queue = await t.db.select({ status: deliveries.status }).from(deliveries);
  assert.deepEqual(queue.map(d => d.status), ["blocked_consent", "blocked_consent"]);
  const withdrawal = await t.pool.query("SELECT scope FROM consent_withdrawals WHERE person_key = 'uid:member-1'");
  assert.deepEqual(withdrawal.rows, [{ scope: "denied" }]);
  await warehouse.query("UPDATE profiles SET row_id = 3, member = 'member-3' WHERE scope = 'analytics'");
  await warehouse.query("UPDATE profiles SET member = 'member-1' WHERE row_id = 1");
  const repaired = await run(id);
  assert.equal(repaired.json.unchanged, 2);
  assert.equal(repaired.json.queued_for_test, 0);
});

for (const [change, sql] of [
  ["the warehouse key moves", "UPDATE profiles SET row_id = 3 WHERE row_id = 1"],
  ["the email column disappears", "ALTER TABLE profiles RENAME COLUMN email TO old_email"],
  ["the name column disappears", "ALTER TABLE profiles RENAME COLUMN name TO old_name"],
  ["the city column disappears", "ALTER TABLE profiles RENAME COLUMN town TO old_town"],
  ["a custom property column disappears", "ALTER TABLE profiles RENAME COLUMN tier TO old_tier"],
] as const) {
  it(`blocks queued marketing after withdrawal when ${change}`, async ctx => {
    const { t, warehouse, preview, start, run } = await setup(ctx);
    await warehouse.query("ALTER TABLE profiles ADD COLUMN name text, ADD COLUMN town text, ADD COLUMN tier text");
    const model = {
      ...definition, query_sql: "SELECT * FROM profiles",
      column_mapping: { ...definition.column_mapping, first_name: "name", city: "town", traits: { Level: "tier" } },
    };
    const started = await start((await preview(model)).json.revision, model);
    assert.equal(started.status, 200);
    const { id } = started.json;
    await warehouse.query("UPDATE profiles SET email = 'new@example.test' WHERE row_id = 1");
    assert.equal((await run(id)).json.queued_for_test, 1);
    await warehouse.query("UPDATE profiles SET scope = 'denied' WHERE row_id = 1");
    await warehouse.query(sql);
    assert.equal((await run(id)).status, 409);
    assert.equal((await run(id)).status, 409);
    const state = await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey);
    assert.deepEqual(state.map(r => [r.rowKey, r.lastConsentScope, r.lastIdentity]), [["1", "denied", {}], ["2", "denied", {}]]);
    assert.equal((await t.db.select().from(events)).length, 2);
    assert.equal((await runWorkerOnce(t.deps)).claimed, 0);
  });
}

it("holds both prior grants when a withdrawn customer and a marketing customer swap keys", async ctx => {
  const { t, warehouse, preview, start, run } = await setup(ctx);
  await warehouse.query("UPDATE profiles SET scope = 'marketing'");
  const started = await start((await preview()).json.revision);
  assert.equal(started.status, 200);
  const { id } = started.json;
  await warehouse.query("UPDATE profiles SET email = 'new-' || email");
  assert.equal((await run(id)).json.queued_for_test, 2);
  await warehouse.query("UPDATE profiles SET row_id = 3 - row_id, scope = CASE WHEN row_id = 1 THEN 'denied' ELSE 'marketing' END");
  assert.equal((await run(id)).status, 409);
  const withdrawals = await t.pool.query("SELECT person_key, scope FROM consent_withdrawals WHERE person_key LIKE 'uid:%' ORDER BY person_key");
  assert.deepEqual(withdrawals.rows, [
    { person_key: "uid:member-1", scope: "denied" },
    { person_key: "uid:member-2", scope: "denied" },
  ]);
  assert.equal((await runWorkerOnce(t.deps)).claimed, 0);
});
