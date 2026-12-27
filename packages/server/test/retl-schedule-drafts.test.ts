import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { destinations, retlSyncs, sources } from "../src/db/schema.ts";
import { runDueRetlSyncs } from "../src/retl/scheduler.ts";
import { setup } from "./retl-studio-fixture.ts";

function versions(draft: { draft_version: string; resource_version: string }) {
  return { draft_version: draft.draft_version, resource_version: draft.resource_version };
}

test("two people change only cadence, with no side effects, and the same review cannot be applied twice", async ctx => {
  const { t, base, path, call, sync, proposal, server, actions } = await setup(ctx);
  const unchanged = async () => (await t.pool.query(`
    SELECT (SELECT jsonb_agg(s) FROM retl_sync_state s) AS checkpoint,
      (SELECT jsonb_agg(s) FROM sources s) AS source, (SELECT jsonb_agg(d) FROM destinations d) AS destination,
      (SELECT count(*) FROM retl_sync_runs) AS attempts, (SELECT count(*) FROM events) AS events,
      (SELECT count(*) FROM deliveries) AS deliveries
  `)).rows;
  const before = await unchanged();
  const input = await proposal(60);
  assert.equal((await t.call("POST", base + path, { admin: true, body: input })).status, 403);
  assert.equal((await call("viewer", path, input)).status, 403);
  assert.equal((await call("viewer-operator", path, input)).status, 403);
  for (const value of [0, -1, 3.5, 10081, "manual"]) {
    assert.equal((await call("author", path, { ...input, schedule_minutes: value })).status, 400);
  }
  assert.equal((await call("author", path, await proposal(15))).status, 409);
  assert.equal((await call("author", path, input, server(true))).status, 428);
  assert.equal((await call("author", "/drafts")).json.drafts.length, 0);
  const [first, retry] = await Promise.all([call("author", path, input), call("same-author", path, input, server())]);
  assert.equal(first.status, 200);
  assert.deepEqual(first, retry);
  assert.deepEqual(await call("author", path, input, server(true)), first);
  const draft = first.json;
  assert.equal(draft.status, "pending");
  assert.ok(draft.is_author && !draft.can_approve && !draft.can_reject);
  assert.deepEqual([draft.before_schedule_minutes, draft.current_schedule_minutes, draft.proposed_schedule_minutes], [15, 15, 60]);
  assert.equal((await call("reviewer", path, input)).status, 409);
  const detail = path + "/" + draft.id;
  const decision = versions(draft);
  assert.equal((await call("same-author", detail + "/approve", decision, server(true))).status, 403);
  assert.equal((await call("author", detail + "/reject", decision)).status, 403);
  assert.equal((await t.call("POST", base + detail + "/approve", { admin: true, body: decision })).status, 403);
  assert.equal((await call("viewer", detail + "/approve", decision)).status, 403);
  const seen = (await call("viewer", detail)).json;
  assert.ok(!seen.is_author && !seen.can_approve && !seen.can_reject);
  const reviewed = (await call("reviewer", detail, undefined, server())).json;
  assert.ok(reviewed.can_approve && reviewed.can_reject && !reviewed.is_author);
  assert.deepEqual(versions(reviewed), decision);
  for (const key of ["resource_version", "draft_version"]) {
    assert.equal((await call("reviewer", detail + "/approve", { ...decision, [key]: "0".repeat(64) })).status, 409);
  }
  for (const operation of ["approve", "reject"]) {
    assert.equal((await call("reviewer", detail + "/" + operation, decision, server(true))).status, 428);
  }
  assert.equal(new Set(actions.map(r => r.idempotencyKey)).size, 3);
  assert.equal((await sync()).schedule_minutes, 15);
  const approved = await call("reviewer", detail + "/approve", decision);
  assert.equal(approved.status, 200);
  assert.equal(approved.json.status, "approved");
  assert.equal(approved.json.current_schedule_minutes, 60);
  assert.equal(approved.json.stale, false);
  assert.equal(approved.json.can_reject, false);
  assert.equal((await sync()).schedule_minutes, 60);
  assert.deepEqual(await call("reviewer", detail + "/approve", decision, server(true)), approved);
  assert.equal(actions.length, 3);
  assert.equal(actions[1]!.impactPreview.current_schedule_minutes, 15);
  assert.equal(actions[1]!.impactPreview.schedule_minutes, 60);
  assert.equal((await call("reviewer", detail + "/reject", decision)).status, 409);
  assert.equal((await call("someone-else", detail + "/approve", decision)).status, 409);
  assert.equal((await call("author", path, input)).status, 409);
  const second = (await call("author", path, await proposal(null))).json;
  assert.equal((await call("reviewer", path + "/" + second.id + "/approve", versions(second))).status, 200);
  assert.equal((await call("reviewer", detail + "/approve", decision)).json.current_schedule_minutes, null);
  assert.equal((await sync()).schedule_minutes, null);
  assert.deepEqual(await unchanged(), before);
  assert.equal(t.vendor.requests.length, 0);
});

test("a pause makes approval stale and only an independent fresh review can close it", async ctx => {
  const { path, call, sync, proposal, id, now } = await setup(ctx);
  const draft = (await call("author", path, await proposal(null))).json;
  const detail = path + "/" + draft.id;
  now.setTime(now.getTime() + 1000);
  assert.equal((await call("author", "/klaviyo", { action: "pause", id, revision: (await sync()).klaviyo_test_revision })).status, 200);
  const current = (await call("reviewer", detail)).json;
  assert.ok(current.stale && current.can_reject && !current.can_approve);
  assert.notEqual(current.resource_version, draft.resource_version);
  assert.equal((await call("reviewer", detail + "/approve", versions(draft))).status, 409);
  assert.equal((await call("reviewer", detail + "/reject", versions(draft))).status, 409);
  assert.equal((await call("reviewer", detail + "/approve", versions(current))).status, 409);
  const result = await call("reviewer", detail + "/reject", versions(current));
  assert.equal(result.json.status, "rejected");
  assert.deepEqual(await call("reviewer", detail + "/reject", versions(current)), result);
  assert.equal((await sync()).enabled, false);
  assert.equal((await sync()).schedule_minutes, 15);
  assert.equal((await call("author", path, await proposal(30))).status, 409);
});

test("scope, equal-time pagination and decision filters survive an insert while reading", async ctx => {
  const { path, call, proposal, seed, server, workspaceId, now } = await setup(ctx);
  const first = (await call("author", path, await proposal(60))).json;
  const secondId = await seed("Second");
  const other = "/syncs/" + secondId + "/drafts";
  const second = (await call("author", other, await proposal(30, secondId))).json;
  const firstPage = (await call("viewer", "/drafts?limit=1")).json;
  assert.equal(firstPage.next_cursor, second.id);
  assert.equal((await call("viewer", path + "?cursor=" + second.id)).status, 400);
  assert.equal((await call("viewer", other + "/" + first.id)).status, 404);
  assert.equal((await call("reviewer", other + "/" + first.id + "/approve", versions(first))).status, 404);
  for (const bad of ["invalid=1", "limit=0", "limit=101", "status=open", "updated_since=yesterday", "cursor=x"]) {
    assert.equal((await call("viewer", "/drafts?" + bad)).status, 400);
  }
  const refused = await server().request("/admin/v1/workspaces/" + randomUUID() + "/retl/drafts", { headers: { authorization: "Bearer viewer" } });
  assert.equal(refused.status, 403, "Only the granted workspace " + workspaceId + " is visible");
  now.setTime(now.getTime() + 1000);
  const reject = (draft: typeof second) => call("reviewer", other + "/" + draft.id + "/reject", versions(draft));
  assert.equal((await reject(second)).status, 200);
  const replacement = (await call("author", other, await proposal(30, secondId))).json;
  assert.notEqual(second.id, replacement.id);
  assert.equal((await reject(second)).status, 200);
  const next = (await call("viewer", "/drafts?limit=1&cursor=" + firstPage.next_cursor)).json;
  assert.deepEqual(next.drafts.map((r: { id: string }) => r.id), [first.id]);
  assert.equal(next.next_cursor, null);
  const page = (await call("viewer", "/drafts?status=rejected&updated_since=" + now.toISOString())).json;
  assert.deepEqual(page.drafts.map((r: { id: string }) => r.id), [second.id]);
  assert.equal((await call("viewer", other + "?status=pending")).json.drafts[0].id, replacement.id);
});

test("a lease prevents approval, a completed run preserves the review and opposing decisions serialize", async ctx => {
  const { t, path, call, proposal, sync, id, now, server } = await setup(ctx);
  const draft = (await call("author", path, await proposal(30))).json;
  const detail = path + "/" + draft.id;
  const input = versions(draft);
  const row = eq(retlSyncs.id, id);
  await t.db.update(retlSyncs).set({ runningToken: randomUUID(), runningUntil: new Date(now.getTime() + 5_000) }).where(row);
  assert.equal((await call("reviewer", detail)).json.can_approve, false);
  assert.equal((await call("reviewer", detail + "/approve", input)).status, 409);
  now.setTime(now.getTime() + 1000);
  await t.db.update(retlSyncs).set({ runningToken: null, runningUntil: null, updatedAt: now, lastRunAt: now, lastRunStatus: "ok" }).where(row);
  assert.equal((await call("reviewer", detail)).json.can_approve, true);
  const decisions = await Promise.all([
    call("reviewer", detail + "/approve", input), call("other", detail + "/reject", input, server()),
  ]);
  assert.deepEqual(decisions.map(d => d.status).sort(), [200, 409]);
  const result = (await call("viewer", detail)).json;
  assert.equal(result.status, decisions[0].status === 200 ? "approved" : "rejected");
  assert.equal((await sync()).schedule_minutes, result.status === "approved" ? 30 : 15);
});

test("retention preserves approval but changes to source consent and sync configuration invalidate it", async ctx => {
  const { t, path, call, proposal, workspaceId, id, now } = await setup(ctx);
  const draft = (await call("author", path, await proposal(60))).json;
  const detail = path + "/" + draft.id;
  const current = async () => (await call("reviewer", detail)).json;
  await t.db.update(destinations).set({ deliveriesPrunedThrough: now }).where(eq(destinations.workspaceId, workspaceId));
  assert.deepEqual(versions(await current()), versions(draft));
  assert.equal((await current()).can_approve, true);
  await t.db.update(sources).set({ defaultConsentScope: "marketing" }).where(eq(sources.workspaceId, workspaceId));
  const changed = await current();
  assert.ok(changed.stale && !changed.can_approve && changed.can_reject);
  assert.equal((await call("reviewer", detail + "/approve", versions(changed))).status, 409);
  await t.db.update(sources).set({ defaultConsentScope: "unknown" }).where(eq(sources.workspaceId, workspaceId));
  await t.db.update(retlSyncs).set({ querySql: "SELECT id, email, scope FROM other_profiles" }).where(eq(retlSyncs.id, id));
  const edited = await current();
  assert.ok(edited.stale && !edited.can_approve && edited.can_reject);
  assert.equal((await call("reviewer", detail + "/approve", versions(edited))).status, 409);
  assert.equal((await call("reviewer", detail + "/reject", versions(edited))).status, 200);
});

test("scheduler honors only approved changes, with new governance after rejection and no polls for manual", async ctx => {
  const { t, path, call, proposal, id, now, actions, server } = await setup(ctx);
  await t.db.update(retlSyncs).set({ lastRunAt: now }).where(eq(retlSyncs.id, id));
  let reads = 0;
  const poll = () => runDueRetlSyncs(t.deps, { driver: { async query() { reads++; return []; } } });
  const submit = async (input: Awaited<ReturnType<typeof proposal>>) => {
    assert.equal((await call("author", path, input, server(true))).status, 428);
    return (await call("author", path, input)).json;
  };
  const input = await proposal(5);
  const first = await submit(input);
  now.setTime(now.getTime() + 5 * 60_000);
  assert.equal((await poll()).checked, 0);
  assert.equal((await call("reviewer", path + "/" + first.id + "/reject", versions(first))).status, 200);
  assert.equal((await poll()).checked, 0);
  const second = await submit(input);
  assert.notEqual(first.id, second.id);
  assert.notEqual(actions[0]!.idempotencyKey, actions[1]!.idempotencyKey);
  assert.equal((await call("reviewer", path + "/" + second.id + "/approve", versions(second))).status, 200);
  assert.equal(reads, 0);
  assert.equal((await poll()).executed, 1);
  assert.equal((await poll()).checked, 0);
  const manual = await submit(await proposal(null));
  now.setTime(now.getTime() + 5 * 60_000);
  assert.equal((await poll()).executed, 1);
  assert.equal((await call("reviewer", path + "/" + manual.id + "/approve", versions(manual))).status, 200);
  now.setTime(now.getTime() + 15 * 60_000);
  assert.equal((await poll()).checked, 0);
  assert.equal(reads, 2);
  assert.equal(t.vendor.requests.length, 0);
});
