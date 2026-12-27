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
  await seed("First");
  const next = await exportWorkspaceConfigV1(t.deps, workspaceId);
  assert.deepEqual(next.config.resources.destinations?.map(d => d.name), ["First"]);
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
