// Step 2 PostgreSQL 18 FORCE ROW LEVEL SECURITY for the W0-D CDP Campaigns parity tables and runtime paths.
//
// Every check runs twice: as the table owner (NOBYPASSRLS, so FORCE ROW LEVEL SECURITY binds it) and as a separate
// least-privilege NOBYPASSRLS runtime role granted like deploy/single-host/setup-app-role.sql. The superuser pool only
// seeds fixtures and reads results back.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PostgresJourneyRunner } from "@archwayai/connections-cdp";
import type { JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { HttpCampaignsChannelActionPort } from "../src/cdp/campaigns-channel-port.ts";
import { runDateJourneySweep } from "../src/cdp/journey-enroll.ts";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { createDb, runCdpMigrations, runMigrations, withSystemScope, withWorkspaceScope } from "../src/db/client.ts";
import type { Db } from "../src/db/client.ts";
import type { Deps } from "../src/deps.ts";
import { storeEngineEvent } from "../src/ingest.ts";
import { erasePerson, erasureHashOf } from "../src/lifecycle.ts";
import type { ShadowFenceConfig } from "../src/shadow-fence.ts";
import { createTestApp, createTestDb, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";
import { rewindConnectionsTables } from "./upgrade-fixture.ts";

const W0D_TABLES = ["commerce_products", "commerce_product_variants", "cdp_custom_object_types", "cdp_custom_object_records"] as const;
const COMPLIANCE_TABLES = ["compliance_erasure_certificates", "compliance_erasure_fanout"] as const;
const MIGRATION_0024_SQL = readFileSync(new URL("../migrations/0024_workspace_force_rls.sql", import.meta.url), "utf8");
const MIGRATION_0026_SQL = readFileSync(new URL("../migrations/0026_compliance_certificates.sql", import.meta.url), "utf8");
const SETUP_APP_ROLE_SQL = readFileSync(new URL("../../../deploy/single-host/setup-app-role.sql", import.meta.url), "utf8");
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";

const sqlState = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};
const isRlsViolation = (error: unknown) => sqlState(error) === "42501";

/** Isolated NOBYPASSRLS runtime (non-worker) and worker (connections_worker member) logins with setup-app-role.sql grants. */
async function createRuntimeRole(superPool: pg.Pool, databaseUrl: string) {
  const role = `connections_w0d_rls_${randomBytes(5).toString("hex")}`;
  const workerRole = `connections_w0d_wk_${randomBytes(5).toString("hex")}`;
  const password = randomBytes(16).toString("hex");
  const workerPassword = randomBytes(16).toString("hex");
  await superPool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connections_worker') THEN
        CREATE ROLE connections_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
      END IF;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
    END $$
  `);
  await superPool.query(
    SETUP_APP_ROLE_SQL
      .replaceAll("connections_runtime", role)
      .replaceAll("connections_worker", workerRole),
  );
  await superPool.query(`ALTER ROLE ${role} PASSWORD '${password}'`);
  await superPool.query(`ALTER ROLE ${workerRole} PASSWORD '${workerPassword}'`);
  await superPool.query(`GRANT connections_worker TO ${workerRole}`);
  const rtUrl = new URL(databaseUrl);
  rtUrl.username = role;
  rtUrl.password = password;
  const wkUrl = new URL(databaseUrl);
  wkUrl.username = workerRole;
  wkUrl.password = workerPassword;
  const conn = createDb(rtUrl.toString(), { max: 4 });
  const workerConn = createDb(wkUrl.toString(), { max: 4 });
  return {
    role,
    workerRole,
    ...conn,
    workerDb: workerConn.db,
    workerPool: workerConn.pool,
    /** Closes the pools, drops the test database (which holds the roles' grants), then drops both roles. */
    async dropWith(dropDatabase: () => Promise<void>) {
      await conn.pool.end().catch(() => {});
      await workerConn.pool.end().catch(() => {});
      await dropDatabase();
      const admin = new pg.Client({ connectionString: ADMIN_URL });
      await admin.connect();
      try {
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
        await admin.query(`DROP ROLE IF EXISTS ${workerRole}`);
      } finally {
        await admin.end();
      }
    },
  };
}

async function rlsState(pool: pg.Pool, tables: readonly string[]) {
  const { rows } = await pool.query<{ relname: string; enabled: boolean; forced: boolean; policies: number }>(`
    SELECT c.relname, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
           (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname AND p.policyname = 'archway_workspace_isolation') AS policies
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) ORDER BY c.relname`, [tables]);
  return rows;
}

const forcedEverywhere = (tables: readonly string[]) =>
  [...tables].sort().map((relname) => ({ relname, enabled: true, forced: true, policies: 1 }));

const functionBody = async (pool: pg.Pool, name: string) =>
  (await pool.query<{ def: string }>(`SELECT pg_get_functiondef($1::regprocedure) AS def`, [`public.${name}()`])).rows[0]!.def;

describe("W0-D tables under Step 2 FORCE ROW LEVEL SECURITY (PostgreSQL 18)", () => {
  it("enables and forces RLS with the isolation policy on every W0-D table and on every workspace table in the catalog", async (ctx) => {
    const t = await createTestDb({ cdpEnabled: true });
    ctx.after(() => t.drop());
    assert.deepEqual(await rlsState(t.pool, W0D_TABLES), forcedEverywhere(W0D_TABLES));
    // Drift guard: any table that names a workspace must be in the RLS functions' lists.
    const { rows } = await t.pool.query<{ relname: string }>(`
      SELECT DISTINCT c.relname FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attname IN ('workspace_id', 'shop_workspace_id')`);
    const tenantTables = rows.map((r) => r.relname);
    assert.ok(tenantTables.length > 60, `found ${tenantTables.length} tenant tables`);
    assert.deepEqual(await rlsState(t.pool, tenantTables), forcedEverywhere(tenantTables));
  });

  it("leaves a core-only database without CDP tables, then enables and forces the W0-D tables when CDP is added", async (ctx) => {
    const t = await createTestDb({ cdpEnabled: false });
    ctx.after(() => t.drop());
    const exists = async (table: string) => (await t.pool.query<{ r: string | null }>("SELECT to_regclass($1) AS r", [`public.${table}`])).rows[0]!.r !== null;
    for (const table of [...W0D_TABLES, "cdp_profiles"]) assert.equal(await exists(table), false, table);
    // The journal ran 0027 here: the apply function lists the W0-D and compliance tables, and the force function
    // keeps 0026's generic catalog loop over every RLS-enabled public table instead of a hardcoded list.
    const apply = await functionBody(t.pool, "archway_apply_workspace_rls");
    for (const table of [...W0D_TABLES, ...COMPLIANCE_TABLES]) assert.ok(apply.includes(`'${table}'`), `apply lists ${table}`);
    const force = await functionBody(t.pool, "archway_force_workspace_rls");
    assert.match(force, /FROM pg_class c/);
    assert.match(force, /c\.relrowsecurity = true/);
    assert.ok(!force.includes("ARRAY["), "force function has no hardcoded table list");
    await runCdpMigrations(t.runtimeDb);
    assert.deepEqual(await rlsState(t.pool, W0D_TABLES), forcedEverywhere(W0D_TABLES));
  });

  it("upgrades a CDP database at 0026 through the core journal, and runCdpMigrations then changes nothing", async (ctx) => {
    const t = await createTestDb({ cdpEnabled: true });
    ctx.after(() => t.drop());
    await rewindConnectionsTables(t);
    // Put the database back where upstream-main 0026 leaves it: no W0-D DDL, 0024's apply body, 0026's generic force
    // body, and neither 0027 nor subsequent migrations recorded.
    await t.pool.query(`
      DROP TABLE cdp_custom_object_records, cdp_custom_object_types, commerce_product_variants, commerce_products;
      DROP INDEX journey_runs_enrollment_key_ux;
      ALTER TABLE journey_runs DROP COLUMN enrollment_key;
      DELETE FROM cdp_schema_migrations WHERE name IN ('0027_cdp_campaigns_parity.sql', '0028_cdp_identities_lower_uuid_idx.sql');
      DELETE FROM drizzle.__drizzle_migrations WHERE created_at >= 1798257600000`);
    for (const migration of [MIGRATION_0024_SQL, MIGRATION_0026_SQL]) {
      for (const stmt of migration.split("--> statement-breakpoint")) if (stmt.trim()) await t.pool.query(stmt);
    }
    assert.ok(!(await functionBody(t.pool, "archway_apply_workspace_rls")).includes("'commerce_products'"));

    await runMigrations(t.runtimeDb);
    assert.deepEqual(await rlsState(t.pool, W0D_TABLES), forcedEverywhere(W0D_TABLES));
    assert.deepEqual(await rlsState(t.pool, COMPLIANCE_TABLES), forcedEverywhere(COMPLIANCE_TABLES));
    const column = await t.pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'journey_runs' AND column_name = 'enrollment_key'");
    assert.equal(column.rowCount, 1);

    await runCdpMigrations(t.runtimeDb);
    await runCdpMigrations(t.runtimeDb);
    assert.deepEqual(await rlsState(t.pool, W0D_TABLES), forcedEverywhere(W0D_TABLES));
    const recorded = await t.pool.query("SELECT 1 FROM cdp_schema_migrations WHERE name = '0027_cdp_campaigns_parity.sql'");
    assert.equal(recorded.rowCount, 1);
  });

  describe("tenant isolation of the W0-D tables", () => {
    let t: Awaited<ReturnType<typeof createTestDb>>;
    let runtime: Awaited<ReturnType<typeof createRuntimeRole>>;
    const wsA = randomUUID();
    const wsB = randomUUID();
    const typeOf = { [wsA]: randomUUID(), [wsB]: randomUUID() };
    const profileOf = { [wsA]: randomUUID(), [wsB]: randomUUID() };

    before(async () => {
      t = await createTestDb({ cdpEnabled: true });
      runtime = await createRuntimeRole(t.pool, t.url);
      for (const [ws, tag] of [[wsA, "a"], [wsB, "b"]] as const) {
        await t.pool.query("INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, $2)", [ws, `w0d-${tag}`]);
        await t.pool.query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1, $2)", [ws, profileOf[ws]]);
        await t.pool.query("INSERT INTO commerce_products (workspace_id, product_id, title, currency) VALUES ($1, $2, $2, 'USD')", [ws, `prod-${tag}`]);
        await t.pool.query(
          "INSERT INTO commerce_product_variants (workspace_id, variant_id, product_id, title, price_minor, currency) VALUES ($1, $2, $3, $2, 100, 'USD')",
          [ws, `var-${tag}`, `prod-${tag}`],
        );
        await t.pool.query("INSERT INTO cdp_custom_object_types (workspace_id, object_type_id, slug, name) VALUES ($1, $2, 'pets', 'Pets')", [ws, typeOf[ws]]);
        await t.pool.query(
          "INSERT INTO cdp_custom_object_records (workspace_id, object_type_id, record_id, profile_id) VALUES ($1, $2, $3, $4)",
          [ws, typeOf[ws], `rec-${tag}`, profileOf[ws]],
        );
      }
    });
    after(async () => {
      if (runtime) await runtime.dropWith(() => t.drop());
      else await t?.drop();
    });

    const insertFor = (table: (typeof W0D_TABLES)[number], ws: string, tag: string) => {
      switch (table) {
        case "commerce_products":
          return sql`INSERT INTO commerce_products (workspace_id, product_id, title, currency) VALUES (${ws}::uuid, ${`p-${tag}`}, 'x', 'USD')`;
        case "commerce_product_variants":
          return sql`INSERT INTO commerce_product_variants (workspace_id, variant_id, product_id, title, price_minor, currency)
            VALUES (${ws}::uuid, ${`v-${tag}`}, ${ws === wsA ? "prod-a" : "prod-b"}, 'x', 1, 'USD')`;
        case "cdp_custom_object_types":
          return sql`INSERT INTO cdp_custom_object_types (workspace_id, slug, name) VALUES (${ws}::uuid, ${`t_${tag}`}, 'x')`;
        case "cdp_custom_object_records":
          return sql`INSERT INTO cdp_custom_object_records (workspace_id, object_type_id, record_id) VALUES (${ws}::uuid, ${typeOf[ws]!}::uuid, ${`r-${tag}`})`;
      }
    };

    for (const as of ["table owner (FORCE ROW LEVEL SECURITY)", "NOBYPASSRLS runtime role"] as const) {
      const dbOf = (): Db => (as === "NOBYPASSRLS runtime role" ? runtime.db : t.runtimeDb);
      const tag = as === "NOBYPASSRLS runtime role" ? "rt" : "own";

      it(`fails closed with both workspace settings unset, as the ${as}`, async () => {
        const db = dbOf();
        await db.transaction(async (tx) => {
          for (const table of W0D_TABLES) {
            const res = await tx.execute<{ n: number }>(sql.raw(`SELECT count(*)::int AS n FROM public.${table}`));
            assert.equal(res.rows[0]!.n, 0, `0 rows from ${table}`);
          }
        });
        for (const table of W0D_TABLES) {
          await assert.rejects(db.execute(insertFor(table, wsA, `${tag}-unscoped`)), isRlsViolation, `insert into ${table}`);
        }
      });

      it(`reads and writes only the scoped workspace's rows, as the ${as}`, async () => {
        const db = dbOf();
        await withWorkspaceScope(db, wsA, async (tx) => {
          for (const table of W0D_TABLES) {
            const res = await tx.execute<{ workspace_id: string }>(sql.raw(`SELECT DISTINCT workspace_id::text FROM public.${table}`));
            assert.deepEqual(res.rows, [{ workspace_id: wsA }], `${table} shows workspace A only`);
          }
          const updated = await tx.execute(sql`UPDATE commerce_products SET title = 'stolen' WHERE workspace_id = ${wsB}::uuid`);
          assert.equal(updated.rowCount, 0);
          const deleted = await tx.execute(sql`DELETE FROM cdp_custom_object_records WHERE workspace_id = ${wsB}::uuid`);
          assert.equal(deleted.rowCount, 0);
          await tx.execute(insertFor("commerce_products", wsA, `${tag}-own`));
        });
        for (const table of W0D_TABLES) {
          await assert.rejects(withWorkspaceScope(db, wsA, (tx) => tx.execute(insertFor(table, wsB, `${tag}-cross`))), isRlsViolation, `cross insert into ${table}`);
        }
        if (as === "NOBYPASSRLS runtime role") {
          const denied = await withSystemScope(db, (tx) => tx.execute<{ n: number }>(sql`SELECT count(DISTINCT workspace_id)::int AS n FROM commerce_products`));
          assert.equal(denied.rows[0]!.n, 0, "connections_runtime must be denied system scope");
          const all = await withSystemScope(runtime.workerDb, (tx) => tx.execute<{ n: number }>(sql`SELECT count(DISTINCT workspace_id)::int AS n FROM commerce_products`));
          assert.equal(all.rows[0]!.n, 2, "connections_worker system scope sees both workspaces");
        } else {
          const all = await withSystemScope(db, (tx) => tx.execute<{ n: number }>(sql`SELECT count(DISTINCT workspace_id)::int AS n FROM commerce_products`));
          assert.equal(all.rows[0]!.n, 2, "system scope sees both workspaces");
        }
        const b = await t.pool.query("SELECT title FROM commerce_products WHERE workspace_id = $1", [wsB]);
        assert.deepEqual(b.rows, [{ title: "prod-b" }]);
        const bRecords = await t.pool.query("SELECT 1 FROM cdp_custom_object_records WHERE workspace_id = $1", [wsB]);
        assert.equal(bRecords.rowCount, 1);
      });
    }
  });

  describe("W0-D runtime paths as a NOBYPASSRLS role", () => {
    let t: TestApp;
    let runtime: Awaited<ReturnType<typeof createRuntimeRole>>;
    const now = new Date("2026-12-23T08:00:00.000Z");
    const legacyHash = createHash("sha256").update("5551234567", "utf8").digest("hex");
    const legacyKey = `ph:${legacyHash}`;
    const roles = ["table owner (FORCE ROW LEVEL SECURITY)", "NOBYPASSRLS runtime role"] as const;
    const depsAs = (as: (typeof roles)[number]): Deps =>
      as === "NOBYPASSRLS runtime role" ? { ...t.deps, db: runtime.db, pool: runtime.pool } : t.deps;
    const workerDepsAs = (as: (typeof roles)[number]): Deps =>
      as === "NOBYPASSRLS runtime role" ? { ...t.deps, db: runtime.workerDb, pool: runtime.workerPool } : t.deps;
    let slugs = 0;
    const pair = async () => {
      const make = () => seedWorkspace(t, {
        slug: `w0d-rt-${++slugs}`, scope: "marketing",
        destinations: [{ type: "fake_marketing", name: "ads" }, { type: "fake_analytics", name: "analytics" }],
      });
      return [await make(), await make()] as const;
    };

    before(async () => {
      t = await createTestApp({
        cdpEnabled: true,
        now: () => now,
        adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing"), fake_analytics: fakeAdapter("fake_analytics", "analytics") },
      });
      runtime = await createRuntimeRole(t.pool, t.url);
    });
    after(async () => {
      if (runtime) await runtime.dropWith(() => t.drop());
      else await t?.drop();
    });

    for (const as of roles) {
      it(`runs JourneyEngine SMS and in-app sends per workspace, as the ${as}`, async () => {
        const deps = workerDepsAs(as);
        const [a, b] = await pair();
        const graph = (): JourneyGraph => ({
          journeyId: randomUUID(), versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [],
          nodes: [
            { id: "entry", type: "entry", triggerKind: "event", eventName: "start", next: "feed" },
            { id: "feed", type: "send_message", channel: "in_app_feed", templateVersionId: "tv_feed", next: "sms" },
            { id: "sms", type: "send_message", channel: "sms", templateVersionId: randomUUID(), next: null },
          ],
        });
        const runs: { ws: string; profile: string; runId: string }[] = [];
        const calls: Record<string, unknown>[] = [];
        const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
          calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(JSON.stringify({ status: "sent", provider_message_id: "pm" }), { status: 200 });
        }) as typeof fetch;
        const port = new HttpCampaignsChannelActionPort({
          db: deps.db, fetch: fetchImpl, now: () => now, campaignsBaseUrl: "https://campaigns.test", campaignsAdminKey: "k",
          shadowFence: { dryRunAll: false, keepClickHouse: true },
        });
        for (const w of [a, b]) {
          const g = graph();
          const res = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
            admin: true, body: { journey_id: g.journeyId, name: "J", status: "active", graph: g, node_statuses: { feed: "live", sms: "live" } },
          });
          assert.equal(res.status, 201, res.text);
          const profile = randomUUID();
          await t.pool.query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1, $2)", [w.workspaceId, profile]);
          const { runId } = await new PostgresJourneyRunner({ sql: deps.db.$client, channelPort: port, now: () => now })
            .enroll({ workspaceId: w.workspaceId, graph: g, profileId: profile });
          runs.push({ ws: w.workspaceId, profile, runId });
        }
        // The cycle may also finish runs an earlier test in this database enrolled; the per-run checks below are what count.
        const cycle = await runJourneyWorkerCycle(deps, { workerId: `w0d-${as}`, channelPort: port });
        assert.ok(cycle.completed >= 2, JSON.stringify(cycle));
        assert.deepEqual(
          calls.map((c) => [c.workspace_id, c.profile_id, c.channel]).sort(),
          runs.map((r) => [r.ws, r.profile, "sms"]).sort(),
        );
        for (const r of runs) {
          const run = await t.pool.query("SELECT workspace_id::text AS ws, status FROM journey_runs WHERE run_id = $1", [r.runId]);
          assert.deepEqual(run.rows, [{ ws: r.ws, status: "completed" }]);
          const feed = await t.pool.query("SELECT workspace_id::text AS ws FROM in_app_messages WHERE journey_run_id = $1", [r.runId]);
          assert.deepEqual(feed.rows, [{ ws: r.ws }]);
          const steps = await t.pool.query<{ node_id: string; outcome: string }>(
            "SELECT node_id, outcome FROM journey_run_steps WHERE run_id = $1 AND workspace_id = $2 ORDER BY step_log_id", [r.runId, r.ws],
          );
          assert.deepEqual(steps.rows.map((s) => [s.node_id, s.outcome]), [["entry", "advanced"], ["feed", "delivered"], ["sms", "sent"]]);
        }
      });

      it(`runs the date-property sweep and enrolls each workspace's profiles only into its own journeys, as the ${as}`, async () => {
        const deps = workerDepsAs(as);
        const [a, b] = await pair();
        const journeyIds: string[] = [];
        for (const w of [a, b]) {
          const g: JourneyGraph = {
            journeyId: randomUUID(), versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [],
            nodes: [{ id: "entry", type: "entry", triggerKind: "date_property", dateProperty: { source: "profile", field: "renewal_on", recurrence: "once" }, next: null }],
          };
          journeyIds.push(g.journeyId);
          const res = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, { admin: true, body: { journey_id: g.journeyId, name: "D", status: "active", graph: g } });
          assert.equal(res.status, 201, res.text);
          await t.pool.query("INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES ($1, $2, $3)", [w.workspaceId, randomUUID(), { renewal_on: "2026-12-23" }]);
        }
        const swept = await runDateJourneySweep(deps);
        assert.ok(swept.enrolled >= 2, JSON.stringify(swept));
        for (const [i, w] of [a, b].entries()) {
          const runs = await t.pool.query<{ ws: string; pws: string }>(`
            SELECT r.workspace_id::text AS ws, p.workspace_id::text AS pws FROM journey_runs r
            JOIN cdp_profiles p ON p.profile_id = r.profile_id WHERE r.journey_id = $1`, [journeyIds[i]]);
          assert.deepEqual(runs.rows, [{ ws: w.workspaceId, pws: w.workspaceId }]);
        }
      });

      it(`erases a legacy bare 10-digit phone hash in one workspace and leaves the other's identical rows, as the ${as}`, async () => {
        const deps = depsAs(as);
        const [a, b] = await pair();
        const profiles: Record<string, string> = {};
        for (const w of [a, b]) {
          const pid = randomUUID();
          profiles[w.workspaceId] = pid;
          await t.pool.query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1, $2)", [w.workspaceId, pid]);
          await t.pool.query("INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES ($1, 'phone_hash', $2, $3, 30)", [w.workspaceId, legacyHash, pid]);
          await t.pool.query(
            "INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at) VALUES ($1, $2, $3, 'sms', '5551234567', $4, 'active', $5)",
            [w.workspaceId, randomUUID(), pid, legacyHash, now.toISOString()],
          );
          await t.pool.query("INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at) VALUES ($1, $2, 'denied', $3)", [w.workspaceId, legacyKey, now.toISOString()]);
        }
        await erasePerson(deps, a.workspaceId, { phone: "+1 (555) 123-4567" }, `w0d-erase-${as}`);
        const counts = async (ws: string) => {
          const { rows } = await t.pool.query<Record<string, number>>(`SELECT
            (SELECT count(*)::int FROM cdp_profiles WHERE workspace_id = $1) AS profiles,
            (SELECT count(*)::int FROM cdp_identities WHERE workspace_id = $1) AS identities,
            (SELECT count(*)::int FROM cdp_channel_endpoints WHERE workspace_id = $1) AS endpoints,
            (SELECT count(*)::int FROM consent_withdrawals WHERE workspace_id = $1) AS withdrawals,
            (SELECT count(*)::int FROM privacy_erasure_tombstones WHERE workspace_id = $1 AND person_key_hash = $2) AS legacy_tombstones`,
          [ws, erasureHashOf(legacyKey)]);
          return rows[0];
        };
        assert.deepEqual(await counts(a.workspaceId), { profiles: 0, identities: 0, endpoints: 0, withdrawals: 0, legacy_tombstones: 1 });
        assert.deepEqual(await counts(b.workspaceId), { profiles: 1, identities: 1, endpoints: 1, withdrawals: 1, legacy_tombstones: 0 });
      });

      it(`honors a legacy phone withdrawal on batch and single-event engine orders in its own workspace only, as the ${as}`, async () => {
        const deps = depsAs(as);
        const app = createApp(deps);
        const [a, b] = await pair();
        await t.pool.query("INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at) VALUES ($1, $2, 'denied', '2026-12-23T07:00:00Z')", [a.workspaceId, legacyKey]);
        const batch = async (w: typeof a) => {
          const res = await app.request("/v1/batch", {
            method: "POST", headers: { authorization: `Bearer ${w.writeKey}`, "content-type": "application/json" },
            body: JSON.stringify({ events: [evt({ event_id: `late_${w.slug}`, identity: { instance_id: `iid_${w.slug}` }, traits: { phone: "+1 (555) 123-4567" }, occurred_at: "2026-12-23T06:00:00Z" })] }),
          });
          assert.equal(res.status, 202);
          const body = await res.json() as { results: { routed: Record<string, string> }[] };
          return [body.results[0]!.routed[w.dests.ads!], body.results[0]!.routed[w.dests.analytics!]];
        };
        assert.deepEqual(await batch(a), ["blocked_consent", "blocked_consent"]);
        assert.deepEqual(await batch(b), ["pending", "pending"], "workspace A's withdrawal does not reach workspace B");

        const order = (w: typeof a) => ({
          protocol_version: "archway.event.v1" as const, event_id: `purchase_${w.slug}`, type: "track" as const, event_name: "purchase",
          occurred_at: "2026-12-23T06:30:00Z", source: "server" as const, environment: "production" as const, build: "engine",
          identity: { instance_id: null, session_id: null, user_id: null }, traits: { phone: "5551234567" }, context: { click_ids: {} },
          consent: { scope: "marketing" as const }, properties: { order_id: `o_${w.slug}`, currency: "USD", value_minor: 2500 },
        });
        const single = async (w: typeof a) => {
          const { rows: [source] } = await t.db.execute<Parameters<typeof storeEngineEvent>[1]>(sql`SELECT id, workspace_id AS "workspaceId", kind, name, key_prefix AS "keyPrefix", key_hash AS "keyHash", hmac_secret_sealed AS "hmacSecretSealed", default_consent_scope AS "defaultConsentScope", environment, rate_limit_per_minute AS "rateLimitPerMinute", disabled_at AS "disabledAt", created_at AS "createdAt" FROM sources WHERE id = ${w.engineSourceId}::uuid`);
          const r = await storeEngineEvent(deps, source!, order(w), false);
          assert.equal(r.status, "accepted");
          return "routed" in r && r.routed ? [r.routed[w.dests.ads!], r.routed[w.dests.analytics!]] : [];
        };
        assert.deepEqual(await single(a), ["blocked_consent", "blocked_consent"]);
        assert.deepEqual(await single(b), ["pending", "pending"]);
      });
    }
  });

  describe("JourneyEngine outbound dispatch under CONNECTIONS_DRY_RUN_ALL", () => {
    const fence: ShadowFenceConfig = { dryRunAll: true, keepClickHouse: true, shadowSinkUrl: "https://shadow.test" };
    const recording = () => {
      const urls: string[] = [];
      const bodies: Record<string, unknown>[] = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        urls.push(String(input));
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response("{}", { status: 200 });
      }) as typeof fetch;
      return { urls, bodies, fetchImpl };
    };

    it("sends no email, SMS, push or coupon request to Campaigns, only id-only summaries to the shadow sink", async () => {
      const { urls, bodies, fetchImpl } = recording();
      const port = new HttpCampaignsChannelActionPort({
        db: undefined as unknown as Db, fetch: fetchImpl, campaignsBaseUrl: "https://campaigns.test", campaignsAdminKey: "k", shadowFence: fence,
      });
      for (const channel of ["email", "sms", "push"] as const) {
        const res = await port.send({
          workspaceId: "w1", journeyId: "j1", journeyRunId: "r1", nodeId: `n_${channel}`, profileId: "p1", channel,
          templateVersionId: "tv", idempotencyKey: `k_${channel}`, contextVars: { subject: "secret subject", title: "secret title", body: "secret body" },
        });
        assert.deepEqual(res, { sendId: `dry_run:k_${channel}`, status: "sent", dryRun: true });
      }
      const coupon = await port.allocateCoupon({ workspaceId: "w1", journeyId: "j1", journeyRunId: "r1", nodeId: "c", profileId: "p1", poolId: "pool", idempotencyKey: "k_c" });
      assert.deepEqual(coupon, { status: "allocated", code: "dry_run:k_c" });
      assert.deepEqual(urls, Array(4).fill("https://shadow.test/webhook/connections/campaigns_channel"));
      assert.deepEqual(bodies.map((b) => b.action), ["send", "send", "send", "allocate_coupon"]);
      assert.ok(!JSON.stringify(bodies).includes("secret"), "no message content reaches the shadow sink");
    });

    it("never resolves or calls a journey webhook receiver", async () => {
      const { urls, fetchImpl } = recording();
      const t = await createTestApp({ cdpEnabled: true, fetch: fetchImpl });
      try {
        const deps: Deps = { ...t.deps, shadowFence: fence };
        const w = await seedWorkspace(t, { slug: "w0d-shadow-webhook", scope: "marketing" });
        const g: JourneyGraph = {
          journeyId: randomUUID(), versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [],
          nodes: [
            { id: "entry", type: "entry", triggerKind: "event", eventName: "start", next: "hook" },
            { id: "hook", type: "webhook", url: "https://hooks.example.com/archway", next: null },
          ],
        };
        const res = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, { admin: true, body: { journey_id: g.journeyId, name: "W", status: "active", graph: g, node_statuses: { hook: "live" } } });
        assert.equal(res.status, 201, res.text);
        const profile = randomUUID();
        await t.pool.query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1, $2)", [w.workspaceId, profile]);
        const noop = { send: async () => ({ sendId: "x", status: "sent" as const }), retract: async () => {} };
        const { runId } = await new PostgresJourneyRunner({ sql: t.deps.db.$client, channelPort: noop }).enroll({ workspaceId: w.workspaceId, graph: g, profileId: profile });
        const cycle = await runJourneyWorkerCycle(deps, { workerId: "w0d-shadow", channelPort: noop });
        assert.equal(cycle.completed, 1);
        assert.deepEqual(urls, ["https://shadow.test/webhook/connections/journey_webhook"]);
        const steps = await t.pool.query<{ outcome: string }>("SELECT outcome FROM journey_run_steps WHERE run_id = $1 AND node_id = 'hook'", [runId]);
        assert.deepEqual(steps.rows, [{ outcome: "webhook_dry_run" }]);
      } finally {
        await t.drop();
      }
    });
  });
});
