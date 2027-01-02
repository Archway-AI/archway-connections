import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { syncReviewLockKey } from "../src/cdp/cohort-sync.ts";
import { materializerLockKey } from "../src/cdp/data-graph.ts";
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
  const listRules = (listId: string) => ({
    ...rules(listId),
    root: { kind: "group", op: "and", children: [{ kind: "list_ref", listId, member: true }] },
  });
  async function createList(name: string, slug = w.slug) {
    const result = await api("POST", "/lists", { name }, slug);
    assert.equal(result.status, 201, result.text);
    return { list_id: result.json.list_id as string, name };
  }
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

  it("uses the workspace field type for text editor discovery, preview and apply", async () => {
    const { slug } = await seedWorkspace(t, { slug: "typed-editor" });
    const call = (method: string, path: string, body?: unknown) => api(method, path, body, slug);
    const property = (key: string, value: string) => ({
      ...rules(""), root: { kind: "group", op: "and", children: [{ kind: "property", property: key, op: "eq", value }] },
    });
    const saveProperty = async (key: string, value: string) => {
      const row = await call("POST", "/audiences", { name: key, ir: property(key, value) });
      assert.equal(row.status, 201, row.text);
      const path = "/audiences/" + row.json.audience_id;
      const saved = await call("GET", path);
      return { path, name: key, expected_revision: saved.json.revision };
    };
    const numeric = await saveProperty("orders_count", "1");
    const text = await saveProperty("country", "US");
    const catalog = (await call("GET", "/audiences?editor=single_rule")).json.audiences;
    const field = (key: string) => catalog.find((row: { name: string }) => row.name === key).text_equality_field;
    assert.equal(field("orders_count"), undefined);
    assert.equal(field("country"), "country");
    for (const [current, next] of [[numeric, "country"], [text, "orders_count"]] as const) {
      const { path, ...saved } = current;
      const request = { ...saved, action: "preview", ir: property(next, " ") };
      const apiReview = await call("PATCH", path, request);
      assert.equal(apiReview.status, 200, apiReview.text);
      for (const attempt of [request, { ...request, action: "apply", preview_id: apiReview.json.preview_id }]) {
        const blocked = await call("PATCH", path, { ...attempt, editor: "single_rule" });
        assert.equal(blocked.status, 409, blocked.text);
        assert.equal(blocked.json.error, "protected_audience");
      }
      assert.equal((await call("GET", path)).json.revision, saved.expected_revision);
    }
    const { path, ...saved } = text;
    const request = { ...saved, action: "preview", ir: property("country", "001") };
    const preview = await call("PATCH", path, { ...request, editor: "single_rule" });
    assert.equal(preview.status, 200, preview.text);
    const apply = { ...request, action: "apply", preview_id: preview.json.preview_id };
    const unbound = await call("PATCH", path, apply);
    assert.equal(unbound.status, 409);
    assert.equal(unbound.json.error, "review_changed");
    const accepted = await call("PATCH", path, { ...apply, editor: "single_rule" });
    assert.equal(accepted.status, 200, accepted.text);
    assert.equal((await call("GET", path)).json.ir_json.root.children[0].value, "001");
  });

  it("uses the compiler's person model even when a related customers model has opposite column types", async () => {
    const { slug } = await seedWorkspace(t, { slug: "aliased-parent" });
    const call = (method: string, path: string, body?: unknown) => api(method, path, body, slug);
    const field = (name: string, valueType: string) => ({
      name, valueType, sensitivity: "public", allowed_uses: ["segmentation", "personalization"],
    });
    await t.pool.query(`CREATE SCHEMA IF NOT EXISTS cdp_related;
      CREATE TABLE cdp_related.customer_tiers (workspace_id uuid, profile_id uuid, tier text, region integer)`);
    const graph = await call("PUT", "/data-graph", { graph: { parentModel: "person", models: {
      person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: { profile_id: field("profile_id", "uuid"), tier: field("tier", "integer"), region: field("region", "string") },
        relations: [{ name: "tiers", targetModel: "customers", foreignKey: "profile_id", parentKey: "profile_id", cardinality: "1:N" }],
      },
      customers: {
        name: "customers", kind: "related", tableName: "customer_tiers", primaryKey: "profile_id",
        columns: { profile_id: field("profile_id", "uuid"), tier: field("tier", "string"), region: field("region", "integer") },
      },
    } } });
    assert.equal(graph.status, 200, graph.text);
    for (const key of ["tier", "region"]) {
      const ir = { ...rules(""), root: {
        kind: "group", op: "and", children: [{ kind: "property", property: key, op: "eq", value: "001" }],
      } };
      const created = await call("POST", "/audiences", { name: key, ir });
      assert.equal(created.status, 201, created.text);
      const catalog = await call("GET", "/audiences?editor=single_rule");
      const row = catalog.json.audiences.find((r: { name: string }) => r.name === key);
      assert.equal(row.text_equality_field, key === "region" ? key : undefined);
      const request = { name: key, action: "preview", expected_revision: row.revision, editor: "single_rule", ir };
      const result = await call("PATCH", "/audiences/" + row.audience_id, request);
      assert.equal(result.status, key === "region" ? 200 : 409, result.text);
      if (key === "tier") assert.equal(result.json.error, "protected_audience");
    }
  });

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

  it("refuses a different rule with the same membership and a previous preview ID", async () => {
    const row = await save(randomUUID());
    const preview = { action: "preview", name: row.name, ir: rules(randomUUID()), expected_revision: row.revision };
    const changed = { ...preview, ir: rules(randomUUID()) };
    const first = await api("PATCH", row.path, preview);
    const second = await api("PATCH", row.path, changed);
    assert.equal(first.status, 200, first.text);
    assert.equal(second.status, 200, second.text);
    assert.equal(first.json.after_count, 0);
    assert.equal(second.json.after_count, 0);
    assert.notEqual(first.json.preview_id, second.json.preview_id);
    const applied = await api("PATCH", row.path, { ...changed, action: "apply", preview_id: first.json.preview_id });
    assert.equal(applied.status, 409);
    assert.equal(applied.json.error, "review_changed");
    assert.equal((await api("GET", row.path)).json.revision, row.revision);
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
    assert.ok(review.json.preview_id);

    const replaceAda = async (next: string) => {
      assert.equal((await api("POST", members + "/remove", { profile_ids: [ada] })).status, 200);
      assert.equal((await api("POST", members + "/add", { profile_ids: [next] })).status, 200);
      assert.deepEqual((await api("GET", members)).json.profile_ids, [next]);
    };
    const compare = (result: typeof review) =>
      `Matches ${review.json.after_count} → ${result.json.after_count}. Review ID ${result.json.preview_id === review.json.preview_id ? "unchanged" : "changed"}.`;

    await replaceAda(ada);
    const control = await api("PATCH", row.path, proposal);
    assert.equal(control.status, 200);
    assert.equal(control.json.after_count, review.json.after_count);
    assert.equal(control.json.preview_id, review.json.preview_id);
    ctx.diagnostic(`Demo: Ada out, Ada back. ${compare(control)}`);

    await replaceAda(bea);
    const stale = await api("PATCH", row.path, { ...proposal, action: "apply", preview_id: review.json.preview_id });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error, "review_changed");
    assert.equal((await api("GET", row.path)).json.revision, row.revision);

    const fresh = await api("PATCH", row.path, proposal);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.json.added, 1);
    assert.equal(fresh.json.after_count, 1);
    assert.ok(fresh.json.preview_id);
    assert.notEqual(fresh.json.preview_id, review.json.preview_id);
    ctx.diagnostic(`Demo: Ada out, Bea in. ${compare(fresh)} Old review returned HTTP ${stale.status} ${stale.json.error}.`);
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
    ctx.diagnostic(`Demo: Fresh review returned HTTP ${applied.status}. Only Bea matches the saved revision.`);

    const replay = await api("PATCH", row.path, apply);
    assert.equal(replay.status, 409);
    assert.equal(replay.json.error, "revision_conflict");
    assert.deepEqual((await api("GET", row.path)).json, saved.json);
    ctx.diagnostic(`Demo: Replay returned HTTP ${replay.status} ${replay.json.error}. The saved revision did not change.`);
  });

  it("requires a new review when a list is renamed and another list takes its name", async () => {
    const original = await createList("Spring buyers");
    const proposed = await createList("Summer buyers");
    const row = await save(randomUUID(), { ir: listRules(original.list_id) });
    const proposal = {
      action: "preview", expected_revision: row.revision, name: "Returning buyers",
      ir: listRules(proposed.list_id), expected_lists: [original, proposed],
    };
    const review = await api("PATCH", row.path, proposal);
    assert.equal(review.status, 200, review.text);
    const apply = { ...proposal, action: "apply", preview_id: review.json.preview_id };
    const stripped = await api("PATCH", row.path, { ...apply, expected_lists: undefined });
    assert.equal(stripped.status, 409);
    assert.equal(stripped.json.error, "review_changed");

    const renamed = await api("PATCH", "/lists/" + original.list_id, { name: "Winter buyers" });
    assert.equal(renamed.status, 200, renamed.text);
    const replacement = await createList(original.name);
    for (const request of [proposal, apply, { ...proposal, expected_lists: [replacement, proposed] }]) {
      const stale = await api("PATCH", row.path, request);
      assert.equal(stale.status, 409);
      assert.equal(stale.json.error, "list_changed");
    }
    const current = (await api("GET", "/lists/" + original.list_id)).json;
    const reloaded = { list_id: current.list_id, name: current.name };
    const oldReview = await api("PATCH", row.path, { ...apply, expected_lists: [reloaded, proposed] });
    assert.equal(oldReview.status, 409);
    assert.equal(oldReview.json.error, "review_changed");
    assert.equal((await api("GET", row.path)).json.revision, row.revision);

    const fresh = await api("PATCH", row.path, { ...proposal, expected_lists: [reloaded, proposed] });
    assert.equal(fresh.status, 200, fresh.text);
    assert.notEqual(fresh.json.preview_id, review.json.preview_id);
    const applied = await api("PATCH", row.path, {
      ...apply, expected_lists: [proposed, reloaded], preview_id: fresh.json.preview_id,
    });
    assert.equal(applied.status, 200, applied.text);
    assert.deepEqual((await api("GET", row.path)).json.ir_json.root, proposal.ir.root);
  });

  it("checks the exact set of referenced lists and resolves names only in this workspace", async () => {
    const list = await createList("Local buyers");
    const foreign = await createList(list.name, other.slug);
    const row = await save(randomUUID());
    const proposal = { action: "preview", expected_revision: row.revision, name: "Local", ir: listRules(list.list_id) };
    for (const expected_lists of [[list, list], [list, foreign, { ...list, list_id: randomUUID() }], [{ ...list, name: " " }]]) {
      const invalid = await api("PATCH", row.path, { ...proposal, expected_lists });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.json.error, "invalid_body");
    }
    for (const request of [
      { ...proposal, expected_lists: [] },
      { ...proposal, expected_lists: [list, foreign] },
      { ...proposal, expected_lists: [{ ...list, name: "Old name" }] },
      { ...proposal, ir: listRules(foreign.list_id), expected_lists: [foreign] },
    ]) {
      const stale = await api("PATCH", row.path, request);
      assert.equal(stale.status, 409);
      assert.equal(stale.json.error, "list_changed");
    }
    assert.equal((await api("GET", row.path)).json.revision, row.revision);
  });

  it("keeps a reviewed list unambiguous through commit without blocking unrelated names", async () => {
    const chosen = await createList("Summer orders");
    const otherList = await createList("Winter orders");
    const row = await save(randomUUID());
    const proposal = {
      action: "preview", expected_revision: row.revision, ir: listRules(chosen.list_id),
      name: row.name, expected_lists: [chosen],
    };
    const preview = await api("PATCH", row.path, proposal);
    assert.equal(preview.status, 200, preview.text);
    const apply = () => api("PATCH", row.path, { ...proposal, action: "apply", preview_id: preview.json.preview_id });
    const gate = await t.db.$client.connect();
    const waitForWriter = async () => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const blocked = await gate.query("SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))");
        if (blocked.rowCount) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail("the competing transaction never reached the list row");
    };
    const twin = "Summer\u00a0orders";
    const rename = () => api("PATCH", "/lists/" + otherList.list_id, { name: twin });
    try {
      // Hold the existing row so the apply has started validation but cannot yet commit.
      await gate.query("BEGIN");
      await gate.query("SELECT list_id FROM cdp_lists WHERE list_id=$1 FOR UPDATE", [chosen.list_id]);
      const saving = apply();
      await waitForWriter();
      const created = await api("POST", "/lists", { name: twin });
      const renamed = await rename();
      await createList("Spring orders");
      await createList(twin, other.slug);
      await gate.query("COMMIT");
      const result = await saving;
      assert.equal(created.status, 409, created.text);
      assert.equal(created.json.error, "audiences_busy");
      assert.equal(renamed.status, 409, renamed.text);
      assert.equal(renamed.json.error, "audiences_busy");
      assert.equal(result.status, 200, result.text);
      assert.equal((await api("GET", "/lists/" + otherList.list_id)).json.name, otherList.name);

      // In the opposite order the rename reserves the prospective name first.
      const next = { ...proposal, expected_revision: result.json.revision };
      const again = await api("PATCH", row.path, next);
      assert.equal(again.status, 200, again.text);
      const retry = () => api("PATCH", row.path, { ...next, action: "apply", preview_id: again.json.preview_id });
      await gate.query("BEGIN");
      await gate.query("SELECT list_id FROM cdp_lists WHERE list_id=$1 FOR UPDATE", [otherList.list_id]);
      const renaming = rename();
      await waitForWriter();
      const busy = await retry();
      await gate.query("COMMIT");
      assert.equal((await renaming).status, 200);
      assert.equal(busy.status, 409);
      assert.equal(busy.json.error, "list_changed");
      assert.equal((await retry()).json.error, "list_changed");
      assert.equal((await api("GET", row.path)).json.revision, result.json.revision);
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
    }
  });

  it("marks both pages of a split group name collision for the editor only", async () => {
    const { workspaceId, slug } = await seedWorkspace(t, { slug: "split-groups" });
    const catalog = async (query: string) => (await api("GET", "/audiences" + query, undefined, slug)).json;
    const group = rules(randomUUID());
    group.root.children[0]!.property = "country";
    group.root.children[0]!.value = "US";
    const created = await api("POST", "/audiences", { name: "Café", ir: group }, slug);
    assert.equal(created.status, 201, created.text);
    const id = created.json.audience_id;
    await t.db.$client.query(`INSERT INTO cdp_audiences
      (workspace_id, audience_id, name, portability_tier, ir_json, created_at, updated_at)
      SELECT workspace_id, gen_random_uuid(), CASE WHEN i=201 THEN $3 ELSE 'Filler ' || i END,
             portability_tier, jsonb_set(ir_json, '{root,children,0,value}', '"CA"'), now(), '2025-11-01' ::timestamptz - i * interval '1 second'
      FROM cdp_audiences CROSS JOIN generate_series(1,201) i WHERE workspace_id=$1 AND audience_id=$2`,
      [workspaceId, id, "Cafe\u0301"]);
    const first = await catalog("?editor=single_rule");
    assert.equal(first.audiences.length, 200);
    assert.equal(first.audiences[0].audience_id, id);
    assert.equal(first.audiences[0].name_conflict_off_page, true);
    assert.equal(first.audiences[0].ir_json.root.children[0].value, "US");
    assert.equal(first.audiences[1].name_conflict_off_page, undefined);
    const next = await catalog("?editor=single_rule&cursor=" + first.next_cursor);
    assert.equal(next.audiences.at(-1).name, "Cafe\u0301");
    assert.equal(next.audiences.at(-1).name_conflict_off_page, true);
    assert.equal(next.audiences.at(-1).ir_json.root.children[0].value, "CA");
    assert.equal((await catalog("")).audiences[0].name_conflict_off_page, undefined);
  });

  for (const [variant, label] of [["spacing", "Autumn  members"], ["soft hyphen", "Autu\u00admn members"], ["selector", "Autu\u{e0100}mn members"],
    ["tags", "Autu\u{e0067}mn members"], ["composed", "Cafe\u034f\u0301"]] as const) {
    it(`blocks a ${variant} collision beyond the first catalog page on preview and apply`, async () => {
      const { workspaceId, slug } = await seedWorkspace(t, { slug: "later-" + variant.replace(" ", "-") });
      const call = (method: string, path: string, body?: unknown) => api(method, path, body, slug);
      const twin = variant === "composed" ? "Café" : "Autumn members";
      const chosen = await createList(label, slug);
      const created = await call("POST", "/audiences", { name: "Autumn", ir: rules(randomUUID()) });
      assert.equal(created.status, 201, created.text);
      const path = "/audiences/" + created.json.audience_id;
      const row = { path, revision: (await call("GET", path)).json.revision };
      const proposal = {
        action: "preview", expected_revision: row.revision, name: "Autumn",
        ir: listRules(chosen.list_id), expected_lists: [chosen],
      };
      const foreign = await seedWorkspace(t, { slug: "foreign-" + variant.replace(" ", "-") });
      await createList(twin, foreign.slug);
      const review = await call("PATCH", row.path, proposal);
      assert.equal(review.status, 200);
      await t.db.$client.query(`INSERT INTO cdp_lists (workspace_id, list_id, name, created_at, updated_at)
        SELECT $1, gen_random_uuid(), CASE WHEN i=201 THEN $2 ELSE 'Filler ' || i END,
          now(), '2025-12-01'::timestamptz - i * interval '1 second'
        FROM generate_series(1,201) i`, [workspaceId, twin]);
      const first = (await call("GET", "/lists")).json;
      assert.equal(first.lists.length, 200);
      assert.ok(first.lists.some((item: { name: string }) => item.name === chosen.name));
      assert.ok(!first.lists.some((item: { name: string }) => item.name === twin));
      const second = (await call("GET", "/lists?cursor=" + first.next_cursor)).json;
      assert.ok(second.lists.some((item: { name: string }) => item.name === twin));
      for (const request of [proposal, { ...proposal, action: "apply", preview_id: review.json.preview_id }]) {
        const stale = await call("PATCH", row.path, request);
        assert.equal(stale.status, 409);
        assert.equal(stale.json.error, "list_changed");
      }
      assert.equal((await call("GET", row.path)).json.revision, row.revision);
    });
  }

  it("protects active and paused syncs when a governed list matches exactly the same people as an exportable rule", async () => {
    const { slug } = await seedWorkspace(t, { slug: "governed" });
    const call = (method: string, path: string, body?: unknown) => api(method, path, body, slug);
    const field = (name: string, valueType = "string") => ({
      name, valueType, sensitivity: "public", allowed_uses: ["segmentation", "personalization", "external_destination"],
    });
    const graph = await call("PUT", "/data-graph", { graph: {
      parentModel: "customers", models: { customers: {
        name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: { profile_id: field("profile_id", "uuid"), country: field("country"), email_hash: field("email_hash") },
      } },
    } });
    assert.equal(graph.status, 200, graph.text);
    const profile = await call("POST", "/profiles", {
      email: "buyer@example.test", attributes: { country: "US" },
      consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
    });
    assert.equal(profile.status, 201, profile.text);
    const list = await createList("US buyers", slug);
    const members = await call("POST", "/lists/" + list.list_id + "/members/add", { profile_ids: [profile.json.profile_id] });
    assert.equal(members.status, 200, members.text);
    const ir = { ...rules(profile.json.profile_id), root: {
      kind: "group", op: "and", children: [{ kind: "property", property: "country", op: "eq", value: "US" }],
    } };
    const saved = await call("POST", "/audiences", { name: "Domestic", ir });
    assert.equal(saved.status, 201, saved.text);
    const path = "/audiences/" + saved.json.audience_id;
    const original = (await call("GET", path)).json;
    const proposal = {
      action: "preview", expected_revision: original.revision, name: "Domestic",
      ir: listRules(list.list_id), expected_lists: [list],
    };
    const preview = await call("PATCH", path, proposal);
    assert.equal(preview.status, 200, preview.text);
    const { before_count, after_count, added, removed, active_syncs } = preview.json;
    assert.deepEqual([before_count, after_count, added, removed, active_syncs], [1, 1, 0, 0, 0]);

    const sync = await call("POST", "/audience-syncs", {
      audience_id: saved.json.audience_id, name: "Domestic sync", destination_type: "signed_webhook",
      config: { url: "https://sync.example.test/diff" }, credentials: { secret: randomUUID() },
    });
    assert.equal(sync.status, 201, sync.text);
    const materialized = await call("POST", "/materialize", { emit_cohort_events: true });
    assert.equal(materialized.status, 200, materialized.text);
    const outbox = (await call("GET", "/cohort-outbox")).json;
    assert.equal(outbox.counts.pending, 1);
    assert.equal(outbox.rows[0].action, "add");
    const compatible = await call("PATCH", path, { action: "preview", expected_revision: original.revision, name: "US", ir });
    assert.equal(compatible.status, 200, compatible.text);
    assert.equal(compatible.json.active_syncs, 1);
    for (const request of [proposal, { ...proposal, action: "apply", preview_id: preview.json.preview_id }]) {
      const blocked = await call("PATCH", path, request);
      assert.equal(blocked.status, 409, blocked.text);
      assert.equal(blocked.json.error, "sync_incompatible");
    }
    assert.deepEqual((await call("GET", path)).json, original);
    assert.deepEqual((await call("GET", "/cohort-outbox")).json, outbox);

    // An in-flight pause holds the workspace lock without changing the audience revision.
    const holder = await t.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [syncReviewLockKey(original.ir_json.workspaceId)]);
      const pending = await holder.query("UPDATE cdp_audience_syncs SET enabled=false WHERE id=$1", [sync.json.sync_id]);
      assert.equal(pending.rowCount, 1);
      const blocked = await call("PATCH", path, {
        action: "apply", name: "US", ir, expected_revision: original.revision, preview_id: compatible.json.preview_id,
      });
      assert.equal(blocked.status, 409, blocked.text);
      assert.equal(blocked.json.error, "revision_conflict");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    assert.deepEqual((await call("GET", path)).json, original);
    assert.deepEqual((await call("GET", "/cohort-outbox")).json, outbox);

    // A list-only editor could not restore the country rule after a reload.
    const syncPath = "/audience-syncs/" + sync.json.sync_id;
    const paused = await call("PATCH", syncPath, { enabled: false });
    assert.equal(paused.status, 200, paused.text);
    const pending = (await call("GET", "/cohort-outbox")).json;
    for (const request of [proposal, { ...proposal, action: "apply", preview_id: preview.json.preview_id }]) {
      const blocked = await call("PATCH", path, request);
      assert.equal(blocked.status, 409, blocked.text);
      assert.equal(blocked.json.error, "sync_incompatible");
    }
    assert.deepEqual((await call("GET", path)).json, original);
    assert.deepEqual((await call("GET", "/cohort-outbox")).json, pending);
    const resumed = await call("PATCH", syncPath, { enabled: true });
    assert.equal(resumed.status, 200, resumed.text);
    assert.equal(resumed.json.enabled, true);
  });

  it("protects a paused sync two references downstream and counts it only after activation", async () => {
    const { slug } = await seedWorkspace(t, { slug: "indirect" });
    const call = (method: string, path: string, body?: unknown) => api(method, path, body, slug);
    const profile = await call("POST", "/profiles", { attributes: { country: "US", first_name: "Ada" } });
    assert.equal(profile.status, 201, profile.text);
    const rule = (property: string, value: string) => ({
      ...rules(profile.json.profile_id), root: { kind: "property", property, op: "eq", value },
    });
    const ir = rule("country", "US");
    const saveRule = async (name: string, root: unknown) => {
      const saved = await call("POST", "/audiences", { name, ir: { ...ir, root } });
      assert.equal(saved.status, 201, saved.text);
      return saved.json.audience_id as string;
    };
    const createSync = async (audience_id: string, enabled: boolean) => {
      const sync = await call("POST", "/audience-syncs", {
        audience_id, name: audience_id, destination_type: "signed_webhook", enabled,
        config: { url: "https://sync.example.test/diff" }, credentials: { secret: randomUUID() },
      });
      assert.equal(sync.status, 201, sync.text);
      return sync.json.sync_id;
    };
    const base = await saveRule("Domestic", ir.root);
    const middle = await saveRule("Reference", { kind: "audience_ref", audienceId: base.toUpperCase(), member: true });
    const end = await saveRule("Downstream", { kind: "audience_ref", audienceId: middle, member: true });
    await createSync(await saveRule("Independent", ir.root), true);
    const path = "/audiences/" + base;
    const original = (await call("GET", path)).json;
    const safe = { action: "preview", name: "US", expected_revision: original.revision, ir };
    const proposal = { ...safe, ir: rule("first_name", "Ada") };
    const preview = await call("PATCH", path, proposal);
    assert.equal(preview.status, 200, preview.text);
    const { before_count, after_count, added, removed, active_syncs } = preview.json;
    assert.deepEqual([before_count, after_count, added, removed, active_syncs], [1, 1, 0, 0, 0]);
    const syncId = await createSync(end, false);
    for (const request of [proposal, { ...proposal, action: "apply", preview_id: preview.json.preview_id }]) {
      const blocked = await call("PATCH", path, request);
      assert.equal(blocked.status, 409, blocked.text);
      assert.equal(blocked.json.error, "sync_incompatible");
    }
    assert.deepEqual((await call("GET", path)).json, original);
    const earlier = await call("PATCH", path, safe);
    assert.equal(earlier.status, 200, earlier.text);
    assert.equal(earlier.json.active_syncs, 0);
    const enabled = await call("PATCH", "/audience-syncs/" + syncId, { enabled: true });
    assert.equal(enabled.status, 200, enabled.text);
    for (const request of [proposal, { ...proposal, action: "apply", preview_id: preview.json.preview_id }]) {
      const blocked = await call("PATCH", path, request);
      assert.equal(blocked.status, 409, blocked.text);
      assert.equal(blocked.json.error, "sync_incompatible");
    }
    const compatible = await call("PATCH", path, safe);
    assert.equal(compatible.status, 200, compatible.text);
    assert.equal(compatible.json.active_syncs, 1);
    const stale = await call("PATCH", path, { ...safe, action: "apply", preview_id: earlier.json.preview_id });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error, "review_changed");
    assert.deepEqual((await call("GET", path)).json, original);

    // The reverse change can resume a downstream sync that lost export permission.
    const suspended = await call("POST", "/audiences", { audience_id: base, name: "Domestic", ir: proposal.ir });
    assert.equal(suspended.status, 201, suspended.text);
    const latest = (await call("GET", path)).json;
    const resume = await call("PATCH", path, { ...safe, expected_revision: latest.revision });
    assert.equal(resume.status, 200, resume.text);
    assert.equal(resume.json.active_syncs, 1);
    assert.deepEqual((await call("GET", path)).json, latest);
  });

  it("reviews the syncs the next rebuild can restore, including a paused consumer", async () => {
    const { slug } = await seedWorkspace(t, { slug: "restored-parent" });
    const call = (method: string, path: string, body?: unknown) => api(method, path, body, slug);
    const base = randomUUID();
    const path = "/audiences/" + base;
    const property = (key: string, value: string) => ({
      ...rules(""), root: { kind: "group", op: "and", children: [{ kind: "property", property: key, op: "eq", value }] },
    });
    const restore = async () => {
      const r = await call("POST", "/audiences", { audience_id: base, name: "Domestic", ir: property("country", "US") });
      assert.equal(r.status, 201, r.text);
    };
    await restore();
    const derived = await call("POST", "/audiences", {
      name: "Derived", ir: { ...rules(""), root: { kind: "audience_ref", audienceId: base, member: true } },
    });
    assert.equal(derived.status, 201, derived.text);
    const consumer = derived.json.audience_id;
    const sync = await call("POST", "/audience-syncs", {
      name: "Derived sync", audience_id: consumer, destination_type: "signed_webhook",
      config: { url: "https://sync.example.test/diff" }, credentials: { secret: randomUUID() },
    });
    assert.equal(sync.status, 201, sync.text);
    assert.equal((await call("DELETE", path)).status, 200);
    assert.equal((await call("POST", "/materialize", { emit_cohort_events: true })).status, 200);
    await restore();
    assert.equal((await call("GET", "/audiences/" + consumer)).json.graph_usable, false);
    const original = (await call("GET", path)).json;
    const request = { action: "preview", name: "Domestic", expected_revision: original.revision, ir: property("country", "CA") };
    const preview = await call("PATCH", path, request);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.json.active_syncs, 1);
    const apply = { ...request, action: "apply", preview_id: preview.json.preview_id };
    const incompatible = { ...request, ir: property("first_name", "Ada") };
    assert.equal((await call("PATCH", path, incompatible)).json.error, "sync_incompatible");
    assert.equal((await call("PATCH", "/audience-syncs/" + sync.json.sync_id, { enabled: false })).status, 200);
    assert.equal((await call("PATCH", path, apply)).json.error, "review_changed");
    assert.equal((await call("PATCH", path, incompatible)).json.error, "sync_incompatible");
    assert.deepEqual((await call("GET", path)).json, original);
    const fresh = await call("PATCH", path, request);
    assert.equal(fresh.json.active_syncs, 0);
    assert.equal((await call("PATCH", path, { ...apply, preview_id: fresh.json.preview_id })).status, 200);
    assert.equal((await call("POST", "/materialize", { emit_cohort_events: true })).status, 200);
    assert.equal((await call("GET", "/audiences/" + consumer)).json.graph_usable, true);
    assert.equal((await call("PATCH", "/audience-syncs/" + sync.json.sync_id, { enabled: true })).status, 200);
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

  it("refuses apply without waiting on another workspace writer and accepts a fresh review after release", async () => {
    const row = await save(randomUUID());
    const proposal = { name: "After release", ir: rules(randomUUID()), action: "preview", expected_revision: row.revision };
    const preview = await api("PATCH", row.path, proposal);
    assert.equal(preview.status, 200, preview.text);
    const apply = (preview_id: string) => api("PATCH", row.path, { ...proposal, action: "apply", preview_id });
    const holder = await t.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [materializerLockKey(w.workspaceId)]);
      const started = performance.now();
      const blocked = await apply(preview.json.preview_id);
      const elapsed = performance.now() - started;
      assert.equal(blocked.status, 409, blocked.text);
      assert.equal(blocked.json.error, "revision_conflict");
      assert.ok(elapsed < 1_500, `Apply waited ${elapsed.toFixed()} ms for the workspace lock`);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    const unchanged = await api("GET", row.path);
    assert.equal(unchanged.json.revision, row.revision);
    assert.equal(unchanged.json.name, row.name);
    const fresh = await api("PATCH", row.path, proposal);
    assert.equal(fresh.status, 200, fresh.text);
    const applied = await apply(fresh.json.preview_id);
    assert.equal(applied.status, 200, applied.text);
    assert.equal((await api("GET", row.path)).json.name, proposal.name);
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
