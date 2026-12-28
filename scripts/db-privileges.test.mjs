import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createDb, withWorkspaceScope } from '../packages/server/src/db/client.ts';
import { assertPrivilegeContract, readPrivilegeManifest, serializePrivilegeManifest } from './db-privileges.mjs';

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://postgres:dev@127.0.0.1:54418/postgres';
const setup = readFileSync(new URL('../deploy/single-host/setup-app-role.sql', import.meta.url), 'utf8');
const { sql } = createRequire(new URL('../packages/server/package.json', import.meta.url))('drizzle-orm');

test('privilege reader rejects catalog drift in a rolled-back transaction', async () => {
  const admin = createDb(adminUrl, { max: 1 });
  const name = `connections_drift_${randomBytes(6).toString('hex')}`;
  const extra = `connections_extra_${randomBytes(6).toString('hex')}`;
  let db, client, created = false, rolesAbsent = false, extraCreated = false;
  try {
    const info = await admin.pool.query("SELECT current_user AS owner, current_setting('server_version_num')::int AS version");
    const { owner, version } = info.rows[0];
    assert.ok(version >= 180000 && version < 190000);
    const existing = await admin.pool.query("SELECT rolname FROM pg_roles WHERE rolname IN ('connections_runtime', 'connections_worker')");
    assert.equal(existing.rowCount, 0, 'requires an isolated cluster without canonical roles');
    rolesAbsent = true;
    await admin.pool.query(`CREATE DATABASE ${name}`); created = true;
    const url = new URL(adminUrl); url.pathname = `/${name}`;
    db = createDb(url.toString(), { max: 1 });
    const passwords = [randomBytes(24).toString('hex'), randomBytes(24).toString('hex')];
    const env = { ...process.env, DATABASE_URL: url.toString(), CONNECTIONS_RUNTIME_PASSWORD: passwords[0], CONNECTIONS_WORKER_PASSWORD: passwords[1] };
    for (const cdp of [false, false, true, true]) {
      env.CONNECTIONS_CDP_ENABLED = cdp ? '1' : '0';
      const { stdout } = await promisify(execFile)(process.execPath, ['scripts/quickstart-db-init.mjs'], { env });
      assert.equal(JSON.parse(stdout).cdp_enabled, cdp);
      for (const [index, role] of ['connections_runtime', 'connections_worker'].entries()) {
        const loginUrl = new URL(url); loginUrl.username = role; loginUrl.password = passwords[index];
        const login = createDb(loginUrl.toString(), { max: 1 });
        try {
          const { rows: [identity] } = await login.pool.query("SELECT session_user, current_user, row_security_active('public.sources') AS rls");
          assert.deepEqual(identity, { session_user: role, current_user: role, rls: true });
          await assert.rejects(login.pool.query('CREATE TEMP TABLE denied_temp (id int)'), error => error.code === '42501');
          if (role === 'connections_runtime') {
            const a = randomUUID(), b = randomUUID(), sourceA = randomUUID(), sourceB = randomUUID();
            await db.pool.query("INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, 'A'), ($3, $4, 'B')", [a, a, b, b]);
            await withWorkspaceScope(login.db, a, tx => tx.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${sourceA}, ${a}, 'http', 'A')`));
            await withWorkspaceScope(login.db, b, async tx => {
              await tx.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${sourceB}, ${b}, 'http', 'B')`);
              const visible = await tx.execute(sql`SELECT id FROM sources WHERE id IN (${sourceA}, ${sourceB})`);
              assert.deepEqual(visible.rows, [{ id: sourceB }]);
              const changed = await tx.execute(sql`UPDATE sources SET name = 'wrong' WHERE id = ${sourceA} RETURNING id`);
              assert.equal(changed.rows.length, 0);
            });
            await assert.rejects(withWorkspaceScope(login.db, b, tx => tx.execute(sql`INSERT INTO sources (workspace_id, kind, name) VALUES (${a}, 'http', 'wrong')`)), error => (error.cause?.code ?? error.code) === '42501');
            assert.equal((await login.db.execute(sql`SELECT id FROM sources WHERE id = ${sourceA}`)).rows.length, 0);
            await assert.rejects(login.db.execute(sql`INSERT INTO sources (workspace_id, kind, name) VALUES (${a}, 'http', 'unscoped')`), error => (error.cause?.code ?? error.code) === '42501');
            await withWorkspaceScope(login.db, a, async tx => {
              assert.deepEqual((await tx.execute(sql`SELECT name FROM sources WHERE id = ${sourceA}`)).rows, [{ name: 'A' }]);
            });
          }
        } finally { await login.pool.end(); }
      }
    }
    await admin.pool.query(`CREATE ROLE ${extra} NOLOGIN`); extraCreated = true;
    client = await db.pool.connect();
    const read = () => readPrivilegeManifest(client, owner);
    const baseline = await read();
    assertPrivilegeContract(baseline);
    const serialized = serializePrivilegeManifest(baseline);
    const mutations = [
      ['owner', `ALTER TABLE public.sources OWNER TO ${extra}`],
      ['membership', `GRANT ${extra} TO connections_runtime`],
      ['TEMP', `GRANT TEMP ON DATABASE ${name} TO connections_runtime`],
      ['view grant', 'GRANT UPDATE ON public.cdp_effective_consent TO connections_runtime'],
      ['table grant', 'GRANT TRUNCATE ON public.sources TO connections_runtime'],
      ['column grant', 'GRANT REFERENCES (id) ON public.sources TO connections_runtime'],
      ['missing grant', 'REVOKE INSERT ON public.sources FROM connections_runtime'],
      ['default ACL', 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT TRUNCATE ON TABLES TO connections_runtime'],
      ['FORCE RLS', 'ALTER TABLE public.sources NO FORCE ROW LEVEL SECURITY'],
      ['definer path', "ALTER FUNCTION public.archway_lookup_workspace(text) SET search_path = public"],
      ['PUBLIC execute', 'GRANT EXECUTE ON FUNCTION public.archway_lookup_workspace(text) TO PUBLIC'],
    ];
    for (const [label, sql] of mutations) {
      await client.query('BEGIN');
      try {
        await client.query(sql);
        const changed = await read();
        assert.notEqual(serializePrivilegeManifest(changed), serialized, `${label} must change the manifest`);
        assert.throws(() => assertPrivilegeContract(changed), /Privilege contract/, `${label} must violate the contract`);
      } finally {
        await client.query('ROLLBACK');
      }
      assert.equal(serializePrivilegeManifest(await read()), serialized, `${label} rollback must restore the manifest`);
    }

    // The setup invoker and database owner can be different creators on single-host installs.
    await client.query('BEGIN');
    try {
      await client.query(`ALTER ROLE ${extra} SUPERUSER`);
      await client.query(`SET ROLE ${extra}`);
      await client.query(setup);
      await client.query('CREATE TABLE public.future_invoker (id int)');
      await client.query('CREATE SEQUENCE public.future_invoker_seq');
      await client.query('CREATE VIEW public.future_invoker_view AS SELECT id FROM public.future_invoker');
      await client.query('RESET ROLE');
      await client.query('CREATE TABLE public.future_owner (id int)');
      await client.query('CREATE SEQUENCE public.future_owner_seq');
      await client.query('CREATE VIEW public.future_owner_view AS SELECT id FROM public.future_owner');
      for (const creator of ['owner', 'invoker']) {
        for (const role of ['connections_runtime', 'connections_worker']) {
          const { rows: [access] } = await client.query(`SELECT
            has_table_privilege($1, $2, 'INSERT') AS table_insert,
            has_sequence_privilege($1, $3, 'USAGE') AS sequence_usage,
            has_sequence_privilege($1, $3, 'SELECT') AS sequence_select,
            has_table_privilege($1, $4, 'INSERT') AS view_insert`,
          [role, `public.future_${creator}`, `public.future_${creator}_seq`, `public.future_${creator}_view`]);
          assert.deepEqual(access, { table_insert: true, sequence_usage: true, sequence_select: true, view_insert: true });
        }
      }
      await client.query(setup);
      for (const creator of ['owner', 'invoker']) {
        for (const role of ['connections_runtime', 'connections_worker']) {
          const { rows: [access] } = await client.query("SELECT has_table_privilege($1, $2, 'SELECT') AS can_select, has_table_privilege($1, $2, 'INSERT') AS can_insert", [role, `public.future_${creator}_view`]);
          assert.deepEqual(access, { can_select: true, can_insert: false });
        }
      }
    } finally {
      await client.query('RESET ROLE');
      await client.query('ROLLBACK');
    }
    assert.equal(serializePrivilegeManifest(await read()), serialized, 'future-object probes must leave no drift');
  } finally {
    client?.release();
    await db?.pool.end();
    if (created) await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    if (rolesAbsent) await admin.pool.query('DROP ROLE IF EXISTS connections_runtime, connections_worker');
    if (extraCreated) await admin.pool.query(`DROP ROLE ${extra}`);
    await admin.pool.end();
  }
});
