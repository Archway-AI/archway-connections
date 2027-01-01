import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
  MIGRATIONS_DIR, runCdpMigrations, runMigrations, runStartupMigrations,
  withSystemScope, withWorkspaceScope,
} from "../src/db/client.ts";
import { cdpMigrationNames } from "./cdp-migration-catalog.ts";
import { createTestDb } from "./helpers.ts";
import { assertNoLegacy } from "./scope-catalog.ts";

type Fixture = Awaited<ReturnType<typeof createTestDb>>;
const journal = JSON.parse(readFileSync(new URL("../migrations/meta/_journal.json", import.meta.url), "utf8")) as {
  entries: { tag: string; when: number }[];
};
const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR });
const writers = "0048_canonical_scope_writers.sql";
const priorSql = readFileSync(new URL("../migrations/0047_rls_helpers_and_worker_role.sql", import.meta.url), "utf8");
const forwardSql = readFileSync(new URL("../migrations/0048_canonical_scope_writers.sql", import.meta.url), "utf8");
const retirementSql = readFileSync(new URL("../migrations/0049_retire_legacy_guc_readers.sql", import.meta.url), "utf8");
const hardenDefinerSql = readFileSync(new URL("../migrations/0050_harden_definer_search_path_pg_temp.sql", import.meta.url), "utf8");
const snapshot = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");

const sqlState = (expected: string) => (error: unknown) =>
  (error as { cause?: { code?: string } }).cause?.code === expected;

function through(t: TestContext, version: string) {
  const folder = mkdtempSync(join(tmpdir(), "connections-c5-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  cpSync(new URL("../migrations/", import.meta.url), folder, { recursive: true });
  const entries = journal.entries.filter(e => e.tag.slice(0, 4) <= version);
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  return folder;
}

async function catalog(db: Fixture, stage: "pre-0049" | "0049" | "latest" = "pre-0049") {
  const { rows } = await db.runtimePool.query<{ proname: string; prosrc: string; prosecdef: boolean; owned: boolean; proconfig: string[]; provolatile: string; proparallel: string }>(`
    SELECT proname, prosrc, prosecdef, proowner, proacl, proconfig, provolatile, proparallel, proisstrict, proleakproof,
           proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AS owned,
           obj_description(oid, 'pg_proc') AS description,
           pg_get_function_arguments(oid) AS arguments, pg_get_function_result(oid) AS result
    FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND
      (proname IN ('archway_workspace_id','archway_is_system_scope','archway_list_workspaces','archway_create_workspace')
       OR proname LIKE 'archway_lookup_%')
    ORDER BY proname`);
  assert.equal(rows.length, 11);
  assert.equal(rows.filter(r => r.prosecdef).length, 9);
  for (const row of rows) {
    assert.equal(row.owned, true);
    const expectedSearchPath =
      stage === "latest" || (stage === "0049" && !row.prosecdef)
        ? "search_path=pg_catalog, pg_temp"
        : "search_path=pg_catalog";
    assert.deepEqual(row.proconfig, [expectedSearchPath]);
    assert.equal(row.provolatile, row.prosecdef ? "v" : "s");
    assert.equal(row.proparallel, row.prosecdef ? "u" : "r");
  }
  return rows;
}

async function verifyLatest(db: Fixture) {
  await assertNoLegacy(db.runtimePool);
  const rows = await catalog(db, "latest");
  for (const { proname, prosrc, prosecdef } of rows) {
    const start = snapshot.indexOf(`CREATE FUNCTION public.${proname}(`);
    assert.ok(start >= 0, proname);
    const ddl = snapshot.slice(start).split("-- Name:")[0]!;
    const body = ddl.match(/AS (\$[^$]*\$)([\s\S]*?)\1;/);
    assert.ok(body, proname);
    assert.equal(prosrc, body[2], proname);
    if (prosecdef) {
      assert.match(prosrc, /set_config\('app\.system_scope'/);
      assert.doesNotMatch(prosrc, /set_config\('archway\./);
    } else {
      assert.match(prosrc, /current_setting\('app\./);
    }
  }
  const history = await db.runtimePool.query("SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY id");
  assert.deepEqual(history.rows, journal.entries.map((entry, index) => ({
    created_at: String(entry.when),
    hash: migrations[index]!.hash,
  })));
  return rows;
}

it("C6 preserves all eleven routines through immediate, deferred and repeated CDP replay", async t => {
  for (const cdpEnabled of [false, true]) {
    const db = await createTestDb({ cdpEnabled });
    t.after(() => db.drop());
    const initial = await verifyLatest(db);
    if (!cdpEnabled) {
      await runMigrations(db.runtimeDb);
      await runCdpMigrations(db.runtimeDb);
      assert.deepEqual(await verifyLatest(db), initial);
    }
    const claims = () => db.runtimePool.query("SELECT * FROM cdp_schema_migrations ORDER BY name");
    const before = await claims();
    assert.deepEqual(before.rows.map(row => row.name), cdpMigrationNames);
    await runStartupMigrations(db.runtimeDb, true);
    assert.deepEqual((await claims()).rows, before.rows);
    assert.deepEqual(await verifyLatest(db), initial);
    await db.runtimePool.query(hardenDefinerSql);
    assert.deepEqual(await verifyLatest(db), initial);
  }
});

it("C6 rolls back failed 0048 and 0049 upgrades and preserves data and scope on retry and deferred CDP", async t => {
  const db = await createTestDb({ migrationsFolder: through(t, "0047") });
  t.after(() => db.drop());
  const owner = db.runtimePool;
  const { rows } = await owner.query("SELECT id FROM public.archway_create_workspace('upgrade','Upgrade')");
  await db.pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connections_worker') THEN
        CREATE ROLE connections_worker NOLOGIN NOINHERIT NOBYPASSRLS;
      END IF;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      NULL;
    END $$`);
  const privileges = async () => (await owner.query(`
    SELECT has_function_privilege('connections_worker', p.oid, 'EXECUTE') AS worker,
           EXISTS (SELECT 1 FROM aclexplode(p.proacl) WHERE grantee = 0) AS public_access
    FROM pg_proc p WHERE p.oid = 'public.archway_lookup_workspace(text)'::regprocedure`)).rows;
  await owner.query("GRANT EXECUTE ON FUNCTION public.archway_lookup_workspace(text) TO connections_worker");
  assert.deepEqual(await privileges(), [{ worker: true, public_access: false }]);
  await owner.query("REVOKE EXECUTE ON FUNCTION public.archway_lookup_workspace(text) FROM connections_worker");
  const initial = await catalog(db);
  for (const { proname, prosrc } of initial) {
    const ddl = priorSql.split(`CREATE OR REPLACE FUNCTION public.${proname}(`)[1]!;
    assert.equal(prosrc, ddl.split("AS $$")[1]!.split("$$;")[0], proname);
  }
  await runCdpMigrations(db.runtimeDb, { through: "0029" });
  assert.deepEqual(await catalog(db), initial);
  await withSystemScope(db.runtimeDb, async tx => {
    await tx.execute(sql`
      INSERT INTO cdp_profiles(workspace_id,profile_id) SELECT id,uuidv7() FROM workspaces;
      INSERT INTO cdp_custom_object_types(workspace_id,slug,name)
        SELECT id,types.slug,types.slug FROM workspaces CROSS JOIN (VALUES ('visits'),('products')) AS types(slug);
      INSERT INTO cdp_custom_object_records(workspace_id,object_type_id,record_id,profile_id)
        SELECT workspace_id,object_type_id,slug,CASE WHEN slug = 'visits' THEN profile_id END
        FROM cdp_custom_object_types JOIN cdp_profiles USING(workspace_id)
    `);
  });
  const populated = async () => ({
    profiles: (await db.pool.query("SELECT * FROM cdp_profiles ORDER BY profile_id")).rows,
    types: (await db.pool.query("SELECT * FROM cdp_custom_object_types ORDER BY slug")).rows,
    records: (await db.pool.query("SELECT * FROM cdp_custom_object_records ORDER BY record_id")).rows,
    claims: (await owner.query("SELECT * FROM cdp_schema_migrations ORDER BY name")).rows,
  });
  const before = await populated();
  assert.equal(before.profiles.length, 1);
  assert.equal(before.types.length, 2);
  assert.equal(before.records.length, 2);
  assert.deepEqual(before.records.map(({ record_id, profile_id }) => ({ record_id, profile_id })), [
    { record_id: "products", profile_id: null },
    { record_id: "visits", profile_id: before.profiles[0].profile_id },
  ]);
  assert.deepEqual(before.claims.map(row => row.name), [
    "0011_cdp_v1_1a_composable_core.sql",
    "0012_cdp_v1_1b_traits_and_cohort_outbox.sql",
    "0013_cdp_cohort_consent.sql",
    "0014_cdp_lists.sql",
    "0027_cdp_campaigns_parity.sql",
    "0028_cdp_identities_lower_uuid_idx.sql",
    "0029_frequency_caps_and_stripe_idx.sql",
  ]);
  const verifyPreserved = async () => {
    assert.deepEqual(await privileges(), [{ worker: false, public_access: false }]);
    assert.deepEqual(await populated(), before);
  };
  await verifyPreserved();

  const broken = through(t, "0048");
  const file = join(broken, writers);
  writeFileSync(file, forwardSql + "\n--> statement-breakpoint\nSELECT 1/0;");
  await assert.rejects(runMigrations(db.runtimeDb, broken), sqlState("22012"));
  assert.deepEqual(await catalog(db), initial);
  await verifyPreserved();
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n, journal.entries.length - 3);
  await runMigrations(db.runtimeDb, through(t, "0048"));
  const c5 = await catalog(db);
  assert.deepEqual(c5.filter(r => !r.prosecdef), initial.filter(r => !r.prosecdef));
  for (const { proname, prosrc } of c5.filter(r => r.prosecdef)) {
    const ddl = forwardSql.split(`CREATE OR REPLACE FUNCTION public.${proname}(`)[1]!;
    assert.equal(prosrc, ddl.split("AS $$")[1]!.split("$$;")[0], proname);
  }
  await verifyPreserved();
  const ledger = async () => (await owner.query("SELECT * FROM drizzle.__drizzle_migrations ORDER BY id")).rows;
  const c5Ledger = await ledger();
  assert.equal(c5Ledger.length, journal.entries.length - 2);
  const failedRetirement = through(t, "0049");
  writeFileSync(join(failedRetirement, "0049_retire_legacy_guc_readers.sql"),
    retirementSql + "\n--> statement-breakpoint\nSELECT 1/0;");
  await assert.rejects(runMigrations(db.runtimeDb, failedRetirement), sqlState("22012"));
  assert.deepEqual(await catalog(db), c5);
  assert.deepEqual(await ledger(), c5Ledger);
  await verifyPreserved();
  await runMigrations(db.runtimeDb, through(t, "0049"));
  const c6 = await catalog(db, "0049");
  await owner.query(retirementSql);
  assert.deepEqual(await catalog(db, "0049"), c6);
  const c6Ledger = await ledger();
  assert.equal(c6Ledger.length, journal.entries.length - 1);
  const failedHarden = through(t, "0050");
  writeFileSync(join(failedHarden, "0050_harden_definer_search_path_pg_temp.sql"),
    hardenDefinerSql + "\n--> statement-breakpoint\nSELECT 1/0;");
  await assert.rejects(runMigrations(db.runtimeDb, failedHarden), sqlState("22012"));
  assert.deepEqual(await catalog(db, "0049"), c6);
  assert.deepEqual(await ledger(), c6Ledger);
  await verifyPreserved();
  await runMigrations(db.runtimeDb);
  const upgraded = await verifyLatest(db);
  const guardStart = forwardSql.indexOf("  IF pg_catalog.btrim");
  const guardEnd = forwardSql.indexOf("  END IF;\n", guardStart);
  assert.ok(guardStart >= 0 && guardEnd > guardStart);
  const guard = forwardSql.slice(guardStart, guardEnd + "  END IF;\n".length);
  for (const writer of c5.filter(r => r.prosecdef)) {
    assert.ok(writer.prosrc.includes(guard), writer.proname);
    const body = writer.prosrc.replace(guard, "");
    assert.equal(upgraded.find(r => r.proname === writer.proname)?.prosrc, body, writer.proname);
  }
  assert.deepEqual(upgraded.map(({ prosrc: _, proconfig: _config, ...metadata }) => metadata),
    initial.map(({ prosrc: _, proconfig: _config, ...metadata }) => metadata));
  await verifyPreserved();
  await owner.query(hardenDefinerSql);
  assert.deepEqual(await verifyLatest(db), upgraded);
  await verifyPreserved();
  await owner.query("CREATE TABLE cdp_klaviyo_test_jobs (bad_shape int)");
  await assert.rejects(runCdpMigrations(db.runtimeDb), sqlState("42P07"));
  await verifyPreserved();
  assert.deepEqual(await verifyLatest(db), upgraded);
  await owner.query("DROP TABLE cdp_klaviyo_test_jobs");
  await runCdpMigrations(db.runtimeDb);
  await withSystemScope(db.runtimeDb, async tx => {
    const types = await tx.execute(sql`SELECT slug,has_profile_link FROM cdp_custom_object_types ORDER BY slug`);
    assert.deepEqual(types.rows, [{ slug: "products", has_profile_link: false }, { slug: "visits", has_profile_link: true }]);
  });
  assert.deepEqual(await verifyLatest(db), upgraded);
  assert.deepEqual((await owner.query("SELECT id FROM public.archway_lookup_workspace('upgrade')")).rows, rows);
});

it("deferred CDP preserves locally installed newer readers and policy installers", async t => {
  const db = await createTestDb();
  t.after(() => db.drop());
  const { rows } = await db.runtimePool.query(`
    SELECT pg_get_functiondef(oid) AS ddl FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND proname IN
      ('archway_workspace_id','archway_is_system_scope','archway_apply_workspace_rls','archway_force_workspace_rls')
    ORDER BY proname`);
  assert.equal(rows.length, 4);
  for (const { ddl } of rows) {
    await db.runtimePool.query(ddl.replace("BEGIN", "BEGIN\n  PERFORM 1;"));
  }
  const definitions = async () => (await db.runtimePool.query(`
    SELECT proname,prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND
      (proname LIKE 'archway_lookup_%' OR proname LIKE 'archway_%rls' OR
       proname IN ('archway_workspace_id','archway_is_system_scope','archway_list_workspaces','archway_create_workspace'))
    ORDER BY proname`)).rows;
  const before = await definitions();
  assert.equal(before.filter(row => row.prosrc.includes("PERFORM 1;")).length, 4);
  await runCdpMigrations(db.runtimeDb);
  assert.deepEqual(await definitions(), before);
});

it("C5 preserves dry-run evidence across a populated 0025 upgrade under a FORCE-bound owner", async t => {
  const db = await createTestDb({ migrationsFolder: through(t, "0025") });
  t.after(() => db.drop());
  const owner = db.runtimePool;
  const role = await owner.query(`SELECT rolsuper, rolbypassrls, current_setting('server_version_num')::int / 10000 AS major
    FROM pg_roles WHERE rolname = current_user`);
  assert.deepEqual(role.rows, [{ rolsuper: false, rolbypassrls: false, major: 18 }]);
  await owner.query(`
    BEGIN;
    SET LOCAL archway.system_scope = '1';
    INSERT INTO workspaces (slug,name) VALUES ('upgrade','Upgrade');
    INSERT INTO sources (workspace_id,kind,name) SELECT id,'http','source' FROM workspaces;
    INSERT INTO destinations (workspace_id,type,name) SELECT id,'webhook','destination' FROM workspaces;
    INSERT INTO events (workspace_id,source_id,event_id,event_name,type,occurred_at,trust,consent_scope,payload)
      SELECT workspace_id,id,e,'purchase','track',now(),1,'marketing','{}' FROM sources CROSS JOIN (VALUES ('dry'),('real')) v(e);
    INSERT INTO deliveries (workspace_id,destination_id,event_row_id,event_id,status,trust)
      SELECT e.workspace_id,d.id,e.id,e.event_id,'delivered',1 FROM events e JOIN destinations d USING (workspace_id);
    INSERT INTO delivery_log (workspace_id,destination_id,delivery_id,event_id,attempt,outcome)
      SELECT workspace_id,destination_id,id,event_id,1,'dry_run' FROM deliveries;
    INSERT INTO delivery_log (workspace_id,destination_id,delivery_id,event_id,attempt,outcome)
      SELECT workspace_id,destination_id,id,event_id,2,'delivered' FROM deliveries WHERE event_id='real';
    COMMIT`);
  assert.equal((await owner.query("SELECT * FROM delivery_log")).rowCount, 0);
  await runMigrations(db.runtimeDb);
  await withSystemScope(db.runtimeDb, async tx => {
    const result = await tx.execute(sql`SELECT event_id,last_error_class FROM deliveries ORDER BY event_id`);
    assert.deepEqual(result.rows, [{ event_id: "dry", last_error_class: "dry_run" }, { event_id: "real", last_error_class: null }]);
  });
  await verifyLatest(db);
});

it("C5 binds only app settings, rejects a legacy outer 0, and restores the caller on pre-auth errors", async t => {
  const db = await createTestDb();
  t.after(() => db.drop());
  const id = randomUUID();
  await withWorkspaceScope(db.runtimeDb, id, async tx => {
    const raw = async () => (await tx.execute(sql`SELECT current_setting('app.workspace_id') AS ws,
      current_setting('app.system_scope') AS sys, nullif(current_setting('archway.workspace_id',true),'') AS old_ws,
      nullif(current_setting('archway.system_scope',true),'') AS old_sys`)).rows[0];
    const expected = { ws: id, sys: "0", old_ws: null, old_sys: null };
    assert.deepEqual(await raw(), expected);
    await assert.rejects(tx.transaction(async sp => {
      await sp.execute(sql`SET LOCAL row_security = off`);
      await sp.execute(sql`SELECT * FROM public.archway_lookup_workspace('missing')`);
    }), sqlState("42501"));
    assert.deepEqual(await raw(), expected);
  });
  await db.runtimeDb.transaction(async tx => {
    await tx.execute(sql`SET LOCAL archway.system_scope = '0'`);
    await assert.rejects(withSystemScope(tx, async () => assert.fail("legacy scope accepted")), sqlState("22023"));
    assert.deepEqual((await tx.execute(sql`SELECT * FROM public.archway_lookup_workspace(NULL)`)).rows, []);
  });
});
