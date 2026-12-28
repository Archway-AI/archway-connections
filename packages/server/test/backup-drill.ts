import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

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
