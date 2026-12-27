import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const NOW = "2026-12-20T12:00:00.000Z";
const PETS = {
  slug: "pets",
  name: "Pets",
  fields: {
    species: { type: "string", required: true },
    age: { type: "integer" },
    birthday: { type: "date" },
    adopted_at: { type: "datetime" },
  },
};

describe("custom objects on Postgres 18", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let other: typeof w;
  const api = (method: string, path: string, body?: unknown, slug = w.slug) =>
    t.call(method, `/admin/v1/workspaces/${slug}/cdp${path}`, { admin: true, body });
  async function profile(slug = w.slug): Promise<string> {
    const r = await api("POST", "/profiles", { attributes: {} }, slug);
    assert.equal(r.status, 201, r.text);
    return r.json.profile_id;
  }
  const records = (profileId?: string) => ({
    records: [
      { record_id: "rex", ...(profileId ? { profile_id: profileId } : {}), attributes: { species: "dog", age: 4, birthday: "2022-12-24", adopted_at: "2026-12-20T09:00:00+01:00" } },
      { record_id: "tom", ...(profileId ? { profile_id: profileId } : {}), attributes: { species: "cat" } },
    ],
  });
  const count = async (root: unknown) => {
    const ir = { version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers", root };
    const res = await api("POST", "/audiences/count", { ir });
    assert.equal(res.status, 200, res.text);
    return res.json.count as number;
  };

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => new Date(NOW) });
    w = await seedWorkspace(t);
    other = await seedWorkspace(t, { slug: "objects-other" });
  });
  after(() => t.drop());

  it("creates, lists and updates object types, refusing field changes that stored records could violate", async () => {
    assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/objects/types`)).status, 401);
    const created = await api("POST", "/objects/types", PETS);
    assert.equal(created.status, 201, created.text);
    assert.match(created.json.object_type_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(created.json.fields.age, { type: "integer", required: false });
    assert.equal((await api("POST", "/objects/types", { ...PETS, slug: "Bad Slug" })).status, 400);
    const listed = await api("GET", "/objects/types");
    assert.deepEqual(listed.json.types.map((type: { slug: string }) => type.slug), ["pets"]);
    assert.deepEqual((await api("GET", "/objects/types", undefined, other.slug)).json.types, []);

    const renamed = await api("POST", "/objects/types", { ...PETS, name: "Household pets", fields: { ...PETS.fields, chip_id: { type: "string" } } });
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal(renamed.json.object_type_id, created.json.object_type_id);
    assert.equal(renamed.json.name, "Household pets");
    assert.equal((await api("POST", "/objects/pets/records", { record_id: "probe", attributes: { species: "fish" } })).status, 200);
    const incompatible = await api("POST", "/objects/types", { ...PETS, fields: { ...PETS.fields, age: { type: "number" } } });
    assert.equal(incompatible.status, 409, incompatible.text);
    assert.equal(incompatible.json.error, "fields_incompatible");
    assert.equal((await api("DELETE", "/objects/pets/records/probe")).status, 200);
    assert.equal((await api("POST", "/objects/types", { ...PETS, fields: { ...PETS.fields, age: { type: "number" } } })).status, 200);
    assert.equal((await api("POST", "/objects/types", PETS)).status, 200);
  });

  it("upserts records idempotently against the type's fields, linking them to live profiles only", async () => {
    const owner = await profile();
    const first = await api("POST", "/objects/pets/records", records(owner));
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.json, { created: 2, updated: 0, unchanged: 0 });
    assert.deepEqual((await api("POST", "/objects/pets/records", records(owner))).json, { created: 0, updated: 0, unchanged: 2 });

    const rex = await api("GET", "/objects/pets/records/rex");
    assert.equal(rex.status, 200, rex.text);
    assert.deepEqual(rex.json, {
      object_type: "pets", record_id: "rex", profile_id: owner,
      attributes: { species: "dog", age: 4, birthday: "2022-12-24", adopted_at: "2026-12-20T08:00:00.000Z" },
      created_at: NOW, updated_at: NOW,
    });

    const invalid = await api("POST", "/objects/pets/records", { records: [{ record_id: "ok", attributes: { species: "cat" } }, { record_id: "bad", attributes: { age: "old" } }] });
    assert.equal(invalid.status, 400, invalid.text);
    assert.deepEqual(invalid.json.records, [{ index: 1, record_id: "bad", issues: ["age must be a integer", "species is required"] }]);
    const missing = await api("POST", "/objects/pets/records", { records: [{ record_id: "ok", attributes: { species: "cat" } }, { record_id: "ghost", profile_id: randomUUID(), attributes: { species: "cat" } }] });
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.json.error, "profile_not_found");
    assert.equal((await api("GET", "/objects/pets/records/ok")).status, 404);
    assert.equal((await api("POST", "/objects/unknown/records", { record_id: "x" })).status, 404);
    assert.equal((await api("POST", "/objects/pets/records", records(await profile(other.slug)))).status, 404);
  });

  it("lists records by page, by profile and per profile, and deletes them", async () => {
    const owner = await profile();
    await api("POST", "/objects/pets/records", { records: ["a1", "a2", "a3"].map((record_id) => ({ record_id, profile_id: owner, attributes: { species: "hamster" } })) });
    const page1 = await api("GET", `/objects/pets/records?profile_id=${owner}&limit=2`);
    assert.equal(page1.status, 200, page1.text);
    assert.deepEqual(page1.json.records.map((r: { record_id: string }) => r.record_id), ["a1", "a2"]);
    const page2 = await api("GET", `/objects/pets/records?profile_id=${owner}&limit=2&cursor=${page1.json.next_cursor}`);
    assert.deepEqual(page2.json.records.map((r: { record_id: string }) => r.record_id), ["a3"]);
    assert.equal(page2.json.next_cursor, null);
    const preview = await api("GET", `/profiles/${owner}/objects`);
    assert.equal(preview.status, 200);
    assert.equal(preview.json.profile_id, owner);
    assert.deepEqual(preview.json.objects.map((o: { id: string }) => o.id).sort(), ["a1", "a2", "a3"]);
    assert.deepEqual(preview.json.objects[0].fields, { species: "hamster" });
    assert.equal((await api("GET", `/profiles/${randomUUID()}/objects`)).status, 404);
    const perProfile = await api("GET", `/profiles/${owner.toUpperCase()}/objects/pets`);
    assert.equal(perProfile.status, 200, perProfile.text);
    assert.deepEqual(perProfile.json.records.map((r: { record_id: string }) => r.record_id), ["a1", "a2", "a3"]);
    assert.equal((await api("GET", `/profiles/${randomUUID()}/objects/pets`)).status, 404);
    assert.equal((await api("GET", `/profiles/${owner}/objects/unknown`)).status, 404);
    assert.equal((await api("GET", "/objects/pets/records?limit=0")).status, 400);

    assert.deepEqual((await api("DELETE", "/objects/pets/records/a3")).json, { object_type: "pets", record_id: "a3", deleted: true });
    assert.equal((await api("DELETE", "/objects/pets/records/a3")).status, 404);
    assert.equal((await api("GET", "/objects/pets/records/a2", undefined, other.slug)).status, 404);
  });

  it("returns a profile's records from profile resolve and segments on them in AudienceIR", async () => {
    const [dogOwner, catOwner, nobody] = [await profile(), await profile(), await profile()];
    await api("POST", "/objects/pets/records", { records: [
      { record_id: "d1", profile_id: dogOwner, attributes: { species: "dog", age: 2, adopted_at: "2026-12-20T06:00:00Z" } },
      { record_id: "c1", profile_id: catOwner, attributes: { species: "cat", age: 9, adopted_at: "2025-01-01T00:00:00Z" } },
    ] });
    const resolved = await api("POST", "/profiles/resolve", { profile_id: dogOwner });
    assert.equal(resolved.status, 200, resolved.text);
    assert.deepEqual(resolved.json.profile.objects, {
      pets: [{ record_id: "d1", attributes: { species: "dog", age: 2, adopted_at: "2026-12-20T06:00:00.000Z" }, created_at: NOW, updated_at: NOW }],
    });
    assert.deepEqual((await api("POST", "/profiles/resolve", { profile_id: nobody })).json.profile.objects, {});

    const only = (ids: string[]) => ({ kind: "group", op: "or", children: ids.map((id) => ({ kind: "property", property: "profile_id", op: "eq", value: id })) });
    const among = (root: unknown) => ({ kind: "group", op: "and", children: [only([dogOwner, catOwner, nobody]), root] });
    assert.equal(await count(among({ kind: "object", slug: "pets", exists: true })), 2);
    assert.equal(await count(among({ kind: "object", slug: "pets", exists: false })), 1);
    assert.equal(await count(among({ kind: "object", slug: "pets", exists: true, where: [{ key: "species", op: "eq", value: "cat" }] })), 1);
    assert.equal(await count(among({ kind: "object", slug: "pets", exists: true, where: [{ key: "adopted_at", op: "in_last_hours", value: 24 }, { key: "age", op: "lt", value: 5 }] })), 1);
    assert.equal(await count(among({ kind: "object", slug: "nothing", exists: false })), 0);
  });

  it("filters profile previews and paginated results consistently without exposing another workspace", async () => {
    const owner = await profile();
    const schema = { slug: "membership", name: "Membership", fields: { plan: { type: "string" }, ssn: { type: "string" } } };
    assert.equal((await api("POST", "/objects/define", schema)).status, 201);
    const batch = Array.from({ length: 26 }, (_, i) => ({
      record_id: `ref-${i}`, profile_id: owner, attributes: { plan: "annual", ssn: "sensitive-fixture" },
    }));
    const imported = await api("POST", "/objects/membership/append", { records: batch });
    assert.equal(imported.json.created, 26, imported.text);
    const preview = await api("GET", `/profiles/${owner}/objects`);
    assert.equal(preview.json.objects.length, 25);
    assert.deepEqual(preview.json.objects[0].fields, { plan: "annual" });
    const full = await api("GET", `/profiles/${owner}/objects/membership`);
    assert.equal(full.json.records.length, 26);
    for (const result of [preview, full]) assert.doesNotMatch(result.text, /sensitive-fixture/);
    assert.equal((await api("GET", `/profiles/${owner}/objects`, undefined, other.slug)).status, 404);
  });

  it("erases a profile's records with the profile and moves them to the survivor on merge", async () => {
    const [erased, absorbed, survivor] = [await profile(), await profile(), await profile()];
    await api("POST", "/objects/pets/records", { records: [
      { record_id: "e1", profile_id: erased, attributes: { species: "dog" } },
      { record_id: "m1", profile_id: absorbed, attributes: { species: "cat" } },
      { record_id: "free", attributes: { species: "owl" } },
    ] });
    const erase = await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, { admin: true, body: { user_id: erased } });
    assert.equal(erase.status, 200, erase.text);
    assert.equal((await api("GET", `/profiles/${erased}/objects`)).status, 404);
    assert.equal((await api("GET", `/profiles/${erased}/objects/pets`)).status, 404);
    assert.equal((await t.db.$client.query("SELECT 1 FROM cdp_custom_object_records WHERE profile_id = $1", [erased])).rowCount, 0);
    assert.equal((await api("GET", "/objects/pets/records/e1")).status, 404);
    assert.equal((await api("GET", "/objects/pets/records/free")).status, 200);
    const relink = await api("POST", "/objects/pets/records", { record_id: "e1", profile_id: erased, attributes: { species: "dog" } });
    assert.equal(relink.status, 409, relink.text);

    const merged = await api("POST", "/profiles/merge", { from_profile_id: absorbed, to_profile_id: survivor });
    assert.equal(merged.status, 201, merged.text);
    assert.equal((await api("GET", "/objects/pets/records/m1")).json.profile_id, survivor);
  });

  it("adds fields without rewriting existing definitions and keeps profile ownership on import and retry", async () => {
    const workspace = await seedWorkspace(t, { slug: "object-import" });
    const send = (path: string, body: unknown) => api("POST", "/objects/" + path, body, workspace.slug);
    const first = await profile(workspace.slug);
    const second = await profile(workspace.slug);
    const row = { record_id: "repeat", profile_id: first, attributes: { species: "dog", age: 4 } };
    assert.equal((await send("define", PETS)).status, 201);
    assert.equal((await send("define", PETS)).status, 200);
    assert.equal((await send("define", { ...PETS, fields: { age: { type: "integer" } } })).status, 409);
    assert.equal((await send("define", { ...PETS, fields: { ...PETS.fields, color: { type: "string" } } })).status, 200);
    assert.deepEqual((await send("pets/append", row)).json, { created: 1, unchanged: 0, updated: 0 });
    assert.equal((await send("pets/append", row)).json.unchanged, 1);
    const update = { ...row, attributes: { age: 5 } };
    assert.equal((await send("pets/append", update)).status, 400);
    assert.equal((await send("pets/append", { ...row, attributes: { species: "cat" } })).status, 409);
    assert.equal((await send("pets/merge", update)).json.updated, 1);
    assert.equal((await send("pets/merge", update)).json.unchanged, 1);
    const conflicting = { ...row, profile_id: second };
    assert.equal((await send("pets/merge", { records: [{ ...row, record_id: "new" }, conflicting] })).status, 409);
    assert.equal((await send("pets/merge", { record_id: "repeat", attributes: row.attributes })).status, 409);
    assert.equal((await send("pets/merge", { ...row, record_id: "unknown", profile_id: await profile(other.slug) })).status, 404);
    const current = await api("GET", "/objects/pets/records", undefined, workspace.slug);
    assert.equal(current.json.records.length, 1);
    assert.equal(current.json.records[0].profile_id, first);
    assert.deepEqual(current.json.records[0].attributes, { species: "dog", age: 5 });
    const race = await Promise.all([row, conflicting].map(r => send("pets/append", { ...r, record_id: "race" })));
    assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  });
});
