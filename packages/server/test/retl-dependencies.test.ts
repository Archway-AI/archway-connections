import assert from "node:assert/strict";
import test from "node:test";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import { runDueRetlSyncs } from "../src/retl/scheduler.ts";
import { runRetlSync } from "../src/retl/runner.ts";
import type { RetlQueryDriver } from "../src/retl/runner.ts";

const definition = {
  enabled: true, driver: "postgres", connection_ref: "warehouse",
  query_sql: "SELECT user_id FROM people", primary_key_column: "user_id",
  column_mapping: { user_id: "user_id" }, default_consent_scope: "analytics", schedule_minutes: 15,
};

test("two pollers own each elapsed interval once across both DST changes, including delayed claims", async ctx => {
  let clock = new Date("2026-03-08T06:45:00Z");
  const t = await createTestApp({ now: () => clock });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const api = "/admin/v1/workspaces/" + w.slug + "/retl/syncs";
  const created = await t.call("POST", api, { admin: true, body: { ...definition, name: "people" } });
  assert.equal(created.status, 201);
  let reads = 0;
  const driver = { query: async () => [{ user_id: "customer_" + ++reads }] };
  const poll = () => runDueRetlSyncs(t.deps, { driver });
  const eastern = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeStyle: "short" });
  for (const [instant, civil] of [
    ["2026-03-08T06:45:00Z", "1:45 AM"], ["2026-03-08T07:00:00Z", "3:00 AM"],
    ["2026-11-01T05:45:00Z", "1:45 AM"], ["2026-11-01T06:00:00Z", "1:00 AM"],
  ] as const) {
    clock = new Date(instant);
    assert.equal(eastern.format(clock), civil);
    const before = reads;
    const [a, b] = await Promise.all([poll(), poll()]);
    assert.equal(a.executed + b.executed, 1);
    assert.equal(a.failed + b.failed, 0);
    assert.equal(reads, before + 1);
    const observedAt = clock;
    clock = new Date(clock.getTime() + 15 * 60_000);
    await assert.rejects(runRetlSync(t.deps, created.json.id, {
      workspaceId: w.workspaceId, driver, requireScheduleDue: true, observedAt,
    }), /not due/);
    assert.equal(reads, before + 1);
  }
  ctx.diagnostic("New York 01:45 to 03:00 and 01:45 to 01:00. Eight competing polls, four queries, four stale claims refused.");
});

test("a failed prerequisite blocks even a previously successful chain with no reads, checkpoint or lease, then recovers", async ctx => {
  let clock = new Date("2026-03-08T06:45:00Z");
  const t = await createTestApp({ now: () => clock });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const api = "/admin/v1/workspaces/" + w.slug + "/retl/syncs";
  const create = async (name: string, upstream?: string) => {
    const r = await t.call("POST", api, { admin: true, body: { ...definition, name, depends_on_sync_id: upstream } });
    assert.equal(r.status, 201);
    assert.equal(r.json.depends_on_sync_id, upstream ?? null);
    return r.json.id as string;
  };
  const first = await create("people");
  const second = await create("orders", first);
  const third = await create("totals", second);
  const reads: string[] = [];
  let fail = false;
  const driver: RetlQueryDriver = { query: async s => {
    reads.push(s.name);
    if (fail && s.id === first) throw new Error("upstream private query details");
    return [{ user_id: "buyer" }];
  } };
  const poll = (limit = 1) => runDueRetlSyncs(t.deps, { driver, limit });
  for (const id of [first, second, third]) assert.equal((await poll()).results[0]?.sync_id, id);
  const state = async () => (await t.pool.query(
    "SELECT to_jsonb(r) AS sync, (SELECT jsonb_agg(s) FROM retl_sync_state s WHERE s.sync_id = r.id) AS checkpoint FROM retl_syncs r WHERE id <> $1 ORDER BY id", [first],
  )).rows;
  const before = await state();
  clock = new Date("2026-03-08T07:00:00Z");
  fail = true;
  assert.equal((await poll()).failed, 1);
  const cron = await t.call("POST", "/internal/cron/retl", { headers: { authorization: "Bearer " + t.deps.cronSecret } });
  assert.equal(cron.status, 200);
  assert.equal(cron.json.executed, 0);
  assert.equal(cron.json.failed, 0);
  assert.deepEqual(cron.json.blocked.map((b: { sync_id: string }) => b.sync_id).sort(), [second, third].sort());
  assert.ok(cron.json.blocked.every((b: { reason: string }) => b.reason === "upstream_failed"));
  assert.ok(!cron.text.includes("private query"));
  const manual = await t.call("POST", api + "/" + second + "/run", { admin: true, body: {} });
  assert.equal(manual.status, 409);
  assert.equal(manual.json.reason, "upstream_failed");
  await t.pool.query("UPDATE retl_syncs SET last_run_status = 'cancelled', last_run_error = NULL WHERE id = $1", [first]);
  const cancelled = await poll(3);
  assert.deepEqual(cancelled.blocked.map(b => b.sync_id).sort(), [second, third].sort());
  assert.ok(cancelled.blocked.every(b => b.reason === "upstream_pending"));
  const waiting = await t.call("POST", api + "/" + second + "/run", { admin: true, body: {} });
  assert.equal(waiting.status, 409);
  assert.equal(waiting.json.reason, "upstream_pending");
  assert.deepEqual(await state(), before);
  assert.deepEqual(reads, ["people", "orders", "totals", "people"]);
  fail = false;
  clock = new Date("2026-03-08T07:15:00Z");
  for (const id of [first, second, third]) assert.equal((await poll()).results[0]?.sync_id, id);
  assert.equal((await poll()).checked, 0);
  ctx.diagnostic("A failed upstream blocked both descendants, the cron route explained both, manual dispatch refused and the recovered chain completed in order.");
});

test("workspace dependency edits reject foreign, missing, self and concurrent cycles and protect referenced syncs", async ctx => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const other = await seedWorkspace(t, { slug: "foreign" });
  const api = "/admin/v1/workspaces/" + w.slug + "/retl/syncs";
  const create = (name: string, slug = w.slug) => t.call("POST", "/admin/v1/workspaces/" + slug + "/retl/syncs", { admin: true, body: { ...definition, name } });
  const a = (await create("a")).json.id;
  const b = (await create("b")).json.id;
  const foreign = (await create("c", other.slug)).json.id;
  const patch = (id: string, upstream: string | null) => t.call("PATCH", api + "/" + id, { admin: true, body: { depends_on_sync_id: upstream } });
  for (const id of [foreign, a, "10000000-0000-4000-8000-000000000000"]) assert.equal((await patch(a, id)).status, 409);
  const rejected = await t.call("POST", api, { admin: true, body: { ...definition, name: "bad", depends_on_sync_id: foreign } });
  assert.equal(rejected.status, 409);
  assert.equal((await create("bad")).status, 201);
  const edits = await Promise.all([patch(a, b), patch(b, a)]);
  assert.deepEqual(edits.map(r => r.status).sort(), [200, 409]);
  const child = edits.find(r => r.status === 200)!.json;
  assert.equal((await t.call("DELETE", api + "/" + child.depends_on_sync_id, { admin: true })).status, 409);
  assert.equal((await patch(child.id, null)).json.depends_on_sync_id, null);
});

test("config plans portable dependencies in name order, preserves approved readback and refuses cycles", async ctx => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const headers = { "x-archway-workspace": w.slug };
  const base = {
    driver: "postgres", connectionRef: { $secretRef: "env:warehouse" }, enabled: true,
    querySql: definition.query_sql, primaryKeyColumn: definition.primary_key_column, scheduleMinutes: 15,
  };
  const child = { ...base, name: "a-child", dependsOn: "z-parent" };
  const parent = { ...base, name: "z-parent" };
  const envelope = (retlSyncs: object[]) => ({ schema: "archway.connections.config.v1", schema_version: "1", resources: { retlSyncs } });
  const config = envelope([child, parent]);
  const post = (action: string, body: object) => t.call("POST", "/v1/config/" + action, { admin: true, headers, body });
  for (const invalid of [[child], [child, { ...parent, dependsOn: child.name }]]) {
    const rejected = await post("validate", { config: envelope(invalid) });
    assert.equal(rejected.json.valid, false);
    assert.ok(rejected.json.issues.some((i: { code: string }) => i.code === "invalid_retl_dependency"));
  }
  const plan = await post("diff", { config });
  assert.equal(plan.status, 200, plan.text);
  const request = {
    config, expected_revision: plan.json.current_revision, plan_hash: plan.json.plan_hash,
    dry_run: false, idempotency_key: "retl-dependency-review-1",
  };
  const unlinked = envelope([{ ...base, name: child.name }, parent]);
  const mismatch = await post("apply", { ...request, config: unlinked, idempotency_key: "retl-wrong-plan" });
  assert.equal(mismatch.status, 409, mismatch.text);
  assert.equal(mismatch.json.code, "PLAN_HASH_MISMATCH");
  const receipt = await post("apply", request);
  assert.equal(receipt.status, 200, receipt.text);
  assert.equal(receipt.json.applied, true);
  assert.equal((await post("apply", request)).json.idempotent_replay, true);
  assert.equal((await post("diff", { config })).json.has_changes, false);
  const exported = await t.call("GET", "/v1/config/export", { admin: true, headers });
  assert.equal(exported.json.config.resources.retlSyncs[0].dependsOn, parent.name);
  const admin = "/admin/v1/workspaces/" + w.slug;
  const legacy = await t.call("GET", admin + "/config", { admin: true });
  assert.equal(legacy.json.config.retlSyncs[0].dependsOn, parent.name);
  const rows = (await t.call("GET", admin + "/retl/syncs", { admin: true })).json;
  type Row = { name: string; id: string; depends_on_sync_id: string | null };
  const find = (name: string): Row => rows.find((r: Row) => r.name === name);
  assert.equal(find(child.name).depends_on_sync_id, find(parent.name).id);
  const other = await seedWorkspace(t, { slug: "other" });
  const applied = await t.call("POST", "/admin/v1/workspaces/other/config/apply", { admin: true, body: { config: legacy.json.config } });
  assert.equal(applied.status, 200, applied.text);
  const copy: Row[] = (await t.call("GET", "/admin/v1/workspaces/" + other.slug + "/retl/syncs", { admin: true })).json;
  assert.equal(copy.length, 2);
  assert.notEqual(copy.find(r => r.name === parent.name)?.id, find(parent.name).id);
  assert.equal(copy.find(r => r.name === child.name)?.depends_on_sync_id, copy.find(r => r.name === parent.name)?.id);

  const remove = await post("diff", { config: unlinked });
  const change = await post("apply", {
    config: unlinked, dry_run: false, plan_hash: remove.json.plan_hash,
    expected_revision: remove.json.current_revision, idempotency_key: "retl-dependency-review-2",
  });
  assert.equal(change.status, 200, change.text);
  const after = await t.call("GET", admin + "/retl/syncs", { admin: true });
  assert.equal(after.json.find((r: Row) => r.name === child.name).depends_on_sync_id, null);
});

test("a poll rechecks readiness when another sync fails between selection and claim", async ctx => {
  let clock = new Date("2026-11-01T05:45:00Z");
  const t = await createTestApp({ now: () => clock });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const api = "/admin/v1/workspaces/" + w.slug + "/retl/syncs";
  const create = async (name: string, parent?: string, minutes = 15) => {
    const response = await t.call("POST", api, { admin: true, body: { ...definition, name, depends_on_sync_id: parent, schedule_minutes: minutes } });
    assert.equal(response.status, 201);
    return response.json.id as string;
  };
  const parent = await create("people", undefined, 60);
  const independent = await create("products");
  const child = await create("orders", parent);
  const runParent = (driver: RetlQueryDriver) => runRetlSync(t.deps, parent, { workspaceId: w.workspaceId, driver });
  await runParent({ query: async () => [] });
  await runRetlSync(t.deps, child, { workspaceId: w.workspaceId, driver: { query: async () => [] } });
  clock = new Date("2026-11-01T06:00:00Z");
  const reads: string[] = [];
  const poll = await runDueRetlSyncs(t.deps, { driver: {
    async query(sync) {
      reads.push(sync.id);
      await assert.rejects(runParent({ query: async () => { throw new Error("failed"); } }));
      return [];
    },
  } });
  assert.deepEqual(reads, [independent]);
  assert.equal(poll.executed, 1);
  assert.deepEqual(poll.blocked, [{ sync_id: child, depends_on_sync_id: parent, reason: "upstream_failed" }]);
});

test("a busy parent refuses admin and config edits, tied edits require a new run, and disable fences the driver", async ctx => {
  const clock = new Date("2026-11-01T05:45:00Z");
  const t = await createTestApp({ now: () => clock });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const admin = "/admin/v1/workspaces/" + w.slug;
  const api = admin + "/retl/syncs";
  const create = async (name: string, parent?: string) => {
    const response = await t.call("POST", api, { admin: true, body: { ...definition, name, depends_on_sync_id: parent } });
    assert.equal(response.status, 201);
    return response.json.id as string;
  };
  const parent = await create("people");
  const child = await create("orders", parent);
  const patch = (body: object) => t.call("PATCH", api + "/" + parent, { admin: true, body });
  const run = (id: string, driver: RetlQueryDriver) => runRetlSync(t.deps, id, { workspaceId: w.workspaceId, driver });
  const hold = async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const result = run(parent, { query: async () => {
      entered.resolve();
      await release.promise;
      return [{ user_id: "buyer" }];
    } });
    await entered.promise;
    return { release: release.resolve, result };
  };
  const next = "SELECT user_id FROM updated_people";
  const first = await hold();
  try {
    const history = api + "/" + parent + "/runs";
    const [attempt] = (await t.call("GET", history, { admin: true })).json.runs;
    assert.equal(attempt.status, "reading");
    assert.equal(attempt.can_cancel, false);
    assert.equal((await t.call("POST", history + "/" + attempt.id + "/cancel", { admin: true, body: {} })).status, 409);
    assert.equal((await patch({ query_sql: next })).status, 409);
    const legacy = (await t.call("GET", admin + "/config", { admin: true })).json.config;
    legacy.retlSyncs.find((s: { name: string }) => s.name === "people").querySql = next;
    const refused = await t.call("POST", admin + "/config/apply", { admin: true, body: { config: legacy } });
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.json.error, "retl_busy_or_changed");
    const headers = { "x-archway-workspace": w.slug };
    const config = (await t.call("GET", "/v1/config/export", { admin: true, headers })).json.config;
    config.resources.retlSyncs.find((s: { name: string }) => s.name === "people").querySql = next;
    const plan = await t.call("POST", "/v1/config/diff", { admin: true, headers, body: { config } });
    assert.equal(plan.status, 200, plan.text);
    const applied = await t.call("POST", "/v1/config/apply", { admin: true, headers, body: {
      config, expected_revision: plan.json.current_revision, plan_hash: plan.json.plan_hash,
      dry_run: false, idempotency_key: "retl-busy-edit",
    } });
    assert.equal(applied.status, 409, applied.text);
    assert.equal(applied.json.error, "retl_busy_or_changed");
  } finally {
    first.release();
    await first.result;
  }
  assert.equal((await patch({ query_sql: next })).status, 200);
  const empty = { query: async () => [] };
  await assert.rejects(run(child, empty), /upstream_pending/);
  await run(parent, empty);
  await run(child, empty);

  const busy = await hold();
  try {
    assert.equal((await patch({ enabled: false })).status, 200);
  } finally {
    busy.release();
    await assert.rejects(busy.result, /lease expired|superseded/);
  }
  await assert.rejects(run(child, empty), /upstream_disabled/);
});

test("concurrent PATCH requests cannot leave a diff sync without its removal event", async ctx => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const api = "/admin/v1/workspaces/" + w.slug + "/retl/syncs";
  const created = await t.call("POST", api, { admin: true, body: {
    ...definition, name: "people", sync_mode: "upsert", removed_event_name: "person_removed",
  } });
  assert.equal(created.status, 201);
  const patch = (body: object) => t.call("PATCH", api + "/" + created.json.id, { admin: true, body });
  const holder = await t.pool.connect();
  let edits;
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM retl_syncs WHERE id = $1 FOR UPDATE", [created.json.id]);
    edits = Promise.all([patch({ sync_mode: "diff" }), patch({ removed_event_name: null })]);
    // Both requests have read the initial state and are waiting for the same row lock.
    const deadline = Date.now() + 5000;
    for (;;) {
      const waiting = await t.pool.query(`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%retl_syncs%'`);
      if (waiting.rowCount === 2) break;
      assert.ok(Date.now() < deadline, "both edits must contend for the sync");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  const results = await edits;
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  const [sync] = (await t.call("GET", api, { admin: true })).json;
  assert.deepEqual([sync.sync_mode, sync.removed_event_name],
    results[0].status === 200 ? ["diff", "person_removed"] : ["upsert", null]);
});

test("keeps scoped attempt history in claim order across equal timestamps, failures and new inserts", async ctx => {
  const t = await createTestApp({ now: () => new Date("2026-03-03T00:00:00Z") });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const api = "/admin/v1/workspaces/" + w.slug + "/retl/syncs";
  const create = async (name: string) => (await t.call("POST", api, { admin: true, body: { ...definition, name } })).json.id;
  const id = await create("people");
  const url = api + "/" + id + "/runs";
  const get = (path: string) => t.call("GET", path, { admin: true });
  const driver = { query: async () => [{ user_id: "private_customer" }] };
  const poll = await runDueRetlSyncs(t.deps, { driver });
  assert.equal(poll.executed, 1);
  const first = (await get(url)).json.runs[0];
  assert.equal(first.trigger, "scheduled");
  assert.equal(first.status, "completed");
  assert.equal(first.summary.added, 1);
  assert.ok(!first.can_cancel);
  await assert.rejects(runRetlSync(t.deps, id, { driver: { query: async () => { throw new Error("private_query"); } } }));
  await runRetlSync(t.deps, id, { driver });
  const page = await get(url + "?limit=2");
  assert.equal(page.status, 200);
  assert.ok(!/private_customer|private_query|previous|running_token|connection_ref|query_sql/.test(page.text));
  const [latest, failure] = page.json.runs;
  assert.equal(latest.trigger, "manual");
  assert.equal(latest.summary.unchanged, 1);
  assert.equal(failure.status, "failed");
  assert.equal(failure.summary, null);
  assert.equal((await t.call("POST", url + "/" + latest.id + "/cancel", { admin: true, body: {} })).status, 409);
  await runRetlSync(t.deps, id, { driver });
  const older = await get(url + "?limit=2&cursor=" + page.json.next_cursor);
  assert.deepEqual(older.json, { runs: [first], next_cursor: null });
  assert.deepEqual((await get(url + "/" + failure.id)).json, failure);
  const other = api + "/" + await create("another") + "/runs";
  assert.equal((await get(other + "/" + first.id)).status, 404);
  assert.equal((await get(other + "?cursor=" + first.id)).status, 400);
  for (const invalid of ["limit=0", "limit=101", "limit=1.5", "cursor=no", "cursor="]) {
    assert.equal((await get(url + "?" + invalid)).status, 400);
  }
  await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "foreign", name: "Foreign" } });
  const foreign = url.replace("/" + w.slug + "/", "/foreign/");
  assert.equal((await get(foreign)).status, 404);
  assert.equal((await get(foreign + "/" + latest.id)).status, 404);
  assert.equal((await t.call("POST", foreign + "/" + latest.id + "/cancel", { admin: true, body: {} })).status, 404);
  assert.equal((await t.runtimePool.query("SELECT * FROM retl_sync_runs")).rowCount, 0);
});
