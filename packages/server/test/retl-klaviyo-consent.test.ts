import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { eq } from "drizzle-orm";
import { evaluateAlerts } from "../src/alerts.ts";
import { createApp } from "../src/app.ts";
import { createDb } from "../src/db/client.ts";
import { consentWithdrawals, deliveries, destinations, events, retlSyncs, retlSyncState, sources } from "../src/db/schema.ts";
import { createActionLedgerBridge, type GovernedMutationRequest } from "../src/governance/action-ledger-bridge.ts";
import { erasureHashOf } from "../src/lifecycle.ts";
import { defaultRetlDriver, RetlCancelled, runRetlSync } from "../src/retl/runner.ts";
import { runDueRetlSyncs } from "../src/retl/scheduler.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, createTestDb } from "./helpers.ts";

const definition = {
  name: "Profile consent", driver: "postgres", connection_ref: "test_warehouse",
  query_sql: "SELECT id, email, name, scope FROM profiles", primary_key_column: "id",
  column_mapping: { email: "email", first_name: "name", consent_scope: "scope" },
  schedule_minutes: null,
};

async function setup(ctx: TestContext, now?: () => Date) {
  const env: Record<string, string> = {};
  const t = await createTestApp({ adapters: ADAPTERS, credentials: new EnvCredentialSource(env), now });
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

async function profiles(ctx: TestContext, seed = `INSERT INTO profiles VALUES
  ('one', 'one@example.test', 'One', 'marketing'), ('two', 'two@example.test', 'Two', 'marketing')`) {
  const now = new Date("2026-01-01T00:00:00Z");
  const { t, warehouse, action } = await setup(ctx, () => now);
  await warehouse.query(seed);
  const scheduled = { ...definition, schedule_minutes: 15 };
  const preview = await action({ action: "preview", definition: scheduled });
  const started = await action({ action: "start", definition: scheduled, revision: preview.json.revision });
  assert.equal(started.status, 200, started.text);
  const { id } = started.json;
  const list = async () => {
    const result = await t.call("GET", "/admin/v1/workspaces/isolated/retl/syncs", { admin: true });
    return result.json.find((sync: { id: string }) => sync.id === id);
  };
  const pause = async () => action({ action: "pause", id, revision: (await list()).klaviyo_test_revision });
  const changes = (schedule_minutes?: number | null) => action({ action: "preview_changes", id, schedule_minutes });
  const resume = (revision: string, schedule_minutes: number | null = 15) => action({ action: "resume", id, revision, schedule_minutes });
  return { t, warehouse, action, now, id, list, pause, changes, resume };
}

it("reviews only changed profiles, resumes once without replay and applies withdrawn consent on the next scheduled run", async ctx => {
  const { t, warehouse, action, now, id, list, pause, changes, resume } = await profiles(ctx);
  const checkpoint = () => t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey);
  const before = await checkpoint();
  const unchanged = await changes();
  assert.equal(unchanged.status, 200, unchanged.text);
  assert.deepEqual(unchanged.json, {
    rows: 2, added: 0, updated: 0, unchanged: 2, marketing: 0, held: 0, revision: unchanged.json.revision,
  });
  assert.equal((await resume(unchanged.json.revision)).status, 409);
  assert.equal((await pause()).status, 200);
  assert.equal((await resume(unchanged.json.revision)).status, 409);
  const paused = await list();
  await warehouse.query("UPDATE profiles SET scope = 'denied' WHERE id = 'one'");
  await warehouse.query(`INSERT INTO profiles VALUES
    ('three', 'three@example.test', 'Three', 'marketing'), ('four', 'four@example.test', 'Four', NULL)`);
  const reviewed = await changes();
  assert.equal(reviewed.status, 200, reviewed.text);
  assert.match(reviewed.headers.get("cache-control") ?? "", /\bno-store\b/);
  const { revision } = reviewed.json;
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(reviewed.json, { rows: 4, added: 2, updated: 1, unchanged: 1, marketing: 1, held: 2, revision });
  assert.deepEqual((await changes(15)).json, reviewed.json);
  assert.equal((await resume(revision, null)).status, 409);
  assert.equal((await action({ action: "resume", id, revision })).status, 400);
  assert.equal((await changes(0)).status, 400);
  await warehouse.query("UPDATE profiles SET name = 'Edited' WHERE id = 'three'");
  assert.equal((await resume(revision)).status, 409);
  const fresh = await changes();
  assert.notEqual(fresh.json.revision, revision);
  assert.deepEqual(await list(), paused);
  assert.deepEqual(await checkpoint(), before);
  now.setMinutes(16);
  assert.equal((await runDueRetlSyncs(t.deps)).checked, 0);
  const attempts = await Promise.all([resume(fresh.json.revision), resume(fresh.json.revision)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(attempts.find(r => r.status === 200)?.json, { resumed: true });
  const resumed = await list();
  assert.equal(resumed.enabled, true);
  assert.equal(resumed.schedule_minutes, 15);
  assert.deepEqual(resumed.last_run_summary, paused.last_run_summary);
  assert.deepEqual(await checkpoint(), before);
  assert.deepEqual(await t.db.select().from(events), []);
  assert.deepEqual(await t.db.select().from(deliveries), []);
  const poll = await runDueRetlSyncs(t.deps);
  assert.equal(poll.executed, 1);
  const summary = (await list()).last_run_summary;
  assert.deepEqual([summary.added, summary.updated, summary.unchanged, summary.queued_for_test, summary.held_by_consent], [2, 1, 1, 1, 2]);
  const queue = await t.db.select().from(deliveries);
  assert.deepEqual(queue.map(d => d.status).sort(), ["blocked_consent", "blocked_consent", "pending"]);
  assert.deepEqual((await checkpoint()).find(row => row.rowKey === "one")?.lastIdentity, {});
  assert.equal((await action({ action: "run", id })).json.events_emitted, 0);
  assert.equal((await pause()).status, 409);
  assert.equal(t.vendor.requests.length, 0);
});

it("binds the checkpoint, route, cadence and workspace to review and supports manual resume", async ctx => {
  const { t, changes, pause, resume, id, now, list } = await profiles(ctx);
  assert.equal((await pause()).status, 200);
  const { revision } = (await changes(null)).json;
  assert.equal((await resume(revision, 15)).status, 409);
  assert.equal((await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "other", name: "Other" } })).status, 201);
  for (const body of [{ action: "preview_changes", id }, { action: "resume", id, revision, schedule_minutes: null }]) {
    assert.equal((await t.call("POST", "/admin/v1/workspaces/other/retl/klaviyo", { admin: true, body })).status, 409);
  }
  await t.db.update(retlSyncState).set({ version: 2 }).where(eq(retlSyncState.rowKey, "one"));
  assert.equal((await resume(revision, null)).status, 409);
  const beforeScheduleEdit = (await changes(null)).json;
  await t.db.update(retlSyncs).set({ scheduleMinutes: 30 });
  assert.equal((await resume(beforeScheduleEdit.revision, null)).status, 409);
  const reviewed = (await changes(null)).json;
  await t.db.update(destinations).set({ retryWindowHours: 12 });
  assert.equal((await resume(reviewed.revision, null)).status, 409);
  const fresh = (await changes(null)).json;
  assert.equal((await resume(fresh.revision, null)).status, 200);
  assert.equal((await list()).schedule_minutes, null);
  now.setMinutes(45);
  assert.equal((await runDueRetlSyncs(t.deps)).checked, 0);
  assert.equal((await pause()).status, 200);
  const manual = (await changes()).json;
  assert.equal((await resume(manual.revision, null)).status, 200);
  assert.equal((await pause()).status, 200);
  assert.equal((await resume(manual.revision, null)).status, 409);
  assert.equal((await resume((await changes(60)).json.revision, 60)).status, 200);
  assert.equal((await list()).schedule_minutes, 60);
  assert.equal((await runDueRetlSyncs(t.deps)).checked, 0);
  now.setMinutes(60);
  assert.equal((await runDueRetlSyncs(t.deps)).executed, 1);
  assert.deepEqual(await t.db.select().from(events), []);
});

it("requires approval for the reviewed resume and leaves preview read-only", async ctx => {
  const { t, id, pause, list } = await profiles(ctx);
  assert.equal((await pause()).status, 200);
  const proposals: GovernedMutationRequest[] = [];
  const app = createApp({ ...t.deps, actionLedgerBridge: {
    ...createActionLedgerBridge({ mode: "off" }),
    mode: "enforced",
    async govern(request) {
      proposals.push(request);
      return { status: "refused", code: "warrant_required", httpStatus: 428, actionId: null, decisionCardUrl: null };
    },
  } });
  const post = (body: object) => app.request("/admin/v1/workspaces/isolated/retl/klaviyo", {
    method: "POST", body: JSON.stringify(body),
    headers: { authorization: "Bearer " + t.deps.adminKey, "content-type": "application/json" },
  });
  const preview = await post({ action: "preview_changes", id });
  assert.equal(preview.status, 200);
  assert.equal(proposals.length, 0);
  const { revision } = await preview.json();
  const resume = { action: "resume", id, schedule_minutes: 15, revision };
  assert.equal((await post(resume)).status, 428);
  assert.equal((await post(resume)).status, 428);
  assert.deepEqual(proposals.map(p => p.idempotencyKey), Array(2).fill("warehouse-resume-" + revision));
  assert.deepEqual(proposals[0]?.impactPreview, {
    operation: "resume", target: "Klaviyo", test_mode: true, schedule_minutes: 15, apply_reviewed_consent_holds: true,
  });
  assert.equal((await list()).enabled, false);
});

it("keeps a paused warehouse route quiet and never resumes with outstanding deliveries", async ctx => {
  const { t, warehouse, action, pause, changes, resume, id, list, now } = await profiles(ctx);
  await warehouse.query("UPDATE profiles SET name = 'Edited' WHERE id = 'one'");
  assert.equal((await action({ action: "run", id })).json.queued_for_test, 1);
  await runWorkerOnce(t.deps);
  const [direct] = await t.db.select().from(destinations);
  const replay = () => t.call("POST", "/admin/v1/workspaces/isolated/destinations/" + direct!.id + "/replay", {
    admin: true, body: { from: now.toISOString(), to: now.toISOString(), mode: "all" },
  });
  assert.equal((await replay()).json.requeued, 1);
  await runWorkerOnce(t.deps);
  assert.equal((await pause()).status, 200);
  const reviewed = await changes();
  assert.equal(reviewed.status, 200, reviewed.text);
  const paused = await replay();
  assert.equal(paused.json.requeued, 0, paused.text);
  assert.equal(paused.json.left_alone, 1);
  for (const status of ["pending", "in_flight", "maybe_delivered"] as const) {
    await t.db.update(deliveries).set({ status });
    assert.equal((await changes()).status, 409);
    assert.equal((await resume(reviewed.json.revision)).status, 409);
    assert.equal((await list()).enabled, false);
  }
  assert.equal(t.vendor.requests.length, 0);
});

it("honors a reviewed withdrawal before the next run even if the customer leaves the model", async ctx => {
  const { t, warehouse, action, pause, changes, resume, id, now } = await profiles(ctx);
  await warehouse.query("UPDATE profiles SET name = 'Edited'");
  assert.equal((await action({ action: "run", id })).json.queued_for_test, 2);
  await runWorkerOnce(t.deps);
  const [direct] = await t.db.select().from(destinations);
  const replay = () => t.call("POST", "/admin/v1/workspaces/isolated/destinations/" + direct!.id + "/replay", {
    admin: true, body: { from: "2026-01-01T00:00:00Z", to: now.toISOString(), mode: "all" },
  });
  assert.equal((await pause()).status, 200);
  now.setMinutes(1);
  await warehouse.query("UPDATE profiles SET scope = 'denied' WHERE id = 'one'");
  const review = await changes(null);
  assert.equal(review.json.held, 1);
  assert.equal((await resume(review.json.revision, 15)).status, 409);
  assert.equal((await t.db.select().from(consentWithdrawals)).length, 0);
  const before = await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey);
  assert.equal((await resume(review.json.revision, null)).status, 200);
  assert.deepEqual(await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey), before);
  assert.equal((await t.db.select().from(events)).length, 2);
  const first = await replay();
  assert.equal(first.json.requeued, 1, first.text);
  assert.equal(first.json.blocked_consent, 1);
  await runWorkerOnce(t.deps);
  await warehouse.query("DELETE FROM profiles WHERE id = 'one'");
  now.setMinutes(2);
  assert.equal((await action({ action: "run", id })).json.unchanged, 1);
  const after = await replay();
  assert.equal(after.json.requeued, 1, after.text);
  assert.equal(after.json.blocked_consent, 1);
});

it("preserves UUID aliases without rebuilding erased customer data on resume", async ctx => {
  const { t, warehouse, pause, changes, resume, now } = await profiles(ctx);
  assert.equal((await pause()).status, 200);
  now.setMinutes(1);
  const userId = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
  await warehouse.query("INSERT INTO profiles VALUES ($1, null, null, 'analytics')", [userId]);
  await warehouse.query("UPDATE profiles SET scope = 'denied' WHERE id = 'one'");
  const review = await changes(null);
  assert.equal(review.json.held, 2);
  const [source] = await t.db.select().from(sources);
  await t.pool.query(
    "INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id) VALUES ($1, $2, 'removed')",
    [source!.workspaceId, erasureHashOf("uid:one")],
  );
  assert.equal((await resume(review.json.revision, null)).status, 200);
  const rows = await t.db.select().from(consentWithdrawals);
  assert.deepEqual(rows.map(row => row.personKey).sort(), ["uid:" + userId, "uid:" + userId.toLowerCase()]);
  assert.ok(rows.every(row => row.scope === "analytics"));
});

it("resumes a full model of 10,000 withdrawn UUIDs without exhausting PostgreSQL's shared lock table", async ctx => {
  const { t, warehouse, pause, changes, resume, list, now } = await profiles(ctx, `INSERT INTO profiles (id, email, scope)
    SELECT 'aaaaaaaa-aaaa-4aaa-8aaa-' || lpad(i::text, 12, '0'), i || '@example.test', 'marketing'
    FROM generate_series(1, 10000) i`);
  assert.equal((await pause()).status, 200);
  now.setMinutes(1);
  await warehouse.query("UPDATE profiles SET scope = 'denied'");
  const review = await changes(null);
  assert.equal(review.json.held, 10_000);
  assert.equal(review.json.updated, 10_000);
  const enabled = await resume(review.json.revision, null);
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal((await list()).enabled, true);
  assert.equal((await t.pool.query("select count(*)::int as held from consent_withdrawals")).rows[0].held, 10_000);
  assert.equal((await t.pool.query("select count(*)::int as original from retl_sync_state where version = 1")).rows[0].original, 10_000);
  assert.equal((await t.db.select().from(events)).length, 0);
});

it("keeps committed holds and rechecks the checkpoint between batches before reopening the route", async ctx => {
  const { t, warehouse, pause, changes, resume, list, now } = await profiles(ctx);
  assert.equal((await pause()).status, 200);
  now.setMinutes(1);
  await warehouse.query(`INSERT INTO profiles (id, scope)
    SELECT 'hold-' || i, 'denied' FROM generate_series(1, 1001) i`);
  // A deterministic checkpoint change just before the first hold transaction commits.
  await t.pool.query(`
    CREATE FUNCTION change_once() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE retl_sync_state SET version = 2 WHERE row_key = 'one' AND version = 1;
      RETURN NULL;
    END $$;
    CREATE TRIGGER checkpoint_changed AFTER INSERT ON consent_withdrawals FOR EACH STATEMENT EXECUTE FUNCTION change_once();
  `);
  const review = await changes(null);
  const interrupted = await resume(review.json.revision, null);
  assert.equal(interrupted.status, 409);
  assert.match(interrupted.json.detail, /Some consent holds were applied/);
  assert.equal((await list()).enabled, false);
  assert.equal((await t.db.select().from(destinations))[0]?.enabled, false);
  assert.equal((await t.db.select().from(consentWithdrawals)).length, 1000);
  assert.equal((await resume(review.json.revision, null)).status, 409);
  const fresh = await changes(null);
  assert.equal((await resume(fresh.json.revision, null)).status, 200);
  assert.equal((await t.db.select().from(consentWithdrawals)).length, 1001);
  assert.equal((await t.db.select().from(events)).length, 0);
});

it("refuses disabled sources, leases, unsafe routes and replacement syncs", async ctx => {
  const { t, action, changes, resume, pause, list, now } = await profiles(ctx);
  assert.equal((await pause()).status, 200);
  const reviewed = await changes();
  assert.equal(reviewed.status, 200, reviewed.text);
  const unsafe = async () => {
    assert.equal((await changes()).status, 409);
    assert.equal((await resume(reviewed.json.revision)).status, 409);
  };
  await t.db.update(sources).set({ disabledAt: now });
  await unsafe();
  await t.db.update(sources).set({ disabledAt: null });
  await t.db.update(retlSyncs).set({ runningUntil: new Date(now.getTime() + 60_000) });
  await unsafe();
  await t.db.update(retlSyncs).set({ runningUntil: null });
  await t.db.update(destinations).set({ enabled: true });
  await unsafe();
  await t.db.update(destinations).set({ enabled: false, consentCategory: "analytics" });
  await unsafe();
  await t.db.update(destinations).set({ consentCategory: "marketing" });
  const [direct] = await t.db.select().from(destinations);
  const [extra] = await t.db.insert(destinations).values({ ...direct!, id: undefined, name: "Duplicate" }).returning();
  await unsafe();
  await t.db.update(destinations).set({ eventFilter: {}, enabled: true }).where(eq(destinations.id, extra!.id));
  await unsafe();
  await t.db.update(destinations).set({ enabled: false }).where(eq(destinations.id, extra!.id));
  assert.equal((await changes()).status, 200);
  const replacement = { ...definition, name: "Replacement" };
  const preview = await action({ action: "preview", definition: replacement });
  assert.equal((await action({ action: "start", definition: replacement, revision: preview.json.revision })).status, 200);
  await unsafe();
  assert.equal((await list()).enabled, false);
  assert.deepEqual(await t.db.select().from(events), []);
});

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

it("stops only the cancelled PostgreSQL read across separate Connections clients", async ctx => {
  const { t, warehouse, id } = await profiles(ctx);
  const path = "/admin/v1/workspaces/isolated/retl/syncs/" + id + "/runs";
  const before = await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey);
  const lock = await warehouse.connect();
  await lock.query("BEGIN");
  await lock.query("LOCK TABLE profiles IN ACCESS EXCLUSIVE MODE");
  const other = warehouse.query("SELECT id FROM profiles");
  const worker = createDb(t.runtimeUrl, { max: 2 });
  const workerRun = runRetlSync({ ...t.deps, ...worker }, id).catch((error: unknown) => error);
  try {
    const waiting = async () => (await warehouse.query(`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock'
        AND query LIKE '%FROM profiles%'
    `)).rows[0].n;
    const deadline = Date.now() + 4000;
    while (await waiting() < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(await waiting(), 2);
    const run = (await t.call("GET", path, { admin: true })).json.runs[0];
    assert.equal(run.status, "reading");
    assert.ok(!("warehouse_stop" in run));
    const detail = path + "/" + run.id;
    const cancel = () => t.call("POST", detail + "/cancel", { admin: true, body: {} });
    assert.equal((await cancel()).status, 200);
    assert.ok(await workerRun instanceof RetlCancelled);
    assert.equal(await waiting(), 1);
    const observed = (await t.call("GET", detail, { admin: true })).json;
    assert.deepEqual(observed, {
      ...run, status: "cancelled", can_cancel: false, finished_at: observed.finished_at, warehouse_stop: "stopped",
    });
    assert.deepEqual((await cancel()).json, observed);
    assert.deepEqual(await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey), before);
    assert.deepEqual(await t.db.select().from(events), []);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    await Promise.allSettled([workerRun, other]);
    await worker.pool.end();
  }
  assert.equal((await other).rowCount, 2);
  assert.equal((await runRetlSync(t.deps, id)).unchanged, 2);
  const [retry, stopped] = (await t.call("GET", path, { admin: true })).json.runs;
  assert.equal(retry.status, "completed");
  assert.ok(!("warehouse_stop" in retry));
  assert.equal(stopped.warehouse_stop, "stopped");
  await assert.rejects(t.pool.query("UPDATE retl_sync_runs SET warehouse_stop = 'stopped' WHERE id = $1", [retry.id]),
    { code: "23514", constraint: "retl_sync_runs_warehouse_stop_check" });
});

it("cancels only the reviewed test read, with no checkpoint change or late write after a new run", async ctx => {
  const { t, id, now, action, list, changes } = await profiles(ctx);
  const path = "/admin/v1/workspaces/isolated/retl/syncs/" + id + "/runs";
  const history = async () => (await t.call("GET", path, { admin: true })).json;
  await changes();
  await runRetlSync(t.deps, id, { dryRun: true, driver: { query(...args) {
    assert.equal(args[4], undefined);
    return defaultRetlDriver.query(...args);
  } } });
  assert.deepEqual(await history(), { runs: [], next_cursor: null });
  const first = await action({ action: "run", id });
  assert.equal(first.status, 200);
  const checkpoint = await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pending = runRetlSync(t.deps, id, { driver: { async query() {
    entered.resolve();
    await release.promise;
    return [{ id: "late", name: "Late", email: "late@example.test", scope: "marketing" }];
  } } });
  await entered.promise;
  const { runs: [run] } = await history();
  const detail = path + "/" + run.id;
  const cancel = () => t.call("POST", detail + "/cancel", { admin: true, body: {} });
  assert.equal(run.status, "reading");
  assert.ok(run.can_cancel);
  assert.equal(run.finished_at, null);
  const [lease] = await t.db.select().from(retlSyncs);
  assert.ok(lease?.runningToken);
  assert.ok(!JSON.stringify(run).includes(lease.runningToken));
  assert.equal((await t.call("POST", detail + "/cancel", { body: {} })).status, 401);
  const proposals: GovernedMutationRequest[] = [];
  const app = createApp({ ...t.deps, actionLedgerBridge: {
    ...createActionLedgerBridge({ mode: "off" }), mode: "enforced",
    async govern(request) {
      proposals.push(request);
      return { status: "refused", code: "warrant_required", httpStatus: 428, actionId: null, decisionCardUrl: null };
    },
  } });
  const refused = await app.request(detail + "/cancel", {
    method: "POST", body: "{}",
    headers: { authorization: "Bearer " + t.deps.adminKey, "content-type": "application/json" },
  });
  assert.equal(refused.status, 428);
  assert.equal(proposals[0]?.impactPreview.run_id, run.id);
  assert.deepEqual((await history()).runs[0], run);
  const [one, two] = await Promise.all([cancel(), cancel()]);
  assert.equal(one.status, 200, one.text);
  assert.deepEqual(one.json, { ...run, status: "cancelled", finished_at: now.toISOString(), can_cancel: false, warehouse_stop: "unconfirmed" });
  assert.deepEqual(two.json, one.json);
  const notifications: string[] = [];
  await evaluateAlerts({ ...t.deps, notifier: { async notify(alert) { notifications.push(alert.kind); } } });
  assert.deepEqual(notifications, []);
  const snapshot = await list();
  assert.equal(snapshot.last_run_status, "cancelled");
  assert.equal(snapshot.last_run_error, null);
  assert.equal(snapshot.last_run_summary, null);
  const diagnosis = await t.call("GET", "/admin/v1/workspaces/isolated/retl/syncs/" + id + "/diagnosis", { admin: true });
  assert.equal(diagnosis.json.status, "cancelled");
  assert.match(diagnosis.json.finding, /cancelled/);
  const observed = await t.call("GET", "/admin/v1/workspaces/isolated/config", { admin: true });
  assert.equal(observed.status, 200);
  assert.equal(observed.json.config.retlSyncs[0].observedLastRunStatus, "cancelled");
  assert.equal((await list()).last_completed_summary.unchanged, 2);
  assert.equal((await runDueRetlSyncs(t.deps)).checked, 0);
  const replacement = await action({ action: "run", id });
  assert.equal(replacement.status, 200);
  assert.equal(replacement.json.unchanged, 2);
  release.resolve();
  await assert.rejects(pending, /lease expired|cancelled/);
  assert.equal((await list()).last_run_status, "ok");
  assert.equal((await history()).runs.length, 3);
  const late = { ...one.json, warehouse_stop: "finished" };
  assert.deepEqual((await t.call("GET", detail, { admin: true })).json, late);
  assert.deepEqual((await cancel()).json, late);
  assert.equal((await list()).last_run_status, "ok");
  assert.deepEqual(await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey), checkpoint);
  assert.deepEqual(await t.db.select().from(events), []);
});

it("counts a cancelled scheduled read separately even when the driver later fails", async ctx => {
  const { t, id, now } = await profiles(ctx);
  now.setMinutes(now.getMinutes() + 15);
  const path = "/admin/v1/workspaces/isolated/retl/syncs/" + id + "/runs";
  const poll = await runDueRetlSyncs(t.deps, { driver: { async query() {
    const [reading] = (await t.call("GET", path, { admin: true })).json.runs;
    const result = await t.call("POST", path + "/" + reading.id + "/cancel", { admin: true, body: {} });
    assert.equal(result.status, 200);
    throw new Error("the driver finished with a timeout after cancellation");
  } } });
  assert.equal(poll.checked, 1);
  assert.equal(poll.executed, 0);
  assert.equal(poll.failed, 0);
  assert.equal(poll.cancelled, 1);
  assert.equal((await t.call("GET", path, { admin: true })).json.runs[0].warehouse_stop, "unconfirmed");
  assert.deepEqual(await t.db.select().from(events), []);
});

it("refuses cancellation once a worker starts applying and keeps its completion", async ctx => {
  const { t, id } = await profiles(ctx);
  const path = "/admin/v1/workspaces/isolated/retl/syncs/" + id + "/runs";
  const lock = await t.pool.connect();
  await lock.query("BEGIN");
  await lock.query("LOCK TABLE retl_sync_state IN ACCESS EXCLUSIVE MODE");
  const run = runRetlSync(t.deps, id);
  try {
    // The lock holds the worker on its first checkpoint read after the phase transition.
    const deadline = Date.now() + 5000;
    const latest = async () => (await t.call("GET", path, { admin: true })).json.runs[0];
    let row = await latest();
    while (row?.status !== "applying" && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
      row = await latest();
    }
    assert.equal(row?.status, "applying");
    assert.equal(row.can_cancel, false);
    const cancel = await t.call("POST", path + "/" + row.id + "/cancel", { admin: true, body: {} });
    assert.equal(cancel.status, 409);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    await run;
  }
  const [complete] = (await t.call("GET", path, { admin: true })).json.runs;
  assert.equal(complete.status, "completed");
  assert.equal(complete.summary.unchanged, 2);
});

it("rejects an expired reader even without a competing claim and lets the next scheduled run recover", async ctx => {
  const { t, id, now } = await profiles(ctx);
  const path = "/admin/v1/workspaces/isolated/retl/syncs/" + id + "/runs";
  const latest = async () => (await t.call("GET", path, { admin: true })).json.runs;
  now.setMinutes(now.getMinutes() + 15);
  await assert.rejects(runRetlSync(t.deps, id, { requireScheduleDue: true, driver: { async query() {
    const [reading] = await latest();
    assert.equal(reading.status, "reading");
    assert.equal(reading.can_cancel, true);
    now.setMinutes(now.getMinutes() + 6);
    const [expired] = await latest();
    assert.equal(expired.status, "expired");
    assert.equal(expired.can_cancel, false);
    const cancel = await t.call("POST", path + "/" + expired.id + "/cancel", { admin: true, body: {} });
    assert.equal(cancel.status, 409);
    return [{ id: "late", name: "Late", email: "late@example.test", scope: "marketing" }];
  } } }), /lease expired/);
  assert.deepEqual(await t.db.select().from(events), []);
  assert.equal((await runDueRetlSyncs(t.deps)).executed, 1);
  const [current, prior] = await latest();
  assert.equal(current.status, "completed");
  assert.equal(current.trigger, "scheduled");
  assert.equal(current.summary.unchanged, 2);
  assert.equal(prior.status, "expired");
  assert.equal(prior.summary, null);
});

for (const row of ["sync", "history"]) {
  it("cannot renew a lease that expired while waiting for the " + row + " row", async ctx => {
    const { t, id, now } = await profiles(ctx);
    const lock = await t.pool.connect();
    const ready = Promise.withResolvers<void>();
    const attempt = runRetlSync(t.deps, id, { driver: { async query() {
      await lock.query("BEGIN");
      const target = row === "sync" ? "SELECT id FROM retl_syncs WHERE id = $1 FOR UPDATE"
        : "SELECT id FROM retl_sync_runs WHERE sync_id = $1 FOR UPDATE";
      await lock.query(target, [id]);
      now.setMinutes(now.getMinutes() + 4);
      ready.resolve();
      return [{ id: "late", name: "Late", email: "late@example.test", scope: "marketing" }];
    } } });
    try {
      await Promise.race([ready.promise, attempt]);
      const deadline = Date.now() + 5000;
      const waiting = "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
      while (!(await t.pool.query(waiting)).rowCount) {
        assert.ok(Date.now() < deadline, "the reader must be waiting on the sync lock");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      now.setMinutes(now.getMinutes() + 2);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
      await assert.rejects(attempt, /lease expired/);
    }
    const history = await t.call("GET", "/admin/v1/workspaces/isolated/retl/syncs/" + id + "/runs", { admin: true });
    assert.equal(history.json.runs[0].status, "expired");
    assert.deepEqual(await t.db.select().from(events), []);
  });
}

it("rolls back a blocked batch if the lease expires while writing it", async ctx => {
  const { t, warehouse, id, now } = await profiles(ctx);
  await warehouse.query("UPDATE profiles SET name = 'Change' WHERE id = 'one'");
  const checkpoint = await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey);
  const lock = await t.pool.connect();
  await lock.query("BEGIN");
  await lock.query("LOCK TABLE events IN ACCESS EXCLUSIVE MODE");
  const attempt = runRetlSync(t.deps, id);
  try {
    const deadline = Date.now() + 5000;
    for (;;) {
      const waiting = await t.pool.query(`SELECT 1 FROM pg_locks
        WHERE relation = 'events'::regclass AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND NOT granted`);
      if (waiting.rowCount) break;
      assert.ok(Date.now() < deadline, "the applying worker must be waiting on events");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    now.setMinutes(now.getMinutes() + 6);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    await assert.rejects(attempt, /lease expired/);
  }
  assert.equal((await t.db.select().from(events)).length, 0);
  assert.deepEqual(await t.db.select().from(retlSyncState).orderBy(retlSyncState.rowKey), checkpoint);
  assert.equal((await runRetlSync(t.deps, id)).queued_for_test, 1);
});
