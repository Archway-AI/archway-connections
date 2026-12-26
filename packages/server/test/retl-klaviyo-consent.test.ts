import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { deliveries, events, retlSyncState } from "../src/db/schema.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, createTestDb } from "./helpers.ts";

const definition = {
  name: "Profile consent", driver: "postgres", connection_ref: "test_warehouse",
  query_sql: "SELECT id, email, name, scope FROM profiles", primary_key_column: "id",
  column_mapping: { email: "email", first_name: "name", consent_scope: "scope" },
  schedule_minutes: null,
};

async function setup(ctx: TestContext) {
  const env: Record<string, string> = {};
  const t = await createTestApp({ adapters: ADAPTERS, credentials: new EnvCredentialSource(env) });
  ctx.after(() => t.drop());
  const wh = await createTestDb();
  ctx.after(() => wh.drop());
  await wh.runtimePool.query("CREATE TABLE profiles (id text PRIMARY KEY, email text, name text, scope text)");
  const workspace = await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "isolated", name: "Isolated" } });
  assert.equal(workspace.status, 201);
  const prefix = "CONNECTIONS_WS_" + workspace.json.id.toUpperCase().replaceAll("-", "_");
  env[prefix + "_TEST_WAREHOUSE_RETL_POSTGRES_URL"] = wh.runtimeUrl;
  const action = (body: object) => t.call("POST", "/admin/v1/workspaces/isolated/retl/klaviyo", { admin: true, body });
  return { t, warehouse: wh.runtimePool, action };
}

it("rejects unusable Klaviyo external IDs before preview, baseline and later changes, even with email", async ctx => {
  const { t, warehouse, action } = await setup(ctx);
  await warehouse.query("INSERT INTO profiles VALUES ('user-1', 'one@example.test', 'One', 'marketing')");
  const preview = () => action({ action: "preview", definition });
  const reviewed = await preview();
  assert.equal(reviewed.status, 200);
  const start = () => action({ action: "start", definition, revision: reviewed.json.revision });
  for (const id of ["0", "anonymous", "x".repeat(129), " user-1 "]) {
    await warehouse.query("UPDATE profiles SET id = $1", [id]);
    assert.equal((await preview()).status, 409);
    assert.equal((await start()).status, 409);
  }
  assert.deepEqual(await t.db.select().from(retlSyncState), []);
  await warehouse.query("UPDATE profiles SET id = 'user-1'");
  const started = await start();
  assert.equal(started.status, 200);
  const run = () => action({ action: "run", id: started.json.id });
  await warehouse.query("UPDATE profiles SET id = 'guest'");
  assert.equal((await run()).status, 409);
  assert.deepEqual(await t.db.select().from(events), []);
  assert.deepEqual(await t.db.select({ id: retlSyncState.rowKey }).from(retlSyncState), [{ id: "user-1" }]);
  await warehouse.query("UPDATE profiles SET id = 'user-1'");
  assert.equal((await run()).json.unchanged, 1);
});

it("withdraws all three queued profiles even if the warehouse returns malformed contact traits", async ctx => {
  const { t, warehouse, action } = await setup(ctx);
  await warehouse.query(`INSERT INTO profiles SELECT 'u'||i, 'user'||i||'@example.test', 'Initial', 'marketing'
    FROM generate_series(1,3) i`);
  const preview = await action({ action: "preview", definition });
  const started = await action({ action: "start", definition, revision: preview.json.revision });
  assert.equal(started.status, 200);
  const run = () => action({ action: "run", id: started.json.id });
  await warehouse.query("UPDATE profiles SET name = 'Edited'");
  assert.equal((await run()).json.queued_for_test, 3);
  await warehouse.query(`UPDATE profiles SET name = repeat('a',101), email = repeat('b',321),
    scope = CASE id WHEN 'u1' THEN 'denied' WHEN 'u2' THEN 'analytics' ELSE NULL END`);
  const withdrawn = await run();
  assert.equal(withdrawn.json.held_by_consent, 3);
  assert.equal(withdrawn.json.events_rejected, 0);
  assert.equal((await runWorkerOnce(t.deps)).claimed, 0);
  const queue = await t.db.select({ status: deliveries.status }).from(deliveries);
  assert.deepEqual(queue.map(d => d.status), Array(6).fill("blocked_consent"));
  assert.equal((await run()).json.unchanged, 3);
  await warehouse.query("UPDATE profiles SET scope = 'marketing' WHERE id = 'u1'");
  assert.equal((await run()).json.events_rejected, 1);
});
