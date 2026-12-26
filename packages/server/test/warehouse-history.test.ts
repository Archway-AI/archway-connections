import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { readWarehouseHistory, syncWarehouseHistory, WAREHOUSE_HISTORY_V1_SQL } from "../src/cdp/warehouse-history.ts";
import { createTestApp, createTestDb, seedWorkspace } from "./helpers.ts";

it("projects governed profile history, then purges merged IDs even on a stale backfill", async t => {
  const yesterday = new Date("2026-12-24T12:00:00Z");
  const today = new Date("2026-12-25T12:00:00Z");
  let now = yesterday;
  const app = await createTestApp({ cdpEnabled: true, now: () => now });
  t.after(() => app.drop());
  const warehouse = await createTestDb();
  t.after(() => warehouse.drop());
  const target = warehouse.runtimePool;
  await target.query(WAREHOUSE_HISTORY_V1_SQL);
  const north = await seedWorkspace(app, { slug: "north" });
  const south = await seedWorkspace(app, { slug: "south" });
  const survivor = randomUUID();
  const absorbed = randomUUID();
  const post = async (slug: string, path: string, body: unknown, status = 201) => {
    const result = await app.call("POST", `/admin/v1/workspaces/${slug}/${path}`, { admin: true, body });
    assert.equal(result.status, status, result.text);
  };
  const attributes = ["tier", "first_name", "email_hash", "country", "not_in_graph"];
  const traits = ["email_subscribed", "child_birthday_month"];
  const list = await app.call("POST", "/admin/v1/workspaces/north/cdp/lists", { admin: true, body: { name: "Selected" } });
  assert.equal(list.status, 201);
  const listId = list.json.list_id as string;
  const options = { attributes, traits, identityKinds: ["customer_id", "external_id"], listIds: [listId] } as const;
  const sync = (workspaceId: string) => syncWarehouseHistory(app.deps, target, { workspaceId, ...options });
  const read = (asOf: Date) => readWarehouseHistory(target, north.workspaceId, asOf);
  const profile = {
    profile_id: survivor, customer_id: "buyer-123", email: "buyer@example.invalid",
    attributes: { tier: "silver", first_name: "private", email_hash: "private", country: { hidden: "private" }, not_in_graph: true },
  };
  const field = (name: string, valueType: string) =>
    ({ name, valueType, sensitivity: "public", allowed_uses: ["warehouse_export"] });
  const policy = await app.call("PUT", "/admin/v1/workspaces/north/cdp/data-graph", {
    admin: true, body: { graph: {
      parentModel: "person", models: { person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: {
          profile_id: field("profile_id", "uuid"), tier: field("tier", "string"), country: field("country", "string"),
          customer_id: field("customer_id", "string"), external_id: field("external_id", "string"),
        },
      } }, traits: { email_subscribed: field("email_subscribed", "boolean") },
    } },
  });
  assert.equal(policy.status, 200, policy.text);
  await post(north.slug, "cdp/profiles", profile);
  await post(north.slug, `cdp/lists/${listId}/members/add`, { profile_ids: [survivor] }, 200);
  await post(north.slug, "cdp/profiles", { profile_id: absorbed, external_id: "other-id", attributes: { tier: "bronze" } });
  await post(north.slug, "cdp/materialize", { emit_cohort_events: false }, 200);
  await post(south.slug, "cdp/profiles", profile);
  await sync(south.workspaceId);
  await sync(north.workspaceId);
  const first = await read(yesterday);
  assert.equal(first?.profiles.length, 2);
  const previous = first.profiles.find(row => row.attributes.tier === "silver");
  const other = first.profiles.find(row => row.attributes.tier === "bronze");
  assert.ok(previous && other);
  assert.deepEqual(previous.attributes, { tier: "silver" });
  assert.deepEqual(previous.traits, { email_subscribed: false });
  assert.deepEqual(first.merges, []);
  assert.deepEqual(first.memberships, [{ profile_key: previous.profile_key, list_id: listId }]);
  assert.deepEqual(first.identifiers.map(row => row.kind), ["customer_id", "external_id"]);
  assert.equal(first.identifiers[1]?.profile_key, other.profile_key);
  assert.ok(first.identifiers.every(row => /^[a-f0-9]{64}$/.test(row.identifier_key)));
  assert.equal(await read(new Date(yesterday.getTime() - 1)), null);
  const isolated = await readWarehouseHistory(target, south.workspaceId, today);
  assert.equal(isolated?.profiles.length, 1);
  assert.notEqual(isolated.profiles[0]?.profile_key, previous.profile_key);
  assert.equal((await target.query("SELECT * FROM connections_history_v1.profiles")).rowCount, 0);

  now = today;
  await post(north.slug, "cdp/profiles/merge", {
    from_profile_id: absorbed, to_profile_id: survivor, reason: "governed_manual_merge",
  });
  await post(north.slug, "cdp/profiles", { profile_id: survivor, attributes: { tier: "gold" } });
  await Promise.all([sync(north.workspaceId), sync(north.workspaceId)]);
  const latest = await read(today);
  assert.equal(latest?.profiles.length, 1);
  assert.deepEqual(latest.profiles[0]?.attributes, { tier: "gold" });
  assert.equal(latest.profiles[0]?.profile_key, previous.profile_key);
  assert.equal(latest.merges.length, 1);
  assert.deepEqual(latest.identifiers, first.identifiers.map(row => ({ ...row, profile_key: previous.profile_key })));
  assert.equal(latest.merges[0]?.from_key, other.profile_key);
  assert.equal(latest.merges[0]?.to_key, previous.profile_key);
  assert.deepEqual(await read(yesterday), first);
  assert.deepEqual(await read(today), latest);
  now = yesterday;
  await assert.rejects(sync(north.workspaceId), /backdate/);
  assert.deepEqual(await read(yesterday), first);

  now = new Date("2026-12-26T12:00:00Z");
  await post(north.slug, "erasures", { user_id: survivor }, 200);
  await sync(north.workspaceId);
  for (const id of [survivor, absorbed]) {
    await post(north.slug, "cdp/profiles", { profile_id: id }, 409);
  }
  assert.deepEqual((await read(yesterday))?.profiles, []);
  assert.deepEqual((await read(today))?.merges, []);

  // A pre-erasure restore has both old IDs and no tombstones. Replay it against the same warehouse.
  const lateAlias = randomUUID();
  const stale = await createTestApp({ cdpEnabled: true, now: () => now });
  t.after(() => stale.drop());
  const workspace = await app.pool.query("SELECT * FROM workspaces WHERE id = $1", [north.workspaceId]);
  await stale.pool.query("INSERT INTO workspaces SELECT * FROM jsonb_populate_record(NULL::workspaces, $1)", [workspace.rows[0]]);
  await stale.pool.query(`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes)
    VALUES ($1, $2, '{"tier":"stale"}'), ($1, $3, '{"tier":"stale"}'), ($1, $4, '{"tier":"late"}')`,
  [north.workspaceId, survivor, absorbed, lateAlias]);
  await stale.pool.query(`INSERT INTO cdp_profile_merges (merge_id, workspace_id, from_profile_id, to_profile_id, reason)
    VALUES (gen_random_uuid(), $1, $2, $3, 'governed_manual_merge'),
           (gen_random_uuid(), $1, $4, $2, 'governed_manual_merge')`, [north.workspaceId, absorbed, survivor, lateAlias]);
  await syncWarehouseHistory(stale.deps, target, { workspaceId: north.workspaceId, ...options });
  for (const date of [yesterday, today, now]) {
    const after = await read(date);
    assert.deepEqual(after?.profiles, []);
    assert.deepEqual(after?.merges, []);
    assert.deepEqual(after?.identifiers, []);
    assert.deepEqual(after?.memberships, []);
  }
  assert.deepEqual(await readWarehouseHistory(target, south.workspaceId, now), isolated);
  t.diagnostic("Two scopes, repeatable as-of snapshots, corrected tier, merge, erasure and stale source replay passed.");
});

it("redacts history after Data Graph restrictions and rolls back failed multi-batch writes", async t => {
  let now = new Date("2026-12-21T12:00:00Z");
  const app = await createTestApp({ cdpEnabled: true, now: () => now });
  t.after(() => app.drop());
  const warehouse = await createTestDb();
  t.after(() => warehouse.drop());
  const target = warehouse.runtimePool;
  await target.query(WAREHOUSE_HISTORY_V1_SQL);
  const { workspaceId, slug } = await seedWorkspace(app);
  await app.pool.query(`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, traits_cache)
    SELECT $1, gen_random_uuid(), '{"tier":"gold","locale":"en"}', '{"vip_score":5}'
    FROM generate_series(1, 501)`, [workspaceId]);
  const sync = () => syncWarehouseHistory(app.deps, target, {
    workspaceId, attributes: ["tier", "locale"], traits: ["vip_score"],
  });
  const original = (await sync()).observedAt;
  const before = await readWarehouseHistory(target, workspaceId, original);
  assert.equal(before?.profiles.length, 501);
  assert.deepEqual(before.profiles[0]?.traits, { vip_score: 5 });
  assert.deepEqual(before.profiles[0]?.attributes, { tier: "gold", locale: "en" });

  const column = (name: string, valueType: string, allowed_uses: string[]) =>
    ({ name, valueType, sensitivity: "public", allowed_uses });
  const graph = { parentModel: "person", models: { person: {
    name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
    columns: {
      profile_id: column("profile_id", "uuid", ["warehouse_export"]),
      tier: column("tier", "string", ["segmentation"]),
      locale: column("locale", "string", ["warehouse_export"]),
    },
  } } };
  const put = () => app.call("PUT", `/admin/v1/workspaces/${slug}/cdp/data-graph`, { admin: true, body: { graph } });
  const changed = await put();
  assert.equal(changed.status, 200, changed.text);
  now = new Date("2026-12-22T12:00:00Z");
  // A real target constraint failure follows the historical redaction in the same transaction.
  await target.query(`ALTER TABLE connections_history_v1.profiles ADD CONSTRAINT stop_export
    CHECK (observed_at < '2026-12-22T12:00:00Z')`);
  await assert.rejects(sync(), /stop_export/);
  assert.deepEqual(await readWarehouseHistory(target, workspaceId, now), before);
  await target.query("ALTER TABLE connections_history_v1.profiles DROP CONSTRAINT stop_export");
  await sync();
  for (const date of [original, now]) {
    const result = await readWarehouseHistory(target, workspaceId, date);
    assert.equal(result?.profiles.length, 501);
    for (const row of result.profiles) {
      assert.deepEqual(row.attributes, { locale: "en" });
      assert.deepEqual(row.traits, {});
    }
  }
  graph.models.person.columns.profile_id.allowed_uses = ["segmentation"];
  assert.equal((await put()).status, 200);
  await sync();
  assert.deepEqual((await readWarehouseHistory(target, workspaceId, original))?.profiles, []);
  assert.deepEqual((await readWarehouseHistory(target, workspaceId, now))?.profiles, []);
});
