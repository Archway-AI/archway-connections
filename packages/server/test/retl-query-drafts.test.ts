import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { deliveries, destinations, events, retlSyncs, retlSyncState } from "../src/db/schema.ts";
import { sha256Hex } from "../src/secrets.ts";
import { createTestDb } from "./helpers.ts";
import { setup } from "./retl-studio-fixture.ts";

const original = "SELECT id, uid, email, scope, given FROM customers";
const edited = "SELECT nickname AS given, uid, email, scope, id FROM customers";

async function warehouse(ctx: TestContext) {
  const fixture = await setup(ctx);
  const { t, id, server, sync, call, path } = fixture;
  const wh = await createTestDb();
  ctx.after(() => wh.drop());
  await wh.runtimePool.query(`CREATE TABLE customers (id text, uid text, email text, scope text, given text, nickname text);
    INSERT INTO customers VALUES ('1','u1','a@example.test','marketing','Ada','A'),
      ('2','u2','b@example.test','denied','Ben','Ben')`);
  await t.db.update(retlSyncs).set({
    querySql: original, columnMapping: { email: "email", user_id: "uid", consent_scope: "scope", first_name: "given" },
  }).where(eq(retlSyncs.id, id));
  const deps = { ...t.deps, credentials: { async get() { return { url: wh.runtimeUrl }; } } };
  const app = server(false, deps);
  const submit = async (query_sql: string, instance = app) =>
    call("author", path, { query_sql, revision: (await sync()).klaviyo_test_revision }, instance);
  const draft = async () => {
    const response = await submit(edited);
    assert.equal(response.status, 200);
    const { id, draft_version, resource_version } = response.json;
    return { detail: path + "/" + id, decision: { draft_version, resource_version, query_sha256: sha256Hex(edited) } };
  };
  return { ...fixture, wh, deps, app, submit, draft };
}

test("review and roll back a query with private SQL, independent approval and no change to the checkpoint", async ctx => {
  const { t, id, app, call, path, submit, sync, actions, server, proposal, deps } = await warehouse(ctx);
  const checkpoint = () => t.db.select().from(retlSyncState).where(eq(retlSyncState.syncId, id));
  const initial = await checkpoint();
  const triggerPath = "/triggers?sync_id=" + id;
  const trigger = (await call("author", triggerPath)).json;
  assert.equal((await call("author", "/triggers", {
    sync_id: id, revision: trigger.revision, request_id: randomUUID(), mode: "incremental", confirm: true,
  })).status, 202);
  assert.equal((await submit(edited, server(true))).status, 428);
  assert.equal((await call("viewer", path, { revision: (await sync()).klaviyo_test_revision, query_sql: edited }, app)).status, 403);
  const owners = server(false, { ...deps, retlDraftReviewers: "owners" });
  for (const [before, after] of [[original, edited], [edited, original]] as const) {
    const submitted = await submit("  " + after + "\n", owners);
    assert.equal(submitted.status, 200);
    const draft = submitted.json;
    const summary = { before_sha256: sha256Hex(before), after_sha256: sha256Hex(after), rows: 2, changed: 1, held: 1 };
    assert.deepEqual(draft.query_change, summary);
    assert.equal(draft.can_withdraw, true);
    assert.equal(draft.review_policy, "owners");
    assert.ok(!("mapping_change" in draft || "proposed_schedule_minutes" in draft));
    assert.deepEqual(await submit(after, owners), submitted);
    assert.equal((await submit(after.replace("SELECT ", "SELECT  "))).status, 409);
    assert.equal((await call("author", path, await proposal(null))).status, 409);
    const detail = path + "/" + draft.id;
    const item = (await call("viewer", "/drafts?status=pending")).json.drafts[0];
    assert.deepEqual(item.query_change, summary);
    assert.equal((await call("viewer", detail + "/query")).status, 403);
    const read = await call("reviewer", detail + "/query");
    const { draft_version, resource_version } = draft;
    assert.deepEqual(read.json, { id: draft.id, sync_id: id, draft_version, before_sql: before, after_sql: after });
    const versions = { draft_version, resource_version };
    const decision = { ...versions, query_sha256: summary.after_sha256 };
    assert.equal((await call("same-author", detail + "/approve", decision, owners)).status, 403);
    assert.equal((await call("admin-other", detail + "/approve", decision, owners)).status, 403);
    for (const verb of ["approve", "reject", "withdraw"]) {
      const who = verb === "withdraw" ? "author" : "reviewer";
      for (const wrong of [versions, { ...versions, query_sha256: summary.before_sha256 }]) {
        assert.equal((await call(who, detail + "/" + verb, wrong, owners)).status, 409);
      }
    }
    assert.equal((await call("reviewer", detail + "/approve", decision, server(true))).status, 428);
    assert.equal((await sync()).query_sql, before);
    const applied = await call("reviewer", detail + "/approve", decision, owners);
    assert.equal(applied.json.status, "approved");
    assert.deepEqual(applied.json.query_change, summary);
    assert.deepEqual(await call("reviewer", detail + "/approve", decision, owners), applied);
    assert.equal((await call("reviewer", detail + "/export")).status, 409);
    assert.equal((await sync()).query_sql, after);
    assert.equal((await sync()).schedule_minutes, 15);
    assert.deepEqual(await call("reviewer", detail + "/query"), read);
    assert.doesNotMatch(JSON.stringify([submitted, item, applied, actions]), /customers|SELECT|@example|nickname/);
    assert.deepEqual(await checkpoint(), initial);
  }
  assert.equal(actions.length, 3);
  assert.equal((await call("author", triggerPath)).json.request.status, "stale");
  assert.equal(t.vendor.requests.length, 0);
  for (const table of ["events", "retl_sync_runs", "deliveries"]) {
    assert.equal((await t.pool.query("SELECT 1 FROM " + table)).rowCount, 0);
  }
});

test("query review rejects changing row membership, consent or match data, even for held rows", async ctx => {
  const { submit, call, path, t, id, wh, server } = await warehouse(ctx);
  let reads = 0;
  const instrumented = server(false, {
    ...t.deps, credentials: { async get() { reads++; return { url: wh.runtimeUrl }; } },
  });
  for (const sql of [
    original + " WHERE scope='marketing'", original + " LIMIT 0", original + "; SELECT 1",
    original.replace("uid", "id AS uid"), original.replace("scope", "'marketing' AS scope"),
    original.replace("email", "CASE WHEN id='2' THEN 'new@example.test' ELSE email END AS email"),
    original.replace("id,", "'dup' AS id,"), edited.replace("nickname", "UPPER(email)"),
    edited.replace("email", "LOWER(email) AS email"), edited.replace("customers", "other"),
    edited.replace("nickname", "scope"), edited.replace("nickname", "LOWER(TRIM(given))"),
    edited.replace("uid", "uid, UID"), edited.replace("nickname", "missing /* AS given */"),
    edited.replace("nickname", "uid"), edited.replace("nickname", "NULL"),
    edited.replace("nickname", "x".repeat(64)), edited + " JOIN extra USING(id)",
    edited + " WHERE id IN ('1','2')",
  ]) {
    const result = await submit(sql, instrumented);
    assert.deepEqual(result, { status: 400, json: { error: "query_preview_failed" } });
  }
  assert.equal(reads, 0);
  assert.deepEqual(await submit(original.replace("given", "missing AS given")),
    { status: 400, json: { error: "query_preview_failed" } });
  assert.equal((await submit(original)).status, 409);
  assert.equal((await submit(edited + "\0")).status, 400);
  assert.equal((await submit(edited.padEnd(16385, "x"))).status, 400);
  await t.db.insert(retlSyncState).values({ syncId: id, rowKey: "1", rowHash: "different:profile" });
  assert.equal((await submit(edited)).status, 400);
  assert.deepEqual((await call("viewer", path)).json.drafts, []);
});

test("review direct text transformations in a fixed key cohort, then restore the previous SQL", async ctx => {
  const { t, id, app, call, path, submit, sync } = await warehouse(ctx);
  const before = original.replace("customers", "public.customers") + " WHERE id IN ('1', '2') ORDER BY id DESC";
  await t.db.update(retlSyncs).set({ querySql: before }).where(eq(retlSyncs.id, id));
  for (const expr of ["TRIM(nickname) AS given", "UPPER(given) AS given", "LOWER(given) AS given", "given"]) {
    const text = before.replace("given", expr);
    const { json: item } = await submit(text);
    assert.equal(item.query_change.rows, 2);
    const result = await call("reviewer", path + "/" + item.id + "/approve", {
      draft_version: item.draft_version, resource_version: item.resource_version, query_sha256: sha256Hex(text),
    }, app);
    assert.equal(result.json.status, "approved");
    assert.equal((await sync()).query_sql, text);
  }
  assert.equal((await sync()).query_sql, before);
});

test("a held email or permission change during the two reads prevents saving the proposal", async ctx => {
  const { t, server, wh, submit, call, path } = await warehouse(ctx);
  for (const assignment of ["email='changed@example.test'", "scope='marketing'"]) {
    let reads = 0;
    const app = server(false, {
      ...t.deps,
      credentials: { async get() {
        if (++reads === 2) await wh.runtimePool.query("UPDATE customers SET " + assignment + " WHERE id='2'");
        return { url: wh.runtimeUrl };
      } },
    });
    assert.deepEqual(await submit(edited, app), { status: 400, json: { error: "query_preview_failed" } });
    assert.equal(reads, 2);
  }
  assert.deepEqual((await call("author", path)).json.drafts, []);
});

for (const [description, proposal] of [
  ["a constant marketing grant", edited.replace("scope", "'marketing' AS scope")],
  ["a filter hiding future withdrawals", edited + " WHERE scope = 'marketing'"],
] as const) {
  test("an all-marketing sample cannot authorize " + description, async ctx => {
    const { wh, submit } = await warehouse(ctx);
    await wh.runtimePool.query("UPDATE customers SET scope='marketing'");
    assert.deepEqual(await submit(proposal), { status: 400, json: { error: "query_preview_failed" } });
  });
}

test("changed model data cannot pass an older review, but the author can withdraw without a working warehouse", async ctx => {
  const { app, submit, wh, sync, call, draft } = await warehouse(ctx);
  const { detail, decision } = await draft();
  await wh.runtimePool.query("UPDATE customers SET nickname='Alicia' WHERE id='1'");
  assert.deepEqual(await call("reviewer", detail + "/approve", decision, app),
    { status: 409, json: { error: "query_preview_changed" } });
  assert.equal((await call("author", detail + "/withdraw", decision)).json.status, "withdrawn");
  assert.equal((await call("reviewer", detail + "/approve", decision, app)).status, 409);
  assert.equal((await sync()).query_sql, original);
  assert.equal((await submit(edited)).status, 200);
});

test("a checkpoint or competing decision during the warehouse read wins over a late approval", async ctx => {
  const { t, id, call, server, path, wh, draft, sync } = await warehouse(ctx);
  const { detail, decision } = await draft();
  let reads = 0;
  const contender = server(false, {
    ...t.deps,
    credentials: { async get() {
      if (++reads === 2) {
        await t.db.update(retlSyncState).set({ version: 2 }).where(eq(retlSyncState.syncId, id));
      } else if (reads === 4) {
        assert.equal((await call("author", detail + "/withdraw", decision)).json.status, "withdrawn");
      }
      return { url: wh.runtimeUrl };
    } },
  });
  const approve = () => call("reviewer", detail + "/approve", decision, contender);
  assert.deepEqual(await approve(), { status: 409, json: { error: "query_preview_changed" } });
  assert.equal((await call("author", detail)).json.status, "pending");
  assert.equal((await approve()).status, 409);
  assert.equal(reads, 4);
  assert.equal((await call("author", path)).json.drafts[0].status, "withdrawn");
  assert.equal((await sync()).query_sql, original);
});

test("a newer run invalidates a query review, and an SQL echo can never decide another kind", async ctx => {
  const { t, app, id, call, path, proposal, draft, sync } = await warehouse(ctx);
  const { detail, decision } = await draft();
  await t.db.update(retlSyncs).set({ lastRunAt: new Date("2026-12-02") }).where(eq(retlSyncs.id, id));
  const changed = (await call("reviewer", detail)).json;
  assert.ok(changed.stale && !changed.can_approve && changed.can_reject);
  assert.notEqual(decision.resource_version, changed.resource_version);
  const refreshed = { ...decision, resource_version: changed.resource_version };
  for (const body of [decision, refreshed]) {
    assert.equal((await call("reviewer", detail + "/approve", body, app)).status, 409);
  }
  assert.equal((await call("reviewer", detail + "/reject", refreshed)).json.status, "rejected");
  const next = (await call("author", path, await proposal(30))).json;
  const nextPath = path + "/" + next.id;
  assert.equal((await call("reviewer", nextPath + "/query")).status, 404);
  assert.equal((await call("reviewer", nextPath + "/approve", {
    draft_version: next.draft_version, resource_version: next.resource_version, query_sha256: decision.query_sha256,
  })).status, 409);
  assert.equal((await sync()).schedule_minutes, 15);
});

test("another active model or an unresolved delivery prevents accepting the same SQL", async ctx => {
  const { t, workspaceId, id, app, submit, seed, sync, call, draft } = await warehouse(ctx);
  const other = await seed("Second");
  await t.db.update(retlSyncs).set({ querySql: edited }).where(eq(retlSyncs.id, other));
  assert.equal((await submit(edited)).status, 409);
  await t.db.update(retlSyncs).set({ enabled: false }).where(eq(retlSyncs.id, other));
  const { detail, decision } = await draft();
  const [route] = await t.db.select().from(destinations).where(eq(destinations.name, "First"));
  const [event] = await t.db.insert(events).values({
    workspaceId, sourceId: route!.eventFilter.source_ids![0]!, eventId: "history", eventName: "identify", type: "identify",
    occurredAt: new Date(), trust: 1, consentScope: "marketing", consentStated: true, payload: {},
  }).returning();
  await t.db.insert(deliveries).values({
    workspaceId, destinationId: route!.id, eventRowId: event!.id, eventId: "history", status: "maybe_delivered", trust: 1,
  });
  assert.equal((await call("reviewer", detail + "/approve", decision, app)).status, 409);
  assert.equal((await call("reviewer", detail + "/reject", decision)).json.status, "rejected");
  assert.equal((await submit(edited)).status, 409);
  assert.equal((await sync(id)).query_sql, original);
});
