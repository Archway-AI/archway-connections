import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { deliveries, destinations, events, retlSyncs, retlSyncState, sources } from "../src/db/schema.ts";
import { createActionLedgerBridge } from "../src/governance/action-ledger-bridge.ts";
import { setup } from "./retl-studio-fixture.ts";

async function retirement(ctx: TestContext) {
  const fixture = await setup(ctx);
  const { base, call, id, server, sync } = fixture;
  const path = base + "/syncs/" + id;
  const url = path + "/retirement";
  const pause = async () => {
    const revision = (await sync()).klaviyo_test_revision;
    assert.equal((await call("author", "/klaviyo", { action: "pause", id, revision })).status, 200);
  };
  const app = server();
  const request = async (url: string, method: string, actor: string, body?: object, instance = app) => {
    const response = await instance.request(url, {
      method, headers: { authorization: "Bearer " + actor, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    assert.doesNotMatch(text, /private_customer|private_profiles|test_warehouse|test_klaviyo|console:|actor_hash/);
    if (response.ok) assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    return { status: response.status, json: JSON.parse(text) };
  };
  const review = (actor = "author") => request(url, "GET", actor);
  const remove = (revision: string, actor = "author", instance = app) =>
    request(url, "DELETE", actor, { revision, confirm: true }, instance);
  return { ...fixture, path, url, pause, review, remove, request };
}

test("a reviewed deletion binds the actor and exact paused sync and survives simultaneous retries and lost acknowledgements", async ctx => {
  const { t, id, workspaceId, server, actions, sync, call, pause, path, url, request, review, remove, seed } = await retirement(ctx);
  const live = await review();
  assert.equal(live.status, 200);
  assert.deepEqual(live.json.blockers, ["pause_required"]);
  assert.equal((await remove(live.json.revision)).status, 409);
  const trigger = (await call("author", "/triggers?sync_id=" + id)).json;
  assert.equal((await call("author", "/triggers", {
    sync_id: id, revision: trigger.revision, request_id: randomUUID(), mode: "incremental", confirm: true,
  })).status, 202);
  await pause();
  assert.equal((await remove(live.json.revision)).status, 409);
  const { revision, impact } = (await review()).json;
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(impact, { checkpoint_rows: 1, runs: 0, drafts: 0, triggers: 1 });
  assert.deepEqual((await review()).json, {
    sync_id: id, sync_revision: (await sync()).klaviyo_test_revision, revision, impact, can_delete: true, blockers: [],
  });
  assert.equal((await t.call("DELETE", path, { admin: true })).status, 409);
  assert.equal((await request(path, "DELETE", "author")).status, 409);
  assert.equal((await t.call("GET", url, { admin: true })).status, 403);
  assert.equal((await t.call("DELETE", url, { admin: true, body: { revision, confirm: true } })).status, 403);
  for (const actor of ["viewer", "viewer-operator"]) {
    assert.equal((await review(actor)).status, 403);
    assert.equal((await remove(revision, actor)).status, 403);
  }
  assert.equal((await remove(revision, "other")).status, 409);
  assert.equal((await request(url + "?confirm=true", "GET", "author")).status, 400);
  assert.equal((await request(url + "?x=1", "DELETE", "author", { revision, confirm: true })).status, 400);
  for (const body of [undefined, {}, { revision }, { revision, confirm: false }, { revision, confirm: true, unexpected: true }]) {
    assert.equal((await request(url, "DELETE", "author", body)).status, 400);
  }
  assert.equal((await remove(revision, "author", server(true))).status, 428);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.riskTier, "high");
  assert.deepEqual((await review()).json.impact, impact);
  const pair = await Promise.all([remove(revision), remove(revision)]);
  const expected = { status: 200, json: { deleted: true, sync_id: id, revision, impact } };
  assert.deepEqual(pair, [expected, expected]);
  assert.equal((await review()).status, 404);
  assert.equal(await sync(), undefined);
  assert.equal((await t.db.select().from(retlSyncState)).length, 0);
  const [source] = await t.db.select().from(sources);
  const [route] = await t.db.select().from(destinations);
  assert.equal(source!.name, "retl:deleted:" + id);
  assert.ok(source!.disabledAt);
  assert.equal(route!.name, source!.name);
  assert.deepEqual(route!.eventFilter.source_ids, [source!.id]);
  assert.equal(route!.enabled, false);
  for (const body of [{ enabled: true }, { name: "Open again" }, { retry_window_hours: 12 }]) {
    const patch = await t.call("PATCH", "/admin/v1/workspaces/drafts/destinations/" + route!.id, { admin: true, body });
    assert.equal(patch.status, 409);
  }
  const { rows } = await t.pool.query("SELECT * FROM retl_sync_retirements WHERE workspace_id = $1", [workspaceId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].destination_id, route!.id);
  assert.equal(rows[0].source_id, source!.id);
  const replacement = await seed("First");
  assert.deepEqual(await remove(revision, "same-author", server(true)), expected);
  assert.equal(actions.length, 1);
  assert.equal((await remove(revision, "other")).status, 409);
  assert.equal((await remove("0".repeat(64))).status, 409);
  assert.equal((await sync(replacement)).enabled, true);
});

test("changing a checkpoint without changing the count, the route or the model requires fresh review", async ctx => {
  const { t, workspaceId, id, pause, review, remove } = await retirement(ctx);
  await pause();
  let revision = (await review()).json.revision;
  await t.db.update(retlSyncState).set({ rowHash: "new" }).where(eq(retlSyncState.syncId, id));
  assert.equal((await remove(revision)).status, 409);
  revision = (await review()).json.revision;
  await t.db.update(destinations).set({ name: "changed" }).where(eq(destinations.workspaceId, workspaceId));
  assert.equal((await remove(revision)).status, 409);
  revision = (await review()).json.revision;
  await t.db.update(retlSyncs).set({ name: "Renamed" }).where(eq(retlSyncs.id, id));
  assert.equal((await remove(revision)).status, 409);
  await t.db.update(destinations).set({ enabled: true }).where(eq(destinations.workspaceId, workspaceId));
  assert.deepEqual((await review()).json.blockers, ["route_changed"]);
  await t.db.update(destinations).set({ enabled: false }).where(eq(destinations.workspaceId, workspaceId));
  await t.db.update(destinations).set({ name: "retl:deleted:" + id }).where(eq(destinations.workspaceId, workspaceId));
  assert.deepEqual((await review()).json.blockers, ["route_changed"]);
  await t.db.update(destinations).set({ name: "restored" }).where(eq(destinations.workspaceId, workspaceId));
  assert.equal((await review()).json.can_delete, true);
  await t.db.insert(sources).values({ workspaceId, kind: "http", name: "Production" });
  const blocked = (await review()).json;
  assert.deepEqual(blocked.blockers, ["route_changed"]);
  assert.equal((await remove(blocked.revision)).status, 409);
  await t.db.update(sources).set({ environment: "production" }).where(eq(sources.workspaceId, workspaceId));
  assert.equal((await review()).status, 404);
  assert.equal((await remove(revision)).status, 409);
});

test("operator must settle deliveries, pending changes and leases before deleting a test sync", async ctx => {
  const { t, workspaceId, id, pause, review, remove, seed, proposal, call } = await retirement(ctx);
  assert.equal((await call("author", "/syncs/" + id + "/drafts", await proposal(30))).status, 200);
  await pause();
  const [route] = await t.db.select().from(destinations);
  const [event] = await t.db.insert(events).values({
    workspaceId, sourceId: route!.eventFilter.source_ids![0]!, eventId: "history", eventName: "identify", type: "identify",
    occurredAt: new Date(), trust: 1, consentScope: "marketing", consentStated: true, payload: {},
  }).returning();
  await t.db.insert(deliveries).values({
    workspaceId, destinationId: route!.id, eventRowId: event!.id, eventId: "history", status: "maybe_delivered", trust: 1,
  });
  const other = await seed("Child");
  await t.db.update(retlSyncs).set({ dependsOnSyncId: id }).where(eq(retlSyncs.id, other));
  await t.db.update(retlSyncs).set({ runningToken: randomUUID(), runningUntil: new Date("2027-12-30") }).where(eq(retlSyncs.id, id));
  await t.pool.query(`INSERT INTO retl_sync_triggers (workspace_id,sync_id,request_id,mode,author_hash,revision)
     VALUES ($1,$2,uuidv7(),'incremental','author','version')`, [workspaceId, id]);
  const blocked = (await review()).json;
  assert.deepEqual(blocked.blockers.sort(),
    ["active_run", "dependent_syncs", "pending_drafts", "queued_runs", "unsettled_deliveries"]);
  assert.equal((await remove(blocked.revision)).status, 409);
  await t.db.update(retlSyncs).set({ dependsOnSyncId: null, runningToken: null, runningUntil: null })
    .where(eq(retlSyncs.workspaceId, workspaceId));
  await t.pool.query("UPDATE retl_sync_triggers SET stale = true WHERE sync_id = $1", [id]);
  const draftPath = "/syncs/" + id + "/drafts";
  const draft = (await call("reviewer", draftPath)).json.drafts[0];
  assert.equal((await call("reviewer", draftPath + "/" + draft.id + "/reject", {
    draft_version: draft.draft_version, resource_version: draft.resource_version,
  })).status, 200);
  for (const status of ["maybe_delivered", "in_flight", "pending"] as const) {
    await t.db.update(deliveries).set({ status }).where(eq(deliveries.destinationId, route!.id));
    assert.deepEqual((await review()).json.blockers, ["unsettled_deliveries"]);
  }
  await t.db.update(deliveries).set({ status: "delivered" }).where(eq(deliveries.destinationId, route!.id));
  const settled = (await review()).json;
  assert.equal(settled.can_delete, true);
  assert.equal(settled.impact.drafts, 1);
  assert.equal((await remove(settled.revision)).status, 200);
  assert.equal((await t.db.select().from(events)).length, 1);
  assert.equal((await t.db.select().from(deliveries)).length, 1);
});

test("a changed checkpoint during governance prevents the delete from committing", async ctx => {
  const { server, t, id, pause, review, remove } = await retirement(ctx);
  await pause();
  const { revision } = (await review()).json;
  const bridge = createActionLedgerBridge({ mode: "off" });
  const approving = server(false, {
    ...t.deps, actionLedgerBridge: {
      ...bridge, mode: "enforced",
      async govern(request, warrant, execute) {
        assert.equal(request.actorKind, "person");
        assert.equal(request.configReview?.plan_hash, "sha256:" + revision);
        await t.db.update(retlSyncState).set({ rowHash: "changed" }).where(eq(retlSyncState.syncId, id));
        return bridge.govern(request, warrant, execute);
      },
    },
  });
  assert.equal((await remove(revision, "author", approving)).status, 409);
  assert.notEqual((await review()).json.revision, revision);
  assert.equal((await t.pool.query("SELECT * FROM retl_sync_retirements")).rowCount, 0);
});

test("a failed receipt write rolls back the deleted checkpoint, history and both retained bindings", async ctx => {
  const { t, workspaceId, id, pause, review, remove } = await retirement(ctx);
  await pause();
  await t.pool.query(`INSERT INTO retl_sync_runs (workspace_id, sync_id, lease_token, status, trigger, started_at, finished_at)
    VALUES ($1,$2,uuidv7(),'failed','manual',now(),now())`, [workspaceId, id]);
  const before = (await review()).json;
  assert.equal(before.impact.runs, 1);
  await t.pool.query("ALTER TABLE retl_sync_retirements ADD CONSTRAINT fail_receipt CHECK (false)");
  assert.equal((await remove(before.revision)).status, 500);
  assert.deepEqual((await review()).json, before);
  await t.pool.query("ALTER TABLE retl_sync_retirements DROP CONSTRAINT fail_receipt");
  assert.equal((await remove(before.revision)).status, 200);
  assert.equal((await t.pool.query("SELECT * FROM retl_sync_runs")).rowCount, 0);
});

test("a disabled extra destination must release its source binding before retirement", async ctx => {
  const { t, workspaceId, pause, review, remove } = await retirement(ctx);
  await pause();
  const before = (await review()).json;
  const [source] = await t.db.select().from(sources);
  await t.db.insert(destinations).values({
    workspaceId, name: "Other paused binding", type: "klaviyo", testMode: true, enabled: false,
    credentialRef: "test_klaviyo", consentCategory: "marketing", eventFilter: { source_ids: [source!.id] },
  });
  const blocked = (await review()).json;
  assert.equal(blocked.can_delete, false);
  assert.deepEqual(blocked.blockers, ["route_changed"]);
  assert.equal((await remove(before.revision)).status, 409);
  assert.equal((await remove(blocked.revision)).status, 409);
});
