import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { destinations, retlSyncs } from "../src/db/schema.ts";
import { createTestDb } from "./helpers.ts";
import { setup } from "./retl-studio-fixture.ts";

test("review one optional profile field, remap, remove and restore it without advancing the checkpoint", async ctx => {
  const { t, id, workspaceId, server, call, sync, path, actions, proposal } = await setup(ctx);
  const wh = await createTestDb();
  ctx.after(() => wh.drop());
  await wh.runtimePool.query(`CREATE TABLE private_profiles (id text, email text, scope text, given text, nickname text);
    INSERT INTO private_profiles VALUES ('u1', 'a@example.test', 'marketing', 'Ada', 'A')`);
  const credentials = new EnvCredentialSource({
    ["CONNECTIONS_WS_" + workspaceId.toUpperCase().replaceAll("-", "_") + "_TEST_WAREHOUSE_RETL_POSTGRES_URL"]: wh.runtimeUrl,
  });
  const configured = server(false, { ...t.deps, credentials });
  await t.db.update(retlSyncs).set({ querySql: "SELECT id,email,scope,given,nickname FROM private_profiles" })
    .where(eq(retlSyncs.id, id));
  const checkpoint = async () => (await t.pool.query("SELECT * FROM retl_sync_state WHERE sync_id = $1", [id])).rows;
  const initial = await checkpoint();
  const original = await sync();
  const mapping = (column: string | null) => ({ field: "first_name", column });
  const submit = async (column: string | null) => ({
    revision: (await sync()).klaviyo_test_revision, mapping_change: mapping(column),
  });
  const first = await submit("given");
  assert.equal((await call("author", path, first, server(true))).status, 428);
  assert.equal(actions.length, 1);
  assert.equal((await call("viewer", path, first, configured)).status, 403);
  for (const column of ["missing", "SCOPE", "ID", "email", "__proto__", "constructor", "prototype", "given ", "1", "given;"]) {
    assert.equal((await call("author", path, await submit(column), configured)).status, 400, column);
  }
  for (const field of ["user_id", "consent_scope", "email", "phone", "traits", "properties"]) {
    assert.equal((await call("author", path, { ...first, mapping_change: { field, column: "given" } }, configured)).status, 400);
  }
  assert.equal((await call("author", path, { ...first, schedule_minutes: 30 }, configured)).status, 400);
  assert.deepEqual((await call("viewer", path)).json.drafts, []);
  const triggerPath = "/triggers?sync_id=" + id;
  const trigger = (await call("author", triggerPath)).json;
  assert.equal((await call("author", "/triggers", {
    sync_id: id, revision: trigger.revision, request_id: randomUUID(), mode: "incremental", confirm: true,
  })).status, 202);
  for (const column of ["given", "nickname", null, "given"]) {
    const before = (await sync()).column_mapping.first_name ?? null;
    const input = await submit(column);
    const created = await call("author", path, input, column ? configured : server());
    assert.equal(created.status, 200);
    const draft = created.json;
    assert.deepEqual(draft.mapping_change, { field: "first_name", before, after: column, current: before });
    assert.ok(!("proposed_schedule_minutes" in draft) && !("before_schedule_minutes" in draft) && !("current_schedule_minutes" in draft));
    assert.deepEqual(await call("author", path, input, server(true)), created);
    assert.equal((await call("author", path, await proposal(null))).status, 409);
    const listing = (await call("reviewer", "/drafts?status=pending")).json;
    assert.deepEqual(listing.drafts[0].mapping_change, draft.mapping_change);
    const detail = path + "/" + draft.id;
    const { draft_version, resource_version } = (await call("reviewer", detail)).json;
    const versions = { draft_version, resource_version };
    const decision = { ...versions, mapping_change: mapping(column) };
    assert.equal((await call("same-author", detail + "/approve", decision)).status, 403);
    assert.equal((await call("reviewer", detail + "/approve", versions)).status, 409);
    assert.equal((await call("reviewer", detail + "/reject", { ...versions, mapping_change: mapping("wrong") })).status, 409);
    assert.equal((await call("reviewer", detail + "/approve", decision, server(true))).status, 428);
    assert.equal((await sync()).column_mapping.first_name ?? null, before);
    const applied = await call("reviewer", detail + "/approve", decision);
    assert.equal(applied.status, 200);
    assert.equal(applied.json.mapping_change.current, column);
    assert.deepEqual(await call("reviewer", detail + "/approve", decision, server(true)), applied);
    assert.equal((await call("author", triggerPath)).json.request?.status, "stale");
    const result = await sync();
    assert.deepEqual(result.column_mapping, { ...original.column_mapping, ...(column && { first_name: column }) });
    assert.equal(result.schedule_minutes, 15);
    assert.notEqual(result.klaviyo_test_revision, input.revision);
    assert.equal(result.query_sql, original.query_sql);
    assert.deepEqual(await checkpoint(), initial);
  }
  assert.equal(t.vendor.requests.length, 0);
  assert.equal((await t.pool.query("SELECT 1 FROM retl_sync_runs")).rowCount, 0);
  assert.equal((await t.pool.query("SELECT 1 FROM events")).rowCount, 0);
});

test("a stale mapping cannot be approved and blocks deletion until another operator rejects it", async ctx => {
  const { t, id, call, sync, path } = await setup(ctx);
  const original = await sync();
  await t.db.update(retlSyncs).set({
    columnMapping: { ...original.column_mapping, city: "town", region: "state" },
  }).where(eq(retlSyncs.id, id));
  const revision = (await sync()).klaviyo_test_revision;
  const mapping_change = { field: "city", column: null };
  const result = await call("author", path, { revision, mapping_change });
  assert.equal(result.status, 200);
  const { id: draftId, draft_version, resource_version } = result.json;
  assert.equal((await call("author", "/klaviyo", { action: "pause", id, revision })).status, 200);
  const retirement = async () => (await call("author", "/syncs/" + id + "/retirement")).json;
  assert.deepEqual((await retirement()).blockers, ["pending_drafts"]);
  const detail = path + "/" + draftId;
  const stale = (await call("reviewer", detail)).json;
  assert.ok(stale.stale && !stale.can_approve && stale.can_reject);
  assert.equal((await call("reviewer", detail + "/approve", { draft_version, resource_version, mapping_change })).status, 409);
  const rejected = await call("reviewer", detail + "/reject", { draft_version, resource_version: stale.resource_version, mapping_change });
  assert.equal(rejected.json.status, "rejected");
  assert.equal((await sync()).column_mapping.city, "town");
  assert.equal((await retirement()).can_delete, true);
  assert.equal((await retirement()).impact.drafts, 1);
  await t.db.update(retlSyncs).set({
    columnMapping: { ...original.column_mapping, city: "private_customer alias" },
  }).where(eq(retlSyncs.id, id));
  const drift = (await call("viewer", detail)).json.mapping_change;
  assert.equal(drift.current, null);
  assert.equal(drift.current_hidden, true);
  assert.doesNotMatch(JSON.stringify(drift), /private_customer/);
});

test("a mapping draft cannot discard a shared source that another draft could not restore", async ctx => {
  const { t, id, call, sync, path } = await setup(ctx);
  await t.db.update(retlSyncs).set({
    columnMapping: { email: "email", consent_scope: "scope", city: "town", region: "Town" },
    querySql: 'SELECT id, email, scope, town, "Town" FROM private_profiles',
  }).where(eq(retlSyncs.id, id));
  const revision = (await sync()).klaviyo_test_revision;
  for (const column of [null, "locality"]) {
    const result = await call("author", path, { revision, mapping_change: { field: "city", column } });
    assert.equal(result.status, 400);
    assert.equal(result.json.error, "invalid_mapping");
  }
  assert.deepEqual((await call("viewer", path)).json.drafts, []);
});

test("protected columns cannot become profile data and the reviewed route cannot change during the read", async ctx => {
  const { t, id, call, sync, path, server } = await setup(ctx);
  const wh = await createTestDb();
  ctx.after(() => wh.drop());
  await wh.runtimePool.query(`CREATE TABLE private_profiles (id text, uid text, email text, scope text, town text, tier text, region text);
    INSERT INTO private_profiles VALUES ('1','u1','a@example.test','marketing','West','basic','South')`);
  await t.db.update(retlSyncs).set({
    columnMapping: { email: "email", user_id: "uid", consent_scope: "scope", city: "town", traits: { level: "tier" } },
    querySql: "SELECT id,uid,email,scope,town,tier,region FROM private_profiles",
  }).where(eq(retlSyncs.id, id));
  const revision = (await sync()).klaviyo_test_revision;
  let reads = 0;
  const configured = server(false, {
    ...t.deps,
    credentials: { async get() {
      reads++;
      await t.db.update(destinations).set({ name: "Replacement" });
      return { url: wh.runtimeUrl };
    } },
  });
  const submit = (column: string) =>
    call("author", path, { revision, mapping_change: { field: "region", column } }, configured);
  for (const name of ["uid", "uId", "tier", "TIER", "tOwN", "town"]) {
    assert.equal((await submit(name)).status, 400);
  }
  assert.equal(reads, 0);
  assert.equal((await submit("region")).status, 409);
  assert.equal(reads, 1);
  assert.deepEqual((await call("author", path)).json.drafts, []);
  assert.equal((await sync()).column_mapping.region, undefined);
});
