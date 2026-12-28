import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type pg from "pg";

export function drillConnection(dsn: string, database?: string) {
  const url = new URL(dsn);
  if (database) url.pathname = `/${database}`;
  const config = {
    host: url.hostname,
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
  url.password = "";
  return { url, config };
}

// The jobs unset inherited PGPASSWORD. Select the test login at the libpq boundary,
// including the separate verification database used by the offbox drill.
export function drillCli(dir: string, pgBin: string, source: ReturnType<typeof drillConnection>, verify?: ReturnType<typeof drillConnection>) {
  const bin = join(dir, "pg-bin");
  mkdirSync(bin);
  for (const tool of ["psql", "pg_dump", "pg_restore"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh
for arg do
  case "$arg" in
    "$DATABASE_URL") export PGPASSWORD="$SOURCE_PASSWORD" ;;
    "$RESTORE_TEST_DATABASE_URL") export PGPASSWORD="$VERIFY_PASSWORD" ;;
  esac
done
unset SOURCE_PASSWORD VERIFY_PASSWORD
exec "$PG_BIN/${tool}" "$@"
`, { mode: 0o700 });
  }
  return {
    PATH: `${bin}:${pgBin}:/usr/bin:/bin`,
    PG_BIN: pgBin,
    DATABASE_URL: source.url.toString(),
    SOURCE_PASSWORD: source.config.password,
    RESTORE_TEST_DATABASE_URL: verify?.url.toString() ?? "",
    VERIFY_PASSWORD: verify?.config.password ?? "",
  };
}

export async function assertStalePolicyRejected(pool: pg.Pool, script: string, env: Record<string, string>) {
  const legacy = `workspace_id::text = current_setting('archway.workspace_id', true)
                  OR current_setting('archway.system_scope', true) = '1'`;
  await pool.query(`ALTER POLICY archway_workspace_isolation ON public.events
                    USING (${legacy}) WITH CHECK (${legacy})`);
  const result = spawnSync("/bin/sh", [script], { encoding: "utf8", env });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /RLS policy/i);
  await pool.query("SELECT public.archway_apply_workspace_rls()");
}

export function findPg18BinDir(): string | null {
  const candidates = [
    process.env.PG18_BIN_DIR,
    "/opt/homebrew/opt/postgresql@18/bin",
    "/usr/local/opt/postgresql@18/bin",
    "/usr/lib/postgresql/18/bin",
    ...(process.env.PATH ?? "").split(delimiter),
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    const usable = ["pg_dump", "pg_restore", "psql"].every((tool) => {
      const ver = spawnSync(join(dir, tool), ["--version"], { encoding: "utf8" });
      return ver.status === 0 && /\(PostgreSQL\) (1[89]|[2-9]\d)\./.test(ver.stdout);
    });
    if (usable) return dir;
  }
  const env = process.env;
  const ciDatabase = (env.CI === "true" || env.CI === "1") && (env.TEST_DATABASE_ADMIN_URL || env.DATABASE_URL);
  if (env.ARCHWAY_REQUIRE_PG18_BACKUP_DRILL === "1" || ciDatabase) {
    assert.fail("Required PG18 backup drill needs PostgreSQL 18+ pg_dump, pg_restore and psql in PG18_BIN_DIR or PATH");
  }
  return null;
}

export function assertServiceRejected(script: string, dir: string, env: Record<string, string>) {
  const serviceFile = join(dir, "pg_service.conf");
  writeFileSync(serviceFile, "[timeout]\noptions=-c statement_timeout=30000\n");
  for (const service of [
    { PGSERVICE: "timeout", PGSERVICEFILE: serviceFile },
    { PGSERVICEFILE: serviceFile },
    { PGSERVICE: "timeout" },
  ]) {
    const result = spawnSync("/bin/sh", [script], { encoding: "utf8", env: { ...env, ...service } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PGSERVICE/);
  }
}
