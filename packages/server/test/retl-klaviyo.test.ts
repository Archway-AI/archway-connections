import assert from "node:assert/strict";
import { it } from "node:test";
import { sql } from "drizzle-orm";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { personKeysOf } from "@archwayai/connections-spec";
import { erasureHashOf } from "../src/lifecycle.ts";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { deliveries, destinations, events, retlSyncs } from "../src/db/schema.ts";
import { runRetlSync } from "../src/retl/runner.ts";
import { runDueRetlSyncs } from "../src/retl/scheduler.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, createTestDb } from "./helpers.ts";

const definition = {
  name: "Test profiles", driver: "postgres", connection_ref: "test_warehouse",
  query_sql: "SELECT id, email, name, scope FROM warehouse_profiles", primary_key_column: "id",
  column_mapping: { email: "email", first_name: "name", consent_scope: "scope" },
  schedule_minutes: 15,
};

it("reviews the exact warehouse snapshot, admits only changes, recovers and rolls back without replay", async ctx => {
  const env: Record<string, string> = {};
  const now = new Date("2026-01-01T00:00:00Z");
  const t = await createTestApp({ adapters: ADAPTERS, credentials: new EnvCredentialSource(env), now: () => now });
  ctx.after(() => t.drop());
  const wh = await createTestDb();
  ctx.after(() => wh.drop());
  await wh.runtimeDb.execute(sql`CREATE TABLE warehouse_profiles (id text PRIMARY KEY, email text, name text, scope text)`);
  await wh.db.execute(sql`INSERT INTO warehouse_profiles VALUES
    ('u1', 'one@example.com', 'One', 'marketing'), ('u2', 'two@example.com', 'Two', 'denied'),
    ('u3', 'three@example.com', 'Three', null), ('u4', 'four@example.com', 'Four', 'analytics')`);
  const workspace = await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "isolated", name: "Isolated" } });
  assert.equal(workspace.status, 201, workspace.text);
  const prefix = "CONNECTIONS_WS_" + workspace.json.id.toUpperCase().replaceAll("-", "_");
  const key = prefix + "_TEST_WAREHOUSE_RETL_POSTGRES_URL";
  env[key] = wh.runtimeUrl;
  const path = "/admin/v1/workspaces/isolated/retl";
  const action = (body: unknown) => t.call("POST", path + "/klaviyo", { admin: true, body });
  const preview = (overrides = {}) => action({ action: "preview", definition: { ...definition, ...overrides } });
  const list = async () => (await t.call("GET", path + "/syncs", { admin: true })).json;
  assert.equal((await preview({ connection_ref: "live" })).status, 400);
  assert.equal((await preview({ driver: "bigquery" })).status, 409);
  assert.equal((await preview({ query_sql: "SELECT id, email FROM warehouse_profiles" })).status, 409);
  const isolated = "/admin/v1/workspaces/isolated";
  const http = await t.call("POST", isolated + "/sources", {
    admin: true, body: { kind: "http", name: "test shop", environment: "test" },
  });
  const otherRoute = await t.call("POST", isolated + "/destinations", {
    admin: true, body: { type: "klaviyo", name: "other", enabled: true, test_mode: false,
      credential_ref: "other", event_filter: { source_ids: [http.json.id] } },
  });
  assert.equal(otherRoute.status, 201);
  assert.equal((await preview()).status, 409);
  const repaired = await t.call("PATCH", isolated + "/destinations/" + otherRoute.json.id,
    { admin: true, body: { test_mode: true } });
  assert.equal(repaired.status, 200);
  const first = await preview();
  assert.equal(first.status, 200, first.text);
  assert.deepEqual([first.json.rows, first.json.marketing, first.json.held], [4, 1, 3]);
  assert.ok(!first.text.includes("example.com"));
  assert.deepEqual(await list(), []);
  const start = (revision: string) => action({ action: "start", definition, revision });
  await wh.db.execute(sql`UPDATE warehouse_profiles SET name = 'Edited' WHERE id = 'u1'`);
  assert.equal((await start(first.json.revision)).status, 409);
  assert.deepEqual(await list(), []);
  // Erasure can land after preview, before the first checkpoint.
  await wh.db.execute(sql`INSERT INTO warehouse_profiles VALUES ('erased', 'erased@example.test', 'Gone', 'marketing')`);
  const pending = await preview();
  await t.pool.query("INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id) VALUES ($1, $2, 'removed')",
    [workspace.json.id, erasureHashOf(personKeysOf({ email: "erased@example.test" })[0]!)]);
  const refused = await start(pending.json.revision);
  assert.equal(refused.status, 409);
  assert.doesNotMatch(refused.text, /erased@example/);
  assert.deepEqual(await list(), []);
  assert.equal((await t.pool.query("SELECT 1 FROM retl_sync_state")).rowCount, 0);
  await wh.db.execute(sql`DELETE FROM warehouse_profiles WHERE id = 'erased'`);
  const receipt = await preview();
  const started = await start(receipt.json.revision);
  assert.equal(started.status, 200, started.text);
  assert.equal((await start(receipt.json.revision)).status, 409);
  assert.deepEqual(await t.db.select().from(events), []);
  const { id } = started.json;
  const route = (await t.db.select().from(destinations)).find(d => d.eventFilter.rehearsal === "warehouse");
  const promote = await t.call("PATCH", "/admin/v1/workspaces/isolated/destinations/" + route!.id, {
    admin: true, body: { test_mode: false },
  });
  assert.equal(promote.json.error, "test_route_required");
  const overlap = await t.call("POST", "/admin/v1/workspaces/isolated/destinations", {
    admin: true, body: { type: "klaviyo", name: "overlap", enabled: true, credential_ref: "other" },
  });
  assert.equal(overlap.json.error, "test_route_required");
  const run = () => action({ action: "run", id });
  const pause = (revision: string) => action({ action: "pause", id, revision });
  const initial = (await list())[0];
  const explain = () => t.call("GET", path + "/syncs/" + id + "/diagnosis", { admin: true });
  const baseline = (await explain()).json;
  assert.equal(baseline.current.kind, "silent_baseline");
  assert.match(baseline.finding, /baseline/i);
  assert.deepEqual(baseline.mapping_draft, {
    status: "review_required", base_revision: initial.klaviyo_test_revision,
    diff: [{ op: "remove", path: "/column_mapping/first_name" }],
  });
  assert.doesNotMatch(JSON.stringify(baseline.mapping_draft), /"name"|"scope"|email|consent/);
  assert.equal((await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "other", name: "Other" } })).status, 201);
  assert.equal((await t.call("GET", path.replace("isolated", "other") + "/syncs/" + id + "/diagnosis", { admin: true })).status, 404);
  assert.equal(initial.last_run_summary.phase, "Silent baseline");
  assert.equal(initial.last_run_summary.held_by_consent, 3);
  assert.equal(initial.last_run_summary.events_emitted, 0);
  assert.equal((await t.call("PATCH", path + "/syncs/" + id, { admin: true, body: { connection_ref: "live" } })).status, 409);
  assert.equal((await run()).json.unchanged, 4);
  await wh.db.execute(sql`UPDATE warehouse_profiles SET name = name || ' again'`);
  now.setMinutes(now.getMinutes() + 16);
  assert.equal((await runDueRetlSyncs(t.deps)).executed, 1);
  const summary = (await list())[0].last_run_summary;
  assert.equal(summary.queued_for_test, 1);
  assert.equal(summary.held_by_consent, 3);
  const queue = await t.db.select().from(deliveries);
  assert.deepEqual(queue.map(d => d.status).sort(), ["blocked_consent", "blocked_consent", "blocked_consent", "pending"]);
  assert.equal((await pause((await list())[0].klaviyo_test_revision)).status, 409);
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 0);
  await wh.db.execute(sql`ALTER TABLE warehouse_profiles RENAME TO unavailable`);
  const failed = await run();
  assert.equal(failed.status, 502, failed.text);
  const problem = (await list())[0];
  assert.equal(problem.last_run_status, "error");
  assert.equal(problem.last_run_summary, null);
  assert.equal(problem.last_completed_summary.held_by_consent, 3);
  assert.equal(problem.last_completed_summary.queued_for_test, 1);
  const failedReport = await explain();
  assert.equal(failedReport.json.current, null);
  assert.match(failedReport.json.finding, /failed/i);
  assert.equal(failedReport.json.source, "retl_syncs.last_run_status");
  assert.equal(failedReport.json.as_of, problem.last_run_at);
  assert.equal(failedReport.json.mapping_draft.base_revision, problem.klaviyo_test_revision);
  assert.equal(failedReport.json.previous.held_by_consent, 3);
  assert.equal(failedReport.json.change, null);
  assert.doesNotMatch(failedReport.text, /test_warehouse|warehouse_profiles|example\.com|last_run_error|query_sql/);
  await wh.db.execute(sql`ALTER TABLE unavailable RENAME TO warehouse_profiles`);
  assert.equal((await run()).json.events_emitted, 0);
  const recovered = (await explain()).json;
  assert.equal(recovered.change.events_accepted, -4);
  assert.match(recovered.finding, /4 fewer events accepted/);
  assert.equal(recovered.as_of, recovered.current.as_of);
  assert.notEqual(recovered.mapping_draft.base_revision, initial.klaviyo_test_revision);
  assert.equal(recovered.change.queued_for_test, -1);
  assert.equal(recovered.change.rows_scanned, 0);
  assert.equal(recovered.previous.held_by_consent, 3);
  assert.equal(recovered.current.unchanged, 4);
  assert.equal(recovered.previous.as_of, summary.as_of);
  assert.equal(recovered.activation_allowed, false);
  assert.equal((await pause(initial.klaviyo_test_revision)).status, 409);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const delayed = runRetlSync(t.deps, id, {
    workspaceId: workspace.json.id, testProfileOnly: true,
    driver: {
      async query() {
        entered.resolve();
        await resume.promise;
        return [{ id: "late", email: "late@example.test", name: "Late", scope: "marketing" }];
      },
    },
  });
  await Promise.race([entered.promise, delayed]);
  const running = (await list())[0];
  assert.equal((await pause(running.klaviyo_test_revision)).status, 409);
  now.setMinutes(now.getMinutes() + 5);
  // A newly added unrelated source prevents new tests but must not strand an existing sync.
  const other = await t.call("POST", "/admin/v1/workspaces/isolated/sources", {
    admin: true, body: { kind: "http", name: "unrelated", environment: "production" },
  });
  assert.equal(other.status, 201);
  assert.equal((await preview()).status, 409);
  const stopped = await pause((await list())[0].klaviyo_test_revision);
  resume.resolve();
  const outcome = await delayed.catch(error => error);
  assert.equal(stopped.status, 200, "Pause must reclaim an expired lease without another run");
  assert.match(outcome.message, /lease expired/);
  const [saved] = await t.db.select().from(retlSyncs);
  assert.equal(saved?.runningToken, null);
  assert.equal(saved?.runningUntil, null);
  assert.equal(saved?.lastRunStatus, "ok");
  assert.equal((await list())[0].enabled, false);
  assert.equal((await t.db.select().from(destinations)).find(d => d.eventFilter.rehearsal === "warehouse")?.enabled, false);
  await wh.db.execute(sql`UPDATE warehouse_profiles SET name = 'After' WHERE id = 'u1'`);
  now.setMinutes(now.getMinutes() + 16);
  assert.equal((await run()).status, 409);
  assert.equal((await runDueRetlSyncs(t.deps)).checked, 0);
  assert.equal((await t.db.select().from(events)).length, 4);
});
