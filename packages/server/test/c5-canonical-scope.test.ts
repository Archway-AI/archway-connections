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
import { createTestDb } from "./helpers.ts";

type Fixture = Awaited<ReturnType<typeof createTestDb>>;
const journal = JSON.parse(readFileSync(new URL("../migrations/meta/_journal.json", import.meta.url), "utf8")) as {
  entries: { tag: string; when: number }[];
};
const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR });
const writers = "0048_canonical_scope_writers.sql";
const forwardSql = readFileSync(new URL("../migrations/0048_canonical_scope_writers.sql", import.meta.url), "utf8");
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

async function catalog(db: Fixture) {
  const { rows } = await db.runtimePool.query<{ proname: string; prosrc: string; prosecdef: boolean }>(`
    SELECT proname, prosrc, prosecdef, proowner, proacl, proconfig, provolatile, proparallel, proisstrict, proleakproof,
           pg_get_function_arguments(oid) AS arguments, pg_get_function_result(oid) AS result
    FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND
      (proname IN ('archway_workspace_id','archway_is_system_scope','archway_list_workspaces','archway_create_workspace')
       OR proname LIKE 'archway_lookup_%')
    ORDER BY proname`);
  assert.equal(rows.length, 11);
  assert.equal(rows.filter(r => r.prosecdef).length, 9);
  return rows;
}

async function verifyLatest(db: Fixture) {
  const rows = await catalog(db);
  for (const { proname, prosrc, prosecdef } of rows) {
    const start = snapshot.indexOf(`CREATE FUNCTION public.${proname}(`);
    assert.ok(start >= 0, proname);
    const ddl = snapshot.slice(start).split("-- Name:")[0]!;
    const body = ddl.match(/AS (\$[^$]*\$)([\s\S]*?)\1;/);
    assert.ok(body, proname);
    assert.equal(prosrc, body[2], proname);
    if (prosecdef) {
      assert.match(prosrc, /22023/);
      assert.doesNotMatch(prosrc, /set_config\('archway\./);
    } else {
      assert.match(prosrc, /current_setting\('archway\./);
    }
  }
  const history = await db.runtimePool.query("SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY id");
  assert.deepEqual(history.rows, journal.entries.map((entry, index) => ({
    created_at: String(entry.when),
    hash: migrations[index]!.hash,
  })));
  return rows;
}

it("C5 preserves all eleven routines through immediate, deferred and repeated CDP replay", async t => {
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
    assert.equal(before.rowCount, 9);
    await runStartupMigrations(db.runtimeDb, true);
    assert.deepEqual((await claims()).rows, before.rows);
    assert.deepEqual(await verifyLatest(db), initial);
    await db.runtimePool.query(forwardSql);
    assert.deepEqual(await verifyLatest(db), initial);
  }
});

it("C5 rolls back a failed populated 0047 upgrade, retries and preserves installed definitions on delayed CDP", async t => {
  const db = await createTestDb({ migrationsFolder: through(t, "0047") });
  t.after(() => db.drop());
  const owner = db.runtimePool;
  const { rows } = await owner.query("SELECT id FROM public.archway_create_workspace('upgrade','Upgrade')");
  const initial = await catalog(db);
  await runCdpMigrations(db.runtimeDb, { through: "0029" });
  assert.deepEqual(await catalog(db), initial);

  const broken = through(t, "0048");
  const file = join(broken, writers);
  writeFileSync(file, forwardSql + "\n--> statement-breakpoint\nSELECT 1/0;");
  await assert.rejects(runMigrations(db.runtimeDb, broken), sqlState("22012"));
  assert.deepEqual(await catalog(db), initial);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n, journal.entries.length - 1);
  await runMigrations(db.runtimeDb);
  const upgraded = await verifyLatest(db);
  assert.deepEqual(upgraded.filter(r => !r.prosecdef), initial.filter(r => !r.prosecdef));
  assert.deepEqual(upgraded.map(({ prosrc: _, ...metadata }) => metadata), initial.map(({ prosrc: _, ...metadata }) => metadata));
  await withSystemScope(db.runtimeDb, async tx => {
    await tx.execute(sql`
      INSERT INTO cdp_profiles(workspace_id,profile_id) SELECT id,uuidv7() FROM workspaces;
      INSERT INTO cdp_custom_object_types(workspace_id,slug,name) SELECT id,'visits','Visits' FROM workspaces;
      INSERT INTO cdp_custom_object_records(workspace_id,object_type_id,record_id,profile_id)
        SELECT workspace_id,object_type_id,'visit',profile_id
        FROM cdp_custom_object_types JOIN cdp_profiles USING(workspace_id)
    `);
  });
  await owner.query("CREATE TABLE cdp_klaviyo_test_jobs (bad_shape int)");
  await assert.rejects(runCdpMigrations(db.runtimeDb), sqlState("42P07"));
  assert.equal((await owner.query("SELECT * FROM cdp_schema_migrations")).rowCount, 7);
  assert.deepEqual(await verifyLatest(db), upgraded);
  await owner.query("DROP TABLE cdp_klaviyo_test_jobs");
  await runCdpMigrations(db.runtimeDb);
  await withSystemScope(db.runtimeDb, async tx => {
    const types = await tx.execute(sql`SELECT slug,has_profile_link FROM cdp_custom_object_types`);
    assert.deepEqual(types.rows, [{ slug: "visits", has_profile_link: true }]);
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
    await assert.rejects(tx.transaction(async sp => {
      await sp.execute(sql`SELECT * FROM public.archway_lookup_workspace(NULL)`);
    }), sqlState("22023"));
  });
});
