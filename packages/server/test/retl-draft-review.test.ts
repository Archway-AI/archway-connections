import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { depsFromEnv } from "../src/config.ts";
import { retlSyncs } from "../src/db/schema.ts";
import { startConnectionsServer } from "../src/http-server.ts";
import { ADMIN_KEY, SECRET_KEY } from "./helpers.ts";
import { setup } from "./retl-studio-fixture.ts";

function versions(draft: { draft_version: string; resource_version: string }) {
  return { draft_version: draft.draft_version, resource_version: draft.resource_version };
}

test("deployment review policy accepts only operators or owners before opening a pool", async () => {
  const env = {
    CONNECTIONS_ADMIN_KEY: ADMIN_KEY, CONNECTIONS_SECRET_KEY: SECRET_KEY,
    CONNECTIONS_MIGRATE: "0", DATABASE_URL: "postgresql://localhost/unused",
  };
  for (const value of ["", " ", "owner", "OWNERS", "operators "]) {
    await assert.rejects(depsFromEnv({ ...env, CONNECTIONS_RETL_DRAFT_REVIEWERS: value }), /CONNECTIONS_RETL_DRAFT_REVIEWERS/);
  }
  for (const value of [undefined, "owners", "operators"]) {
    const built = await depsFromEnv({ ...env, CONNECTIONS_RETL_DRAFT_REVIEWERS: value });
    try { assert.equal(built.deps.retlDraftReviewers, value ?? "operators"); }
    finally { await built.close(); }
  }
});

test("an explicit HTTP server setting cannot be silently ignored or override a conflicting policy", async ctx => {
  const { t } = await setup(ctx);
  const env = { CONNECTIONS_RETL_DRAFT_REVIEWERS: "owners" };
  const started = await startConnectionsServer({ deps: t.deps, env, port: 0 });
  try { assert.equal(started.deps.retlDraftReviewers, "owners"); }
  finally { await started.close(); }
  await assert.rejects(startConnectionsServer({
    deps: { ...t.deps, retlDraftReviewers: "operators" }, env, port: 0,
  }), /CONNECTIONS_RETL_DRAFT_REVIEWERS/);
});

test("owner policy applies to lists, reviews, approvals and rejections without expanding authority", async ctx => {
  const { t, path, call, sync, proposal, server, actions } = await setup(ctx);
  const restricted = { ...t.deps, retlDraftReviewers: "owners" as const };
  const owners = server(false, restricted);
  const first = (await call("admin-author", path, await proposal(30), owners)).json;
  assert.equal(first.can_withdraw, true);
  assert.equal(first.review_policy, "owners");
  const detail = path + "/" + first.id;
  const decision = versions(first);
  const unrestricted = (await call("admin-other", detail)).json;
  assert.ok(unrestricted.can_reject && unrestricted.can_approve);
  assert.equal(unrestricted.review_policy, undefined);
  assert.equal(unrestricted.can_withdraw, undefined);
  const restrictedView = (await call("admin-other", "/drafts", undefined, owners)).json.drafts[0];
  assert.deepEqual(restrictedView, (await call("admin-other", detail, undefined, owners)).json);
  assert.equal(restrictedView.review_policy, "owners");
  assert.ok(!restrictedView.can_reject && !restrictedView.can_approve);
  for (const action of ["approve", "reject", "withdraw"]) {
    assert.equal((await call("admin-other", detail + "/" + action, decision, server(true, restricted))).status, 403);
  }
  assert.equal(actions.length, 0);
  const reviewer = (await call("owner", detail, undefined, owners)).json;
  assert.ok(reviewer.can_approve && reviewer.can_reject && !reviewer.can_withdraw);
  assert.equal((await call("owner", detail + "/withdraw", decision, owners)).status, 403);
  const approved = (await call("owner", detail + "/approve", decision, owners)).json;
  assert.equal(approved.status, "approved");
  assert.equal(approved.review_policy, "owners");
  assert.equal((await sync()).schedule_minutes, 30);
  const next = (await call("owner", path, await proposal(null), owners)).json;
  const reject = path + "/" + next.id + "/reject";
  assert.equal((await call("owner", reject, versions(next), owners)).status, 403);
  assert.equal((await call("other-owner", reject, versions(next), owners)).json.status, "rejected");
  const last = (await call("author", path, await proposal(15))).json;
  const approve = path + "/" + last.id + "/approve";
  assert.equal((await call("admin-other", approve, versions(last))).status, 200);
  assert.equal((await call("admin-other", approve, versions(last), owners)).status, 403);
});

test("only authors can withdraw, with governance and no sync effect or duplicate decision", async ctx => {
  const { t, path, call, proposal, server, actions, sync, base } = await setup(ctx);
  const policy = { ...t.deps, retlDraftReviewers: "owners" as const };
  const owners = server(false, policy);
  const input = await proposal(60);
  const before = await sync();
  const draft = (await call("admin-author", path, input, owners)).json;
  const detail = path + "/" + draft.id;
  const withdraw = detail + "/withdraw";
  const decision = versions(draft);
  assert.equal((await t.call("POST", base + withdraw, { admin: true, body: decision })).status, 403);
  assert.equal((await call("viewer-operator", withdraw, decision, owners)).status, 403);
  const demoted = (await call("viewer-author", detail, undefined, owners)).json;
  assert.equal(demoted.is_author, true);
  assert.equal(demoted.can_withdraw, undefined);
  assert.equal((await call("viewer-author", withdraw, decision, owners)).status, 403);
  assert.equal((await call("admin-author", withdraw, { ...decision, extra: true }, owners)).status, 400);
  assert.equal((await call("admin-author", withdraw, { ...decision, draft_version: "0".repeat(64) }, owners)).status, 409);
  const governed = server(true, policy);
  assert.equal((await call("admin-author", withdraw, decision, governed)).status, 428);
  assert.equal(actions[0]!.impactPreview.operation, "withdraw");
  assert.equal(actions[0]!.impactPreview.draft_id, draft.id);
  assert.equal((await call("admin-author", detail, undefined, owners)).json.status, "pending");
  const [first, second] = await Promise.all([
    call("admin-author", withdraw, decision, owners),
    call("admin-author", withdraw, decision, server(false, policy)),
  ]);
  assert.equal(first.status, 200);
  assert.deepEqual(first, second);
  const receipt = first.json;
  assert.ok(receipt.decided_at && receipt.is_author && !receipt.stale && !receipt.can_approve && !receipt.can_reject);
  assert.equal(receipt.status, "withdrawn");
  assert.equal(receipt.can_withdraw, undefined);
  assert.equal(receipt.review_policy, "owners");
  assert.equal((await call("reviewer", detail + "/approve", decision, owners)).status, 409);
  assert.equal((await call("reviewer", detail + "/reject", decision, owners)).status, 409);
  assert.equal((await call("admin-author", withdraw, { ...decision, resource_version: "0".repeat(64) }, owners)).status, 409);
  assert.equal((await call("admin-author", detail + "/export", undefined, owners)).status, 409);
  assert.deepEqual((await call("admin-author", path + "?status=withdrawn", undefined, owners)).json.drafts, [receipt]);
  assert.deepEqual((await call("admin-author", "/drafts?status=pending", undefined, owners)).json.drafts, []);
  assert.deepEqual(await sync(), before);
  assert.equal(t.vendor.requests.length, 0);
  const row = (await t.pool.query("SELECT reviewer_hash, reviewed_version FROM retl_sync_drafts WHERE id=$1", [draft.id])).rows[0];
  assert.deepEqual(row, { reviewer_hash: null, reviewed_version: decision.resource_version });
  await assert.rejects(t.pool.query("UPDATE retl_sync_drafts SET reviewer_hash='other' WHERE id=$1", [draft.id]), { code: "23514" });
  await assert.rejects(t.pool.query("UPDATE retl_sync_drafts SET status='rejected' WHERE id=$1", [draft.id]), { code: "23514" });
  const fresh = (await call("admin-author", path, input, owners)).json;
  assert.notEqual(fresh.id, draft.id);
  assert.deepEqual(await call("admin-author", withdraw, decision, governed), first);
  assert.equal(actions.length, 1);
  assert.equal((await call("admin-author", path + "/" + fresh.id, undefined, owners)).json.status, "pending");
});

test("a stale mapping needs fresh versions and the exact field echo to withdraw", async ctx => {
  const { t, id, path, call, sync } = await setup(ctx);
  const original = await sync();
  await t.db.update(retlSyncs).set({ columnMapping: { ...original.column_mapping, city: "town" } }).where(eq(retlSyncs.id, id));
  const revision = (await sync()).klaviyo_test_revision;
  const mapping_change = { field: "city", column: null };
  const draft = (await call("author", path, { revision, mapping_change })).json;
  const detail = path + "/" + draft.id;
  assert.equal((await call("author", "/klaviyo", { action: "pause", id, revision })).status, 200);
  const stale = (await call("author", detail)).json;
  assert.ok(stale.stale && stale.can_withdraw);
  const withdraw = (input: object) => call("author", detail + "/withdraw", input);
  assert.equal((await withdraw({ ...versions(draft), mapping_change })).status, 409);
  assert.equal((await withdraw(versions(stale))).status, 409);
  assert.equal((await withdraw({ ...versions(stale), mapping_change: { field: "region", column: null } })).status, 409);
  const receipt = await withdraw({ ...versions(stale), mapping_change });
  assert.equal(receipt.json.status, "withdrawn");
  assert.equal(receipt.json.stale, false);
  assert.equal((await sync()).column_mapping.city, "town");
  assert.equal((await call("author", "/syncs/" + id + "/retirement")).json.can_delete, true);
});

test("concurrent approval and withdrawal at separate servers leave exactly one decision", async ctx => {
  const { path, call, sync, server, proposal } = await setup(ctx);
  const draft = (await call("author", path, await proposal(30))).json;
  const detail = path + "/" + draft.id;
  const decision = versions(draft);
  const [approval, withdrawal] = await Promise.all([
    call("reviewer", detail + "/approve", decision),
    call("author", detail + "/withdraw", decision, server()),
  ]);
  assert.deepEqual([approval.status, withdrawal.status].sort(), [200, 409]);
  const won = approval.status === 200;
  assert.equal((await call("viewer", detail)).json.status, won ? "approved" : "withdrawn");
  assert.equal((await sync()).schedule_minutes, won ? 30 : 15);
});
