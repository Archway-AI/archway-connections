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
  runCdpMigrations,
  splitSqlStatements,
  withSystemScope,
  withWorkspaceScope,
} from "../src/db/client.ts";
import { lookupWorkspacesByRef } from "../src/db/preauth-lookups.ts";
import { createTestDb } from "./helpers.ts";

const SETUP_APP_ROLE_SQL = readFileSync(
  new URL("../../../deploy/single-host/setup-app-role.sql", import.meta.url),
  "utf8",
);
const COMPOSE_QUICKSTART_YML = readFileSync(
  new URL("../../../compose.quickstart.yml", import.meta.url),
  "utf8",
);
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";

const sqlState = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};

function roleUrl(baseUrl: string, role: string, password: string): string {
  const u = new URL(baseUrl);
  u.username = role;
  u.password = password;
  return u.toString();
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

      await t.pool.query(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connections_worker') THEN
            CREATE ROLE connections_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
          END IF;
        EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
        END $$
      `);
      await t.pool.query(
        SETUP_APP_ROLE_SQL
          .replaceAll("connections_runtime", runtimeRole)
          .replaceAll("connections_worker", workerRole),
      );
      await t.pool.query(`ALTER ROLE ${runtimeRole} PASSWORD '${runtimePassword}'`);
      await t.pool.query(`ALTER ROLE ${workerRole} PASSWORD '${workerPassword}'`);
      await t.pool.query(`GRANT connections_worker TO ${workerRole}`);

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

      // Single-connection pools so every pooling test proves reuse on one exact PostgreSQL backend.
      runtimeConn = createDb(roleUrl(t.url, runtimeRole, runtimePassword), { max: 1 });
      workerConn = createDb(roleUrl(t.url, workerRole, workerPassword), { max: 1 });
    });

    after(async () => {
      if (runtimeConn) await runtimeConn.pool.end().catch(() => {});
      if (workerConn) await workerConn.pool.end().catch(() => {});
      if (t) {
        await t.drop();
        const admin = new pg.Client({ connectionString: ADMIN_URL });
        await admin.connect();
        try {
          await admin.query(`DROP ROLE IF EXISTS ${runtimeRole}`);
          await admin.query(`DROP ROLE IF EXISTS ${workerRole}`);
        } finally {
          await admin.end();
        }
      }
    });

    it("verifies PG18 helper function attributes (STABLE, SECURITY INVOKER, PARALLEL RESTRICTED, pinned search_path)", async () => {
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
          const rows = await innerTx.execute<{ id: string }>(sql`SELECT id FROM sources`);
          return rows.rows.map((r) => r.id);
        });
        assert.deepEqual(innerSeen, [srcA]);

        // Critical regression check: outer unscoped tx must still see 0 rows AND all 4 GUCs must be empty ''!
        const afterRelease = await outerTx.execute<{
          n: number;
          app_ws: string | null;
          app_sys: string | null;
          legacy_ws: string | null;
          legacy_sys: string | null;
        }>(sql`
          SELECT
            (SELECT count(*)::int FROM sources) AS n,
            current_setting('app.workspace_id', true) AS app_ws,
            current_setting('app.system_scope', true) AS app_sys,
            current_setting('archway.workspace_id', true) AS legacy_ws,
            current_setting('archway.system_scope', true) AS legacy_sys
        `);
        assert.equal(afterRelease.rows[0]!.n, 0, "outer unscoped tx leaked inner workspace scope after RELEASE SAVEPOINT");
        assert.equal(afterRelease.rows[0]!.app_ws ?? "", "");
        assert.equal(afterRelease.rows[0]!.app_sys ?? "", "");
        assert.equal(afterRelease.rows[0]!.legacy_ws ?? "", "");
        assert.equal(afterRelease.rows[0]!.legacy_sys ?? "", "");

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
        const outerXid = (await outerTx.execute<{ xid: string }>(sql`SELECT txid_current()::text AS xid`)).rows[0]!.xid;
        const innerXid = await withWorkspaceScope(outerTx, wsA, async (reusedTx) => {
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

      // 4. Single-backend connection pool reuse: Workspace A -> Workspace B -> Unscoped (0 rows).
      const pidA = await withWorkspaceScope(runtimeConn.db, wsA, async (tx) => {
        const r = await tx.execute<{ id: string; pid: number }>(sql`SELECT id, pg_backend_pid() AS pid FROM sources`);
        assert.deepEqual(r.rows.map((x) => x.id), [srcA]);
        return r.rows[0]!.pid;
      });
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
        client.release();
      }
    });

    it("denies cross-workspace escalation when connections_runtime sets app.system_scope='1', while authorizing connections_worker", async () => {
      // 1. Wrong-role escalation attempt as least-privilege runtime role:
      const rtClient = await runtimeConn.pool.connect();
      try {
        await rtClient.query("BEGIN");
        await rtClient.query("SET LOCAL app.system_scope = '1'");
        await rtClient.query("SET LOCAL archway.system_scope = '1'");
        const check = await rtClient.query<{ sys_ok: boolean; src_count: number; ws_count: number }>(`
          SELECT
            public.archway_is_system_scope() AS sys_ok,
            (SELECT count(*)::int FROM public.sources) AS src_count,
            (SELECT count(*)::int FROM public.workspaces) AS ws_count
        `);
        assert.deepEqual(check.rows[0], { sys_ok: false, src_count: 0, ws_count: 0 });
        await assert.rejects(
          rtClient.query("INSERT INTO public.sources (id, workspace_id, kind, name) VALUES ($1, $2, 'http', 'escalated')", [
            randomUUID(),
            wsA,
          ]),
          (err) => sqlState(err) === "42501",
        );
        await rtClient.query("ROLLBACK");
      } finally {
        rtClient.release();
      }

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
      } finally {
        wkClient.release();
      }

      // 3. Narrow SECURITY DEFINER pre-auth lookup works for runtime role AND leaks zero GUCs to caller transaction.
      await runtimeConn.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('app.workspace_id', ${wsA}, true), set_config('archway.workspace_id', ${wsA}, true), set_config('app.system_scope', '0', true), set_config('archway.system_scope', '0', true)`);
        const lookedUp = await lookupWorkspacesByRef(tx, "gate-a");
        assert.equal(lookedUp[0]?.id, wsA);
        const settings = await tx.execute<{ app_ws: string; legacy_ws: string; app_sys: string; legacy_sys: string }>(sql`
          SELECT current_setting('app.workspace_id') AS app_ws,
                 current_setting('archway.workspace_id') AS legacy_ws,
                 current_setting('app.system_scope') AS app_sys,
                 current_setting('archway.system_scope') AS legacy_sys
        `);
        assert.deepEqual(settings.rows[0], { app_ws: wsA, legacy_ws: wsA, app_sys: "0", legacy_sys: "0" });
      });

      await workerConn.db.transaction(async (tx) => {
        const lookedUp = await lookupWorkspacesByRef(tx, "gate-a");
        assert.equal(lookedUp.length, 1);
        assert.equal(lookedUp[0]!.id, wsA);
        const afterLookup = await tx.execute<{ sys_ok: boolean; app_sys: string | null; legacy_sys: string | null; src_count: number }>(sql`
          SELECT
            public.archway_is_system_scope() AS sys_ok,
            current_setting('app.system_scope', true) AS app_sys,
            current_setting('archway.system_scope', true) AS legacy_sys,
            (SELECT count(*)::int FROM public.sources) AS src_count
        `);
        assert.deepEqual(afterLookup.rows[0], {
          sys_ok: false,
          app_sys: "",
          legacy_sys: "",
          src_count: 0,
        });
      });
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

  it("proves committed runtime writes, isolation and TEMP denial before and after a deferred CDP upgrade", async () => {
    const fixture = await createTestDb({ cdpEnabled: false });
    const runtimeRole = `connections_smoke_rt_${randomBytes(5).toString("hex")}`;
    const workerRole = `connections_smoke_wk_${randomBytes(5).toString("hex")}`;
    const password = randomBytes(16).toString("hex");
    const setup = SETUP_APP_ROLE_SQL.replaceAll("connections_runtime", runtimeRole).replaceAll("connections_worker", workerRole);
    let runtime: ReturnType<typeof createDb> | undefined;
    let worker: ReturnType<typeof createDb> | undefined;
    try {
      await fixture.pool.query(setup);
      await fixture.pool.query(`ALTER ROLE ${runtimeRole} PASSWORD '${password}'`);
      await fixture.pool.query(`ALTER ROLE ${workerRole} PASSWORD '${password}'`);
      runtime = createDb(roleUrl(fixture.url, runtimeRole, password), { max: 1 });
      worker = createDb(roleUrl(fixture.url, workerRole, password), { max: 1 });

      const smoke = async () => {
        for (const [role, connection] of [[runtimeRole, runtime!], [workerRole, worker!]] as const) {
          const identity = await connection.pool.query<{ session_user: string; current_user: string; active: boolean }>(
            "SELECT session_user, current_user, row_security_active('public.sources') AS active",
          );
          assert.deepEqual(identity.rows[0], { session_user: role, current_user: role, active: true });
          await assert.rejects(connection.pool.query("CREATE TEMP TABLE gate_temp (id int)"), (err) => sqlState(err) === "42501");
        }
        const a = randomUUID();
        const b = randomUUID();
        const sourceA = randomUUID();
        const sourceB = randomUUID();
        await fixture.pool.query("INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, 'A'), ($3, $4, 'B')", [a, a, b, b]);
        await withWorkspaceScope(runtime!.db, a, async (tx) => {
          await tx.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${sourceA}, ${a}, 'http', 'smoke-a')`);
        });
        await withWorkspaceScope(runtime!.db, b, async (tx) => {
          await tx.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${sourceB}, ${b}, 'http', 'smoke-b')`);
          const rows = await tx.execute<{ id: string }>(sql`SELECT id FROM sources WHERE id IN (${sourceA}, ${sourceB})`);
          assert.deepEqual(rows.rows.map((row) => row.id), [sourceB]);
          const changed = await tx.execute(sql`UPDATE sources SET name = 'wrong' WHERE id = ${sourceA} RETURNING id`);
          assert.equal(changed.rows.length, 0);
        });
        await assert.rejects(withWorkspaceScope(runtime!.db, b, async (tx) => {
          await tx.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${randomUUID()}, ${a}, 'http', 'wrong')`);
        }), (err) => sqlState(err) === "42501");
        const unscoped = await runtime!.db.execute<{ id: string }>(sql`SELECT id FROM sources WHERE id = ${sourceA}`);
        assert.deepEqual(unscoped.rows, []);
        await assert.rejects(runtime!.db.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${randomUUID()}, ${a}, 'http', 'unscoped')`), (err) => sqlState(err) === "42501");
        await withWorkspaceScope(runtime!.db, a, async (tx) => {
          const rows = await tx.execute<{ name: string }>(sql`SELECT name FROM sources WHERE id = ${sourceA}`);
          assert.deepEqual(rows.rows, [{ name: "smoke-a" }]);
        });
      };

      await smoke();
      await fixture.pool.query(setup);
      await smoke();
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
      await smoke();
      await fixture.pool.query(setup);
      await smoke();
    } finally {
      await runtime?.pool.end();
      await worker?.pool.end();
      await fixture.drop();
      const admin = new pg.Client({ connectionString: ADMIN_URL });
      await admin.connect();
      try {
        await admin.query(`DROP ROLE IF EXISTS ${runtimeRole}`);
        await admin.query(`DROP ROLE IF EXISTS ${workerRole}`);
      } finally {
        await admin.end();
      }
    }
  });

  it("configures compose.quickstart.yml for least-privilege db-init -> connections_runtime API + connections_worker worker", () => {
    assert.match(COMPOSE_QUICKSTART_YML, /^\s+db-init:/m);
    assert.match(COMPOSE_QUICKSTART_YML, /scripts\/quickstart-db-init\.mjs/);
    assert.match(COMPOSE_QUICKSTART_YML, /DATABASE_URL:\s*postgresql:\/\/connections_runtime:/);
    assert.match(COMPOSE_QUICKSTART_YML, /DATABASE_URL:\s*postgresql:\/\/connections_worker:/);
    assert.match(COMPOSE_QUICKSTART_YML, /RUN_WORKER:\s*"0"/);
    assert.match(COMPOSE_QUICKSTART_YML, /CONNECTIONS_MIGRATE:\s*"0"/);
    assert.match(COMPOSE_QUICKSTART_YML, /condition:\s*service_completed_successfully/);
  });
});
