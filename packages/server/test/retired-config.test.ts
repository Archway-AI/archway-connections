import assert from "node:assert/strict";
import { test } from "node:test";
import {
  diffWorkspaceConfigV1, exportWorkspaceConfig, exportWorkspaceConfigV1,
} from "../src/config-as-code.ts";
import { setup } from "./retl-studio-fixture.ts";

test("both configuration exports omit a retired route without losing its disabled binding or offering to prune it", async ctx => {
  const { base, call, id, server, sync, t, workspaceId, seed } = await setup(ctx);
  const revision = (await sync()).klaviyo_test_revision;
  assert.equal((await call("author", "/klaviyo", { action: "pause", id, revision })).status, 200);
  const path = "/syncs/" + id + "/retirement";
  const review = await call("author", path);
  assert.equal(review.status, 200);
  const deleted = await server().request(base + path, {
    method: "DELETE", headers: { authorization: "Bearer author", "content-type": "application/json" },
    body: JSON.stringify({ confirm: true, revision: review.json.revision }),
  });
  assert.equal(deleted.status, 200);
  const legacy = await exportWorkspaceConfig(t.deps, workspaceId);
  const { config } = await exportWorkspaceConfigV1(t.deps, workspaceId);
  for (const resources of [legacy.config, config.resources]) {
    assert.deepEqual(resources.retlSyncs, []);
    assert.deepEqual(resources.destinations, []);
    assert.ok(!JSON.stringify(resources).includes(id));
  }
  const result = await diffWorkspaceConfigV1(t.deps, workspaceId, config, { prune: true });
  assert.ok(result.ok);
  assert.ok(!result.plan.changes.some(change => change.action === "delete"));
  const retained = await t.pool.query("select enabled from destinations where workspace_id = $1", [workspaceId]);
  assert.deepEqual(retained.rows, [{ enabled: false }]);
  const original = await t.pool.query("select source_id from retl_sync_retirements where sync_id = $1", [id]);
  const event_filter = { source_ids: [original.rows[0].source_id.toUpperCase()] };
  const routes = "/admin/v1/workspaces/drafts/destinations";
  const body = { type: "klaviyo", name: "Secondary", test_mode: true, enabled: false };
  const attempt = await t.call("POST", routes, { admin: true, body: { ...body, event_filter } });
  assert.equal(attempt.status, 400);
  assert.equal(attempt.json.error, "invalid_source_ids");
  const created = await t.call("POST", routes, { admin: true, body });
  assert.equal(created.status, 201);
  const update = await t.call("PATCH", routes + "/" + created.json.id, { admin: true, body: { event_filter } });
  assert.equal(update.status, 400);
  assert.equal(update.json.error, "invalid_source_ids");
  assert.deepEqual((await exportWorkspaceConfig(t.deps, workspaceId)).config.destinations.map(d => d.name), ["Secondary"]);
  await seed("First");
  const next = await exportWorkspaceConfigV1(t.deps, workspaceId);
  assert.deepEqual(next.config.resources.destinations?.map(d => d.name).sort(), ["First", "Secondary"]);
  assert.deepEqual(next.config.resources.retlSyncs?.map(s => s.name), ["First"]);
});

test("a disabled warehouse route with a missing sync and no retirement receipt still fails export", async ctx => {
  const { t, id, workspaceId } = await setup(ctx);
  const name = "retl:deleted:" + id;
  await t.pool.query("update destinations set enabled = false, name = $1", [name]);
  await t.pool.query("update sources set disabled_at = now(), name = $1", [name]);
  await t.pool.query("delete from retl_syncs where id = $1", [id]);
  for (const read of [exportWorkspaceConfig, exportWorkspaceConfigV1]) {
    await assert.rejects(async () => read(t.deps, workspaceId), { status: 409 });
  }
});
