#!/usr/bin/env node
/**
 * Standalone database migration runner for single-host / out-of-band releases.
 *
 * Enforces owner-vs-runtime credential separation:
 *   - Requires `DATABASE_OWNER_URL` (never falls back to runtime `DATABASE_URL`).
 *   - Rejects least-privilege runtime/worker roles (`connections_runtime`, `connections_worker`)
 *     both by URI inspection and via live PostgreSQL `current_user` verification.
 *   - Runs core migrations plus optional CDP migrations when `CONNECTIONS_CDP_ENABLED=1|true`.
 *
 * Pair every migration run with `deploy/single-host/setup-app-role.sql` (orchestrated automatically
 * by `deploy/single-host/deploy-release.sh --migrate`).
 */
import { createDb, runStartupMigrations } from "../packages/server/src/db/client.ts";

const FORBIDDEN_MIGRATION_ROLES = new Set(["connections_runtime", "connections_worker"]);
const flag = (value) => value === "1" || value?.toLowerCase() === "true";

function resolveOwnerUrl(env = process.env) {
  const raw = env.DATABASE_OWNER_URL?.trim();
  if (!raw) {
    const hint = env.DATABASE_URL?.trim()
      ? " (DATABASE_URL is set, but migrate-only never reads runtime DATABASE_URL; keep owner credentials in /etc/connections/migrations.env)"
      : "";
    throw new Error(`migrate-only: DATABASE_OWNER_URL is required${hint}`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("migrate-only: DATABASE_OWNER_URL must be a valid postgres:// or postgresql:// URI");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("migrate-only: DATABASE_OWNER_URL must use postgres:// or postgresql:// scheme");
  }
  const username = decodeURIComponent(parsed.username || "");
  if (FORBIDDEN_MIGRATION_ROLES.has(username)) {
    throw new Error(
      `migrate-only: DATABASE_OWNER_URL must not connect as least-privilege role "${username}"; use the database owner role instead`,
    );
  }
  return raw;
}

const ownerUrl = resolveOwnerUrl(process.env);
const cdpEnabled = flag(process.env.CONNECTIONS_CDP_ENABLED);

const { db, pool } = createDb(ownerUrl, { max: 2 });
try {
  const { rows } = await pool.query("SELECT current_user AS role_name");
  const currentRole = rows[0]?.role_name;
  if (typeof currentRole === "string" && FORBIDDEN_MIGRATION_ROLES.has(currentRole)) {
    throw new Error(
      `migrate-only: refusing to migrate as least-privilege PostgreSQL role "${currentRole}"; use the database owner role`,
    );
  }
  await runStartupMigrations(db, cdpEnabled);
  console.log(
    JSON.stringify({
      msg: "archway-connections migrations complete",
      cdp_enabled: cdpEnabled,
      role: currentRole ?? "unknown",
    }),
  );
} finally {
  await pool.end();
}
