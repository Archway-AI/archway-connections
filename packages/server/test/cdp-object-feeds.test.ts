import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { runCdpMigrations } from "../src/db/client.ts";
import { createTestApp, seedWorkspace, type TestApp } from "./helpers.ts";

const now = new Date("2026-12-25T12:00:00Z");
const spec = {
  slug: "nearby", name: "Available appointments", object_type: "appointments", fields: ["title", "score"],
  filters: [{ field: "available", op: "eq", value: true }],
  sort: [{ field: "distance", direction: "asc" }, { field: "score", direction: "desc" }],
  limit: 3, exclude: { event_name: "booked", property: "appointment", days: 30 },
};
const definition = { slug: "appointments", name: "Appointments", fields: {
  title: { type: "string" }, available: { type: "boolean" }, distance: { type: "number" },
  score: { type: "integer" }, child_name: { type: "string" }, email: { type: "string" }, day: { type: "date" },
} };
const row = (id: string, distance: number, score: number, available = true) => ({
  record_id: id, attributes: { title: id, available, distance, score, email: "private@example.test" },
});

describe("ranked custom object feeds", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let other: typeof w;
  const call = (method: string, path: string, body?: unknown, workspace = w) =>
    t.call(method, "/admin/v1/workspaces/" + workspace.slug + "/cdp" + path, { admin: true, body });
  const preview = (body: unknown) => call("POST", "/objects/feeds/preview", body);
  const profile = async (workspace = w) => {
    const result = await call("POST", "/profiles", { attributes: {} }, workspace);
    assert.equal(result.status, 201);
    return result.json.profile_id as string;
  };
  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => now });
    w = await seedWorkspace(t);
    other = await seedWorkspace(t, { slug: "other" });
    assert.equal((await call("POST", "/objects/types", definition)).status, 201);
    const records = [row("hidden", 0, 1000, false), row("far", 10, 20), row("b", 2, 10), row("a", 2, 10), row("booked", 1, 0), row("low", 2, 9)];
    assert.equal((await call("POST", "/objects/appointments/records", { records })).status, 200);
  });
  after(() => t.drop());

  it("ranks numerically, breaks ties, and excludes only that profile's recent bookings before limiting", async () => {
    const person = await profile(), otherPerson = await profile();
    for (const [pid, id, ago] of [[person, "booked", 0], [person, "a", 30 * 86400000 + 1],
      [person, "b", -1], [otherPerson, "low", 2]] as const) {
      await t.db.$client.query(`INSERT INTO cdp_events(workspace_id,event_id,profile_id,event_name,effective_at,properties)
        VALUES ($1,$2,$3,'booked',$4,$5)`, [w.workspaceId, randomUUID(), pid, new Date(now.getTime() - ago), { appointment: id }]);
    }
    const draft = await preview({ spec, profile_id: person });
    assert.equal(draft.status, 200, draft.text);
    assert.deepEqual(draft.json, { workspace_id: w.workspaceId, slug: spec.slug, records: [
      { record_id: "a", attributes: { title: "a", score: 10 } },
      { record_id: "b", attributes: { title: "b", score: 10 } },
      { record_id: "low", attributes: { title: "low", score: 9 } },
    ] });
    const created = await call("POST", "/objects/feeds", spec);
    assert.equal(created.status, 201, created.text);
    assert.deepEqual(created.json, spec);
    assert.equal((await call("POST", "/objects/feeds", { ...spec, limit: 1 })).status, 409);
    assert.deepEqual((await call("GET", "/objects/feeds")).json, { feeds: [spec] });
    assert.deepEqual((await preview({ slug: spec.slug, profile_id: person })).json, draft.json);
    const otherRows = await preview({ slug: spec.slug, profile_id: otherPerson });
    assert.deepEqual(otherRows.json.records.map((r: {record_id: string}) => r.record_id), ["booked", "a", "b"]);
    assert.equal((await preview({ slug: spec.slug })).status, 400);
    assert.equal((await preview({ slug: spec.slug, profile_id: await profile(other) })).status, 404);
    assert.deepEqual((await call("GET", "/objects/feeds", undefined, other)).json, { feeds: [] });
    assert.equal((await call("POST", "/objects/feeds/preview", { slug: spec.slug, profile_id: person }, other)).status, 404);
    assert.equal((await call("PATCH", "/profiles/" + person, { suppressed: true })).status, 200);
    assert.equal((await preview({ spec, profile_id: person })).status, 404);
    assert.equal((await t.call("POST", "/admin/v1/workspaces/" + w.slug + "/erasures", {
      admin: true, body: { user_id: otherPerson },
    })).status, 200);
    assert.equal((await preview({ spec, profile_id: otherPerson })).status, 404);
  });

  it("checks field access for filters, sort keys, event properties and projected fields", async () => {
    const person = await profile();
    for (const change of [
      { fields: ["child_name"] }, { slug: "constructor" }, { slug: "prototype" },
      { fields: ["email"] }, { fields: ["unknown"] }, { fields: ["__proto__"] },
      { sort: [{ field: "email", direction: "asc" }] }, { sort: [] },
      { filters: [{ field: "email", op: "neq", value: "x" }] },
      { filters: [{ field: "available", op: "eq", value: "true" }] },
      { filters: [{ field: "day", op: "gt", value: "2026-02-31" }] },
      { exclude: { ...spec.exclude, property: "phone" } }, { limit: 51 }, { extra: true },
    ]) {
      const result = await preview({ spec: { ...spec, ...change }, profile_id: person });
      assert.equal(result.status, 400, JSON.stringify(change) + " " + result.text);
    }
    const empty = await preview({ spec: { ...spec, exclude: undefined, filters: [{ field: "score", op: "gte", value: 5000 }] } });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.records, []);
  });

  it("omits structured strings from projected scalar fields", async () => {
    const nested = { ...spec, object_type: "spots", exclude: undefined };
    assert.equal((await call("POST", "/objects/types", { ...definition, slug: "spots" })).status, 201);
    const records = [row("one", 1, 10), row("two", 2, 11)];
    records[0]!.attributes.title = JSON.stringify({ profile_id: "private" });
    records[1]!.attributes.title = JSON.stringify([{ child_name: "private" }]);
    assert.equal((await call("POST", "/objects/spots/records", { records })).status, 200);
    const result = await preview({ spec: nested });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.records.map((record: { attributes: unknown }) => record.attributes), [{ score: 10 }, { score: 11 }]);
  });

  it("refuses mixed types and invalidates saved definitions after relinking or removing a referenced field", async () => {
    const unlinked = { ...spec, slug: "open", object_type: "slots", exclude: undefined };
    assert.equal((await call("POST", "/objects/types", { ...definition, slug: "slots" })).status, 201);
    assert.equal((await call("POST", "/objects/feeds", unlinked)).status, 201);
    assert.equal((await call("POST", "/objects/slots/records", { records: [row("one", 1, 10), { ...row("two", 2, 9), profile_id: await profile() }] })).status, 200);
    assert.equal((await preview({ slug: "open" })).status, 409);
    assert.equal((await preview({ spec: unlinked })).status, 409);
    assert.equal((await call("POST", "/objects/feeds", { ...unlinked, slug: "other" })).status, 409);
    assert.equal((await call("DELETE", "/objects/slots/records/two")).status, 200);
    assert.equal((await preview({ slug: "open" })).status, 409);
    const second = { ...unlinked, slug: "empty", object_type: "availability" };
    assert.equal((await call("POST", "/objects/types", { ...definition, slug: "availability" })).status, 201);
    assert.equal((await call("POST", "/objects/feeds", second)).status, 201);
    assert.equal((await call("POST", "/objects/types", { ...definition, slug: "availability", fields: {} })).status, 200);
    assert.equal((await preview({ slug: "empty" })).status, 409);
  });

  it("ranks across import pages, rereads availability, and uses an inclusive rolling cutoff", async () => {
    const def = { ...definition, slug: "visits" };
    const feed = { ...spec, object_type: "visits", slug: "soon", limit: 1 };
    const person = await profile();
    assert.equal((await call("POST", "/objects/types", def)).status, 201);
    const records = Array.from({ length: 500 }, (_, i) => row("visit-" + i, i + 10, i));
    assert.equal((await call("POST", "/objects/visits/records", { records })).status, 200);
    assert.equal((await call("POST", "/objects/visits/records", row("best", 1, 0))).status, 200);
    assert.equal((await call("POST", "/objects/feeds", feed)).status, 201);
    async function first() {
      const result = await preview({ slug: feed.slug, profile_id: person });
      assert.equal(result.status, 200, result.text);
      assert.equal(result.json.records.length, 1);
      return result.json.records[0].record_id;
    }
    assert.equal(await first(), "best");
    assert.equal((await call("POST", "/objects/visits/records", row("best", 1, 0, false))).status, 200);
    assert.equal(await first(), "visit-0");
    await t.db.$client.query(`INSERT INTO cdp_events(workspace_id,event_id,profile_id,event_name,effective_at,properties)
      VALUES ($1,$2,$3,'booked',$4,$5)`, [w.workspaceId, randomUUID(), person,
      new Date(now.getTime() - 30 * 86400000), { appointment: "visit-0" }]);
    assert.equal(await first(), "visit-1");
  });

  it("serializes colliding slugs and rechecks a saved feed after a workspace policy change", async () => {
    const def = { ...definition, slug: "rooms" };
    assert.equal((await call("POST", "/objects/types", def, other)).status, 201);
    assert.equal((await call("POST", "/objects/rooms/records", row("room", 1, 12), other)).status, 200);
    const saved = { ...spec, object_type: def.slug, exclude: undefined };
    const save = () => call("POST", "/objects/feeds", saved, other);
    const results = await Promise.all([save(), save()]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    const check = () => call("POST", "/objects/feeds/preview", { slug: saved.slug }, other);
    assert.equal((await check()).json.records[0].record_id, "room");
    const graph = {
      parentModel: "person", models: { person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: {
          profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "public", allowed_uses: ["segmentation", "personalization"] },
          score: { name: "score", valueType: "integer", sensitivity: "secret", allowed_uses: ["personalization"] },
        },
      } },
    };
    const policy = await call("PUT", "/data-graph", { graph }, other);
    assert.equal(policy.status, 200, policy.text);
    assert.equal((await check()).status, 409);
    assert.deepEqual((await call("GET", "/objects/feeds", undefined, other)).json.feeds, []);
  });
});

it("leaves feeds optional and upgrades both linked and unlinked existing object types once", async ctx => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const db = t.db.$client;
  const path = "/admin/v1/workspaces/" + w.slug + "/cdp/objects/feeds";
  assert.equal((await t.call("GET", path, { admin: true })).status, 404);
  await runCdpMigrations(t.db);
  await db.query("ALTER TABLE cdp_custom_object_types DROP COLUMN has_profile_link, DROP COLUMN feed_definitions");
  await db.query("DELETE FROM cdp_schema_migrations WHERE name = '0031_cdp_object_feeds.sql'");
  const person = randomUUID();
  await db.query("INSERT INTO cdp_profiles(workspace_id,profile_id) VALUES ($1, $2)", [w.workspaceId, person]);
  await db.query("INSERT INTO cdp_custom_object_types(workspace_id,slug,name) VALUES ($1,'slots','Slots'), ($1,'bookings','Bookings')", [w.workspaceId]);
  await db.query(`INSERT INTO cdp_custom_object_records (workspace_id, object_type_id, record_id, profile_id)
    SELECT workspace_id, object_type_id, 'existing', $2 FROM cdp_custom_object_types WHERE workspace_id = $1 AND slug = 'bookings'`,
    [w.workspaceId, person]);
  await Promise.all([runCdpMigrations(t.db), runCdpMigrations(t.db)]);
  const rows = await db.query("SELECT slug, has_profile_link, feed_definitions FROM cdp_custom_object_types WHERE workspace_id = $1 ORDER BY slug", [w.workspaceId]);
  assert.deepEqual(rows.rows, [
    { slug: "bookings", has_profile_link: true, feed_definitions: {} },
    { slug: "slots", has_profile_link: false, feed_definitions: {} },
  ]);
});
