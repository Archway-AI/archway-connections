import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("Reviewed changes to saved audience definitions", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let other: typeof w;
  const api = (method: string, path: string, body?: unknown, slug = w.slug) =>
    t.call(method, `/admin/v1/workspaces/${slug}/cdp${path}`, { admin: true, body });
  const rules = (id: string) => ({
    version: "audience-ir/1", parentModel: "customers", workspaceId: "current",
    root: { kind: "group", op: "and", children: [{ kind: "property", property: "profile_id", op: "eq", value: id }] },
  });
  async function save(id: string, extra = {}) {
    const saved = await api("POST", "/audiences", { name: randomUUID(), ir: rules(id), ...extra });
    assert.equal(saved.status, 201, saved.text);
    const path = "/audiences/" + saved.json.audience_id;
    const row = await api("GET", path);
    assert.match(row.json.revision, /^[a-f0-9]{64}$/);
    return { path, id: saved.json.audience_id, revision: row.json.revision, name: row.json.name };
  }

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => new Date("2026-12-25T12:00:00Z") });
    w = await seedWorkspace(t);
    other = await seedWorkspace(t, { slug: "unrelated" });
  });
  after(() => t.drop());

  it("previews the actual membership delta and active triggers, then keeps the segment ID and previous runs intact", async () => {
    const a = (await api("POST", "/profiles", { attributes: {} })).json.profile_id;
    const b = (await api("POST", "/profiles", { attributes: {} })).json.profile_id;
    const row = await save(a);
    const catalog = await api("GET", "/audiences");
    assert.equal(catalog.json.audiences.find((r: { audience_id: string }) => r.audience_id === row.id).revision, row.revision);
    for (const triggerKind of ["audience_enter", "audience_exit"]) {
      const journeyId = randomUUID();
      const graph = { journeyId, versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [],
        nodes: [{ id: "entry", type: "entry", triggerKind, audienceId: row.id, next: null }] };
      const res = await api("POST", "/journeys", { journey_id: journeyId, name: triggerKind, status: "active", graph });
      assert.equal(res.status, 201, res.text);
    }
    const proposal = { action: "preview", expected_revision: row.revision, name: "Renewals", ir: rules(b) };
    const review = await api("PATCH", row.path, proposal);
    assert.equal(review.status, 200, review.text);
    const { before_count, after_count, added, removed, entry_journeys, exit_journeys } = review.json;
    assert.deepEqual([before_count, after_count, added, removed, entry_journeys, exit_journeys], [1, 1, 1, 1, 1, 1]);
    assert.ok(!review.text.includes(a) && !review.text.includes(b));
    assert.equal((await api("GET", row.path)).json.name, row.name);
    const apply = { ...proposal, action: "apply", preview_id: review.json.preview_id };
    assert.equal((await api("PATCH", row.path, { ...apply, name: "Not reviewed" })).status, 409);
    assert.equal((await api("PATCH", row.path, { ...apply, ir: rules(randomUUID()) })).status, 409);
    const applied = await api("PATCH", row.path, apply);
    assert.equal(applied.status, 200, applied.text);
    assert.equal(applied.json.audience_id, row.id);
    assert.notEqual(applied.json.revision, row.revision);
    const updated = await api("GET", row.path);
    assert.equal(updated.json.revision, applied.json.revision);
    assert.equal(updated.json.name, proposal.name);
    assert.deepEqual(updated.json.ir_json.root, proposal.ir.root);
    assert.equal((await api("PATCH", row.path, apply)).status, 409);
    const count = await t.db.$client.query("SELECT count(*)::int AS n FROM journey_runs WHERE workspace_id=$1", [w.workspaceId]);
    assert.equal(count.rows[0].n, 0);
  });

  it("rejects missing review, foreign workspaces, unsupported fields and holdouts", async () => {
    const row = await save(randomUUID());
    const proposal = { name: "Updated", ir: rules(randomUUID()), action: "preview", expected_revision: row.revision };
    assert.equal((await api("PATCH", row.path, { ...proposal, action: "apply" })).status, 400);
    assert.equal((await api("PATCH", row.path, proposal, other.slug)).status, 404);
    assert.equal((await api("PATCH", row.path, { ...proposal, ir: { ...proposal.ir, workspaceId: other.workspaceId } })).status, 400);
    assert.equal((await api("PATCH", row.path, { ...proposal, ir: { ...proposal.ir, root: { ...proposal.ir.root, unknown: true } } })).status, 400);
    const protectedRow = await save(randomUUID(), { holdout_pct: 10, holdout_salt: "test" });
    assert.equal((await api("PATCH", protectedRow.path, { ...proposal, expected_revision: protectedRow.revision })).status, 409);
  });

  it("refreshes the review when the matched people change without changing the counts", async (ctx) => {
    const row = await save(randomUUID());
    const ada = (await api("POST", "/profiles", { attributes: {} })).json.profile_id;
    const bea = (await api("POST", "/profiles", { attributes: {} })).json.profile_id;
    assert.notEqual(ada, bea);
    const listId = (await api("POST", "/lists", { name: "Participants" })).json.list_id;
    const members = `/lists/${listId}/members`;
    const ir = { ...rules(ada), root: { kind: "group", op: "and", children: [{ kind: "list_ref", listId, member: true }] } };
    const proposal = { action: "preview", expected_revision: row.revision, ir, name: "Participants" };

    assert.equal((await api("POST", members + "/add", { profile_ids: [ada] })).status, 200);
    assert.deepEqual((await api("GET", members)).json.profile_ids, [ada]);
    const review = await api("PATCH", row.path, proposal);
    assert.equal(review.status, 200);
    assert.equal(review.json.added, 1);
    assert.equal(review.json.after_count, 1);
    ctx.diagnostic("Demo: Preview matched one person. Ada is on the Participants list.");

    assert.equal((await api("POST", members + "/remove", { profile_ids: [ada] })).status, 200);
    assert.equal((await api("POST", members + "/add", { profile_ids: [bea] })).status, 200);
    assert.deepEqual((await api("GET", members)).json.profile_ids, [bea]);
    const stale = await api("PATCH", row.path, { ...proposal, action: "apply", preview_id: review.json.preview_id });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error, "review_changed");
    assert.equal((await api("GET", row.path)).json.revision, row.revision);
    ctx.diagnostic("Demo: Bea replaced Ada. The count stayed at one. HTTP 409 review_changed kept the saved audience unchanged.");

    const fresh = await api("PATCH", row.path, proposal);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.json.added, 1);
    assert.equal(fresh.json.after_count, 1);
    assert.notEqual(fresh.json.preview_id, review.json.preview_id);
    const apply = { ...proposal, action: "apply", preview_id: fresh.json.preview_id };
    const applied = await api("PATCH", row.path, apply);
    assert.equal(applied.status, 200);
    assert.notEqual(applied.json.revision, row.revision);
    const saved = await api("GET", row.path);
    assert.equal(saved.json.revision, applied.json.revision);
    assert.equal(saved.json.name, proposal.name);
    assert.deepEqual(saved.json.ir_json.root, proposal.ir.root);
    const resolved = await api("POST", "/audiences/resolve", { include_audience_ids: [row.id] });
    assert.equal(resolved.status, 200);
    assert.deepEqual(resolved.json.profile_ids, [bea]);
    ctx.diagnostic("Demo: Fresh review accepted. HTTP 200 saved a new revision that matches only Bea.");

    const replay = await api("PATCH", row.path, apply);
    assert.equal(replay.status, 409);
    assert.equal(replay.json.error, "revision_conflict");
    assert.deepEqual((await api("GET", row.path)).json, saved.json);
    ctx.diagnostic("Demo: Replay rejected. HTTP 409 revision_conflict prevented a second update.");
  });

  it("preserves an unknown stored policy even when the caller supplies its latest revision", async () => {
    const row = await save(randomUUID());
    await t.db.$client.query(
      `UPDATE cdp_audiences SET ir_json=ir_json || '{"futurePolicy":true}'::jsonb WHERE audience_id=$1 AND workspace_id=$2`,
      [row.id, w.workspaceId],
    );
    const latest = (await api("GET", row.path)).json;
    assert.notEqual(latest.revision, row.revision);
    const review = await api("PATCH", row.path, {
      action: "preview", expected_revision: latest.revision, ir: rules(randomUUID()), name: "Replace",
    });
    assert.equal(review.status, 409);
    assert.equal(review.json.error, "protected_audience");
    assert.equal((await api("GET", row.path)).json.ir_json.futurePolicy, true);
  });

  it("allows one of two concurrent reviewed updates at the same time and refuses the stale writer", async () => {
    const row = await save(randomUUID());
    const bodies = await Promise.all(["Left", "Right"].map(async name => {
      const proposal = { name, ir: rules(randomUUID()), action: "preview", expected_revision: row.revision };
      const review = await api("PATCH", row.path, proposal);
      assert.equal(review.status, 200, review.text);
      return { ...proposal, action: "apply", preview_id: review.json.preview_id };
    }));
    const results = await Promise.all(bodies.map(body => api("PATCH", row.path, body)));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal((await api("GET", row.path)).json.name, bodies[results.findIndex(r => r.status === 200)]!.name);
  });
});
