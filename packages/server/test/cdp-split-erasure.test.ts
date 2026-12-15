import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { erasePerson, isProfileTombstoned, pruneOnce } from "../src/lifecycle.ts";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";

it("erases a split device's event projections on the former owner while preserving unrelated events and tenants", async ctx => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing" });
  const other = await seedWorkspace(t, { slug: "other", scope: "marketing" });
  const source = randomUUID();
  const device = { instance_id: "shared_tablet" };
  const linked = evt({ identity: { user_id: source, ...device } });
  const retained = evt({ identity: { user_id: source } });
  const send = async (key: string, events: unknown[]) => {
    const result = await t.call("POST", "/v1/batch", { key, body: { events } });
    assert.equal(result.status, 202, result.text);
    assert.equal(result.json.accepted, events.length);
  };
  await send(w.writeKey, [linked, retained]);
  await send(other.writeKey, [linked]);

  const profile = `/admin/v1/workspaces/${w.slug}/cdp/profiles/${source}`;
  const split = await t.call("POST", profile + "/split", {
    admin: true, body: { id_type: "instance_id", id_value_norm: device.instance_id, reason: "shared device" },
  });
  assert.equal(split.status, 200, split.text);
  // Once the original owner has been independently cleared, device erasure must leave that state intact.
  assert.equal((await t.call("PATCH", profile, { admin: true, body: { suppressed: false } })).status, 200);
  const pool = t.db.$client;
  const projections = async (workspaceId: string) => (await pool.query(
    "SELECT event_id FROM cdp_events WHERE workspace_id=$1 AND profile_id=$2 ORDER BY event_id", [workspaceId, source],
  )).rows.map(row => row.event_id);
  assert.deepEqual(await projections(w.workspaceId), [linked.event_id, retained.event_id].sort());

  await erasePerson(t.deps, w.workspaceId, device);
  assert.deepEqual((await pool.query("SELECT event_id FROM events WHERE workspace_id=$1", [w.workspaceId])).rows, [{ event_id: retained.event_id }]);
  assert.deepEqual(await projections(w.workspaceId), [retained.event_id]);
  assert.deepEqual(await projections(other.workspaceId), [linked.event_id]);
  assert.deepEqual((await pool.query("SELECT profile_id, suppressed_at FROM cdp_profiles WHERE workspace_id=$1", [w.workspaceId])).rows,
    [{ profile_id: source, suppressed_at: null }]);
  assert.equal(await isProfileTombstoned(t.db, w.workspaceId, source), false);
  assert.equal(await isProfileTombstoned(t.db, w.workspaceId, split.json.split_profile_id), true);
});

it("preserves an unrelated projection when a second source reuses its event ID", async ctx => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing" });
  const second = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, {
    admin: true, body: { kind: "http", name: "other", default_consent_scope: "marketing" },
  });
  assert.equal(second.status, 201, second.text);
  const first = evt({ identity: { instance_id: "retained" } });
  const unrelated = evt({ identity: { instance_id: "retained" } });
  const send = async (key: string, events: unknown[]) => {
    const r = await t.call("POST", "/v1/batch", { key, body: { events } });
    assert.equal(r.json.accepted, events.length, r.text);
  };
  // The first source takes the batched instance-only path. Only its projection wins.
  await send(w.writeKey, [first, unrelated]);
  await send(second.json.write_key, [{ ...first, identity: { instance_id: "erased" } }]);
  await erasePerson(t.deps, w.workspaceId, { instance_id: "erased" });
  const projections = await t.db.$client.query("SELECT event_id FROM cdp_events ORDER BY event_id");
  assert.deepEqual(projections.rows.map(row => row.event_id), [first.event_id, unrelated.event_id].sort());
});

it("erases a split device's earlier projection even after raw event retention expires", async ctx => {
  let now = new Date("2026-01-01T00:00:00Z");
  const t = await createTestApp({ cdpEnabled: true, now: () => now });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing" });
  const source = randomUUID();
  const device = { instance_id: "old_device" };
  const linked = evt({ occurred_at: now.toISOString(), identity: { user_id: source, ...device } });
  const r = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [linked] } });
  assert.equal(r.json.accepted, 1, r.text);
  now = new Date("2026-05-01T00:00:00Z");
  assert.equal((await pruneOnce(t.deps)).events, 1);
  const split = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${source}/split`, {
    admin: true, body: { id_type: "instance_id", id_value_norm: device.instance_id, reason: "shared device" },
  });
  assert.equal(split.status, 200, split.text);
  assert.equal((await t.db.$client.query("SELECT * FROM cdp_events")).rowCount, 1);
  await erasePerson(t.deps, w.workspaceId, device);
  assert.equal((await t.db.$client.query("SELECT * FROM cdp_events")).rowCount, 0);
});
