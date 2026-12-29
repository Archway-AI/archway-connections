// Wave 2E Live PostgreSQL 18 Behavioral & Catalog Verification Gate:
//   - P1 #1: Nested savepoint isolation & unconditional GUC restoration (including empty strings ''),
//            same-scope reuse, unsafe cross-workspace / escalation rejection, single-backend pooling,
//            and dollar-quote-safe SQL statement splitting.
//   - P1 #2: Conflict-rejecting dual-GUC helpers `archway_workspace_id()` & `archway_is_system_scope()`,
//            strict truth-table enforcement (22023 on conflict, 22P02 on malformed UUID),
//            wrong-role escalation denial for `connections_runtime` vs `connections_worker`,
//            and zero GUC leakage from `SECURITY DEFINER` pre-auth lookup functions.
//   - P1 #3: Least-privilege `setup-app-role.sql` & `compose.quickstart.yml` role posture +
//            core-only, core+CDP, and core->CDP upgrade bootstrap replay preserving canonical
//            helper policies, FORCE RLS, and 100% table comment coverage.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import pg from "pg";
import {
  createDb,
  type Db,
  type DbTx,
  runCdpMigrations,
  runMigrations,
  runWithSystemScope,
  splitSqlStatements,
  withScopedClient,
  withSystemScope,
  withWorkspaceScope,
} from "../src/db/client.ts";
import { lookupWorkspacesByRef } from "../src/db/preauth-lookups.ts";
import { createTestDb, TEST_OWNER_PASSWORD, TEST_OWNER_ROLE } from "./helpers.ts";
import { composeLogins, preflight, smoke } from "./privilege-smoke.ts";
import { cleanup } from "../../../scripts/privilege-fixture.mjs";

const SETUP_APP_ROLE_SQL = readFileSync(
  new URL("../../../deploy/single-host/setup-app-role.sql", import.meta.url),
  "utf8",
);
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";

const sqlState = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};

async function assertScope(tx: DbTx, workspace: string, system: string) {
  const result = await tx.execute(sql`
    SELECT COALESCE(current_setting('app.workspace_id', true), '') AS workspace,
           COALESCE(current_setting('app.system_scope', true), '') AS system,
           COALESCE(current_setting('archway.workspace_id', true), '') AS legacy_ws,
           COALESCE(current_setting('archway.system_scope', true), '') AS legacy_sys
  `);
  assert.deepEqual(result.rows[0], { workspace, system, legacy_ws: "", legacy_sys: "" });
}

function roleUrl(baseUrl: string, role: string, password: string): string {
  const u = new URL(baseUrl);
  u.username = role;
  u.password = password;
  return u.toString();
}

async function provisionAliases(pool: pg.Pool, runtime: string, worker: string, owned: string[]) {
  for (const role of [runtime, worker]) {
    await pool.query(`CREATE ROLE ${role} NOINHERIT`);
    owned.push(role);
  }
  try {
    await pool.query("CREATE ROLE connections_worker NOLOGIN NOINHERIT");
    owned.push("connections_worker");
  } catch (error) {
    if ((error as pg.DatabaseError).code !== "42710") throw error;
  }
  await pool.query(`GRANT connections_worker TO ${worker}`);
  return SETUP_APP_ROLE_SQL.replaceAll("connections_runtime", runtime).replaceAll("connections_worker", worker);
}

async function dropAliases(owned: string[]) {
  const admin = new pg.Pool({ connectionString: ADMIN_URL, max: 1 });
  await cleanup([...owned.map(role => () => admin.query(`DROP ROLE ${role}`)), () => admin.end()]);
}

describe("PostgreSQL 18 Wave 2B/2E behavioral & catalog contract gate", () => {
  it("splits dollar-quoted PL/pgSQL functions, strings, identifiers, and nested comments safely", () => {
    const sample = `
      -- Leading comment with semicolon; ignored
      CREATE TABLE foo (id int, label text DEFAULT 'a; b''c');
      /* Outer comment; /* nested comment; */ still comment; */
      CREATE FUNCTION fn_a() RETURNS text LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('ch', 'semi;colon');
        RETURN 'ok;done';
      END;
      $$;
      CREATE FUNCTION fn_b() RETURNS text LANGUAGE plpgsql AS $body$
      DECLARE
        x text := E'escaped\\'; semi';
        "col;name" text := 'v';
      BEGIN
        RETURN x || "col;name";
      END;
      $body$;
      -- Trailing comment only;
    `;
    const stmts = splitSqlStatements(sample);
    assert.equal(stmts.length, 3);
    assert.match(stmts[0]!, /CREATE TABLE foo/);
    assert.match(stmts[1]!, /CREATE FUNCTION fn_a\(\)[\s\S]*END;\s*\$\$/);
    assert.match(stmts[2]!, /CREATE FUNCTION fn_b\(\)[\s\S]*END;\s*\$body\$/);
  });

  describe("live PG18 RLS helpers, nested savepoint restoration, and role separation", () => {
    let t: Awaited<ReturnType<typeof createTestDb>>;
    let runtimeRole: string;
    let workerRole: string;
    let runtimeConn: ReturnType<typeof createDb>;
    let workerConn: ReturnType<typeof createDb>;
    const aliases: string[] = [];
    let wsA: string;
    let wsB: string;
    let srcA: string;
    let srcB: string;

    before(async () => {
      t = await createTestDb({ cdpEnabled: true });
      runtimeRole = `connections_gate_rt_${randomBytes(5).toString("hex")}`;
      workerRole = `connections_gate_wk_${randomBytes(5).toString("hex")}`;
      const runtimePassword = randomBytes(16).toString("hex");
      const workerPassword = randomBytes(16).toString("hex");

      await t.pool.query(await provisionAliases(t.pool, runtimeRole, workerRole, aliases));
      await t.pool.query(`ALTER ROLE ${runtimeRole} PASSWORD '${runtimePassword}'`);
      await t.pool.query(`ALTER ROLE ${workerRole} PASSWORD '${workerPassword}'`);
      runtimeConn = createDb(roleUrl(t.url, runtimeRole, runtimePassword), { max: 1 });
      workerConn = createDb(roleUrl(t.url, workerRole, workerPassword), { max: 1 });
      await preflight(runtimeConn.pool, runtimeRole);
      await preflight(workerConn.pool, workerRole);

      wsA = randomUUID();
      wsB = randomUUID();
      srcA = randomUUID();
      srcB = randomUUID();

      await t.pool.query(
        "INSERT INTO workspaces (id, slug, name) VALUES ($1, 'gate-a', 'Gate A'), ($2, 'gate-b', 'Gate B')",
        [wsA, wsB],
      );
      await t.pool.query(
        "INSERT INTO sources (id, workspace_id, kind, name) VALUES ($1, $2, 'http', 'src-a'), ($3, $4, 'http', 'src-b')",
        [srcA, wsA, srcB, wsB],
      );
    });

    after(async () => {
      await cleanup([
        async () => runtimeConn?.pool.end(),
        async () => workerConn?.pool.end(),
        async () => t?.drop(),
        () => dropAliases(aliases),
      ]);
    });

    it("verifies PG18 helper function attributes (STABLE, SECURITY INVOKER, PARALLEL RESTRICTED, pinned search_path)", async () => {
      for (const [pool, worker, owner] of [
        [runtimeConn.pool, false, false],
        [workerConn.pool, true, false],
        [t.runtimePool, false, true],
      ] as const) {
        const { rows: [role] } = await pool.query(`
          SELECT current_setting('server_version_num')::int BETWEEN 180000 AND 189999 AS pg18,
            rolsuper, rolbypassrls, pg_has_role(current_user, 'connections_worker', 'MEMBER') AS worker,
            oid = (SELECT datdba FROM pg_database WHERE datname = current_database()) AS db_owner,
            oid = (SELECT relowner FROM pg_class WHERE oid = 'public.sources'::regclass) AS table_owner
          FROM pg_roles WHERE rolname = current_user`);
        assert.deepEqual(role, { pg18: true, rolsuper: false, rolbypassrls: false, worker, db_owner: owner, table_owner: owner });
      }
      const { rows } = await t.pool.query<{
        proname: string;
        provolatile: string;
        prosecdef: boolean;
        proparallel: string;
        proconfig: string[] | null;
      }>(`
        SELECT p.proname, p.provolatile, p.prosecdef, p.proparallel, p.proconfig
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN ('archway_workspace_id', 'archway_is_system_scope')
        ORDER BY p.proname
      `);
      assert.deepEqual(rows, [
        {
          proname: "archway_is_system_scope",
          provolatile: "s",
          prosecdef: false,
          proparallel: "r",
          proconfig: ["search_path=pg_catalog"],
        },
        {
          proname: "archway_workspace_id",
          provolatile: "s",
          prosecdef: false,
          proparallel: "r",
          proconfig: ["search_path=pg_catalog"],
        },
      ]);

      // Narrow SECURITY DEFINER lookup functions must pin search_path=pg_catalog and never grant EXECUTE to PUBLIC.
      const lookupRes = await t.pool.query<{
        proname: string;
        prosecdef: boolean;
        proconfig: string[] | null;
        public_exec: boolean;
        runtime_exec: boolean;
        worker_exec: boolean;
      }>(`
        SELECT
          p.proname,
          p.prosecdef,
          p.proconfig,
          pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
          pg_catalog.has_function_privilege($1, p.oid, 'EXECUTE') AS runtime_exec,
          pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE') AS worker_exec
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN (
            'archway_lookup_workspace',
            'archway_list_workspaces',
            'archway_create_workspace',
            'archway_lookup_source_by_key_hash',
            'archway_lookup_engine_source_by_shop',
            'archway_lookup_source_by_id',
            'archway_lookup_link_domain_config',
            'archway_lookup_short_link',
            'archway_lookup_shopify_shop_workspace'
          )
        ORDER BY p.proname
      `, [runtimeRole, workerRole]);
      assert.equal(lookupRes.rows.length, 9);
      for (const fn of lookupRes.rows) {
        assert.equal(fn.runtime_exec, true);
        assert.equal(fn.worker_exec, true);
        assert.equal(fn.prosecdef, true, `${fn.proname} must be SECURITY DEFINER`);
        assert.equal(fn.public_exec, false, `${fn.proname} must not grant EXECUTE to PUBLIC`);
        assert.equal(fn.runtime_exec, true, `${fn.proname} must be executable by runtime`);
        assert.equal(fn.worker_exec, true, `${fn.proname} must be executable by worker`);
        assert.ok(
          fn.proconfig?.includes("search_path=pg_catalog"),
          `${fn.proname} must pin search_path=pg_catalog`,
        );
      }
    });

    it("unconditionally restores empty GUCs on nested savepoint RELEASE and rollback (Astra 6.3 nested-scope trap)", async () => {
      // 1. Unscoped outer tx -> nested withWorkspaceScope(tx, wsA) succeeds (RELEASE SAVEPOINT) -> outer tx MUST stay fail-closed (0 rows!).
      await runtimeConn.db.transaction(async (outerTx) => {
        const beforeInner = await outerTx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM sources`);
        assert.equal(beforeInner.rows[0]!.n, 0);

        const innerSeen = await withWorkspaceScope(outerTx, wsA, async (innerTx) => {
          await assertScope(innerTx, wsA, "0");
          const rows = await innerTx.execute<{ id: string }>(sql`SELECT id FROM sources`);
          return rows.rows.map((r) => r.id);
        });
        assert.deepEqual(innerSeen, [srcA]);

        await assertScope(outerTx, "", "");
        const afterRelease = await outerTx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM sources`);
        assert.equal(afterRelease.rows[0]!.n, 0, "outer unscoped tx leaked inner workspace scope after RELEASE SAVEPOINT");

        // 2. Nested savepoint rollback also preserves outer unscoped state and rolls back inner DML.
        const tempSrc = randomUUID();
        await assert.rejects(
          withWorkspaceScope(outerTx, wsA, async (innerTx) => {
            await innerTx.execute(
              sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${tempSrc}, ${wsA}, 'http', 'rolled-back')`,
            );
            throw new Error("nested savepoint abort");
          }),
          /nested savepoint abort/,
        );

        await assertScope(outerTx, "", "");
        const afterRollback = await outerTx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM sources`);
        assert.equal(afterRollback.rows[0]!.n, 0);
        const checkTemp = await withWorkspaceScope(outerTx, wsA, async (innerTx) => {
          const r = await innerTx.execute<{ id: string }>(sql`SELECT id FROM sources WHERE id = ${tempSrc}`);
          return r.rows;
        });
        assert.deepEqual(checkTemp, [], "rolled-back nested insert must not persist");
      });

      // 3. Same-scope reuse, unsafe cross-workspace rejection, and workspace->system escalation rejection.
      await withWorkspaceScope(runtimeConn.db, wsA, async (outerTx) => {
        await assertScope(outerTx, wsA, "0");
        const outerXid = (await outerTx.execute<{ xid: string }>(sql`SELECT txid_current()::text AS xid`)).rows[0]!.xid;
        const innerXid = await withWorkspaceScope(outerTx, wsA, async (reusedTx) => {
          await assertScope(reusedTx, wsA, "0");
          const r = await reusedTx.execute<{ id: string; xid: string }>(
            sql`SELECT id, txid_current()::text AS xid FROM sources`,
          );
          assert.deepEqual(r.rows.map((x) => x.id), [srcA]);
          return r.rows[0]!.xid;
        });
        assert.equal(innerXid, outerXid, "same-scope nesting must reuse the active transaction");

        await assert.rejects(
          withWorkspaceScope(outerTx, wsB, async () => {}),
          /cannot switch to a different workspace/,
        );
        await assert.rejects(
          withSystemScope(outerTx, async () => {}),
          /cannot escalate an active workspace-scoped transaction/,
        );
      });

      // Reuse the same backend across a timeout, another workspace, and an unscoped read.
      const pidA = await withWorkspaceScope(runtimeConn.db, wsA, async (tx) => {
        const r = await tx.execute<{ id: string; pid: number }>(sql`SELECT id, pg_backend_pid() AS pid FROM sources`);
        assert.deepEqual(r.rows.map((x) => x.id), [srcA]);
        return r.rows[0]!.pid;
      });
      await assert.rejects(withWorkspaceScope(runtimeConn.db, wsA, async tx => {
        const current = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
        assert.equal(current.rows[0]!.pid, pidA);
        await tx.execute(sql`SET LOCAL statement_timeout = '50ms'`);
        await tx.execute(sql`SELECT pg_sleep(5)`);
      }), err => sqlState(err) === "57014");
      await runtimeConn.db.transaction(tx => assertScope(tx, "", ""));
      const pidB = await withWorkspaceScope(runtimeConn.db, wsB, async (tx) => {
        const r = await tx.execute<{ id: string; pid: number }>(sql`SELECT id, pg_backend_pid() AS pid FROM sources`);
        assert.deepEqual(r.rows.map((x) => x.id), [srcB]);
        return r.rows[0]!.pid;
      });
      const unscopedAfter = (
        await runtimeConn.db.execute<{ n: number; pid: number }>(
          sql`SELECT count(*)::int AS n, pg_backend_pid() AS pid FROM sources`,
        )
      ).rows[0]!;
      assert.equal(pidA, pidB);
      assert.equal(unscopedAfter.pid, pidA);
      assert.equal(unscopedAfter.n, 0);
    });

    it("binds only canonical worker settings and rejects mixed outer or inner transactions", async () => {
      await withSystemScope(workerConn.db, async tx => {
        await assertScope(tx, "", "1");
        await withWorkspaceScope(tx, wsB, inner => assertScope(inner, wsB, "0"));
        await assertScope(tx, "", "1");
      });

      const incompatible = (err: unknown) => sqlState(err) === "22023";
      const unexpected = async () => assert.fail("mixed scope reached callback");
      await withWorkspaceScope(runtimeConn.db, wsA, async outer => {
        await outer.execute(sql`SET LOCAL archway.system_scope = '0'`);
        await assert.rejects(withWorkspaceScope(outer, wsA, unexpected), incompatible);
        const prior = await outer.execute(sql`SELECT current_setting('archway.system_scope') AS system`);
        assert.equal(prior.rows[0]!.system, "0");
        await outer.execute(sql`SET LOCAL archway.system_scope = ''`);
        await assertScope(outer, wsA, "0");
      });
      await withSystemScope(workerConn.db, async outer => {
        await outer.execute(sql`SELECT set_config('archway.workspace_id', ${wsB}, true)`);
        await assert.rejects(withSystemScope(outer, unexpected), incompatible);
        const prior = await outer.execute(sql`SELECT current_setting('archway.workspace_id') AS workspace`);
        assert.equal(prior.rows[0]!.workspace, wsB);
        await outer.execute(sql`SET LOCAL archway.workspace_id = ''`);
        await assertScope(outer, "", "1");
      });
      for (const [key, value] of [["archway.workspace_id", wsA], ["archway.system_scope", "0"], ["archway.system_scope", "1"]] as const) {
        await workerConn.db.transaction(async outer => {
          await outer.execute(sql`SELECT set_config(${key}, ${value}, true)`);
          await assert.rejects(withWorkspaceScope(outer, wsA, unexpected), incompatible);
          await assert.rejects(withSystemScope(outer, unexpected), incompatible);
          const after = await outer.execute(sql`SELECT current_setting(${key}) AS prior`);
          assert.equal(after.rows[0]!.prior, value);
        });

        await workerConn.db.transaction(async outer => {
          await assert.rejects(withWorkspaceScope(outer, wsA, async inner => {
            await inner.execute(sql`SELECT set_config(${key}, ${value}, true)`);
          }), incompatible);
          await assertScope(outer, "", "");
        });

        // Session defaults on an idle backend must fail before the scoped transaction invokes user code.
        await workerConn.pool.query("SELECT set_config($1, $2, false)", [key, value]);
        try {
          await assert.rejects(withSystemScope(workerConn.db, unexpected), incompatible);
          await workerConn.pool.query("SELECT set_config($1, $2, false)", [key, value]);
          await assert.rejects(runWithSystemScope(async () => workerConn.db.execute(sql`SELECT 1`)), incompatible);
          await workerConn.pool.query("SELECT set_config($1, $2, false)", [key, value]);
          await assert.rejects(withScopedClient(workerConn.db, { kind: "workspace", workspaceId: wsB }, unexpected), incompatible);
        } finally {
          await workerConn.pool.query("SELECT set_config($1, '', false)", [key]);
        }
      }
    });

    it("restores the caller after success, miss and SQL errors in all nine canonical pre-auth routines", async () => {
      await runtimeConn.db.transaction(async tx => {
        await tx.execute(sql`SAVEPOINT fixtures`);
        await tx.execute(sql`SELECT set_config('app.workspace_id', ${wsB}, true), set_config('app.system_scope', '0', true)`);
        await tx.execute(sql`UPDATE workspaces SET shop_domain = 'gate.example' WHERE id = ${wsB}`);
        await tx.execute(sql`UPDATE sources SET kind = 'engine', key_hash = 'fixture', hmac_secret_sealed = 'fixture' WHERE id = ${srcB}`);
        await tx.execute(sql`INSERT INTO link_domain_configs (workspace_id, custom_domain, domain_verified_at)
          VALUES (${wsB}, 'links.example', now())`);
        await tx.execute(sql`INSERT INTO short_links (workspace_id, code, target_url) VALUES (${wsB}, 'gate', 'https://gate.example/')`);
        await tx.execute(sql`INSERT INTO shopify_shops (workspace_id, shop_id, source_id, installation_generation)
          VALUES (${wsB}, 'gate', ${srcB}, 1)`);
        await tx.execute(sql`SELECT set_config('app.workspace_id', ${wsA}, true)`);

        const lookups = [
          [sql`archway_lookup_workspace('gate-b')`, sql`archway_lookup_workspace(NULL)`],
          [sql`archway_list_workspaces(ARRAY[${wsB}::uuid])`, sql`archway_list_workspaces('{}')`],
          [sql`archway_create_workspace('gate-c', 'Gate C')`, sql`archway_create_workspace('gate-b', 'duplicate')`],
          [sql`archway_lookup_source_by_key_hash('fixture', true)`, sql`archway_lookup_source_by_key_hash(NULL)`],
          [sql`archway_lookup_engine_source_by_shop('gate.example')`, sql`archway_lookup_engine_source_by_shop(NULL)`],
          [sql`archway_lookup_source_by_id(${srcB})`, sql`archway_lookup_source_by_id(NULL)`],
          [sql`archway_lookup_link_domain_config('links.example')`, sql`archway_lookup_link_domain_config(NULL)`],
          [sql`archway_lookup_short_link('gate')`, sql`archway_lookup_short_link(NULL)`],
          [sql`archway_lookup_shopify_shop_workspace('gate')`, sql`archway_lookup_shopify_shop_workspace(NULL)`],
        ] as const;

        for (const [hit, miss] of lookups) {
          // row_security=off forces the NOBYPASSRLS definer's protected query to fail inside its exception handler.
          await assert.rejects(tx.transaction(async sp => {
            await sp.execute(sql`SET LOCAL row_security = off`);
            await sp.execute(sql`SELECT * FROM public.${hit}`);
          }), err => sqlState(err) === "42501");
          await assertScope(tx, wsA, "0");

          for (const [key, value] of [["archway.workspace_id", wsA], ["archway.system_scope", "0"]] as const) {
            await assert.rejects(tx.transaction(async sp => {
              await sp.execute(sql`SELECT set_config(${key}, ${value}, true)`);
              await sp.execute(sql`SELECT * FROM public.${hit}`);
            }), err => sqlState(err) === "22023");
            await assertScope(tx, wsA, "0");
          }

          const found = await tx.execute(sql`SELECT * FROM public.${hit}`);
          assert.equal(found.rowCount, 1);
          await assertScope(tx, wsA, "0");
          const empty = await tx.execute(sql`SELECT * FROM public.${miss}`);
          if (empty.rows.length) {
            // Shopify's scalar UUID result represents a miss as one NULL.
            assert.deepEqual(empty.rows, [{ archway_lookup_shopify_shop_workspace: null }]);
          }
          await assertScope(tx, wsA, "0");
        }
        assert.deepEqual((await tx.execute(sql`SELECT id FROM sources`)).rows, [{ id: srcA }]);
        await tx.execute(sql`ROLLBACK TO SAVEPOINT fixtures`);
      });
    });

    it("enforces conflict-rejecting dual-GUC truth tables for archway_workspace_id() and archway_is_system_scope()", async () => {
      const client = await runtimeConn.pool.connect();
      try {
        // 1. Both empty -> NULL (fail-closed)
        await client.query("BEGIN");
        const emptyRes = await client.query<{ ws: string | null; n: number }>(
          "SELECT public.archway_workspace_id() AS ws, (SELECT count(*)::int FROM sources) AS n",
        );
        assert.deepEqual(emptyRes.rows[0], { ws: null, n: 0 });
        await client.query("ROLLBACK");

        // 2. Canonical-only -> wsA
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.workspace_id', $1, true)", [wsA]);
        const appOnly = await client.query<{ id: string }>("SELECT id FROM sources");
        assert.deepEqual(appOnly.rows.map((r) => r.id), [srcA]);
        await client.query("ROLLBACK");

        // 3. Legacy-only -> wsA
        await client.query("BEGIN");
        await client.query("SELECT set_config('archway.workspace_id', $1, true)", [wsA]);
        const legacyOnly = await client.query<{ id: string }>("SELECT id FROM sources");
        assert.deepEqual(legacyOnly.rows.map((r) => r.id), [srcA]);
        await client.query("ROLLBACK");

        // 4. Both populated and equal (case-insensitive UUID match) -> wsA
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.workspace_id', $1, true), set_config('archway.workspace_id', $2, true)", [
          wsA.toLowerCase(),
          wsA.toUpperCase(),
        ]);
        const bothEqual = await client.query<{ id: string }>("SELECT id FROM sources");
        assert.deepEqual(bothEqual.rows.map((r) => r.id), [srcA]);
        await client.query("ROLLBACK");

        // 5. Conflicting canonical vs legacy workspace GUCs -> REJECT with 22023 (NO silent COALESCE!)
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.workspace_id', $1, true), set_config('archway.workspace_id', $2, true)", [
          wsA,
          wsB,
        ]);
        await assert.rejects(
          client.query("SELECT id FROM sources"),
          (err) => sqlState(err) === "22023",
          "conflicting workspace GUCs must raise SQLSTATE 22023",
        );
        await client.query("ROLLBACK");

        // 6. Malformed canonical with valid legacy -> REJECT with 22P02
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.workspace_id', 'not-a-uuid', true), set_config('archway.workspace_id', $1, true)", [
          wsA,
        ]);
        await assert.rejects(
          client.query("SELECT id FROM sources"),
          (err) => sqlState(err) === "22P02",
          "malformed app.workspace_id must raise SQLSTATE 22P02",
        );
        await client.query("ROLLBACK");

        // 7. Valid canonical with malformed legacy -> REJECT with 22P02 (COALESCE must never mask invalid legacy)
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.workspace_id', $1, true), set_config('archway.workspace_id', 'not-a-uuid', true)", [
          wsA,
        ]);
        await assert.rejects(
          client.query("SELECT id FROM sources"),
          (err) => sqlState(err) === "22P02",
          "malformed archway.workspace_id must raise SQLSTATE 22P02",
        );
        await client.query("ROLLBACK");

        // 8. Conflicting system scope GUCs ('1' vs '0' and '0' vs '1') -> REJECT with 22023
        for (const [appSys, legacySys] of [
          ["1", "0"],
          ["0", "1"],
          ["true", ""],
          ["", "true"],
        ] as const) {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.system_scope', $1, true), set_config('archway.system_scope', $2, true)", [
            appSys,
            legacySys,
          ]);
          await assert.rejects(
            client.query("SELECT public.archway_is_system_scope()"),
            (err) => sqlState(err) === "22023",
            `invalid/conflicting system scope (${appSys}, ${legacySys}) must raise SQLSTATE 22023`,
          );
          await client.query("ROLLBACK");
        }
      } finally {
        try { await client.query("ROLLBACK"); } finally { client.release(); }
      }
    });

    it("denies cross-workspace escalation when connections_runtime sets app.system_scope='1', while authorizing connections_worker", async () => {
      // 1. Wrong-role escalation attempt as least-privilege runtime role:
      const escalated = randomUUID();
      const rtClient = await runtimeConn.pool.connect();
      try {
        await rtClient.query("BEGIN");
        await rtClient.query("SET LOCAL app.system_scope = '1'");
        const check = await rtClient.query<{ sys_ok: boolean; src_count: number; ws_count: number }>(`
          SELECT
            public.archway_is_system_scope() AS sys_ok,
            (SELECT count(*)::int FROM public.sources) AS src_count,
            (SELECT count(*)::int FROM public.workspaces) AS ws_count
        `);
        assert.deepEqual(check.rows[0], { sys_ok: false, src_count: 0, ws_count: 0 });
        await assert.rejects(
          rtClient.query("INSERT INTO public.sources (id, workspace_id, kind, name) VALUES ($1, $2, 'http', 'escalated')", [
            escalated,
            wsA,
          ]),
          (err) => sqlState(err) === "42501",
        );
      } finally {
        try { await rtClient.query("ROLLBACK"); } finally { rtClient.release(); }
      }
      await withWorkspaceScope(runtimeConn.db, wsA, async tx => {
        assert.deepEqual((await tx.execute(sql`SELECT id FROM sources WHERE id = ${escalated}`)).rows, []);
      });

      // 2. Authorized connections_worker role: fail-closed when unscoped, succeeds when opting into app.system_scope='1'.
      const wkClient = await workerConn.pool.connect();
      try {
        await wkClient.query("BEGIN");
        const unscoped = await wkClient.query<{ sys_ok: boolean; src_count: number }>(
          "SELECT public.archway_is_system_scope() AS sys_ok, (SELECT count(*)::int FROM public.sources) AS src_count",
        );
        assert.deepEqual(unscoped.rows[0], { sys_ok: false, src_count: 0 });

        await wkClient.query("SET LOCAL app.system_scope = '1'");
        const optedIn = await wkClient.query<{ sys_ok: boolean; src_count: number; ws_count: number }>(`
          SELECT
            public.archway_is_system_scope() AS sys_ok,
            (SELECT count(*)::int FROM public.sources) AS src_count,
            (SELECT count(*)::int FROM public.workspaces) AS ws_count
        `);
        assert.deepEqual(optedIn.rows[0], { sys_ok: true, src_count: 2, ws_count: 2 });
        await wkClient.query("ROLLBACK");

        await wkClient.query("BEGIN");
        await wkClient.query("SET LOCAL archway.system_scope = '1'");
        const legacyOnly = await wkClient.query("SELECT count(*)::int AS n FROM public.sources");
        assert.deepEqual(legacyOnly.rows, [{ n: 2 }]);
        await wkClient.query("ROLLBACK");
      } finally {
        try { await wkClient.query("ROLLBACK"); } finally { wkClient.release(); }
      }

      // 3. Narrow SECURITY DEFINER pre-auth lookup preserves scope for the runtime caller.
      await withWorkspaceScope(runtimeConn.db, wsA, async tx => {
        const lookedUp = await lookupWorkspacesByRef(tx, "gate-a");
        assert.equal(lookedUp[0]?.id, wsA);
        await assertScope(tx, wsA, "0");
      });

      for (const conn of [workerConn, runtimeConn]) {
        await conn.db.transaction(async (tx) => {
          const lookedUp = await lookupWorkspacesByRef(tx, "gate-a");
          assert.equal(lookedUp.length, 1);
          assert.equal(lookedUp[0]!.id, wsA);
          const afterLookup = await tx.execute<{ sys_ok: boolean; app_sys: string | null; legacy_sys: string | null; src_count: number }>(sql`
            SELECT
              public.archway_is_system_scope() AS sys_ok,
              current_setting('app.system_scope', true) AS app_sys,
              COALESCE(current_setting('archway.system_scope', true), '') AS legacy_sys,
              (SELECT count(*)::int FROM public.sources) AS src_count
          `);
          assert.deepEqual(afterLookup.rows[0], {
            sys_ok: false,
            app_sys: "",
            legacy_sys: "",
            src_count: 0,
          });
        });
      }
    });

    it("cancels a blocked runtime query on a replacement connection within the smoke deadline", { timeout: 60_000 }, async () => {
      const blocker = await t.pool.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query("LOCK TABLE public.sources IN ACCESS EXCLUSIVE MODE");
        const client = await runtimeConn.pool.connect();
        client.release(true);
        await assert.rejects(runtimeConn.pool.query("SELECT 1 FROM public.sources"), {
          code: "57014",
          message: /statement timeout/,
        });
      } finally {
        blocker.release(true);
      }
    });
  });

  it("preserves canonical helper policies, FORCE RLS, and 100% table comments across core-only, core+CDP, and core->CDP upgrade", async (ctx) => {
    const assertCatalogCanonical = async (pool: pg.Pool, phase: string, minProtectedTables: number) => {
      // 1. Every public table (except cdp_schema_migrations) has ENABLE + FORCE RLS and canonical helper policy.
      const policyRes = await pool.query<{
        tablename: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        policyname: string | null;
        qual: string | null;
        with_check: string | null;
      }>(`
        SELECT
          t.tablename,
          c.relrowsecurity,
          c.relforcerowsecurity,
          p.policyname,
          p.qual,
          p.with_check
        FROM pg_catalog.pg_tables t
        JOIN pg_catalog.pg_class c ON c.relname = t.tablename
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
        LEFT JOIN pg_catalog.pg_policies p
          ON p.schemaname = 'public' AND p.tablename = t.tablename AND p.policyname = 'archway_workspace_isolation'
        WHERE t.schemaname = 'public'
          AND t.tablename <> 'cdp_schema_migrations'
        ORDER BY t.tablename
      `);
      assert.ok(
        policyRes.rows.length >= minProtectedTables,
        `[${phase}] expected at least ${minProtectedTables} tables, got ${policyRes.rows.length}`,
      );
      for (const row of policyRes.rows) {
        assert.equal(row.relrowsecurity, true, `[${phase}] RLS disabled on ${row.tablename}`);
        assert.equal(row.relforcerowsecurity, true, `[${phase}] FORCE RLS disabled on ${row.tablename}`);
        assert.equal(row.policyname, "archway_workspace_isolation", `[${phase}] missing policy on ${row.tablename}`);
        for (const [label, expr] of [
          ["USING", row.qual],
          ["WITH CHECK", row.with_check],
        ] as const) {
          assert.ok(expr, `[${phase}] missing ${label} expression on ${row.tablename}`);
          assert.ok(
            expr.includes("archway_workspace_id()") && expr.includes("archway_is_system_scope()"),
            `[${phase}] ${row.tablename} ${label} must use canonical helpers, got: ${expr}`,
          );
          assert.ok(
            !expr.includes("current_setting("),
            `[${phase}] ${row.tablename} ${label} regressed to raw current_setting(): ${expr}`,
          );
        }
      }

      // 2. `public.archway_apply_workspace_rls()` itself must NOT have regressed to `0027` raw current_setting().
      const fnDef = (
        await pool.query<{ def: string }>(
          "SELECT pg_catalog.pg_get_functiondef('public.archway_apply_workspace_rls()'::regprocedure) AS def",
        )
      ).rows[0]!.def;
      assert.ok(fnDef.includes("archway_workspace_id()"), `[${phase}] archway_apply_workspace_rls regressed`);
      assert.ok(fnDef.includes("archway_is_system_scope()"), `[${phase}] archway_apply_workspace_rls regressed`);
      assert.ok(!fnDef.includes("current_setting("), `[${phase}] archway_apply_workspace_rls contains raw current_setting()`);

      // 3. 100% COMMENT ON TABLE coverage across all public tables.
      const commentRes = await pool.query<{ tablename: string; description: string | null }>(`
        SELECT
          c.relname AS tablename,
          pg_catalog.obj_description(c.oid, 'pg_class') AS description
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        ORDER BY c.relname
      `);
      const missingComments = commentRes.rows
        .filter((r) => !r.description || r.description.trim().length < 10)
        .map((r) => r.tablename);
      assert.deepEqual(missingComments, [], `[${phase}] tables missing COMMENT ON TABLE: ${missingComments.join(", ")}`);
    };

    // Profile 1: Core-only fresh install -> then Profile 3: deferred CDP upgrade -> idempotent replay.
    const coreDb = await createTestDb({ cdpEnabled: false });
    ctx.after(() => coreDb.drop());
    await assertCatalogCanonical(coreDb.pool, "core-only", 30);

    await runCdpMigrations(coreDb.runtimeDb);
    await assertCatalogCanonical(coreDb.pool, "core->CDP deferred upgrade", 70);

    // Idempotent second runCdpMigrations() and direct archway_apply_workspace_rls() keep canonical policies intact.
    await runCdpMigrations(coreDb.runtimeDb);
    await coreDb.runtimePool.query("SELECT public.archway_apply_workspace_rls()");
    await coreDb.runtimePool.query("SELECT public.archway_force_workspace_rls()");
    await assertCatalogCanonical(coreDb.pool, "core->CDP idempotent replay", 70);

    // Profile 2: Fresh core+CDP install from bootstrap.
    const cdpDb = await createTestDb({ cdpEnabled: true });
    ctx.after(() => cdpDb.drop());
    await assertCatalogCanonical(cdpDb.pool, "core+CDP fresh install", 70);
  });

  it("preserves the ledger and scope routines across all 512 CDP replay schedules", { timeout: 3_600_000 }, async () => {
    const migrations = [
      "0011_cdp_v1_1a_composable_core.sql", "0012_cdp_v1_1b_traits_and_cohort_outbox.sql",
      "0013_cdp_cohort_consent.sql", "0014_cdp_lists.sql", "0027_cdp_campaigns_parity.sql",
      "0028_cdp_identities_lower_uuid_idx.sql", "0029_frequency_caps_and_stripe_idx.sql",
      "0031_cdp_object_feeds.sql", "0038_cdp_klaviyo_test_jobs.sql",
    ] as const;
    const prefixes = ["0011", "0012", "0013", "0014", "0027", "0028", "0029", "0031", "0038"] as const;
    const ledger = async (db: Db | DbTx) => (await db.execute<{ name: string; applied_at: Date }>(sql`
      SELECT name, applied_at FROM public.cdp_schema_migrations ORDER BY name
    `)).rows;
    const routines = async (db: Db | DbTx) => (await db.execute<{ proname: string }>(sql`
      SELECT proname, pg_get_function_identity_arguments(oid) AS arguments,
             proowner, proacl, provolatile, prosecdef, proparallel, proconfig,
             pg_get_functiondef(oid) AS definition
        FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace
         AND (starts_with(proname, 'cdp_') OR proname LIKE 'archway_lookup_%' OR proname IN (
           'archway_workspace_id', 'archway_is_system_scope', 'archway_list_workspaces',
           'archway_create_workspace', 'archway_apply_workspace_rls', 'archway_force_workspace_rls'
         ))
       ORDER BY proname
    `)).rows;

    // createTestDb ensures the unprivileged owner exists; the template has no open
    // sessions while PostgreSQL copies it for each independent schedule.
    const seed = await createTestDb();
    await seed.drop();
    const admin = new pg.Pool({ connectionString: ADMIN_URL, max: 1 });
    const template = `connections_replay_template_${randomBytes(5).toString("hex")}`;
    let templateCreated = false;
    let advances = 0;
    try {
      await admin.query(`CREATE DATABASE ${template} OWNER ${TEST_OWNER_ROLE}`);
      templateCreated = true;
      const templateUrl = new URL(ADMIN_URL);
      templateUrl.pathname = `/${template}`;
      templateUrl.username = TEST_OWNER_ROLE;
      templateUrl.password = TEST_OWNER_PASSWORD;
      const templateDb = createDb(templateUrl.toString(), { max: 1 });
      let expectedRoutines;
      try {
        await runMigrations(templateDb.db);
        expectedRoutines = await routines(templateDb.db);
        assert.equal(expectedRoutines.length, 13);
        const { rows: [state] } = await templateDb.pool.query(
          "SELECT to_regclass('public.cdp_schema_migrations') IS NULL AS clean",
        );
        assert.equal(state.clean, true);
      } finally {
        await templateDb.pool.end();
      }

      const referenceName = `connections_replay_reference_${randomBytes(5).toString("hex")}`;
      await admin.query(`CREATE DATABASE ${referenceName} OWNER ${TEST_OWNER_ROLE} TEMPLATE ${template}`);
      const referenceUrl = new URL(templateUrl);
      referenceUrl.pathname = `/${referenceName}`;
      const reference = createDb(referenceUrl.toString(), { max: 1 });
      const expectedByPrefix: Awaited<ReturnType<typeof routines>>[] = [];
      try {
        for (const [index, through] of prefixes.entries()) {
          await runCdpMigrations(reference.db, { through });
          const applied = await ledger(reference.db);
          assert.deepEqual(applied.map(({ name }) => name), migrations.slice(0, index + 1));
          const installed = await routines(reference.db);
          assert.deepEqual(installed.filter(({ proname }) => !proname.startsWith("cdp_")), expectedRoutines);
          expectedByPrefix.push(installed);
        }
      } finally {
        await cleanup([() => reference.pool.end(), () => admin.query(`DROP DATABASE ${referenceName} WITH (FORCE)`)]);
      }

      const seenMasks = new Set<number>();
      let idempotentFinalCalls = 0;
      const runSubtree = async (firstBit: 0 | 1) => {
        const name = `connections_replay_${randomBytes(5).toString("hex")}`;
        await admin.query(`CREATE DATABASE ${name} OWNER ${TEST_OWNER_ROLE} TEMPLATE ${template}`);
        const url = new URL(templateUrl);
        url.pathname = `/${name}`;
        const db = createDb(url.toString(), { max: 1 });
        const rollback = new Error("rollback CDP replay tree");
        try {
          const { rows: [state] } = await db.pool.query(
            "SELECT to_regclass('public.cdp_schema_migrations') IS NULL AS clean",
          );
          assert.equal(state.clean, true, "replay starts with no CDP ledger");
          try {
            await db.db.transaction(async (tx) => {
              type Ledger = Awaited<ReturnType<typeof ledger>>;
              const explore = async (index: number, previous: Ledger, mask: number): Promise<void> => {
                if (index === prefixes.length) {
                  seenMasks.add(mask);
                  await tx.execute(sql.raw("SAVEPOINT sp_final"));
                  await runCdpMigrations(tx);
                  const current = await ledger(tx);
                  assert.deepEqual(current.map(({ name }) => name), migrations, `schedule ${mask} complete ledger`);
                  assert.deepEqual(current.slice(0, previous.length), previous, `schedule ${mask} preserves previous ledger at completion`);
                  if (previous.length < migrations.length) {
                    assert.ok(current.length > previous.length, `schedule ${mask} advances at completion`);
                    advances++;
                  } else {
                    assert.deepEqual(current, previous, `schedule ${mask} idempotent completion`);
                    idempotentFinalCalls++;
                  }
                  assert.deepEqual(await routines(tx), expectedByPrefix.at(-1), `schedule ${mask} complete routines`);
                  await tx.execute(sql.raw("ROLLBACK TO SAVEPOINT sp_final"));
                  await tx.execute(sql.raw("RELEASE SAVEPOINT sp_final"));
                  return;
                }
                if (index !== 0 || firstBit === 0) await explore(index + 1, previous, mask);
                if (index === 0 && firstBit === 0) return;
                const savepoint = `sp_${index}`;
                await tx.execute(sql.raw(`SAVEPOINT ${savepoint}`));
                const before = previous.length === 0
                  ? (await tx.execute<{ clean: boolean }>(sql`SELECT to_regclass('public.cdp_schema_migrations') IS NULL AS clean`)).rows
                  : await ledger(tx);
                if (previous.length === 0) assert.deepEqual(before, [{ clean: true }]);
                else assert.deepEqual(before, previous, `schedule ${mask} ledger before ${prefixes[index]}`);
                await runCdpMigrations(tx, { through: prefixes[index] });
                const current = await ledger(tx);
                assert.deepEqual(current.map(({ name }) => name), migrations.slice(0, index + 1), `schedule ${mask} through ${prefixes[index]}`);
                assert.deepEqual(current.slice(0, previous.length), previous, `schedule ${mask} preserves previous ledger`);
                assert.ok(current.length > previous.length, `schedule ${mask} advances through ${prefixes[index]}`);
                advances++;
                assert.deepEqual(await routines(tx), expectedByPrefix[index], `schedule ${mask} routines through ${prefixes[index]}`);
                await explore(index + 1, current, mask | (1 << index));
                await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${savepoint}`));
                await tx.execute(sql.raw(`RELEASE SAVEPOINT ${savepoint}`));
              };
              await explore(0, [], 0);
              throw rollback;
            });
          } catch (error) {
            if (error !== rollback) throw error;
          }
        } finally {
          await cleanup([() => db.pool.end(), () => admin.query(`DROP DATABASE ${name} WITH (FORCE)`)]);
        }
      };
      const subtrees = [runSubtree(0), runSubtree(1)];
      try {
        await Promise.all(subtrees);
      } catch (error) {
        await Promise.allSettled(subtrees);
        throw error;
      }
      assert.equal(seenMasks.size, 512);
      for (let mask = 0; mask < 512; mask++) assert.ok(seenMasks.has(mask));
      assert.equal(advances, 767);
      assert.equal(idempotentFinalCalls, 256);
      console.log(`CDP replay schedules: ${seenMasks.size} (2-db savepoint tree); ledger-advancing transitions: ${advances}; idempotent completions: ${idempotentFinalCalls}`);
    } finally {
      await cleanup([
        async () => { if (templateCreated) await admin.query(`DROP DATABASE ${template} WITH (FORCE)`); },
        () => admin.end(),
      ]);
    }
  });

  it("proves committed runtime writes, isolation and TEMP denial before and after a deferred CDP upgrade", { timeout: 90_000 }, async () => {
    const fixture = await createTestDb({ cdpEnabled: false });
    const runtimeRole = `connections_smoke_rt_${randomBytes(5).toString("hex")}`;
    const workerRole = `connections_smoke_wk_${randomBytes(5).toString("hex")}`;
    const password = randomBytes(16).toString("hex");
    const aliases: string[] = [];
    const runSmoke = () => smoke(fixture.pool, roleUrl(fixture.url, runtimeRole, password),
      roleUrl(fixture.url, workerRole, password), [runtimeRole, workerRole]);
    let original;
    try {
      const setup = await provisionAliases(fixture.pool, runtimeRole, workerRole, aliases);
      await fixture.pool.query(setup);
      await fixture.pool.query(`ALTER ROLE ${runtimeRole} PASSWORD '${password}'`);
      await fixture.pool.query(`ALTER ROLE ${workerRole} PASSWORD '${password}'`);
      await runSmoke();
      await fixture.pool.query(setup);
      await runSmoke();
      await runCdpMigrations(fixture.runtimeDb);
      await fixture.pool.query(setup);
      for (const role of [runtimeRole, workerRole]) {
        for (const view of ["cdp_effective_consent", "cdp_consent_transitions"]) {
          const grants = await fixture.pool.query<{ privilege: string; allowed: boolean }>(
            "SELECT privilege, has_table_privilege($1, $2, privilege) AS allowed FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) privilege ORDER BY privilege", [role, `public.${view}`],
          );
          assert.deepEqual(grants.rows.filter((row) => row.allowed).map((row) => row.privilege), ["SELECT"]);
        }
      }
      await runSmoke();
      await fixture.pool.query(setup);
      await runSmoke();
    } catch (error) {
      original = error;
      throw error;
    } finally {
      await cleanup([() => fixture.drop(), () => dropAliases(aliases)], original);
    }
  });

  it("resolves distinct quickstart API and worker commands, migration switches, init dependencies and login URLs", () => {
    composeLogins(ADMIN_URL, randomBytes(12).toString("hex"), randomBytes(12).toString("hex"));
  });
});
