import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { personKeysOf } from "@archwayai/connections-spec";
import { eq } from "drizzle-orm";
import { destinations, retlSyncs, sources } from "../src/db/schema.ts";
import { erasureHashOf } from "../src/lifecycle.ts";
import { runRetlSync } from "../src/retl/runner.ts";
import { runDueRetlSyncs } from "../src/retl/scheduler.ts";
import { setup } from "./retl-studio-fixture.ts";

async function manual(ctx: TestContext) {
  const fixture = await setup(ctx);
  const { t, call, id } = fixture;
  await t.db.update(retlSyncs).set({ scheduleMinutes: null }).where(eq(retlSyncs.id, id));
  const read = (actor = "author") => call(actor, "/triggers?sync_id=" + id);
  const view = await read();
  assert.equal(view.status, 200);
  const request = (mode: string) => ({
    sync_id: id, revision: view.json.revision, request_id: randomUUID(), mode, confirm: true,
  });
  const queue = (input: object) => call("author", "/triggers", input);
  return { ...fixture, read, request, queue, view: view.json };
}

test("trigger by one unambiguous selector with a governed Console operator and a stable retry key", async ctx => {
  const { t, base, call, server, seed, id, queue, read, view, request, actions } = await manual(ctx);
  assert.deepEqual(view, {
    sync_id: id, sync_slug: "first", revision: view.revision, request: null, running: false, can_trigger: true,
  });
  assert.match(view.revision, /^[a-f0-9]{64}$/);
  assert.equal((await read("viewer")).json.can_trigger, false);
  const input = request("incremental");
  assert.equal((await t.call("POST", base + "/triggers", { admin: true, body: input })).status, 403);
  for (const actor of ["viewer", "viewer-operator"]) assert.equal((await call(actor, "/triggers", input)).status, 403);
  for (const query of ["", "sync_slug=", "sync_slug=first&sync_id=" + id, "sync_slug=first&sync_slug=first"]) {
    assert.equal((await call("author", "/triggers?" + query)).status, 400);
  }
  for (const change of [{ clearAndFill: true }, { mode: "clear_and_fill" }, { sync_slug: "first" }, { confirm: false }]) {
    assert.equal((await queue({ ...input, ...change })).status, 400);
  }
  assert.equal((await queue({ ...input, revision: "a".repeat(64) })).status, 409);
  assert.equal((await call("author", "/triggers", input, server(true))).status, 428);
  assert.equal(actions.length, 1);
  assert.equal((await read()).json.request, null);
  assert.deepEqual((await call("author", "/triggers?sync_slug=first")).json, view);
  const bySlug = { ...input, sync_id: undefined, sync_slug: "first" };
  const pair = await Promise.all([queue(bySlug), queue(bySlug)]);
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 202]);
  assert.deepEqual(pair[0]!.json.request, { id: input.request_id, mode: input.mode, status: "queued", run_id: null });
  assert.deepEqual(pair[0]!.json, pair[1]!.json);
  assert.equal((await queue(request("reset_cdc"))).status, 409);
  assert.equal((await queue({ ...input, mode: "full_resync" })).status, 409);
  assert.equal((await call("other", "/triggers", input)).status, 409);
  await seed("!FIRST-");
  assert.equal((await call("author", "/triggers?sync_slug=first")).status, 409);
  assert.equal((await read()).json.sync_slug, null);
});

const marketing = { id: "buyer", email: "buyer@example.test", scope: "marketing" };
const denied = { id: "held", email: "held@example.test", scope: "denied" };

test("manual-only profile polls once, refreshes eligible unchanged rows and silently resets with withdrawals", async ctx => {
  const { t, read, queue, request, now } = await manual(ctx);
  let queries = 0;
  const rows = [marketing, denied];
  const poll = () => runDueRetlSyncs(t.deps, { driver: { async query() { queries++; return rows; } } });
  assert.equal((await poll()).checked, 0);
  const first = request("incremental");
  assert.equal((await queue(first)).status, 202);
  const polls = await Promise.all([poll(), poll(), poll()]);
  assert.equal(queries, 1);
  const [result] = polls.flatMap(p => p.results);
  assert.equal(result?.queued_for_test, 1);
  assert.equal(result?.held_by_consent, 1);
  const done = (await read()).json;
  assert.equal(done.request.status, "completed");
  assert.equal(done.revision, first.revision);
  assert.deepEqual((await queue(first)).json, done);
  assert.equal((await poll()).checked, 0);
  now.setMinutes(1);
  assert.equal((await queue(request("full_resync"))).status, 202);
  const replay = (await queue(first)).json;
  assert.equal(replay.request.id, first.request_id);
  assert.equal(replay.can_trigger, false);
  const [refresh] = (await poll()).results;
  assert.equal(refresh?.queued_for_test, 1);
  assert.equal(refresh?.updated, 1);
  assert.equal(refresh?.unchanged, 1);
  const effects = async () => (await t.pool.query(`
    SELECT (SELECT count(*)::int FROM events) AS events,
           (SELECT count(*)::int FROM deliveries) AS deliveries,
           (SELECT count(*)::int FROM consent_withdrawals) AS withdrawals
  `)).rows[0];
  const before = await effects();
  assert.equal(before.events, 3);
  assert.equal(before.deliveries, 3);
  assert.equal((await t.pool.query("SELECT * FROM deliveries WHERE status = 'pending'")).rowCount, 2);
  now.setMinutes(2);
  rows[0] = { ...marketing, scope: "denied" };
  rows.push({ ...marketing, id: "new" });
  assert.equal((await queue(request("reset_cdc"))).status, 202);
  const [reset] = (await poll()).results;
  assert.equal(reset?.events_emitted, 0);
  assert.equal(reset?.queued_for_test, 0);
  assert.equal(reset?.held_by_consent, 1);
  assert.deepEqual(await effects(), { ...before, withdrawals: before.withdrawals + 1 });
  assert.equal((await t.pool.query("SELECT * FROM deliveries WHERE status = 'pending'")).rowCount, 0);
  assert.equal((await queue(request("incremental"))).status, 202);
  const [next] = (await poll()).results;
  assert.equal(next?.unchanged, 3);
  assert.equal(next?.events_emitted, 0);
  assert.deepEqual((await t.pool.query("SELECT version, last_identity FROM retl_sync_state WHERE row_key = 'buyer'")).rows,
    [{ version: 3, last_identity: {} }]);
});

test("a queued successor waits behind the active lease and cancellation cannot be retried into a second run", async ctx => {
  const { t, id, read, queue, request, call } = await manual(ctx);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const driver = { async query() {
    entered.resolve();
    await release.promise;
    return [marketing];
  } };
  const first = request("full_resync");
  assert.equal((await queue(first)).status, 202);
  const running = runDueRetlSyncs(t.deps, { driver });
  await entered.promise;
  try {
    const active = (await read()).json;
    assert.equal(active.request.status, "running");
    assert.equal(active.can_trigger, true);
    assert.equal(active.running, true);
    const successors = await Promise.all([queue(request("incremental")), queue(request("reset_cdc"))]);
    assert.deepEqual(successors.map(response => response.status).sort(), [202, 409]);
    assert.equal((await read()).json.request.status, "queued");
    assert.equal((await runDueRetlSyncs(t.deps, { driver })).checked, 0);
    const path = "/syncs/" + id + "/runs/" + active.request.run_id;
    assert.equal((await call("author", path + "/cancel", {})).status, 200);
  } finally {
    release.resolve();
  }
  assert.equal((await running).cancelled, 1);
  assert.equal((await queue(first)).json.request.status, "cancelled");
  assert.equal((await runDueRetlSyncs(t.deps, { driver })).executed, 1);
  assert.equal((await read()).json.request.status, "completed");
  assert.equal((await runDueRetlSyncs(t.deps, { driver })).checked, 0);
  assert.equal((await t.pool.query("SELECT * FROM retl_sync_runs")).rowCount, 2);
});

test("a changed model invalidates a queued request before query, and an expired read cannot commit or rerun", async ctx => {
  const { t, id, request, queue, read, now } = await manual(ctx);
  const first = request("full_resync");
  assert.equal((await queue(first)).status, 202);
  await t.db.update(retlSyncs).set({ querySql: "SELECT * FROM replacement" }).where(eq(retlSyncs.id, id));
  const stale = (await read()).json;
  assert.equal(stale.request.status, "stale");
  assert.notEqual(stale.revision, first.revision);
  let queries = 0;
  const poll = () => runDueRetlSyncs(t.deps, { driver: { async query() {
    queries++;
    now.setMinutes(6);
    return [marketing];
  } } });
  assert.equal((await poll()).executed, 0);
  assert.equal(queries, 0);
  assert.equal((await poll()).checked, 0);
  assert.equal((await queue(first)).json.request.status, "stale");
  const reset = { ...request("reset_cdc"), revision: stale.revision };
  assert.equal((await queue(reset)).status, 202);
  assert.equal((await poll()).failed, 1);
  assert.equal((await queue(reset)).json.request.status, "failed");
  assert.equal((await poll()).checked, 0);
  assert.equal(queries, 1);
  assert.equal((await t.pool.query("SELECT * FROM retl_sync_state WHERE row_key = 'buyer'")).rowCount, 0);
});

test("an older scheduled or manual claim cannot jump ahead of a queued silent reset", async ctx => {
  const { t, id, workspaceId, call } = await setup(ctx);
  const view = (await call("author", "/triggers?sync_id=" + id)).json;
  const input = { sync_id: id, request_id: randomUUID(), mode: "reset_cdc", revision: view.revision, confirm: true };
  assert.equal((await call("author", "/triggers", input)).status, 202);
  const driver = { async query() { return [marketing]; } };
  for (const requireScheduleDue of [false, true]) {
    await assert.rejects(runRetlSync(t.deps, id, { workspaceId, driver, requireScheduleDue }), /queued/i);
  }
  assert.equal((await t.pool.query("SELECT * FROM retl_sync_runs")).rowCount, 0);
  assert.equal((await runDueRetlSyncs(t.deps, { driver })).executed, 1);
  assert.equal((await runDueRetlSyncs(t.deps, { driver })).checked, 0);
  assert.equal((await runRetlSync(t.deps, id, { workspaceId, driver })).unchanged, 1);
  assert.equal((await t.pool.query("SELECT * FROM events")).rowCount, 0);
});

test("pausing a queued sync or adding a live route forbids execution, even if a read was in flight", async ctx => {
  const { t, sync, id, queue, request, call, read, workspaceId } = await manual(ctx);
  assert.equal((await queue(request("full_resync"))).status, 202);
  assert.equal((await call("author", "/klaviyo", { action: "pause", id, revision: (await sync()).klaviyo_test_revision })).status, 200);
  const paused = (await read()).json;
  assert.equal(paused.request.status, "stale");
  assert.equal(paused.can_trigger, false);
  assert.equal((await queue({ ...request("full_resync"), revision: paused.revision })).status, 409);
  let queries = 0;
  const driver = { async query() {
    queries++;
    await t.db.update(destinations).set({ testMode: false }).where(eq(destinations.workspaceId, workspaceId));
    return [marketing];
  } };
  assert.equal((await runDueRetlSyncs(t.deps, { driver })).executed, 0);
  assert.equal(queries, 0);
  await t.db.update(retlSyncs).set({ enabled: true }).where(eq(retlSyncs.id, id));
  await t.db.update(destinations).set({ enabled: true }).where(eq(destinations.workspaceId, workspaceId));
  assert.equal((await queue({ ...request("full_resync"), revision: (await read()).json.revision })).status, 202);
  assert.equal((await runDueRetlSyncs(t.deps, { driver })).failed, 1);
  assert.equal((await read()).json.request.status, "failed");
  assert.equal((await read()).json.can_trigger, false);
  assert.equal((await t.pool.query("SELECT * FROM events")).rowCount, 0);
  assert.equal((await t.pool.query("SELECT * FROM retl_sync_state WHERE row_key = 'buyer'")).rowCount, 0);
  assert.equal((await runDueRetlSyncs(t.deps, { driver })).checked, 0);
  assert.equal(queries, 1);
  await t.db.update(sources).set({ environment: "production" }).where(eq(sources.workspaceId, workspaceId));
  assert.equal((await read()).status, 404);
});

test("restoring the reviewed schedule cannot revive a stale custom run", async ctx => {
  const { t, path, proposal, call, queue, request, read } = await manual(ctx);
  assert.equal((await queue(request("full_resync"))).status, 202);
  for (const minutes of [30, null]) {
    const draft = (await call("author", path, await proposal(minutes))).json;
    const check = { draft_version: draft.draft_version, resource_version: draft.resource_version };
    assert.equal((await call("reviewer", path + "/" + draft.id + "/approve", check)).status, 200);
    assert.equal((await read()).json.request.status, "stale");
  }
  assert.equal((await runDueRetlSyncs(t.deps)).checked, 0);
});

test("a silent reset cannot recreate an erased user's checkpoint or consent history", async ctx => {
  const { t, queue, request, workspaceId } = await manual(ctx);
  const alias = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
  await t.pool.query(`
    INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id)
    VALUES ($1, $2, 'erased'), ($1, $3, 'erased'), ($1, $4, 'erased')
  `, [workspaceId, erasureHashOf("uid:" + alias.toLowerCase()), erasureHashOf("uid:held"),
    erasureHashOf(personKeysOf({ email: "erased@example.test" })[0]!)]);

  assert.equal((await queue(request("reset_cdc"))).status, 202);
  const poll = await runDueRetlSyncs(t.deps, { driver: { async query() {
    return [{ ...marketing, id: alias }, denied, { ...marketing, id: "new", email: "ERASED@example.test" }, marketing];
  } } });
  assert.equal(poll.executed, 1);
  assert.deepEqual((await t.pool.query("SELECT row_key FROM retl_sync_state WHERE row_key <> 'private_customer'")).rows,
    [{ row_key: "buyer" }]);
  assert.equal((await t.pool.query("SELECT * FROM consent_withdrawals")).rowCount, 0);
  assert.equal((await t.pool.query("SELECT * FROM events")).rowCount, 0);
});

test("a failed later batch retains prior commits and never repeats the request on polling or retry", async ctx => {
  const { t, queue, request, read } = await manual(ctx);
  await t.pool.query(`ALTER TABLE retl_sync_state ADD CONSTRAINT interrupt_late_batch CHECK (row_key <> 'buyer-100')`);
  const rows = Array.from({ length: 101 }, (_, i) => ({ ...marketing, id: "buyer-" + i }));
  const poll = () => runDueRetlSyncs(t.deps, { driver: { async query() { return rows; } } });
  const input = request("full_resync");
  assert.equal((await queue(input)).status, 202);
  assert.equal((await poll()).failed, 1);
  const failure = (await read()).json;
  assert.equal(failure.request.status, "failed");
  assert.deepEqual((await queue(input)).json, failure);
  assert.equal((await poll()).checked, 0);
  assert.equal((await t.pool.query("SELECT * FROM retl_sync_runs")).rowCount, 1);
  assert.equal((await t.pool.query("SELECT * FROM retl_sync_state WHERE row_key LIKE 'buyer-%'")).rowCount, 100);
  assert.equal((await t.pool.query("SELECT * FROM deliveries WHERE status = 'pending'")).rowCount, 100);
});

test("a blocked stale request cannot crowd out a ready sync at a poll limit of one", async ctx => {
  const { t, id, seed, queue, request } = await manual(ctx);
  const ready = await seed("Ready");
  assert.equal((await queue(request("full_resync"))).status, 202);
  await t.db.update(retlSyncs).set({ dependsOnSyncId: ready }).where(eq(retlSyncs.id, id));
  const result = await runDueRetlSyncs(t.deps, { limit: 1, driver: { async query() { return [marketing]; } } });
  assert.equal(result.results[0]?.sync_id, ready);
  assert.equal((await t.pool.query("SELECT * FROM retl_sync_runs WHERE sync_id = $1", [id])).rowCount, 0);
});

test("an erased primary key blocks its checkpoint but not a separate external ID's withdrawal", async ctx => {
  const { t, queue, request, read, id, workspaceId } = await manual(ctx);
  await t.db.update(retlSyncs).set({
    columnMapping: { email: "email", user_id: "external", consent_scope: "scope" },
  }).where(eq(retlSyncs.id, id));
  await t.pool.query("INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id) VALUES ($1, $2, 'removed')",
    [workspaceId, erasureHashOf("uid:removed-key")]);
  assert.equal((await queue({ ...request("reset_cdc"), revision: (await read()).json.revision })).status, 202);
  const result = await runDueRetlSyncs(t.deps, { driver: { async query() {
    return [{ ...denied, id: "removed-key", external: "still-live" }];
  } } });
  assert.equal(result.executed, 1);
  assert.equal((await t.pool.query("SELECT 1 FROM retl_sync_state WHERE row_key = 'removed-key'")).rowCount, 0);
  assert.equal((await t.pool.query("SELECT 1 FROM consent_withdrawals")).rowCount, 1);
  assert.equal((await t.pool.query("SELECT 1 FROM deliveries")).rowCount, 0);
});
