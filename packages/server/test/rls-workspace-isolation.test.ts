// PostgreSQL 18 Step 2 FORCE Row Level Security, scope helpers, subtle-trap regressions, and least-privilege runtime role verification.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { runCohortSync } from "../src/cdp/cohort-sync.ts";
import {
  createDb,
  runCdpMigrations,
  runMigrations,
  runWithWorkspaceScope,
  withSystemScope,
  withWorkspaceScope,
} from "../src/db/client.ts";
import { buildConsentAuditExport, verifyConsentAuditExport } from "../src/compliance/consent-audit.ts";
import { getCertificate, issueErasureCertificate, listCertificates, verifyStoredChain } from "../src/compliance/erasure-certificate.ts";
import type { Deps } from "../src/deps.ts";
import { sources } from "../src/db/schema.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { runWorkerOnce } from "../src/worker.ts";
import {
  ADMIN_KEY,
  SECRET_KEY,
  createTestApp,
  createTestDb,
  evt,
  fakeAdapter,
  fakeVendor,
  fixtureCredentials,
  seedWorkspace,
} from "./helpers.ts";

const MIGRATION_0024_SQL = readFileSync(
  new URL("../migrations/0024_workspace_force_rls.sql", import.meta.url),
  "utf8",
);
const MIGRATION_0025_SQL = readFileSync(
  new URL("../migrations/0025_enable_force_rls.sql", import.meta.url),
  "utf8",
);
const MIGRATION_0026_SQL = readFileSync(
  new URL("../migrations/0026_compliance_certificates.sql", import.meta.url),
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

describe("PostgreSQL 18 Row Level Security (Step 2 FORCE RLS) and workspace scope helpers", () => {
  it("enables and forces RLS on all core tables out of the box after migration 0025, idempotently", async (ctx) => {
    const t = await createTestDb({ cdpEnabled: false });
    ctx.after(() => t.drop());

    // Idempotent re-run via Drizzle migrator, 0024, 0025, 0026, and direct helper calls.
    await runMigrations(t.runtimeDb);
    await t.pool.query(MIGRATION_0024_SQL);
    for (const stmt of MIGRATION_0025_SQL.split("--> statement-breakpoint")) {
      if (stmt.trim()) await t.pool.query(stmt);
    }
    for (const stmt of MIGRATION_0026_SQL.split("--> statement-breakpoint")) {
      if (stmt.trim()) await t.pool.query(stmt);
    }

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

    const core = await queryCoreTables();
    assert.ok(core.rows.length >= 30, `expected at least 30 core tables, got ${core.rows.length}`);
    const coreTableNames = new Set(core.rows.map((r) => r.tablename));
    for (const coreTable of ["order_attribution", "attribution_refusals", "attribution_links", "compliance_erasure_certificates", "compliance_erasure_fanout", "creators", "creator_codes"]) {
      assert.ok(coreTableNames.has(coreTable), `expected ${coreTable} in core tables`);
    }
    for (const row of core.rows) {
      assert.equal(row.relrowsecurity, true, `RLS not enabled on core table ${row.tablename}`);
      assert.equal(row.relforcerowsecurity, true, `FORCE RLS not enabled on core table ${row.tablename}`);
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

    // Re-running helper functions remains idempotent and never downgrades FORCE RLS.
    await t.pool.query("SELECT public.archway_apply_workspace_rls()");
    await t.pool.query("SELECT public.archway_force_workspace_rls()");

    const rechecked = await queryCoreTables();
    assert.equal(rechecked.rows.length, core.rows.length);
    for (const row of rechecked.rows) {
      assert.equal(row.relrowsecurity, true, `RLS must remain enabled on core table ${row.tablename}`);
      assert.equal(row.relforcerowsecurity, true, `FORCE RLS must remain enabled on core table ${row.tablename}`);
      assert.ok(row.policy_count >= 1, `missing RLS policy on core table ${row.tablename}`);
    }
  });

  it("enables and forces RLS on all 66 core+CDP tables and 6 security_invoker views out of the box and after later CDP upgrade", async (ctx) => {
    // Regression (c): start with a core-only DB (already forced by 0025), then upgrade with runCdpMigrations().
    const t = await createTestDb({ cdpEnabled: false });
    ctx.after(() => t.drop());

    const assertAllProtected = async (phase: string, minTables: number, expectCdpViews: boolean) => {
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

      assert.ok(tables.rows.length >= minTables, `[${phase}] expected at least ${minTables} tables, got ${tables.rows.length}`);
      const allTableNames = new Set(tables.rows.map((r) => r.tablename));
      for (const attributionTable of ["order_attribution", "attribution_refusals", "attribution_links"]) {
        assert.ok(allTableNames.has(attributionTable), `[${phase}] expected ${attributionTable} in tables`);
      }
      for (const row of tables.rows) {
        assert.equal(row.relrowsecurity, true, `[${phase}] RLS not enabled on table ${row.tablename}`);
        assert.equal(row.relforcerowsecurity, true, `[${phase}] FORCE RLS not enabled on table ${row.tablename}`);
        assert.ok(row.policy_count >= 1, `[${phase}] missing RLS policy on table ${row.tablename}`);
      }

      const expectedViews: ReadonlyArray<readonly [string, string]> = expectCdpViews
        ? [
            ["public", "consent_withdrawal_times"],
            ["public", "order_attribution_readable"],
            ["public", "cdp_effective_consent"],
            ["public", "cdp_consent_transitions"],
            ["cdp_related", "account"],
            ["cdp_related", "household"],
          ]
        : [
            ["public", "consent_withdrawal_times"],
            ["public", "order_attribution_readable"],
          ];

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

    // Core-only DB already has FORCE RLS enabled on all core tables.
    await assertAllProtected("core-only after 0025", 30, false);

    // Later upgrade via runCdpMigrations() must automatically apply AND force RLS on every newly added CDP table!
    await runCdpMigrations(t.runtimeDb);
    await assertAllProtected("after runCdpMigrations() upgrade on forced core DB", 66, true);

    // Idempotent re-application via runCdpMigrations, 0024, 0026, and helper calls preserves 68/68 FORCE RLS.
    await runCdpMigrations(t.runtimeDb);
    await t.pool.query(MIGRATION_0024_SQL);
    for (const stmt of MIGRATION_0026_SQL.split("--> statement-breakpoint")) {
      if (stmt.trim()) await t.pool.query(stmt);
    }
    await t.pool.query("SELECT public.archway_apply_workspace_rls()");
    await t.pool.query("SELECT public.archway_force_workspace_rls()");
    await assertAllProtected("after idempotent Step 2 re-apply", 68, true);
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
        rolname: string;
        rolcanlogin: boolean;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolinherit: boolean;
        rolreplication: boolean;
        is_worker_member: boolean;
      }>(`
        SELECT
          rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit, rolreplication,
          pg_has_role(rolname, 'connections_worker', 'MEMBER') AS is_worker_member
        FROM pg_roles
        WHERE rolname IN ('connections_runtime', 'connections_worker')
        ORDER BY rolname
      `);
      assert.deepEqual(roleRes.rows, [
        {
          rolname: "connections_runtime",
          rolcanlogin: true,
          rolsuper: false,
          rolbypassrls: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolinherit: false,
          rolreplication: false,
          is_worker_member: false,
        },
        {
          rolname: "connections_worker",
          rolcanlogin: true,
          rolsuper: false,
          rolbypassrls: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolinherit: false,
          rolreplication: false,
          is_worker_member: true,
        },
      ]);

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

      // Verify PR #60-#70 tables (0027, 0029, 0030) are also granted DML to connections_runtime.
      const newerTables = [
        "commerce_products",
        "commerce_product_variants",
        "cdp_custom_object_types",
        "cdp_custom_object_records",
        "cdp_frequency_cap_policies",
        "cdp_frequency_sends",
        "creators",
        "creator_codes",
      ];
      for (const tbl of newerTables) {
        const res = await client.query<{ ok: boolean }>(
          `SELECT
             has_table_privilege('connections_runtime', $1, 'SELECT')
             AND has_table_privilege('connections_runtime', $1, 'INSERT')
             AND has_table_privilege('connections_runtime', $1, 'UPDATE')
             AND has_table_privilege('connections_runtime', $1, 'DELETE')
             AND NOT has_table_privilege('connections_runtime', $1, 'TRUNCATE') AS ok`,
          [`public.${tbl}`],
        );
        assert.equal(res.rows[0]?.ok, true, `connections_runtime missing least-privilege DML on public.${tbl}`);
      }

      // Regression: running setup-app-role.sql as superuser `postgres` (the documented single-host command)
      // must set ALTER DEFAULT PRIVILEGES FOR ROLE <database owner>, so future tables created by the
      // migration owner role automatically grant DML to connections_runtime without a manual re-run.
      const dbOwner = (
        await client.query<{ owner: string }>(
          "SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()",
        )
      ).rows[0]!.owner;
      await client.query(`SET LOCAL ROLE "${dbOwner}"`);
      await client.query("CREATE TABLE public._setup_role_future_migration_probe (id uuid PRIMARY KEY)");
      await client.query("RESET ROLE");
      const futurePriv = await client.query<{ ok: boolean }>(`
        SELECT
          has_table_privilege('connections_runtime', 'public._setup_role_future_migration_probe', 'SELECT')
          AND has_table_privilege('connections_runtime', 'public._setup_role_future_migration_probe', 'INSERT')
          AND has_table_privilege('connections_runtime', 'public._setup_role_future_migration_probe', 'UPDATE')
          AND has_table_privilege('connections_runtime', 'public._setup_role_future_migration_probe', 'DELETE') AS ok
      `);
      assert.equal(
        futurePriv.rows[0]?.ok,
        true,
        `future tables created by database owner ${dbOwner} must automatically grant DML to connections_runtime`,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  describe("runtime NOBYPASSRLS enforcement across workspaces and single-connection pooling", () => {
    let t: Awaited<ReturnType<typeof createTestDb>>;
    let runtimeRole: string;
    let workerRole: string;
    let runtimeConn: ReturnType<typeof createDb>;
    let workerConn: ReturnType<typeof createDb>;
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
    let receiptA: string;
    let receiptB: string;

    before(async () => {
      t = await createTestDb({ cdpEnabled: true });
      runtimeRole = `connections_rls_test_${randomBytes(5).toString("hex")}`;
      workerRole = `connections_wk_test_${randomBytes(5).toString("hex")}`;
      const runtimePassword = randomBytes(16).toString("hex");
      const workerPassword = randomBytes(16).toString("hex");

      // Ensure the canonical `connections_worker` authorization group exists on the test cluster.
      await t.pool.query(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connections_worker') THEN
            CREATE ROLE connections_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
          END IF;
        EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
        END $$
      `);

      // Create isolated NOBYPASSRLS runtime (non-worker) and worker (connections_worker member) roles.
      const dbName = (await t.pool.query<{ db: string }>("SELECT current_database() AS db")).rows[0]!.db;
      for (const [role, password, isWorker] of [
        [runtimeRole, runtimePassword, false],
        [workerRole, workerPassword, true],
      ] as const) {
        await t.pool.query(
          `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
        );
        if (isWorker) {
          await t.pool.query(`GRANT connections_worker TO ${role}`);
        }
        await t.pool.query(`GRANT CONNECT ON DATABASE "${dbName}" TO ${role}`);
        await t.pool.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await t.pool.query(`GRANT USAGE ON SCHEMA cdp_related TO ${role}`);
        await t.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
        await t.pool.query(`REVOKE ALL ON TABLE public.cdp_schema_migrations FROM ${role}`);
        await t.pool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
        await t.pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA cdp_related TO ${role}`);
      }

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
      receiptA = randomUUID();
      receiptB = randomUUID();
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
        `INSERT INTO retl_sync_runs (workspace_id, sync_id, lease_token, status, trigger, started_at)
         VALUES ($1, $2, uuidv7(), 'reading', 'manual', now()), ($3, $4, uuidv7(), 'reading', 'manual', now())`,
        [wsA, syncA, wsB, syncB],
      );
      await t.pool.query(
        `INSERT INTO retl_sync_drafts (workspace_id, sync_id, author_hash, base_version, proposed_schedule_minutes)
         VALUES ($1, $2, 'author', 'base', 15), ($3, $4, 'other', 'base', 30)`,
        [wsA, syncA, wsB, syncB],
      );
      await t.pool.query(
        `INSERT INTO retl_sync_triggers (workspace_id, sync_id, request_id, author_hash, revision, mode)
         VALUES ($1, $2, uuidv7(), 'author', 'base', 'incremental'), ($3, $4, uuidv7(), 'other', 'base', 'reset_cdc')`,
        [wsA, syncA, wsB, syncB],
      );
      await t.pool.query(
        `INSERT INTO retl_sync_retirements
           (workspace_id, sync_id, source_id, destination_id, actor_hash, revision, checkpoint_rows, runs, drafts, triggers)
         VALUES ($1, uuidv7(), uuidv7(), uuidv7(), 'author', 'base', 1, 0, 0, 0),
                ($2, uuidv7(), uuidv7(), uuidv7(), 'other', 'base', 1, 0, 0, 0)`,
        [wsA, wsB],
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
        `INSERT INTO creators (id, workspace_id, key, name)
         VALUES ('0190a0b0-0000-7000-8000-00000000c0a1', $1, 'maker', 'Maker A'), ('0190a0b0-0000-7000-8000-00000000c0b1', $2, 'maker', 'Maker B')`,
        [wsA, wsB],
      );
      await t.pool.query(
        `INSERT INTO creator_codes (workspace_id, creator_id, code, starts_at)
         VALUES ($1, '0190a0b0-0000-7000-8000-00000000c0a1', 'CODE-A', now()), ($2, '0190a0b0-0000-7000-8000-00000000c0b1', 'CODE-B', now())`,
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
      await t.pool.query(
        `INSERT INTO erasure_receipts (id, workspace_id, key_hashes, status, events_deleted, deliveries_cancelled, stopped_before_send, in_flight_cancelled, sinks)
         VALUES
           ($1, $2, ARRAY['a'::text], 'completed', 1, 0, 0, 0, '{}'::jsonb),
           ($3, $4, ARRAY['b'::text], 'completed', 1, 0, 0, 0, '{}'::jsonb)`,
        [receiptA, wsA, receiptB, wsB],
      );
      const preDeps = (db: typeof t.db): Deps => ({
        db,
        adapters: {},
        credentials: fixtureCredentials({}),
        fetch,
        secretKey: SECRET_KEY,
      });
      // Seed Workspace B's certificate via owner pool so we can verify Workspace A's NOBYPASSRLS runtime cannot read it.
      const certB = await issueErasureCertificate(preDeps(t.db), wsB, receiptB);
      assert.equal(certB.kind, "issued");

      // Single-connection pools so transaction-local cleanup is proven on the exact same PG backend.
      runtimeConn = createDb(roleUrl(t.url, runtimeRole, runtimePassword), { max: 1 });
      workerConn = createDb(roleUrl(t.url, workerRole, workerPassword), { max: 1 });
    });

    after(async () => {
      if (runtimeConn) await runtimeConn.pool.end().catch(() => {});
      if (workerConn) await workerConn.pool.end().catch(() => {});
      if (t) {
        const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";
        await t.drop();
        const admin = new pg.Client({ connectionString: adminUrl });
        await admin.connect();
        try {
          await admin.query(`DROP ROLE IF EXISTS ${runtimeRole}`);
          await admin.query(`DROP ROLE IF EXISTS ${workerRole}`);
        } finally {
          await admin.end();
        }
      }
    });

    it("fails closed when canonical workspace scope is unset (0 rows on SELECT, 42501 on INSERT)", async () => {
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
          "retl_sync_runs",
          "retl_sync_drafts",
          "retl_sync_triggers",
          "retl_sync_retirements",
          "alert_state",
          "consent_withdrawals",
          "shopify_erasures",
          "shopify_order_bodies",
          "order_attribution",
          "attribution_refusals",
          "attribution_links",
          "compliance_erasure_certificates",
          "compliance_erasure_fanout",
          "creators",
          "creator_codes",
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
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO compliance_erasure_certificates (id, workspace_id, erasure_receipt_id, seq, prev_chain_hash, certificate_hash, signature_hmac, certificate_json)
          VALUES (${randomUUID()}, ${wsA}, ${receiptA}, 99, ${"0".repeat(64)}, ${"1".repeat(64)}, ${"2".repeat(64)}, '{}'::jsonb)`),
        isRlsViolation,
      );
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO creators (workspace_id, key, name) VALUES (${wsA}, 'unscoped', 'Unscoped')`),
        isRlsViolation,
      );
      await assert.rejects(
        runtimeConn.db.execute(sql`INSERT INTO creator_codes (workspace_id, creator_id, code, starts_at) VALUES (${wsA}, '0190a0b0-0000-7000-8000-00000000c0a1', 'UNSCOPED', now())`),
        isRlsViolation,
      );
    });

    it("runs compliance certificate issuance, reads, chain verification, and consent audit under NOBYPASSRLS runtime role strictly isolated per workspace", async () => {
      const runtimeDeps: Deps = {
        db: runtimeConn.db,
        adapters: {},
        credentials: fixtureCredentials({}),
        fetch,
        secretKey: SECRET_KEY,
      };
      // Issue Workspace A's certificate using the NOBYPASSRLS runtime role (workspace-scoped internally).
      const issuedA = await issueErasureCertificate(runtimeDeps, wsA, receiptA);
      assert.equal(issuedA.kind, "issued");
      assert.equal(issuedA.created, true);
      assert.equal(issuedA.certificate.payload.workspace_id, wsA.toLowerCase());
      assert.equal(issuedA.certificate.payload.seq, 1);

      // Workspace A runtime queries see ONLY Workspace A's certificate, never Workspace B's.
      const listA = await listCertificates(runtimeDeps, wsA);
      assert.equal(listA.length, 1);
      assert.equal(listA[0]?.id, issuedA.certificate.payload.certificate_id);

      const fetchedA = await getCertificate(runtimeDeps, wsA, issuedA.certificate.payload.certificate_id);
      assert.ok(fetchedA);
      assert.equal(fetchedA.certificate.certificate_hash, issuedA.certificate.certificate_hash);

      // Workspace A cannot read Workspace B's receipt or certificate through compliance helpers.
      const foreignList = await listCertificates(runtimeDeps, wsB);
      assert.equal(foreignList.length, 1);
      assert.notEqual(foreignList[0]?.id, issuedA.certificate.payload.certificate_id);
      assert.equal(await getCertificate(runtimeDeps, wsA, foreignList[0]!.id), undefined);

      // Chain verification and consent audit export both work under NOBYPASSRLS runtime role.
      const chainA = await verifyStoredChain(runtimeDeps, wsA);
      assert.equal(chainA.chain_valid, true);
      assert.equal(chainA.certificates_checked, 1);

      const now = new Date();
      const auditA = await buildConsentAuditExport(runtimeDeps, wsA, { from: new Date(now.getTime() - 86_400_000), to: new Date(now.getTime() + 60_000) });
      assert.deepEqual(verifyConsentAuditExport(auditA, { secretKey: SECRET_KEY }), { valid: true });
      assert.equal(auditA.payload.workspace_id, wsA.toLowerCase());
      assert.equal(auditA.payload.erasures.certificates_total, 1);
      assert.equal(auditA.payload.erasures.chain_valid, true);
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

        const retlRuns = await tx.execute<{ sync_id: string }>(sql`SELECT sync_id FROM retl_sync_runs`);
        assert.deepEqual(retlRuns.rows.map(r => r.sync_id), [syncA]);

        const retlDrafts = await tx.execute<{ sync_id: string }>(sql`SELECT sync_id FROM retl_sync_drafts`);
        assert.deepEqual(retlDrafts.rows.map(r => r.sync_id), [syncA]);

        const retlTriggers = await tx.execute<{ sync_id: string }>(sql`SELECT sync_id FROM retl_sync_triggers`);
        assert.deepEqual(retlTriggers.rows.map(r => r.sync_id), [syncA]);

        const retired = await tx.execute<{ workspace_id: string }>(sql`SELECT workspace_id FROM retl_sync_retirements`);
        assert.deepEqual(retired.rows.map(r => r.workspace_id), [wsA]);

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

        const creatorRows = await tx.execute<{ name: string }>(sql`SELECT name FROM creators`);
        assert.deepEqual(creatorRows.rows.map((r) => r.name), ["Maker A"]);
        const creatorCodeRows = await tx.execute<{ code: string }>(sql`SELECT code FROM creator_codes`);
        assert.deepEqual(creatorCodeRows.rows.map((r) => r.code), ["CODE-A"]);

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

        await assert.rejects(
          tx.transaction(async sp => {
            await sp.execute(sql`INSERT INTO retl_sync_runs (workspace_id, sync_id, lease_token, status, trigger, started_at, finished_at)
              VALUES (${wsB}, ${syncB}, uuidv7(), 'failed', 'manual', now(), now())`);
          }),
          isRlsViolation,
        );

        await assert.rejects(
          tx.transaction(async sp => {
            await sp.execute(sql`INSERT INTO retl_sync_drafts (workspace_id, sync_id, author_hash, base_version, proposed_schedule_minutes)
              VALUES (${wsB}, ${syncB}, 'foreign', 'base', 60)`);
          }),
          isRlsViolation,
        );

        await assert.rejects(
          tx.transaction(async sp => {
            await sp.execute(sql`INSERT INTO retl_sync_retirements
              (workspace_id, sync_id, source_id, destination_id, actor_hash, revision, checkpoint_rows, runs, drafts, triggers)
              VALUES (${wsB}, uuidv7(), uuidv7(), uuidv7(), 'foreign', 'base', 1, 0, 0, 0)`);
          }),
          isRlsViolation,
        );

        await assert.rejects(
          tx.transaction(async sp => {
            await sp.execute(sql`INSERT INTO retl_sync_triggers (workspace_id, sync_id, request_id, author_hash, revision, mode)
              VALUES (${wsB}, ${syncB}, uuidv7(), 'foreign', 'base', 'incremental')`);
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

      const readSettings = async (conn: ReturnType<typeof createDb>) =>
        (await conn.db.execute<{ app_ws: string | null; app_sys: string | null; ws: string | null; sys: string | null; count: number; pid: number }>(sql`
          SELECT
            current_setting('app.workspace_id', true) AS app_ws,
            current_setting('app.system_scope', true) AS app_sys,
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
      const afterWsCommit = await readSettings(runtimeConn);
      assert.equal(afterWsCommit.pid, wsCommitPid);
      assert.ok(!afterWsCommit.app_ws, `expected app.workspace_id cleared after commit, got ${afterWsCommit.app_ws}`);
      assert.ok(!afterWsCommit.app_sys || afterWsCommit.app_sys === "", `expected app.system_scope cleared after commit, got ${afterWsCommit.app_sys}`);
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
      const afterWsRollback = await readSettings(runtimeConn);
      assert.equal(afterWsRollback.pid, wsCommitPid);
      assert.ok(!afterWsRollback.app_ws);
      assert.ok(!afterWsRollback.ws);
      assert.equal(afterWsRollback.count, 0);

      // 2b. Ordinary runtime role (NOT a member of connections_worker) is DENIED system scope even via withSystemScope.
      const deniedSystemRows = await withSystemScope(runtimeConn.db, async (tx) => {
        const res = await tx.execute<{ id: string }>(sql`SELECT id FROM sources`);
        return res.rows;
      });
      assert.deepEqual(deniedSystemRows, [], "connections_runtime must be denied cross-workspace system scope");

      // 3. Authorized worker role withSystemScope commit sees all workspaces, then reverts cleanly on the same connection.
      const sysCommitPid = await withSystemScope(workerConn.db, async (tx) => {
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
      const afterSysCommit = await readSettings(workerConn);
      assert.equal(afterSysCommit.pid, sysCommitPid);
      assert.notEqual(afterSysCommit.app_sys, "1");
      assert.notEqual(afterSysCommit.sys, "1");
      assert.equal(afterSysCommit.count, 0);

      // 4. withSystemScope rollback reverts cleanly on the same connection.
      await assert.rejects(
        withSystemScope(workerConn.db, async (tx) => {
          const res = await tx.execute<{ id: string }>(sql`SELECT id FROM sources`);
          assert.equal(res.rows.length, 2);
          throw new Error("system rollback");
        }),
        /system rollback/,
      );
      const afterSysRollback = await readSettings(workerConn);
      assert.equal(afterSysRollback.pid, sysCommitPid);
      assert.notEqual(afterSysRollback.app_sys, "1");
      assert.notEqual(afterSysRollback.sys, "1");
      assert.equal(afterSysRollback.count, 0);
    });

    it("enforces fail-closed isolation even on the non-superuser table owner out of the box under Step 2 FORCE RLS", async () => {
      const ownerRole = `connections_owner_test_${randomBytes(5).toString("hex")}`;
      const client = await t.pool.connect();
      try {
        // Run inside a rolled-back transaction so table ownership and cluster roles remain untouched.
        await client.query("BEGIN");
        await client.query(`CREATE ROLE ${ownerRole} NOSUPERUSER NOBYPASSRLS`);
        await client.query(`GRANT USAGE ON SCHEMA public TO ${ownerRole}`);
        await client.query(`ALTER TABLE public.sources OWNER TO ${ownerRole}`);

        // Under Step 2 (0025_enable_force_rls.sql), even the table owner fails closed when unscoped.
        await client.query(`SET LOCAL ROLE ${ownerRole}`);
        const step2OwnerUnscoped = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM public.sources");
        assert.equal(step2OwnerUnscoped.rows[0]?.n, 0, "Step 2 must fail closed for unscoped table-owner queries");

        await client.query("SAVEPOINT owner_unscoped_insert");
        await assert.rejects(
          client.query("INSERT INTO public.sources (id, workspace_id, kind, name) VALUES ($1, $2, 'http', 'owner-fail')", [
            randomUUID(),
            wsA,
          ]),
          isRlsViolation,
        );
        await client.query("ROLLBACK TO SAVEPOINT owner_unscoped_insert");

        await client.query("SELECT set_config('archway.workspace_id', $1, true), set_config('archway.system_scope', '1', true)", [wsB]);
        assert.deepEqual((await client.query("SELECT id FROM public.sources")).rows, []);

        await client.query("SELECT set_config('app.workspace_id', $1, true)", [wsA]);
        const step2OwnerScoped = await client.query<{ id: string }>("SELECT id FROM public.sources");
        assert.deepEqual(step2OwnerScoped.rows.map((r) => r.id), [srcA]);

        await client.query("SELECT set_config('app.workspace_id', '', true), set_config('app.system_scope', '1', true)");
        const step2OwnerSystem = await client.query<{ id: string }>("SELECT id FROM public.sources ORDER BY name");
        assert.deepEqual(step2OwnerSystem.rows.map((r) => r.id), [srcA, srcB]);
        await client.query("RESET ROLE");
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });
  });

  describe("Step 2 FORCE RLS subtle-trap & runtime regressions", () => {
    it("fails closed on unscoped deps.db queries outside ALS/scope helpers (0 rows SELECT, 42501 INSERT)", async (ctx) => {
      const t = await createTestApp({ cdpEnabled: true });
      ctx.after(() => t.drop());
      const w = await seedWorkspace(t, { slug: "unscoped-fail-closed" });

      // Outside ALS / withWorkspaceScope / withSystemScope, t.deps.db (NOBYPASSRLS table owner) fails closed.
      const unscopedRead = await t.deps.db.select().from(sources);
      assert.equal(unscopedRead.length, 0, "unscoped deps.db SELECT must return 0 rows under FORCE RLS");

      await assert.rejects(
        t.deps.db.insert(sources).values({ workspaceId: w.workspaceId, kind: "http", name: "unscoped-insert" }),
        isRlsViolation,
      );

      // Inside runWithWorkspaceScope, the exact same deps.db sees strictly the scoped workspace's rows.
      const scopedRead = await runWithWorkspaceScope(w.workspaceId, () => t.deps.db.select().from(sources));
      assert.ok(scopedRead.length >= 1);
      assert.ok(scopedRead.every((s) => s.workspaceId === w.workspaceId));

      // After runWithWorkspaceScope exits, unscoped queries fail closed again.
      const afterRead = await t.deps.db.select().from(sources);
      assert.equal(afterRead.length, 0);
    });

    it("rejects cross-shop Shopify order body replay with 409 order_shop_mismatch under FORCE RLS", async (ctx) => {
      const secret = "shopify-force-rls-secret-0123456789abcdef";
      const t = await createTestApp({ cdpEnabled: true });
      ctx.after(() => t.drop());
      const app = createApp({ ...t.deps, shopifyShellSecret: secret, shopifyAppProfiles: true });

      const shopA = { shopId: "9101", shopDomain: "rls-alpha.myshopify.com", installationGeneration: 1 };
      const shopB = { shopId: "9102", shopDomain: "rls-beta.myshopify.com", installationGeneration: 1 };

      const postBridge = async (action: string, payload: unknown) => {
        const path = `/v1/host/shopify/shell/${action}`;
        const raw = JSON.stringify(payload);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const nonce = randomBytes(16).toString("hex");
        const signature = signShopifyShellRequest(secret, { path, timestamp, nonce, body: raw });
        const res = await app.request(path, {
          method: "POST",
          body: raw,
          headers: {
            "content-type": "application/json",
            "x-archway-timestamp": timestamp,
            "x-archway-nonce": nonce,
            "x-archway-signature": signature,
          },
        });
        return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
      };

      assert.equal((await postBridge("provision", shopA)).status, 200);
      assert.equal((await postBridge("provision", shopB)).status, 200);

      const rawOrderBody = JSON.stringify({
        id: 9910001,
        number: 1,
        order_number: 9101,
        currency: "USD",
        total_price: "42.00",
        processed_at: new Date(Date.now() - 60_000).toISOString(),
        email: "shopper@example.com",
        customer: { id: 8801, email: "shopper@example.com" },
        line_items: [{ product_id: 1, variant_id: 2, quantity: 1, price: "42.00" }],
      });

      const first = await postBridge("order-event", { ...shopA, topic: "orders/paid", body: rawOrderBody });
      assert.equal(first.status, 200, JSON.stringify(first.json));

      // Replaying Shop A's exact raw body under Shop B must detect the conflict and return 409 order_shop_mismatch.
      const replayOnB = await postBridge("order-event", { ...shopB, topic: "orders/paid", body: rawOrderBody });
      assert.equal(replayOnB.status, 409, JSON.stringify(replayOnB.json));
      assert.equal(replayOnB.json.error, "order_shop_mismatch");

      // Idempotent retry by owning Shop A still succeeds cleanly.
      const retryOnA = await postBridge("order-event", { ...shopA, topic: "orders/paid", body: rawOrderBody });
      assert.equal(retryOnA.status, 200, JSON.stringify(retryOnA.json));

      const shopBEvents = await t.pool.query(
        `SELECT e.event_id FROM events e
         JOIN shopify_shops s ON s.workspace_id = e.workspace_id
         WHERE s.shop_id = $1`,
        [shopB.shopId],
      );
      assert.equal(shopBEvents.rows.length, 0, "Shop B must not store replayed order from Shop A");
    });

    it("distinguishes cohort sync row-lock contention from 404 under FORCE RLS", async (ctx) => {
      const t = await createTestApp({ cdpEnabled: true });
      ctx.after(() => t.drop());
      const w = await seedWorkspace(t, { slug: "cohort-lock-rls" });

      const audienceId = randomUUID();
      const syncId = randomUUID();
      await t.pool.query(
        `INSERT INTO cdp_audiences (workspace_id, audience_id, name, ir_json, portability_tier, graph_usable)
         VALUES ($1, $2, 'Lock Test Audience', '{"version":"audience-ir/1"}'::jsonb, 'shopify_core', true)`,
        [w.workspaceId, audienceId],
      );
      await t.pool.query(
        `INSERT INTO cdp_audience_syncs
           (id, workspace_id, audience_id, name, destination_type, config_json, sealed_credentials, enabled, schedule_minutes)
         VALUES
           ($1, $2, $3, 'Lock Sync', 'meta_custom_audience', '{}'::jsonb, 'sealed-unused', true, 60)`,
        [syncId, w.workspaceId, audienceId],
      );

      // Hold a FOR UPDATE lock on the sync row in a separate connection to force SKIP LOCKED to return 0 rows.
      const holder = await t.pool.connect();
      try {
        await holder.query("BEGIN");
        const locked = await holder.query(
          "SELECT 1 FROM cdp_audience_syncs WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
          [w.workspaceId, syncId],
        );
        assert.equal(locked.rowCount, 1);

        // Under lock contention, runCohortSync must still see the sync via workspace-scoped existence check (NOT null / 404).
        const contended = await runCohortSync(t.deps, w.workspaceId, syncId);
        assert.deepEqual(contended, { delivered: 0, pending: 0, dead_letter: 0 });

        const httpContended = await t.call(
          "POST",
          `/admin/v1/workspaces/${w.slug}/cdp/audience-syncs/${syncId}/run`,
          { admin: true },
        );
        assert.equal(httpContended.status, 200, httpContended.text);
        assert.deepEqual(httpContended.json, { delivered: 0, pending: 0, dead_letter: 0 });

        // A genuinely missing syncId still returns null / 404.
        const missingId = randomUUID();
        assert.equal(await runCohortSync(t.deps, w.workspaceId, missingId), null);
        const httpMissing = await t.call(
          "POST",
          `/admin/v1/workspaces/${w.slug}/cdp/audience-syncs/${missingId}/run`,
          { admin: true },
        );
        assert.equal(httpMissing.status, 404);
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        holder.release();
      }
    });

    it("serves end-to-end HTTP and Shopify bridge traffic under least-privilege connections_runtime and worker delivery under connections_worker", async (ctx) => {
      const db = await createTestDb({ cdpEnabled: true });
      const runtimeRole = `connections_rt_e2e_${randomBytes(5).toString("hex")}`;
      const workerRole = `connections_wk_e2e_${randomBytes(5).toString("hex")}`;
      const runtimePassword = randomBytes(16).toString("hex");
      const workerPassword = randomBytes(16).toString("hex");
      const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";

      // Ensure canonical `connections_worker` role exists, then provision isolated runtime & worker test logins via setup-app-role.sql.
      await db.pool.query(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connections_worker') THEN
            CREATE ROLE connections_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
          END IF;
        EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
        END $$
      `);
      await db.pool.query(
        SETUP_APP_ROLE_SQL
          .replaceAll("connections_runtime", runtimeRole)
          .replaceAll("connections_worker", workerRole),
      );
      await db.pool.query(`ALTER ROLE ${runtimeRole} PASSWORD '${runtimePassword}'`);
      await db.pool.query(`ALTER ROLE ${workerRole} PASSWORD '${workerPassword}'`);
      await db.pool.query(`GRANT connections_worker TO ${workerRole}`);

      const rt = createDb(roleUrl(db.url, runtimeRole, runtimePassword), { max: 8 });
      const wk = createDb(roleUrl(db.url, workerRole, workerPassword), { max: 4 });
      ctx.after(async () => {
        await rt.pool.end().catch(() => {});
        await wk.pool.end().catch(() => {});
        await db.drop();
        const admin = new pg.Client({ connectionString: adminUrl });
        await admin.connect();
        try {
          await admin.query(`DROP ROLE IF EXISTS ${runtimeRole}`);
          await admin.query(`DROP ROLE IF EXISTS ${workerRole}`);
        } finally {
          await admin.end();
        }
      });

      const vendor = fakeVendor();
      const bridgeSecret = "runtime-role-bridge-secret-0123456789abcd";
      const runtimeDeps = {
        db: rt.db,
        pool: rt.pool,
        adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") },
        credentials: fixtureCredentials({ CONNECTIONS_FAKE_MARKETING_TOKEN: "tok_rt_secret" }),
        fetch: vendor.fetch,
        secretKey: SECRET_KEY,
        adminKey: ADMIN_KEY,
        cdpEnabled: true,
        shopifyShellSecret: bridgeSecret,
        shopifyAppProfiles: true,
      };
      const workerDeps = { ...runtimeDeps, db: wk.db, pool: wk.pool };
      const app = createApp(runtimeDeps);

      const call = async (method: string, path: string, opts: { admin?: boolean; key?: string; body?: unknown } = {}) => {
        const headers: Record<string, string> = {};
        if (opts.admin) headers.authorization = `Bearer ${ADMIN_KEY}`;
        else if (opts.key) headers.authorization = `Bearer ${opts.key}`;
        if (opts.body !== undefined) headers["content-type"] = "application/json";
        const res = await app.request(path, {
          method,
          headers,
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        });
        const text = await res.text();
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(text) as Record<string, unknown>;
        } catch {
          // non-JSON response
        }
        return { status: res.status, text, json };
      };

      // 1. Admin workspace + source + destination management.
      const wsRes = await call("POST", "/admin/v1/workspaces", {
        admin: true,
        body: { slug: "rt-e2e", name: "Runtime E2E" },
      });
      assert.equal(wsRes.status, 201, wsRes.text);
      const listRes = await call("GET", "/admin/v1/workspaces", { admin: true });
      assert.equal(listRes.status, 200, listRes.text);
      assert.equal((listRes.json as unknown as unknown[]).length, 1);

      const srcRes = await call("POST", "/admin/v1/workspaces/rt-e2e/sources", {
        admin: true,
        body: { kind: "http", name: "web", default_consent_scope: "marketing" },
      });
      assert.equal(srcRes.status, 201, srcRes.text);
      const writeKey = srcRes.json.write_key as string;

      const destRes = await call("POST", "/admin/v1/workspaces/rt-e2e/destinations", {
        admin: true,
        body: { type: "fake_marketing", name: "ads", enabled: true, config: {} },
      });
      assert.equal(destRes.status, 201, destRes.text);

      // 2. Public /v1/track and /v1/batch ingest + worker delivery.
      const trackRes = await call("POST", "/v1/track", {
        key: writeKey,
        body: evt({ event_id: "rt_track_001", event_name: "page_view", consent: { scope: "marketing" } }),
      });
      assert.equal(trackRes.status, 202, trackRes.text);

      const batchRes = await call("POST", "/v1/batch", {
        key: writeKey,
        body: {
          events: [
            evt({ event_id: "rt_batch_001", event_name: "add_to_cart", consent: { scope: "marketing" } }),
            evt({
              event_id: "rt_batch_002",
              event_name: "purchase",
              source: "server",
              properties: { order_id: "rt_ord_1", currency: "USD", value_minor: 2500 },
              consent: { scope: "marketing" },
            }),
          ],
        },
      });
      assert.equal(batchRes.status, 202, batchRes.text);
      assert.equal(batchRes.json.accepted, 2, batchRes.text);

      const delivered = await runWorkerOnce(workerDeps);
      assert.equal(delivered.delivered, 3);
      assert.equal(vendor.received.get("rt_track_001"), 1);
      assert.equal(vendor.received.get("rt_batch_001"), 1);
      assert.equal(vendor.received.get("rt_batch_002"), 1);

      // 3. Shopify bridge provision + order + cross-shop replay protection under connections_runtime.
      const postBridge = async (action: string, payload: unknown) => {
        const path = `/v1/host/shopify/shell/${action}`;
        const raw = JSON.stringify(payload);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const nonce = randomBytes(16).toString("hex");
        const signature = signShopifyShellRequest(bridgeSecret, { path, timestamp, nonce, body: raw });
        const res = await app.request(path, {
          method: "POST",
          body: raw,
          headers: {
            "content-type": "application/json",
            "x-archway-timestamp": timestamp,
            "x-archway-nonce": nonce,
            "x-archway-signature": signature,
          },
        });
        return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
      };
      const shop1 = { shopId: "9201", shopDomain: "rt-shop-1.myshopify.com", installationGeneration: 1 };
      const shop2 = { shopId: "9202", shopDomain: "rt-shop-2.myshopify.com", installationGeneration: 1 };
      assert.equal((await postBridge("provision", shop1)).status, 200);
      assert.equal((await postBridge("provision", shop2)).status, 200);

      const orderBody = JSON.stringify({
        id: 9920001,
        number: 1,
        order_number: 9201,
        currency: "USD",
        total_price: "19.99",
        processed_at: new Date(Date.now() - 60_000).toISOString(),
        email: "rt-buyer@example.com",
        customer: { id: 8901, email: "rt-buyer@example.com" },
        line_items: [{ product_id: 1, variant_id: 2, quantity: 1, price: "19.99" }],
      });
      assert.equal((await postBridge("order-event", { ...shop1, topic: "orders/paid", body: orderBody })).status, 200);
      const crossShop = await postBridge("order-event", { ...shop2, topic: "orders/paid", body: orderBody });
      assert.equal(crossShop.status, 409);
      assert.equal(crossShop.json.error, "order_shop_mismatch");

      // 4. Direct unscoped query on connections_runtime still fails closed.
      assert.equal((await rt.db.select().from(sources)).length, 0);
      await assert.rejects(
        rt.db.insert(sources).values({ workspaceId: wsRes.json.id as string, kind: "http", name: "fail" }),
        isRlsViolation,
      );
    });
  });
});
