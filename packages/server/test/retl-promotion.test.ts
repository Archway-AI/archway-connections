import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { destinations, retlSyncs } from "../src/db/schema.ts";
import { createTestDb } from "./helpers.ts";
import { setup } from "./retl-studio-fixture.ts";

const schema = "archway.connections.sync-change/v1";
const schedule = { schema, schedule_minutes: null };
const mapping = { schema, mapping_change: { field: "city", operation: "set" } };

test("an approved, effective schedule exports only intent and needs independent review in another workspace", async ctx => {
  const source = await setup(ctx);
  const target = await setup(ctx);
  const submitted = await source.call("author", source.path, await source.proposal(null));
  const { draft_version, resource_version } = submitted.json;
  const detail = source.path + "/" + submitted.json.id;
  const download = detail + "/export";
  assert.equal((await source.call("author", download)).status, 409);
  const approval = await source.call("reviewer", detail + "/approve", { draft_version, resource_version });
  assert.equal(approval.status, 200);
  assert.equal((await source.call("viewer", download)).status, 403);
  assert.equal((await source.call("viewer-admin", download)).status, 403);
  assert.equal((await source.t.call("GET", source.base + download, { admin: true })).status, 403);
  const file = await source.call("author", download);
  assert.deepEqual(file, { status: 200, json: schedule });
  assert.equal((await target.call("author", download)).status, 404);

  const { t, base, path, call, actions, server, sync, id } = target;
  const input = { promotion: file.json };
  const url = path + "/preview";
  assert.equal((await call("viewer-admin", url, input)).status, 403);
  assert.equal((await t.call("POST", base + url, { admin: true, body: input })).status, 403);
  const preview = await call("author", url, input, server(true));
  assert.equal(preview.status, 200);
  const uppercase = path.replace(id, id.toUpperCase());
  assert.deepEqual(await call("author", uppercase + "/preview", input), preview);
  const { preview_version } = preview.json;
  assert.match(preview_version, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.json, {
    sync_id: id, before_schedule_minutes: 15, proposed_schedule_minutes: null, preview_version,
  });
  assert.deepEqual(actions, []);
  assert.deepEqual((await call("viewer", path)).json.drafts, []);
  const request = { ...input, preview_version };
  assert.equal((await call("author", path, request, server(true))).status, 428);
  assert.equal(actions.length, 1);
  const created = await call("author", uppercase, request);
  assert.equal(created.status, 200);
  const { id: draftId, draft_version: localVersion, resource_version: localResource } = created.json;
  assert.deepEqual(created.json, {
    id: draftId, sync_id: id, status: "pending", draft_version: localVersion, resource_version: localResource,
    before_schedule_minutes: 15, proposed_schedule_minutes: null, current_schedule_minutes: 15,
    created_at: target.now.toISOString(), decided_at: null, is_author: true, can_approve: false, can_reject: false, stale: false,
  });
  const expectedRead = { ...created.json, can_withdraw: true };
  assert.deepEqual((await call("author", path + "/" + draftId)).json, expectedRead);
  assert.deepEqual((await call("author", path, await target.proposal(null))).json, expectedRead);
  assert.equal((await sync()).schedule_minutes, 15);
  assert.deepEqual(await call("author", path, request, server(true)), created);
  assert.equal(actions.length, 1);
  assert.equal((await call("author", url, input)).status, 409);
  const review = uppercase + "/" + draftId.toUpperCase();
  const versions = { draft_version: localVersion, resource_version: localResource };
  assert.equal((await call("author", review + "/approve", versions)).status, 403);
  assert.equal((await call("reviewer", review + "/approve", { draft_version, resource_version })).status, 409);
  assert.equal((await call("reviewer", review + "/approve", versions)).status, 200);
  assert.equal((await sync()).schedule_minutes, null);
  assert.equal((await call("author", url, input)).status, 409);
  assert.equal(t.vendor.requests.length, 0);
  await source.t.db.update(retlSyncs).set({ scheduleMinutes: 10 }).where(eq(retlSyncs.id, source.id));
  assert.equal((await source.call("author", download)).status, 409);
});

test("draft requests reject duplicate JSON names before interpreting a change or decision", async ctx => {
  const { base, path, call, proposal, server, sync } = await setup(ctx);
  const app = server();
  const invalid = async (suffix: string, body: string, actor = "author") => {
    const response = await app.request(base + path + suffix, {
      method: "POST", headers: { authorization: "Bearer " + actor, "content-type": "application/json" }, body,
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_body" });
  };
  const ambiguous = `{"schema":"${schema}","schedule_minutes":30,"schedule_\\u006dinutes":null}`;
  await invalid("/preview", `{"promotion":${ambiguous}}`);
  const input = { promotion: schedule };
  const { preview_version } = (await call("author", path + "/preview", input)).json;
  await invalid("", `{"promotion":${ambiguous},"preview_version":"${preview_version}"}`);
  const { revision } = await proposal(null);
  await invalid("", `{"revision":"${revision}","schedule_minutes":30,"schedule_minutes":null}`);
  assert.deepEqual((await call("viewer", path)).json.drafts, []);
  const created = await call("author", path, { ...input, preview_version });
  const { id, draft_version, resource_version } = created.json;
  const duplicate = `{"draft_version":"invalid","draft_version":"${draft_version}","resource_version":"${resource_version}"}`;
  for (const action of ["approve", "reject"]) await invalid("/" + id + "/" + action, duplicate, "reviewer");
  assert.equal((await call("reviewer", path + "/" + id)).json.status, "pending");
  assert.equal((await sync()).schedule_minutes, 15);
});

test("target preview cannot be reused by another operator, sync, change, revision, destination or after rejection", async ctx => {
  const { t, id, path, call, seed } = await setup(ctx);
  const other = await seed("Other");
  const input = { promotion: { schema, schedule_minutes: 60 } };
  const preview = async () => {
    const response = await call("author", path + "/preview", input);
    assert.equal(response.status, 200);
    return { ...input, preview_version: response.json.preview_version };
  };
  const first = await preview();
  assert.equal((await call("reviewer", path, first)).status, 409);
  assert.equal((await call("author", "/syncs/" + other + "/drafts", first)).status, 409);
  assert.equal((await call("author", path, { ...first, promotion: schedule })).status, 409);
  await t.db.update(retlSyncs).set({ updatedAt: new Date("2026-12-20") }).where(eq(retlSyncs.id, id));
  assert.equal((await call("author", path, first)).status, 409);
  const second = await preview();
  await t.db.update(destinations).set({ name: "Changed" }).where(eq(destinations.name, "First"));
  assert.equal((await call("author", path, second)).status, 409);
  const third = await preview();
  const created = await call("author", path, third);
  assert.equal(created.status, 200);
  const { draft_version, resource_version } = created.json;
  const detail = path + "/" + created.json.id;
  assert.equal((await call("reviewer", detail + "/reject", { draft_version, resource_version })).status, 200);
  assert.equal((await call("author", detail + "/export")).status, 409);
  assert.equal((await call("author", path, third)).status, 409);
  const fourth = await preview();
  assert.notEqual(fourth.preview_version, third.preview_version);
  const [next, retry] = await Promise.all([call("author", path, fourth), call("author", path, fourth)]);
  assert.equal(next.status, 200);
  assert.deepEqual(retry, next);
  assert.equal((await call("author", path, third)).status, 409);
  assert.equal((await call("viewer", path + "?status=pending")).json.drafts.length, 1);
});

test("mapping promotion requires a local column, rejects unknown fields and rechecks the destination after the warehouse read", async ctx => {
  const { t, id, path, call, server, sync, now } = await setup(ctx);
  const wh = await createTestDb();
  ctx.after(() => wh.drop());
  await wh.runtimePool.query(`CREATE TABLE private_profiles (id text, email text, scope text, local_city text);
    INSERT INTO private_profiles VALUES ('1','a@example.test','marketing','West')`);
  await t.db.update(retlSyncs).set({ querySql: "SELECT id,email,scope,local_city FROM private_profiles" })
    .where(eq(retlSyncs.id, id));
  let reads = 0;
  const configured = server(false, { ...t.deps, retlDraftReviewers: "owners", credentials: { async get() {
    if (++reads === 1) await t.db.update(destinations).set({ name: "Replacement" });
    return { url: wh.runtimeUrl };
  } } });
  const remove = { schema, mapping_change: { field: "city", operation: "remove" } };
  const input = { promotion: mapping, column: "local_city" };
  const preview = (body: object) => call("author", path + "/preview", body, configured);
  for (const invalid of [
    { promotion: mapping }, { ...input, column: null }, { ...input, column: "scope" },
    { ...input, promotion: schedule }, { ...input, promotion: remove }, { ...input, allowed: true },
    { ...input, promotion: { ...mapping, schema: "v0" } }, { ...input, promotion: { ...mapping, approved: true } },
    { promotion: { ...schedule, mapping_change: mapping.mapping_change } },
    { promotion: { ...schedule, schedule_minutes: 0 } }, { promotion: { ...schedule, schedule_minutes: 10_081 } },
    { ...input, promotion: { ...mapping, mapping_change: { ...mapping.mapping_change, field: "email" } } },
    { ...input, promotion: { ...mapping, mapping_change: { ...mapping.mapping_change, column: "foreign" } } },
  ]) {
    assert.equal((await preview(invalid)).status, 400);
    assert.equal((await call("author", path, { ...invalid, preview_version: "0".repeat(64) }, configured)).status, 400);
  }
  const diff = await preview(input);
  assert.equal(diff.status, 200);
  assert.deepEqual(diff.json, {
    sync_id: id, preview_version: diff.json.preview_version, mapping_change: { field: "city", before: null, after: "local_city" },
  });
  const request = { ...input, preview_version: diff.json.preview_version };
  assert.equal((await call("author", path, input, configured)).status, 400);
  assert.equal((await call("author", path, { ...request, column: "other" }, configured)).status, 409);
  assert.equal(reads, 0);
  assert.equal((await call("author", path, request, configured)).status, 409);
  assert.equal(reads, 1);
  assert.deepEqual((await call("viewer", path)).json.drafts, []);

  let priorExport: string | undefined;
  for (const change of [input, { promotion: remove }]) {
    const column = "column" in change ? change.column : null;
    const reviewed = { ...change, preview_version: (await preview(change)).json.preview_version };
    const created = await call("author", path, reviewed, configured);
    assert.equal(created.status, 200);
    assert.deepEqual(await call("author", path, reviewed, configured), created);
    const { draft_version, resource_version } = created.json;
    const detail = path + "/" + created.json.id;
    const before = column === null ? "local_city" : null;
    assert.deepEqual(created.json, {
      id: created.json.id, sync_id: id, status: "pending", draft_version, resource_version,
      mapping_change: { field: "city", before, current: before, after: column },
      created_at: now.toISOString(), decided_at: null, is_author: true, can_approve: false, can_reject: false, stale: false,
    });
    const expectedRead = { ...created.json, can_withdraw: true, review_policy: "owners" };
    assert.deepEqual((await call("author", detail, undefined, configured)).json, expectedRead);
    assert.deepEqual((await call("author", path + "?status=pending", undefined, configured)).json.drafts, [expectedRead]);
    const decision = { draft_version, resource_version, mapping_change: { field: "city", column } };
    assert.equal((await call("reviewer", detail + "/approve", decision, configured)).status, 200);
    if (priorExport) assert.equal((await call("author", priorExport)).status, 409);
    priorExport = detail + "/export";
    assert.deepEqual((await call("author", priorExport)).json, change.promotion);
    assert.equal((await sync()).column_mapping.city ?? null, column);
  }
  assert.equal(reads, 2);
  await t.db.update(destinations).set({ pausedAt: new Date() });
  assert.equal((await preview(input)).status, 409);
  assert.equal((await call("author", priorExport!)).status, 409);
  assert.equal(t.vendor.requests.length, 0);
});
