// PostgreSQL 18 two-step Row Level Security (ENABLE + opt-in FORCE), scope helpers, and least-privilege runtime role verification.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import pg from "pg";
import {
  createDb,
  runCdpMigrations,
  runMigrations,
  withSystemScope,
  withWorkspaceScope,
} from "../src/db/client.ts";
import { createTestDb } from "./helpers.ts";

const MIGRATION_0024_SQL = readFileSync(
  new URL("../migrations/0024_workspace_force_rls.sql", import.meta.url),
  "utf8",
);
const SETUP_APP_ROLE_SQL = readFileSync(
  new URL("../../../deploy/single-host/setup-app-role.sql", import.meta.url),
  "utf8",
);

const sqlState = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};

const isRlsViolation = (error: unknown): boolean => sqlState(error) === "42501";

function roleUrl(baseUrl: string, role: string, password: string): string {
  const u = new URL(baseUrl);
  u.username = role;
  u.password = password;
  return u.toString();
}

describe("PostgreSQL 18 Row Level Security (two-step ENABLE + opt-in FORCE) and workspace scope helpers", () => {
  it("enables RLS on all core tables without forcing on migration, then forces RLS idempotently via archway_force_workspace_rls()", async (ctx) => {
    const t = await createTestDb({ cdpEnabled: false });
    ctx.after(() => t.drop());

    // Idempotent re-run via both Drizzle migrator and direct SQL execution.
    await runMigrations(t.db);
    await t.pool.query(MIGRATION_0024_SQL);

    const queryCoreTables = () =>
      t.pool.query<{
        tablename: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        policy_count: number;
      }>(`
        SELECT
          t.tablename,
          c.relrowsecurity,
          c.relforcerowsecurity,
          (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t.tablename) AS policy_count
        FROM pg_tables t
        JOIN pg_class c ON c.relname = t.tablename
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
        WHERE t.schemaname = 'public'
        ORDER BY t.tablename
      `);

    const step1 = await queryCoreTables();
    assert.ok(step1.rows.length >= 30, `expected at least 30 core tables, got ${step1.rows.length}`);
    const coreTableNames = new Set(step1.rows.map((r) => r.tablename));
    for (const attributionTable of ["order_attribution", "attribution_refusals", "attribution_links"]) {
      assert.ok(coreTableNames.has(attributionTable), `expected ${attributionTable} in core tables`);
    }
    for (const row of step1.rows) {
      assert.equal(row.relrowsecurity, true, `RLS not enabled on core table ${row.tablename}`);
      assert.equal(row.relforcerowsecurity, false, `FORCE RLS must not be applied automatically by 0024 on ${row.tablename}`);
      assert.ok(row.policy_count >= 1, `missing RLS policy on core table ${row.tablename}`);
    }

    for (const viewName of ["consent_withdrawal_times", "order_attribution_readable"]) {
      const viewCheck = await t.pool.query<{ reloptions: string[] | null }>(
        `SELECT c.reloptions
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = $1`,
        [viewName],
      );
      assert.ok(
        viewCheck.rows[0]?.reloptions?.includes("security_invoker=true"),
        `${viewName} view must set security_invoker=true`,
      );
    }

    // Step 2: explicit opt-in FORCE RLS is idempotent across all core tables.
    await t.pool.query("SELECT public.archway_force_workspace_rls()");
    await t.pool.query("SELECT public.archway_force_workspace_rls()");

    const step2 = await queryCoreTables();
    assert.equal(step2.rows.length, step1.rows.length);
    for (const row of step2.rows) {
      assert.equal(row.relrowsecurity, true, `RLS must remain enabled on core table ${row.tablename}`);
      assert.equal(row.relforcerowsecurity, true, `FORCE RLS not enabled on core table ${row.tablename}`);
      assert.ok(row.policy_count >= 1, `missing RLS policy on core table ${row.tablename}`);
    }
  });

  it("enables RLS on all 66 core+CDP tables and 6 security_invoker views, then forces RLS idempotently via archway_force_workspace_rls()", async (ctx) => {
    const t = await createTestDb({ cdpEnabled: true });
    ctx.after(() => t.drop());

    const assertAllProtected = async (phase: string, expectedForced: boolean) => {
      const tables = await t.pool.query<{
        tablename: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        policy_count: number;
      }>(`
        SELECT
          t.tablename,
          c.relrowsecurity,
          c.relforcerowsecurity,
          (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t.tablename) AS policy_count
        FROM pg_tables t
        JOIN pg_class c ON c.relname = t.tablename
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
        WHERE t.schemaname = 'public'
          AND t.tablename <> 'cdp_schema_migrations'
        ORDER BY t.tablename
      `);

      assert.ok(tables.rows.length >= 66, `[${phase}] expected at least 66 core+CDP tables, got ${tables.rows.length}`);
      const allTableNames = new Set(tables.rows.map((r) => r.tablename));
      for (const attributionTable of ["order_attribution", "attribution_refusals", "attribution_links"]) {
        assert.ok(allTableNames.has(attributionTable), `[${phase}] expected ${attributionTable} in core+CDP tables`);
      }
      for (const row of tables.rows) {
        assert.equal(row.relrowsecurity, true, `[${phase}] RLS not enabled on table ${row.tablename}`);
        assert.equal(
          row.relforcerowsecurity,
          expectedForced,
          `[${phase}] expected relforcerowsecurity=${expectedForced} on table ${row.tablename}`,
        );
        assert.ok(row.policy_count >= 1, `[${phase}] missing RLS policy on table ${row.tablename}`);
      }

      const expectedViews = [
        ["public", "consent_withdrawal_times"],
        ["public", "order_attribution_readable"],
        ["public", "cdp_effective_consent"],
        ["public", "cdp_consent_transitions"],
        ["cdp_related", "account"],
        ["cdp_related", "household"],
      ] as const;

      for (const [schemaName, viewName] of expectedViews) {
        const res = await t.pool.query<{ reloptions: string[] | null }>(
          `SELECT c.reloptions
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = $2`,
          [schemaName, viewName],
        );
        assert.ok(
          res.rows[0]?.reloptions?.includes("security_invoker=true"),
          `[${phase}] view ${schemaName}.${viewName} must have security_invoker=true`,
        );
      }
    };

    // Step 1: runMigrations + runCdpMigrations enable RLS + policies + security_invoker on all 66 tables and 6 views without FORCE.
    await assertAllProtected("after runMigrations + runCdpMigrations (Step 1)", false);

    // Idempotent re-application via both runCdpMigrations and direct SQL re-execution preserves Step 1 state.
    await runCdpMigrations(t.db);
    await t.pool.query(MIGRATION_0024_SQL);
    await assertAllProtected("after idempotent Step 1 re-apply", false);

    // Step 2: calling archway_force_workspace_rls() sets relforcerowsecurity = true on all 66 tables idempotently.
    await t.pool.query("SELECT public.archway_force_workspace_rls()");
    await assertAllProtected("after first archway_force_workspace_rls() (Step 2)", true);

    await t.pool.query("SELECT public.archway_force_workspace_rls()");
    await assertAllProtected("after idempotent second archway_force_workspace_rls()", true);

    // Re-running archway_apply_workspace_rls() after Step 2 never downgrades relforcerowsecurity.
    await t.pool.query("SELECT public.archway_apply_workspace_rls()");
    await assertAllProtected("after archway_apply_workspace_rls() following Step 2", true);
  });

  it("applies deploy/single-host/setup-app-role.sql cleanly and idempotently with least-privilege NOBYPASSRLS grants", async (ctx) => {
    const t = await createTestDb({ cdpEnabled: true });
    ctx.after(() => t.drop());

    const client = await t.pool.connect();
    try {
      // Execute inside a rolled-back transaction so cluster-wide pg_roles is never polluted.
      await client.query("BEGIN");
      await client.query(SETUP_APP_ROLE_SQL);
      // Verify idempotency by running the setup script a second time.
      await client.query(SETUP_APP_ROLE_SQL);

      const roleRes = await client.query<{
        rolcanlogin: boolean;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolinherit: boolean;
        rolreplication: boolean;
      }>(`
        SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit, rolreplication
        FROM pg_roles
        WHERE rolname = 'connections_runtime'
      `);
      assert.deepEqual(roleRes.rows[0], {
        rolcanlogin: true,
        rolsuper: false,
        rolbypassrls: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolinherit: false,
        rolreplication: false,
      });

      const privs = await client.query<{
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
        can_truncate: boolean;
        can_select_order_attribution: boolean;
        can_insert_order_attribution: boolean;
        can_select_attribution_refusals: boolean;
        can_select_attribution_links: boolean;
        can_select_attribution_view: boolean;
        can_exec_attribution_reach: boolean;
        can_read_migrations: boolean;
        can_exec_apply_rls: boolean;
        can_exec_force_rls: boolean;
      }>(`
        SELECT
          has_table_privilege('connections_runtime', 'public.events', 'SELECT') AS can_select,
          has_table_privilege('connections_runtime', 'public.events', 'INSERT') AS can_insert,
          has_table_privilege('connections_runtime', 'public.events', 'UPDATE') AS can_update,
          has_table_privilege('connections_runtime', 'public.events', 'DELETE') AS can_delete,
          has_table_privilege('connections_runtime', 'public.events', 'TRUNCATE') AS can_truncate,
          has_table_privilege('connections_runtime', 'public.order_attribution', 'SELECT') AS can_select_order_attribution,
          has_table_privilege('connections_runtime', 'public.order_attribution', 'INSERT') AS can_insert_order_attribution,
          has_table_privilege('connections_runtime', 'public.attribution_refusals', 'SELECT') AS can_select_attribution_refusals,
          has_table_privilege('connections_runtime', 'public.attribution_links', 'SELECT') AS can_select_attribution_links,
          has_table_privilege('connections_runtime', 'public.order_attribution_readable', 'SELECT') AS can_select_attribution_view,
          has_function_privilege('connections_runtime', 'public.attribution_reach(uuid,text[])', 'EXECUTE') AS can_exec_attribution_reach,
          has_table_privilege('connections_runtime', 'public.cdp_schema_migrations', 'SELECT') AS can_read_migrations,
          has_function_privilege('connections_runtime', 'public.archway_apply_workspace_rls()', 'EXECUTE') AS can_exec_apply_rls,
          has_function_privilege('connections_runtime', 'public.archway_force_workspace_rls()', 'EXECUTE') AS can_exec_force_rls
      `);
      assert.deepEqual(privs.rows[0], {
        can_select: true,
        can_insert: true,
        can_update: true,
        can_delete: true,
        can_truncate: false,
        can_select_order_attribution: true,
        can_insert_order_attribution: true,
        can_select_attribution_refusals: true,
        can_select_attribution_links: true,
        can_select_attribution_view: true,
        can_exec_attribution_reach: true,
        can_read_migrations: false,
        can_exec_apply_rls: false,
        can_exec_force_rls: false,
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  describe("runtime NOBYPASSRLS enforcement across workspaces and single-connection pooling", () => {
    let t: Awaited<ReturnType<typeof createTestDb>>;
    let runtimeRole: string;
    let runtimeConn: ReturnType<typeof createDb>;
    let wsA: string;
    let wsB: string;
    let srcA: string;
    let srcB: string;
    let destA: string;
    let destB: string;
    let evtA: string;
    let evtB: string;
    let syncA: string;
    let syncB: string;
    let consentA: string;
    let consentB: string;

    before(async () => {
      t = await createTestDb({ cdpEnabled: true });
      runtimeRole = `connections_rls_test_${randomBytes(5).toString("hex")}`;
      const runtimePassword = randomBytes(16).toString("hex");

      // Create an isolated NOBYPASSRLS runtime role with the exact privileges of setup-app-role.sql.
      await t.pool.query(
        `CREATE ROLE ${runtimeRole} LOGIN PASSWORD '${runtimePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
      );
      const dbName = (await t.pool.query<{ db: string }>("SELECT current_database() AS db")).rows[0]!.db;
      await t.pool.query(`GRANT CONNECT ON DATABASE "${dbName}" TO ${runtimeRole}`);
      await t.pool.query(`GRANT USAGE ON SCHEMA public TO ${runtimeRole}`);
      await t.pool.query(`GRANT USAGE ON SCHEMA cdp_related TO ${runtimeRole}`);
      await t.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${runtimeRole}`);
      await t.pool.query(`REVOKE ALL ON TABLE public.cdp_schema_migrations FROM ${runtimeRole}`);
      await t.pool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${runtimeRole}`);
      await t.pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA cdp_related TO ${runtimeRole}`);

      // Seed Workspace A and Workspace B fixtures across direct, shop_workspace_id, child, and CDP tables.
      wsA = randomUUID();
      wsB = randomUUID();
      srcA = randomUUID();
      srcB = randomUUID();
      destA = randomUUID();
      destB = randomUUID();
      evtA = randomUUID();
      evtB = randomUUID();
      syncA = randomUUID();
      syncB = randomUUID();
      consentA = randomUUID();
      consentB = randomUUID();
      const profA = randomUUID();
      const profB = randomUUID();

      await t.pool.query(
        "INSERT INTO workspaces (id, slug, name) VALUES ($1, 'tenant-a', 'Tenant A'), ($2, 'tenant-b', 'Tenant B')",
        [wsA, wsB],
      );
      await t.pool.query(
        "INSERT INTO sources (id, workspace_id, kind, name) VALUES ($1, $2, 'http', 'web-a'), ($3, $4, 'http', 'web-b')",
        [srcA, wsA, srcB, wsB],
      );
      await t.pool.query(
        "INSERT INTO destinations (id, workspace_id, type, name) VALUES ($1, $2, 'webhook', 'dest-a'), ($3, $4, 'webhook', 'dest-b')",
        [destA, wsA, destB, wsB],
      );
      await t.pool.query(
        `INSERT INTO events (id, workspace_id, source_id, event_id, event_name, type, occurred_at, trust, consent_scope, consent_stated, payload)
         VALUES
           ($1, $2, $3, 'evt-a-1', 'consent_updated', 'track', now(), 1, 'marketing', true, '{}'::jsonb),
           ($4, $5, $6, 'evt-b-1', 'consent_updated', 'track', now(), 1, 'marketing', true, '{}'::jsonb)`,
        [evtA, wsA, srcA, evtB, wsB, srcB],
      );
      await t.pool.query(
        "INSERT INTO rate_buckets (destination_id, tokens) VALUES ($1, 100), ($2, 200)",
        [destA, destB],
      );
      await t.pool.query(
        "INSERT INTO destination_runtime (destination_id, breaker_state) VALUES ($1, 'closed'), ($2, 'open')",
        [destA, destB],
      );
      await t.pool.query(
        "INSERT INTO source_rate_windows (source_id, window_start, count) VALUES ($1, now(), 5), ($2, now(), 9)",
        [srcA, srcB],
      );
      await t.pool.query(
        `INSERT INTO retl_syncs (id, workspace_id, source_id, name, driver, connection_ref, query_sql, primary_key_column)
         VALUES
           ($1, $2, $3, 'sync-a', 'postgres', 'ref-a', 'SELECT 1 AS id', 'id'),
           ($4, $5, $6, 'sync-b', 'postgres', 'ref-b', 'SELECT 1 AS id', 'id')`,
        [syncA, wsA, srcA, syncB, wsB, srcB],
      );
      await t.pool.query(
        "INSERT INTO retl_sync_state (sync_id, row_key, row_hash) VALUES ($1, 'k1', 'h1'), ($2, 'k2', 'h2')",
        [syncA, syncB],
      );
      await t.pool.query(
        "INSERT INTO alert_state (key, last_sent_at, last_value) VALUES ($1, now(), 1), ($2, now(), 2)",
        [`dead:${destA}`, `dead:${destB}`],
      );
      await t.pool.query(
        "INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at) VALUES ($1, 'uid:a', 'denied', now()), ($2, 'uid:b', 'denied', now())",
        [wsA, wsB],
      );
      await t.pool.query(
        `INSERT INTO shopify_erasures (id, shop_id, shop_workspace_id, kind, run_after)
         VALUES (uuidv7(), '1001', $1, 'customer', now()), (uuidv7(), '2002', $2, 'customer', now())`,
        [wsA, wsB],
      );
      await t.pool.query(
        "INSERT INTO shopify_order_bodies (sha256, shop_id, shop_workspace_id) VALUES ('sha-a', '1001', $1), ('sha-b', '2002', $2)",
        [wsA, wsB],
      );
      await t.pool.query(
        `INSERT INTO order_attribution (workspace_id, order_id, scope, visitor_id, checkout_id, touches, click_ids, order_hash, checkout_hash, visitor_hash, ordered_at)
         VALUES
           ($1, 'ord-a-1', 'marketing', 'vis-a', 'chk-a', '[]'::jsonb, '{"gclid":"g-a"}'::jsonb, 'oh-a', 'ch-a', 'vh-a', now()),
           ($2, 'ord-b-1', 'marketing', 'vis-b', 'chk-b', '[]'::jsonb, '{"gclid":"g-b"}'::jsonb, 'oh-b', 'ch-b', 'vh-b', now())`,
        [wsA, wsB],
      );
      await t.pool.query(
        `INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until)
         VALUES
           ($1, 'visitor', 'other-ref-a', 'marketing', 'src-a', now()),
           ($2, 'visitor', 'other-ref-b', 'marketing', 'src-b', now())`,
        [wsA, wsB],
      );
      await t.pool.query(
        `INSERT INTO attribution_links (workspace_id, anchor_hash, key_hash, day)
         VALUES
           ($1, 'oh-a', 'linked-a', '2026-12-01'),
           ($2, 'oh-b', 'linked-b', '2026-12-01')`,
        [wsA, wsB],
      );
      await t.pool.query(
        "INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1, $2), ($3, $4)",
        [wsA, profA, wsB, profB],
      );
      await t.pool.query(
        `INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source)
         VALUES ($1, $2, $3, 'email', 'marketing', 'subscribed', 'api'), ($4, $5, $6, 'email', 'marketing', 'subscribed', 'api')`,
        [consentA, wsA, profA, consentB, wsB, profB],
      );
      await t.pool.query(
        "INSERT INTO cdp_split_grants (consent_id, audit_id) VALUES ($1, uuidv7()), ($2, uuidv7())",
        [consentA, consentB],
      );
      await t.pool.query(
        "INSERT INTO cdp_split_event_grants (event_row_id) VALUES ($1), ($2)",
        [evtA, evtB],
      );

      // Single-connection pool as the NOBYPASSRLS runtime role so transaction-local cleanup is proven on the same PG backend.
      runtimeConn = createDb(roleUrl(t.url, runtimeRole, runtimePassword), { max: 1 });
    });

    after(async () => {
      if (runtimeConn) await runtimeConn.pool.end().catch(() => {});
      if (t) {
        const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";
        await t.drop();
        const admin = new pg.Client({ connectionString: adminUrl });
        await admin.connect();
        try {
          await admin.query(`DROP ROLE IF EXISTS ${runtimeRole}`);
        } finally {
          await admin.end();
        }
      }
    });

    it("fails closed when archway.workspace_id is unset (0 rows on SELECT, 42501 on INSERT)", async () => {
      await runtimeConn.db.transaction(async (tx) => {
        for (const table of [
          "workspaces",
          "sources",
          "destinations",
          "events",
          "rate_buckets",
          "destination_runtime",
          "source_rate_windows",
          "retl_syncs",
          "retl_sync_state",
          "alert_state",
          "consent_withdrawals",
          "shopify_erasures",
          "shopify_order_bodies",
          "order_attribution",
          "attribution_refusals",
          "attribution_links",
          "cdp_profiles",
          "cdp_consent_ledger",
          "cdp_split_grants",
          "cdp_split_event_grants",
          "consent_withdrawal_times",
          "order_attribution_readable",
          "cdp_effective_consent",
          "cdp_consent_transitions",
        ]) {
          const res = await tx.execute(sql.raw(`SELECT count(*)::int AS n FROM public.${table}`));
          assert.equal((res.rows[0] as { n: number }).n, 0, `expected fail-closed 0 rows on ${table}`);
        }
      });

      // INSERT must fail closed with SQLSTATE 42501 on direct, shop_workspace_id, child, and CDP tables.
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO workspaces (id, slug, name) VALUES (${randomUUID()}, 'unscoped', 'Unscoped')`),
        isRlsViolation,
      );
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${randomUUID()}, ${wsA}, 'http', 'unscoped-src')`),
        isRlsViolation,
      );
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO shopify_order_bodies (sha256, shop_id, shop_workspace_id) VALUES ('unscoped-sha', '1001', ${wsA})`),
        isRlsViolation,
      );
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO retl_sync_state (sync_id, row_key, row_hash) VALUES (${syncA}, 'unscoped-k', 'h')`),
        isRlsViolation,
      );
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${wsA}, ${randomUUID()})`),
        isRlsViolation,
      );
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO order_attribution (workspace_id, order_id, scope, ordered_at) VALUES (${wsA}, 'ord-unscoped', 'analytics', now())`),
        isRlsViolation,
      );
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until) VALUES (${wsA}, 'order', 'unscoped-h', 'analytics', '', 'infinity'::timestamptz)`),
        isRlsViolation,
      );
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO attribution_links (workspace_id, anchor_hash, key_hash, day) VALUES (${wsA}, 'unscoped-a', 'unscoped-k', '2026-12-01')`),
        isRlsViolation,
      );
    });

    it("scopes reads and writes strictly to Workspace A and blocks cross-tenant read/insert/update/delete", async () => {
      // Accepts uppercase UUID (normalized internally) and rejects invalid UUIDs.
      await assert.rejects(withWorkspaceScope(runtimeConn.db, "", async () => {}), /valid UUID/);
      await assert.rejects(withWorkspaceScope(runtimeConn.db, "not-a-uuid", async () => {}), /valid UUID/);

      await withWorkspaceScope(runtimeConn.db, wsA.toUpperCase(), async (tx) => {
        // Direct tables and views return ONLY Workspace A rows.
        const wsRows = await tx.execute<{ id: string }>(sql`SELECT id FROM workspaces`);
        assert.deepEqual(wsRows.rows.map((r) => r.id), [wsA]);

        const srcRows = await tx.execute<{ id: string }>(sql`SELECT id FROM sources`);
        assert.deepEqual(srcRows.rows.map((r) => r.id), [srcA]);

        const evtRows = await tx.execute<{ id: string }>(sql`SELECT id FROM events`);
        assert.deepEqual(evtRows.rows.map((r) => r.id), [evtA]);

        const rbRows = await tx.execute<{ destination_id: string }>(sql`SELECT destination_id FROM rate_buckets`);
        assert.deepEqual(rbRows.rows.map((r) => r.destination_id), [destA]);

        const drRows = await tx.execute<{ destination_id: string }>(sql`SELECT destination_id FROM destination_runtime`);
        assert.deepEqual(drRows.rows.map((r) => r.destination_id), [destA]);

        const srwRows = await tx.execute<{ source_id: string }>(sql`SELECT source_id FROM source_rate_windows`);
        assert.deepEqual(srwRows.rows.map((r) => r.source_id), [srcA]);

        const retlStateRows = await tx.execute<{ sync_id: string }>(sql`SELECT sync_id FROM retl_sync_state`);
        assert.deepEqual(retlStateRows.rows.map((r) => r.sync_id), [syncA]);

        const alertRows = await tx.execute<{ key: string }>(sql`SELECT key FROM alert_state`);
        assert.deepEqual(alertRows.rows.map((r) => r.key), [`dead:${destA}`]);

        const erasureRows = await tx.execute<{ shop_workspace_id: string }>(sql`SELECT shop_workspace_id FROM shopify_erasures`);
        assert.deepEqual(erasureRows.rows.map((r) => r.shop_workspace_id), [wsA]);

        const orderBodyRows = await tx.execute<{ sha256: string }>(sql`SELECT sha256 FROM shopify_order_bodies`);
        assert.deepEqual(orderBodyRows.rows.map((r) => r.sha256), ["sha-a"]);

        const orderAttrRows = await tx.execute<{ order_id: string }>(sql`SELECT order_id FROM order_attribution`);
        assert.deepEqual(orderAttrRows.rows.map((r) => r.order_id), ["ord-a-1"]);

        const attrRefusalRows = await tx.execute<{ subject_hash: string }>(sql`SELECT subject_hash FROM attribution_refusals`);
        assert.deepEqual(attrRefusalRows.rows.map((r) => r.subject_hash), ["other-ref-a"]);

        const attrLinkRows = await tx.execute<{ anchor_hash: string }>(sql`SELECT anchor_hash FROM attribution_links`);
        assert.deepEqual(attrLinkRows.rows.map((r) => r.anchor_hash), ["oh-a"]);

        const cdpSplitRows = await tx.execute<{ consent_id: string }>(sql`SELECT consent_id FROM cdp_split_grants`);
        assert.deepEqual(cdpSplitRows.rows.map((r) => r.consent_id), [consentA]);

        const cdpSplitEvtRows = await tx.execute<{ event_row_id: string }>(sql`SELECT event_row_id FROM cdp_split_event_grants`);
        assert.deepEqual(cdpSplitEvtRows.rows.map((r) => r.event_row_id), [evtA]);

        // Security-invoker views enforce RLS as runtime role.
        const withdrawalView = await tx.execute<{ workspace_id: string }>(sql`SELECT workspace_id FROM consent_withdrawal_times`);
        assert.deepEqual(withdrawalView.rows.map((r) => r.workspace_id), [wsA]);

        const readableAttrView = await tx.execute<{ order_id: string }>(sql`SELECT order_id FROM order_attribution_readable`);
        assert.deepEqual(readableAttrView.rows.map((r) => r.order_id), ["ord-a-1"]);

        const transitionView = await tx.execute<{ workspace_id: string }>(sql`SELECT workspace_id FROM cdp_consent_transitions`);
        assert.deepEqual(transitionView.rows.map((r) => r.workspace_id), [wsA]);

        // Writing own Workspace A rows succeeds.
        const newSrcA = randomUUID();
        await tx.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${newSrcA}, ${wsA}, 'http', 'ws-a-extra')`);
        await tx.execute(sql`INSERT INTO source_rate_windows (source_id, window_start, count) VALUES (${newSrcA}, now(), 1)`);
        const updatedOwn = await tx.execute(sql`UPDATE source_rate_windows SET count = 2 WHERE source_id = ${newSrcA}`);
        assert.equal(updatedOwn.rowCount, 1);
        const deletedOwn = await tx.execute(sql`DELETE FROM sources WHERE id = ${newSrcA}`);
        assert.equal(deletedOwn.rowCount, 1);

        // Cross-tenant UPDATE and DELETE against Workspace B affect 0 rows.
        const crossUpdate = await tx.execute(sql`UPDATE sources SET name = 'hijacked' WHERE id = ${srcB}`);
        assert.equal(crossUpdate.rowCount, 0);
        const crossDelete = await tx.execute(sql`DELETE FROM sources WHERE id = ${srcB}`);
        assert.equal(crossDelete.rowCount, 0);
        const crossChildUpdate = await tx.execute(sql`UPDATE rate_buckets SET tokens = 0 WHERE destination_id = ${destB}`);
        assert.equal(crossChildUpdate.rowCount, 0);

        // Cross-tenant INSERT into direct table is rejected via WITH CHECK (savepoint preserves outer tx).
        await assert.rejects(
          tx.transaction(async (sp) => {
            await sp.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${randomUUID()}, ${wsB}, 'http', 'forged-b')`);
          }),
          isRlsViolation,
        );
        await assert.rejects(
          tx.transaction(async (sp) => {
            await sp.execute(sql`INSERT INTO order_attribution (workspace_id, order_id, scope, ordered_at) VALUES (${wsB}, 'forged-ord-b', 'analytics', now())`);
          }),
          isRlsViolation,
        );

        // Cross-tenant INSERT into child table pointing to Workspace B parent is rejected via WITH CHECK.
        await assert.rejects(
          tx.transaction(async (sp) => {
            await sp.execute(sql`INSERT INTO retl_sync_state (sync_id, row_key, row_hash) VALUES (${syncB}, 'forged-k', 'forged-h')`);
          }),
          isRlsViolation,
        );

        // Cross-tenant workspace_id re-parenting via UPDATE is rejected via WITH CHECK.
        await assert.rejects(
          tx.transaction(async (sp) => {
            await sp.execute(sql`UPDATE sources SET workspace_id = ${wsB} WHERE id = ${srcA}`);
          }),
          isRlsViolation,
        );
      });

      // Confirm Workspace B data is completely untouched.
      const intactB = await t.pool.query<{ name: string }>("SELECT name FROM sources WHERE id = $1", [srcB]);
      assert.deepEqual(intactB.rows, [{ name: "web-b" }]);
    });

    it("keeps withWorkspaceScope and withSystemScope strictly transaction-local across commit, rollback, and nesting on a 1-connection pool", async () => {
      const backendPid = async (exec: { execute: typeof runtimeConn.db.execute }) =>
        Number((await exec.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid);

      const readSettings = async () =>
        (await runtimeConn.db.execute<{ ws: string | null; sys: string | null; count: number; pid: number }>(sql`
          SELECT
            current_setting('archway.workspace_id', true) AS ws,
            current_setting('archway.system_scope', true) AS sys,
            (SELECT count(*)::int FROM sources) AS count,
            pg_backend_pid() AS pid
        `)).rows[0]!;

      // 1. withWorkspaceScope commit reverts cleanly on the exact same backend connection.
      const wsCommitPid = await withWorkspaceScope(runtimeConn.db, wsA, async (tx) => {
        const res = await tx.execute<{ id: string }>(sql`SELECT id FROM sources`);
        assert.deepEqual(res.rows.map((r) => r.id), [srcA]);
        return backendPid(tx);
      });
      const afterWsCommit = await readSettings();
      assert.equal(afterWsCommit.pid, wsCommitPid);
      assert.ok(!afterWsCommit.ws, `expected archway.workspace_id cleared after commit, got ${afterWsCommit.ws}`);
      assert.ok(!afterWsCommit.sys || afterWsCommit.sys === "", `expected archway.system_scope cleared after commit, got ${afterWsCommit.sys}`);
      assert.equal(afterWsCommit.count, 0);

      // 2. withWorkspaceScope rollback reverts cleanly on the exact same backend connection.
      await assert.rejects(
        withWorkspaceScope(runtimeConn.db, wsB, async (tx) => {
          const res = await tx.execute<{ id: string }>(sql`SELECT id FROM sources`);
          assert.deepEqual(res.rows.map((r) => r.id), [srcB]);
          throw new Error("intentional rollback");
        }),
        /intentional rollback/,
      );
      const afterWsRollback = await readSettings();
      assert.equal(afterWsRollback.pid, wsCommitPid);
      assert.ok(!afterWsRollback.ws);
      assert.equal(afterWsRollback.count, 0);

      // 3. withSystemScope commit sees all workspaces, then reverts cleanly on the same connection.
      const sysCommitPid = await withSystemScope(runtimeConn.db, async (tx) => {
        const res = await tx.execute<{ id: string }>(sql`SELECT id FROM sources ORDER BY name`);
        assert.deepEqual(res.rows.map((r) => r.id), [srcA, srcB]);
        // Nested workspace scope inside system scope narrows strictly, then restores outer system scope.
        await withWorkspaceScope(tx, wsA, async (inner) => {
          const innerRows = await inner.execute<{ id: string }>(sql`SELECT id FROM sources`);
          assert.deepEqual(innerRows.rows.map((r) => r.id), [srcA]);
        });
        const afterInner = await tx.execute<{ id: string }>(sql`SELECT id FROM sources ORDER BY name`);
        assert.deepEqual(afterInner.rows.map((r) => r.id), [srcA, srcB]);
        return backendPid(tx);
      });
      assert.equal(sysCommitPid, wsCommitPid);
      const afterSysCommit = await readSettings();
      assert.equal(afterSysCommit.pid, wsCommitPid);
      assert.notEqual(afterSysCommit.sys, "1");
      assert.equal(afterSysCommit.count, 0);

      // 4. withSystemScope rollback reverts cleanly on the same connection.
      await assert.rejects(
        withSystemScope(runtimeConn.db, async (tx) => {
          const res = await tx.execute<{ id: string }>(sql`SELECT id FROM sources`);
          assert.equal(res.rows.length, 2);
          throw new Error("system rollback");
        }),
        /system rollback/,
      );
      const afterSysRollback = await readSettings();
      assert.equal(afterSysRollback.pid, wsCommitPid);
      assert.notEqual(afterSysRollback.sys, "1");
      assert.equal(afterSysRollback.count, 0);
    });

    it("keeps non-superuser table-owner unscoped queries working in Step 1 and enforces fail-closed isolation on the owner after archway_force_workspace_rls()", async () => {
      const ownerRole = `connections_owner_test_${randomBytes(5).toString("hex")}`;
      const client = await t.pool.connect();
      try {
        // Run inside a rolled-back transaction so table ownership and cluster roles remain untouched.
        await client.query("BEGIN");
        await client.query(`CREATE ROLE ${ownerRole} NOSUPERUSER NOBYPASSRLS`);
        await client.query(`GRANT USAGE ON SCHEMA public TO ${ownerRole}`);
        await client.query(`ALTER TABLE public.sources OWNER TO ${ownerRole}`);

        // Step 1 (ENABLE RLS without FORCE): non-superuser table owner can run unscoped reads with zero downtime.
        await client.query(`SET LOCAL ROLE ${ownerRole}`);
        const step1OwnerRead = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM public.sources");
        assert.equal(step1OwnerRead.rows[0]?.n, 2, "Step 1 must keep table-owner unscoped queries working");
        await client.query("RESET ROLE");

        // Step 2: invoking archway_force_workspace_rls() enforces fail-closed RLS even on the table owner.
        await client.query("SELECT public.archway_force_workspace_rls()");
        await client.query(`SET LOCAL ROLE ${ownerRole}`);
        const step2OwnerUnscoped = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM public.sources");
        assert.equal(step2OwnerUnscoped.rows[0]?.n, 0, "Step 2 must fail closed for unscoped table-owner queries");

        await client.query("SELECT set_config('archway.workspace_id', $1, true)", [wsA]);
        const step2OwnerScoped = await client.query<{ id: string }>("SELECT id FROM public.sources");
        assert.deepEqual(step2OwnerScoped.rows.map((r) => r.id), [srcA]);
        await client.query("RESET ROLE");
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });
  });
});
