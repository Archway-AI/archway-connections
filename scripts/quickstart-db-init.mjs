#!/usr/bin/env node
/**
 * Idempotent PostgreSQL 18 bootstrap & least-privilege role provisioning for `compose.quickstart.yml`.
 *
 * Runs as the bootstrap database owner (`DATABASE_URL`), applies core migrations (plus optional CDP
 * migrations when `CONNECTIONS_CDP_ENABLED=1`), executes `deploy/single-host/setup-app-role.sql` to
 * provision `connections_runtime` and `connections_worker` (`NOSUPERUSER NOBYPASSRLS`), applies the
 * configured login passwords safely via `format('%L', ...)`, and verifies role posture before exiting.
 */
import { readFileSync } from "node:fs";
import { createDb, runCdpMigrations, runMigrations } from "../packages/server/src/db/client.ts";

const SETUP_APP_ROLE_SQL = readFileSync(
  new URL("../deploy/single-host/setup-app-role.sql", import.meta.url),
  "utf8",
);

const flag = (value) => value === "1" || value?.toLowerCase() === "true";

function requireEnv(name) {
  const val = process.env[name];
  if (!val || val.trim().length === 0) {
    throw new Error(`quickstart-db-init: ${name} is required`);
  }
  return val;
}

const databaseUrl = requireEnv("DATABASE_URL");
const runtimePassword = requireEnv("CONNECTIONS_RUNTIME_PASSWORD");
const workerPassword = requireEnv("CONNECTIONS_WORKER_PASSWORD");
const cdpEnabled = flag(process.env.CONNECTIONS_CDP_ENABLED);

const { db, pool } = createDb(databaseUrl, { max: 2 });
try {
  await runMigrations(db);
  if (cdpEnabled) {
    await runCdpMigrations(db);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(SETUP_APP_ROLE_SQL);
    await client.query("SELECT set_config('quickstart.runtime_password', $1, true)", [runtimePassword]);
    await client.query("SELECT set_config('quickstart.worker_password', $1, true)", [workerPassword]);
    await client.query(`
      DO $$
      BEGIN
        EXECUTE pg_catalog.format(
          'ALTER ROLE connections_runtime WITH PASSWORD %L',
          pg_catalog.current_setting('quickstart.runtime_password')
        );
        EXECUTE pg_catalog.format(
          'ALTER ROLE connections_worker WITH PASSWORD %L',
          pg_catalog.current_setting('quickstart.worker_password')
        );
      END
      $$;
    `);

    const posture = await client.query(`
      SELECT
        rolname,
        rolcanlogin,
        rolsuper,
        rolbypassrls,
        pg_catalog.pg_has_role(rolname, 'connections_worker', 'MEMBER') AS is_worker_member
      FROM pg_catalog.pg_roles
      WHERE rolname IN ('connections_runtime', 'connections_worker')
      ORDER BY rolname
    `);
    await client.query("COMMIT");

    const byRole = new Map(posture.rows.map((r) => [r.rolname, r]));
    const rt = byRole.get("connections_runtime");
    const wk = byRole.get("connections_worker");
    if (!rt || !rt.rolcanlogin || rt.rolsuper || rt.rolbypassrls || rt.is_worker_member) {
      throw new Error("quickstart-db-init: connections_runtime failed least-privilege posture check");
    }
    if (!wk || !wk.rolcanlogin || wk.rolsuper || wk.rolbypassrls || !wk.is_worker_member) {
      throw new Error("quickstart-db-init: connections_worker failed least-privilege posture check");
    }

    console.log(
      JSON.stringify({
        msg: "archway-connections db-init complete",
        cdp_enabled: cdpEnabled,
        roles_verified: ["connections_runtime", "connections_worker"],
      }),
    );
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
} finally {
  await pool.end();
}
