import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, type TestContext } from "node:test";
import { runWithWorkspaceScope } from "../src/db/client.ts";
import { readWarehouseHistory, syncWarehouseHistory, WAREHOUSE_HISTORY_V1_SQL } from "../src/cdp/warehouse-history.ts";
import { createTestApp, createTestDb, seedWorkspace, type TestApp } from "./helpers.ts";
import { assertNoLegacy } from "./scope-catalog.ts";

const tables = ["snapshots", "profiles", "identifiers", "memberships", "merges", "erasures"];
const schema = "connections_history_v1";

for (const installation of ["fresh", "legacy", "C0"]) {
  const scenario = installation === "fresh" ? "a fresh install" : `a populated ${installation} upgrade`;
  it(`enforces workspace-only history on PG18 after ${scenario}`, async t => {
    const warehouse = await createTestDb();
    const client = await warehouse.runtimePool.connect();
    t.after(async () => {
      client.release();
      await warehouse.drop();
    });
    const { rows: [role] } = await client.query(`
      SELECT current_setting('server_version_num')::int BETWEEN 180000 AND 189999 AS pg18,
        rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    assert.deepEqual(role, { pg18: true, rolcanlogin: true, rolsuper: false, rolbypassrls: false });
    const a = randomUUID();
    const b = randomUUID();
    const scope = async (canonical = "", legacy = "", system = "", oldSystem = "") => {
      await client.query(`SELECT set_config('app.workspace_id', $1, false), set_config('archway.workspace_id', $2, false),
        set_config('app.system_scope', $3, false), set_config('archway.system_scope', $4, false)`,
      [canonical, legacy, system, oldSystem]);
    };
    const insert = (id: string) => client.query(`INSERT INTO ${schema}.snapshots VALUES ($1, clock_timestamp(), 0, 'digest')`, [id]);
    const visible = async (id?: string) => {
      const { rows } = await client.query(`SELECT ${schema}.current_workspace_id() AS id`);
      assert.equal(rows[0].id, id ?? null);
      for (const table of [...tables, "traits"]) {
        const result = await client.query(`SELECT workspace_id FROM ${schema}.${table}`);
        assert.deepEqual(result.rows, id ? [{ workspace_id: id }] : [], table);
      }
    };
    await client.query(WAREHOUSE_HISTORY_V1_SQL);
    if (installation === "legacy") {
      for (const table of tables) {
        await client.query(`DROP POLICY workspace ON ${schema}.${table};
          CREATE POLICY workspace ON ${schema}.${table}
            USING (workspace_id::text = current_setting('archway.workspace_id', true))`);
      }
      await client.query(`DROP FUNCTION ${schema}.current_workspace_id()`);
      await scope(a);
      await assert.rejects(insert(a), { code: "42501" });
    } else if (installation === "C0") {
      // C0 used the same policies with a dual reader.
      await client.query(`CREATE OR REPLACE FUNCTION ${schema}.current_workspace_id()
        RETURNS uuid LANGUAGE plpgsql STABLE SECURITY INVOKER PARALLEL RESTRICTED
        SET search_path = pg_catalog, pg_temp AS $$
        DECLARE
          canonical uuid := nullif(btrim(current_setting('app.workspace_id', true)), '')::uuid;
          legacy uuid := nullif(btrim(current_setting('archway.workspace_id', true)), '')::uuid;
        BEGIN
          IF canonical <> legacy THEN
            RAISE EXCEPTION 'Conflicting warehouse workspace settings' USING ERRCODE = '22023';
          END IF;
          RETURN coalesce(canonical, legacy);
        END;
        $$`);
      await scope(a, b);
      await assert.rejects(insert(a), { code: "22023" });
    } else {
      await visible();
      await assert.rejects(insert(a), { code: "42501" });
    }

    for (const id of [a, b]) {
      if (installation === "fresh") await scope(id);
      else await scope("", id);
      await client.query(`INSERT INTO ${schema}.snapshots VALUES ($1, '2026-01-01', 0, 'digest')`, [id]);
      await client.query(`INSERT INTO ${schema}.profiles VALUES ($1, '2026-01-01', 'p', '{}', '{"vip":true}')`, [id]);
      await client.query(`INSERT INTO ${schema}.identifiers VALUES ($1, '2026-01-01', 'p', 'customer_id', 'key')`, [id]);
      await client.query(`INSERT INTO ${schema}.memberships VALUES ($1, '2026-01-01', 'p', gen_random_uuid())`, [id]);
      await client.query(`INSERT INTO ${schema}.merges VALUES ($1, '2026-01-01', 'q', 'p', now(), 'merge')`, [id]);
      await client.query(`INSERT INTO ${schema}.erasures VALUES ($1, 'marker', now())`, [id]);
    }
    const policies = async () => (await client.query(`
      SELECT tablename, policyname, cmd, qual, with_check, row_security_active(c.oid) AS active,
        c.relrowsecurity, c.relforcerowsecurity
      FROM pg_policies JOIN pg_class c ON c.relname = tablename AND c.relnamespace = schemaname::regnamespace
      WHERE schemaname = '${schema}' ORDER BY tablename`)).rows;
    const before = await policies();
    await client.query(WAREHOUSE_HISTORY_V1_SQL);
    await assertNoLegacy(client);
    const { rows: [helper] } = await client.query(`
      SELECT provolatile, prosecdef, proparallel, proconfig, has_function_privilege(oid, 'EXECUTE') AS executable
      FROM pg_proc WHERE oid = '${schema}.current_workspace_id()'::regprocedure`);
    assert.deepEqual(helper, {
      provolatile: "s", prosecdef: false, proparallel: "r", proconfig: ["search_path=pg_catalog, pg_temp"], executable: true,
    });
    const installed = await policies();
    if (installation !== "legacy") assert.deepEqual(installed, before);
    assert.deepEqual(installed.map(row => row.tablename), [...tables].sort());
    for (const row of installed) {
      assert.ok(row.active && row.relrowsecurity && row.relforcerowsecurity);
      assert.equal(row.policyname, "workspace");
      assert.equal(row.cmd, "ALL");
      assert.match(row.qual, /^\(workspace_id = \( SELECT connections_history_v1\.current_workspace_id\(\)/);
      assert.equal(row.with_check, row.qual);
    }
    assert.equal((await client.query(`SELECT 'security_invoker=true' = ANY(reloptions) AS invoker
      FROM pg_class WHERE oid = '${schema}.traits'::regclass`)).rows[0].invoker, true);
    await client.query(WAREHOUSE_HISTORY_V1_SQL);
    await assertNoLegacy(client);
    assert.deepEqual(await policies(), installed);

    for (const [canonical, legacy, system, oldSystem] of [
      ["", "", "", ""], [" ", "\t", "", ""], ["", "", "1", ""], ["", "", "", "1"], ["", "", "1", "1"],
      ["", b, "", ""], ["", "bad", "", ""], ["", b, "1", "1"],
    ] as const) {
      await scope(canonical, legacy, system, oldSystem);
      await visible();
      await assert.rejects(insert(a), { code: "42501" });
    }
    for (const [canonical, legacy, id, other] of [
      [a, "", a, b], [a, b, a, b], [b, a, b, a], [` ${a} `, "bad", a, b],
    ] as const) {
      await scope(canonical, legacy);
      await visible(id);
      await assert.rejects(insert(other), { code: "42501" });
      await client.query("BEGIN");
      await insert(id);
      await client.query("ROLLBACK");
    }
    await scope(a, b, "1", "bogus");
    await visible(a);
    await assert.rejects(insert(b), { code: "42501" });
    for (const legacy of ["", b]) {
      await scope("bad", legacy);
      await assert.rejects(client.query(`SELECT * FROM ${schema}.snapshots`), { code: "22P02" });
      await assert.rejects(insert(a), { code: "22P02" });
    }
  });
}

async function restoredWorkspace(t: TestContext, app: TestApp, workspaceId: string, now: () => Date) {
  const restored = await createTestApp({ cdpEnabled: true, now });
  t.after(() => restored.drop());
  const workspace = await app.pool.query("SELECT * FROM workspaces WHERE id = $1", [workspaceId]);
  await restored.pool.query("INSERT INTO workspaces SELECT * FROM jsonb_populate_record(NULL::workspaces, $1)", [workspace.rows[0]]);
  return restored;
}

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
  await runWithWorkspaceScope(south.workspaceId, async () => {
    await assert.rejects(read(yesterday), /Warehouse history unavailable/);
    await assert.rejects(sync(north.workspaceId), /Warehouse history unavailable/);
    assert.deepEqual(await readWarehouseHistory(target, south.workspaceId, today), isolated);
  });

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
  const stale = await restoredWorkspace(t, app, north.workspaceId, () => now);
  const path = "/admin/v1/workspaces/north/cdp/data-graph";
  const { graph } = (await app.call("GET", path, { admin: true })).json;
  const restoredPolicy = await stale.call("PUT", path, { admin: true, body: { graph } });
  assert.equal(restoredPolicy.status, 200, restoredPolicy.text);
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

it("rejects restored or divergent Data Graphs and blocks direct contact fields even if declared public", async t => {
  let now = new Date("2026-12-21T12:00:00Z");
  const app = await createTestApp({ cdpEnabled: true, now: () => now });
  t.after(() => app.drop());
  const warehouse = await createTestDb();
  t.after(() => warehouse.drop());
  const target = warehouse.runtimePool;
  await target.query(WAREHOUSE_HISTORY_V1_SQL);
  const { workspaceId, slug } = await seedWorkspace(app);
  const stale = await restoredWorkspace(t, app, workspaceId, () => now);
  const profileId = randomUUID();
  for (const source of [app, stale]) {
    await source.pool.query(`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, traits_cache)
      VALUES ($1, $2, '{"tier":"gold","email":"a@example.invalid","phone":"1234567890"}',
        '{"vip_score":5,"email":"b@example.invalid","phone":"1234567891"}')`, [workspaceId, profileId]);
  }
  const sync = (source: TestApp) => syncWarehouseHistory(source.deps, target, {
    workspaceId, attributes: ["tier", "email", "phone"], traits: ["vip_score", "email", "phone"],
  });
  const read = (date: Date) => readWarehouseHistory(target, workspaceId, date);
  const original = await sync(app);
  assert.equal(original.graphVersion, 0);
  const before = await read(original.observedAt);
  assert.deepEqual(before?.profiles[0]?.attributes, { tier: "gold" });
  assert.deepEqual(before?.profiles[0]?.traits, { vip_score: 5 });

  const field = (name: string, valueType: string) =>
    ({ name, valueType, sensitivity: "public", allowed_uses: ["warehouse_export"] });
  const contact = { email: field("email", "string"), phone: field("phone", "string") };
  const publish = async (source: TestApp, allowTier: boolean) => {
    const graph = { parentModel: "person", models: { person: {
      name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
      columns: { profile_id: field("profile_id", "uuid"), ...contact, ...(allowTier ? { tier: field("tier", "string") } : {}) },
    } }, traits: contact };
    const result = await source.call("PUT", `/admin/v1/workspaces/${slug}/cdp/data-graph`, { admin: true, body: { graph } });
    assert.equal(result.status, 200, result.text);
  };
  await publish(app, false);
  now = new Date("2026-12-22T12:00:00Z");
  assert.equal((await sync(app)).graphVersion, 1);
  const restricted = await read(now);
  for (const capture of [await read(original.observedAt), restricted]) {
    assert.deepEqual(capture?.profiles[0]?.attributes, {});
    assert.deepEqual(capture?.profiles[0]?.traits, {});
  }

  now = new Date("2026-12-23T12:00:00Z");
  await assert.rejects(sync(stale), /Data Graph regression/);
  assert.deepEqual(await read(now), restricted);
  await publish(stale, true);
  await assert.rejects(sync(stale), /Data Graph conflict/);
  assert.deepEqual(await read(now), restricted);
  await sync(app);
  assert.equal((await read(now))?.observed_at.getTime(), now.getTime());
});
