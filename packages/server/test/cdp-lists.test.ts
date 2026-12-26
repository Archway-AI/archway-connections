import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { runCdpMigrations } from "../src/db/client.ts";
import { erasureHashOf, profileLockKey } from "../src/lifecycle.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

it("gates Lists with CDP and upgrades a workspace already at migration 0013", async ctx => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const pool = t.db.$client;
  assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/lists`, { admin: true })).status, 404);
  assert.equal((await pool.query("SELECT to_regclass('cdp_lists') AS table_name")).rows[0].table_name, null);
  await runCdpMigrations(t.db);
  await pool.query("DROP TABLE cdp_list_memberships, cdp_lists");
  await pool.query("DELETE FROM cdp_schema_migrations WHERE name LIKE '0014_%'");
  await Promise.all([runCdpMigrations(t.db), runCdpMigrations(t.db)]);
  assert.equal((await pool.query("SELECT * FROM cdp_schema_migrations WHERE name LIKE '0014_%'")).rowCount, 1);
  assert.equal((await pool.query("SELECT * FROM cdp_lists JOIN cdp_list_memberships USING(workspace_id,list_id)")).rowCount, 0);
});

describe("Static CDP lists", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let other: typeof w;
  const api = (method: string, path: string, body?: unknown, slug = w.slug) =>
    t.call(method, `/admin/v1/workspaces/${slug}/cdp${path}`, { admin: true, body });
  async function createList(name: string, slug = w.slug): Promise<string> {
    const r = await api("POST", "/lists", { name }, slug);
    assert.equal(r.status, 201, r.text);
    return r.json.list_id;
  }
  async function profile(slug = w.slug, fields = {}): Promise<string> {
    const r = await api("POST", "/profiles", { attributes: {}, ...fields }, slug);
    assert.equal(r.status, 201, r.text);
    return r.json.profile_id;
  }
  const change = (id: string, op: "add" | "remove", ...ids: string[]) =>
    api("POST", `/lists/${id}/members/${op}`, { profile_ids: ids });
  const resolve = (body: unknown) => api("POST", "/audiences/resolve", body);

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    w = await seedWorkspace(t);
    other = await seedWorkspace(t, { slug: "second" });
  });
  after(() => t.drop());

  it("continues beyond 200 list definitions at a tied timestamp and rejects a cursor from another catalog", async () => {
    const page = await seedWorkspace(t, { slug: "list-catalog" });
    await t.db.$client.query(`INSERT INTO cdp_lists (workspace_id, list_id, name, created_at, updated_at)
      SELECT $1, gen_random_uuid(), 'List ' || i, now(), '2026-12-21T00:00:00.123456Z'::timestamptz
      FROM generate_series(1,201) i`, [page.workspaceId]);
    const read = (name: string) => t.call("GET", `/admin/v1/workspaces/${page.slug}/cdp/${name}`, { admin: true });
    const first = (await read("lists")).json;
    assert.equal(first.lists.length, 200);
    const query = "?cursor=" + first.next_cursor;
    const second = (await read("lists" + query)).json;
    assert.equal(second.lists.length, 1);
    assert.equal(second.next_cursor, undefined);
    assert.equal(new Set([...first.lists, ...second.lists].map(row => row.list_id)).size, 201);
    assert.equal((await read("audiences" + query)).status, 400);
    assert.equal((await api("GET", "/lists" + query)).status, 400);
  });

  it("validates list metadata and scopes create, read, rename and delete to the workspace", async () => {
    assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/lists`)).status, 401);
    for (const body of [{ name: " " }, { name: "a".repeat(201) }, { name: "bad", profile_ids: [] }]) {
      assert.equal((await api("POST", "/lists", body)).status, 400);
    }
    const id = await createList("  Weekly  ");
    const path = "/lists/" + id;
    const otherId = await createList("Weekly", other.slug);
    assert.notEqual(otherId, id);
    const got = await api("GET", path);
    assert.equal(got.json.name, "Weekly");
    assert.equal(got.json.description, null);
    assert.deepEqual((await api("GET", "/lists")).json, { workspace_id: w.workspaceId, lists: [got.json] });
    assert.equal((await api("POST", "/lists", { name: "Weekly" })).status, 409);
    assert.equal((await api("PATCH", path, {})).status, 400);
    assert.equal((await api("PATCH", path, { name: "   " })).status, 400);
    const renamed = await api("PATCH", path, { name: " Monthly ", description: " Selected profiles " });
    assert.equal(renamed.json.name, "Monthly");
    assert.equal(renamed.json.description, "Selected profiles");
    assert.equal((await api("PATCH", path, { name: "Daily" })).json.description, "Selected profiles");
    assert.equal((await api("PATCH", path, { description: null })).json.description, null);
    const secondId = await createList("Weekly");
    assert.equal((await api("PATCH", path, { name: "Weekly" })).status, 409);
    for (const method of ["GET", "PATCH", "DELETE"]) {
      assert.equal((await api(method, path, method === "PATCH" ? { name: "Hidden" } : undefined, other.slug)).status, 404);
    }
    assert.equal((await api("GET", "/lists/not-an-id")).status, 404);
    assert.equal((await api("DELETE", path)).json.deleted, true);
    assert.equal((await api("GET", path)).status, 404);
    assert.equal((await api("GET", "/lists/" + secondId)).status, 200);
  });

  it("rejects credential-like list fields without echoing them on create or update", async () => {
    const id = await createList("No credentials");
    const description = "https://example.invalid/?token=sensitive";
    for (const [method, path] of [["POST", "/lists"], ["PATCH", "/lists/" + id]] as const) {
      const attempted = await api(method, path, { name: "Invalid", description });
      assert.equal(attempted.status, 400);
      assert.ok(!attempted.text.includes("sensitive"));
    }
    assert.equal((await api("GET", "/lists/" + id)).json.description, null);
  });

  it("changes member sets atomically, rejects foreign subjects and deduplicates concurrent retries", async () => {
    const id = await createList("Beta testers");
    const [a, b, foreign] = await Promise.all([profile(), profile(), profile(other.slug)]);
    const path = `/lists/${id}/members`;
    assert.equal((await change(id, "add")).status, 400);
    assert.equal((await change(id, "add", "invalid")).status, 400);
    assert.equal((await change(id, "add", ...Array<string>(1001).fill(a))).status, 400);
    assert.equal((await change(id, "add", a, foreign)).status, 404);
    assert.equal((await api("POST", path + "/add", { profile_ids: [foreign] }, other.slug)).status, 404);
    assert.equal((await api("GET", path, undefined, other.slug)).status, 404);
    assert.deepEqual((await api("GET", path)).json.profile_ids, []);
    const retries = await Promise.all([change(id, "add", a, b, a.toUpperCase()), change(id, "add", b, a)]);
    assert.deepEqual(retries.map(r => r.json.added).sort(), [0, 2]);
    assert.deepEqual((await api("GET", path)).json.profile_ids, [a, b].sort());
    assert.equal((await change(id, "remove", b, b)).json.removed, 1);
    assert.equal((await change(id, "remove", b)).json.removed, 0);
    assert.deepEqual((await api("POST", `/lists/${id}/resolve`)).json.profile_ids, [a]);
    await assert.rejects(t.db.$client.query(
      "INSERT INTO cdp_list_memberships(workspace_id,list_id,profile_id) VALUES ($1,$2,$3)", [w.workspaceId, id, foreign],
    ), { code: "23503" });
    assert.equal((await api("DELETE", "/lists/" + id)).status, 200);
    assert.equal((await t.db.$client.query("SELECT * FROM cdp_list_memberships WHERE list_id=$1", [id])).rowCount, 0);
    assert.equal((await api("GET", "/profiles/" + a)).status, 200);
  });

  it("unions saved segments, inline IR and lists before applying every exclusion in the same snapshot", async () => {
    const included = await createList("Invited");
    const excluded = await createList("Blocked");
    const foreign = await createList("Other workspace", other.slug);
    const [a, b, c] = await Promise.all([profile(), profile(), profile()]);
    const ir = (pid: string) => ({
      version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
      root: { kind: "property", property: "profile_id", op: "eq", value: pid },
    });
    const segment = await api("POST", "/audiences", { name: "Dynamic", ir: ir(a) });
    assert.equal(segment.status, 201, segment.text);
    const segmentId = segment.json.audience_id;
    assert.equal((await change(included, "add", b, c)).json.added, 2);
    assert.equal((await change(excluded, "add", a, b)).json.added, 2);
    const query = {
      include_list_ids: [included, included.toUpperCase()], include_audience_ids: [segmentId], ir: ir(b),
    };
    assert.deepEqual((await resolve(query)).json.profile_ids, [a, b, c].sort());
    assert.deepEqual((await resolve({ ...query, exclude_list_ids: [excluded] })).json.profile_ids, [c]);
    assert.deepEqual((await resolve({ ...query, exclude_list_ids: [included] })).json.profile_ids, [a]);
    await change(included, "add", a);
    assert.deepEqual((await resolve({ ...query, exclude_audience_ids: [segmentId] })).json.profile_ids, [b, c].sort());
    assert.deepEqual((await resolve({ ir: ir(a), exclude_audience_ids: [segmentId] })).json.profile_ids, []);
    assert.equal((await resolve({ ...query, exclude_list_ids: [foreign] })).status, 404);
    assert.equal((await resolve({ include_list_ids: [foreign] })).status, 404);
    assert.equal((await resolve({ ...query, exclude_list_ids: ["invalid"] })).status, 400);
    assert.equal((await resolve({ ...query, exclude_list_ids: Array(51).fill(excluded) })).status, 400);
  });

  it("filters suppressed and tombstoned profiles, cascades erasure and refuses resurrection", async () => {
    const id = await createList("Restricted");
    const [a, b, c, d] = await Promise.all([profile(), profile(), profile(), profile()]);
    assert.equal((await change(id, "add", a, b, c, d)).json.added, 4);
    const erase = await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, {
      admin: true, body: { user_id: a.toUpperCase() },
    });
    assert.equal(erase.status, 200, erase.text);
    assert.equal((await t.db.$client.query("SELECT * FROM cdp_list_memberships WHERE profile_id=$1", [a])).rowCount, 0);
    assert.equal((await change(id, "add", a)).status, 409);
    await t.db.$client.query(`INSERT INTO privacy_erasure_tombstones(workspace_id,person_key_hash,request_id)
      VALUES ($1,$2,'by-profile'), ($1,$3,'by-user')`, [w.workspaceId, erasureHashOf("profile:" + b), erasureHashOf("uid:" + c)]);
    assert.equal((await change(id, "add", b)).status, 409);
    assert.equal((await change(id, "add", c)).status, 409);
    assert.deepEqual((await api("GET", "/lists/" + id + "/members")).json.profile_ids, [d]);
    assert.equal((await api("PATCH", "/profiles/" + d, { suppressed: true })).status, 200);
    assert.deepEqual((await api("POST", "/lists/" + id + "/resolve")).json.profile_ids, []);
    assert.deepEqual((await resolve({ include_list_ids: [id] })).json.profile_ids, []);
  });

  it("rejects a suppressed member and a stale batch without applying any of the reviewed changes", async () => {
    const id = await createList("Reviewed");
    const [a, b, c] = await Promise.all([profile(), profile(), profile()]);
    const add = (ids: string[]) => api("POST", "/lists/" + id + "/members/add", {
      profile_ids: ids, require_change: true,
    });
    assert.equal((await change(id, "add", b)).status, 200);
    assert.equal((await add([a, b])).status, 409);
    assert.equal((await api("PATCH", "/profiles/" + c, { suppressed: true })).status, 200);
    assert.equal((await change(id, "add", a, c)).status, 409);
    const current = () => api("GET", "/lists/" + id + "/members");
    assert.deepEqual((await current()).json.profile_ids, [b]);
    const results = await Promise.all([add([a]), add([a])]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const remove = (ids: string[]) => api("POST", "/lists/" + id + "/members/remove", {
      profile_ids: ids, require_change: true,
    });
    assert.equal((await remove([a, c])).status, 409);
    assert.deepEqual((await current()).json.profile_ids.sort(), [a, b].sort());
    assert.equal((await api("PATCH", "/profiles/" + b, { suppressed: true })).status, 200);
    assert.equal((await remove([a, b])).status, 409);
    assert.deepEqual((await current()).json.profile_ids, [a]);
    assert.equal((await api("PATCH", "/profiles/" + b, { suppressed: false })).status, 200);
    assert.equal((await remove([a, b])).json.removed, 2);
    assert.deepEqual((await current()).json.profile_ids, []);
  });

  it("moves lists onto the surviving profile and collapses overlapping memberships on merge", async () => {
    const left = await createList("Left");
    const both = await createList("Both");
    const [a, b] = await Promise.all([profile(), profile()]);
    await change(left, "add", a);
    await change(both, "add", a, b);
    const merged = await api("POST", "/profiles/merge", { from_profile_id: a, to_profile_id: b });
    assert.equal(merged.status, 201, merged.text);
    for (const list of [left, both]) {
      assert.deepEqual((await resolve({ include_list_ids: [list] })).json.profile_ids, [b]);
    }
  });

  it("rechecks erasure after a blocked batch acquires the profile lock", async () => {
    const id = await createList("Pending");
    const [a, b] = await Promise.all([profile(), profile()]);
    const gate = await t.db.$client.connect();
    try {
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [profileLockKey(w.workspaceId, b)]);
      const pending = change(id, "add", a, b);
      const deadline = Date.now() + 5000;
      let blocked = false;
      while (!blocked && Date.now() < deadline) {
        const waiters = await gate.query(`
          SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
        blocked = waiters.rowCount === 1;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      await gate.query(`INSERT INTO privacy_erasure_tombstones(workspace_id,person_key_hash,request_id)
        VALUES ($1,$2,'concurrent')`, [w.workspaceId, erasureHashOf("profile:" + b)]);
      await gate.query("COMMIT");
      assert.equal((await pending).status, 409);
      assert.ok(blocked);
      assert.deepEqual((await resolve({ include_list_ids: [id] })).json.profile_ids, []);
    } finally {
      await gate.query("ROLLBACK");
      gate.release();
    }
  });

  it("honors Data Graph segmentation and export restrictions across all list resolution paths", async () => {
    const id = await createList("Governed", other.slug);
    const pid = await profile(other.slug);
    const path = "/lists/" + id;
    const call = (method: string, suffix: string, body?: unknown) => api(method, suffix, body, other.slug);
    assert.equal((await call("POST", path + "/members/add", { profile_ids: [pid] })).status, 200);
    const setGraph = async (allowed_uses: string[]) => {
      const graph = { parentModel: "person", models: { person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: { profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "public", allowed_uses } },
      } } };
      const r = await call("PUT", "/data-graph", { graph });
      assert.equal(r.status, 200, r.text);
    };
    await setGraph(["segmentation"]);
    for (const context of ["analytics", "segmentation", "internal_personalization"]) {
      const result = await call("POST", path + "/resolve", { context });
      assert.deepEqual(result.json.profile_ids, [pid]);
    }
    for (const context of ["external_sync", "external_destination", "warehouse_export", "unknown"]) {
      assert.equal((await call("POST", path + "/resolve", { context })).status, 400);
      assert.equal((await call("GET", path + "/members?context=" + context)).status, 400);
      assert.equal((await call("POST", "/audiences/resolve", { context, include_list_ids: [id] })).status, 400);
    }
    assert.equal((await call("POST", path + "/resolve", { exclude_list_ids: [id] })).status, 400);
    assert.equal((await call("POST", path + "/resolve?context=external_sync", { context: "analytics" })).status, 400);
    await setGraph(["personalization"]);
    assert.equal((await call("GET", path + "/members")).status, 400);
    assert.equal((await call("POST", path + "/resolve")).status, 400);
  });

  it("applies saved exclusions before the mixed result limit and still bounds each audience", async () => {
    const list = await createList("Full list");
    const excluded = await profile();
    assert.equal((await change(list, "add", excluded)).json.added, 1);
    await t.db.$client.query(`
      WITH people AS (
        INSERT INTO cdp_profiles (workspace_id, profile_id)
        SELECT $1, gen_random_uuid() FROM generate_series(1, 50000)
        RETURNING workspace_id, profile_id
      )
      INSERT INTO cdp_list_memberships (workspace_id, list_id, profile_id)
      SELECT workspace_id, $2, profile_id FROM people`, [w.workspaceId, list]);
    const segment = async (name: string, filter: { op: "exists" } | { op: "eq"; value: string }) => {
      const result = await api("POST", "/audiences", {
        name,
        ir: {
          version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
          root: { kind: "property", property: "profile_id", ...filter },
        },
      });
      assert.equal(result.status, 201, result.text);
      return result.json.audience_id;
    };
    const all = await segment("All profiles", { op: "exists" });
    const one = await segment("Exclude one", { op: "eq", value: excluded });
    const query = { include_list_ids: [list] };
    for (const exclude_audience_ids of [[], [all]]) {
      const over = await resolve({ ...query, exclude_audience_ids });
      assert.equal(over.status, 400);
      assert.equal(over.json.error, "resolve_refused");
    }
    const result = await resolve({ ...query, exclude_audience_ids: [one] });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.profile_ids.length, 50_000);
    assert.ok(!result.json.profile_ids.includes(excluded));
  });
});
