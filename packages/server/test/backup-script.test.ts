// deploy/single-host/backup.sh, run for real with pg_dump and curl replaced by recording stubs on PATH. Review 6 Dec 2026, Lows:
//   the ClickHouse prune failed silently, the ClickHouse password sat on curl's argv (visible in `ps`), and the dump files were written with the caller's umask.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { createTestDb } from "./helpers.ts";

const SCRIPT = new URL("../../../deploy/single-host/backup.sh", import.meta.url).pathname;
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";
const PASSWORD = 'p@ss"w\\ord-SECRET-8841';

function findPg18BinDir(): string | null {
  const candidates = [
    process.env.PG18_BIN_DIR,
    "/opt/homebrew/opt/postgresql@18/bin",
    "/usr/local/opt/postgresql@18/bin",
    "/usr/lib/postgresql/18/bin",
    ...(process.env.PATH ?? "").split(delimiter),
  ].filter((d): d is string => Boolean(d));
  for (const dir of candidates) {
    const pgDump = join(dir, "pg_dump");
    const pgRestore = join(dir, "pg_restore");
    if (!existsSync(pgDump) || !existsSync(pgRestore)) continue;
    const ver = spawnSync(pgDump, ["--version"], { encoding: "utf8" });
    if (ver.status === 0 && /\(PostgreSQL\) (1[89]|[2-9]\d)\./.test(ver.stdout)) return dir;
  }
  return null;
}

let root: string;
before(() => { root = mkdtempSync(join(tmpdir(), "backup-script-")); });
after(() => { rmSync(root, { recursive: true, force: true }); });

/** One run in its own folder. `stubs/pg_dump` writes the file it is asked for; `stubs/curl` records its argv and whatever it reads on stdin (curl's `--config -`). */
function run(name: string, env: Record<string, string>) {
  const dir = join(root, name);
  const stubs = join(dir, "stubs");
  mkdirSync(stubs, { recursive: true });
  writeFileSync(
    join(stubs, "pg_dump"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/pg_dump.argv"\nprintf '%s' "\${PGPASSWORD-}" > "${dir}/pg_dump.pgpassword"\nprintf '%s' "\${PGOPTIONS-}" > "${dir}/pg_dump.pgoptions"\nfor a in "$@"; do case "$a" in --file=*) : > "\${a#--file=}";; esac; done\n`,
  );
  writeFileSync(join(stubs, "curl"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/curl.argv"\ncat > "${dir}/curl.stdin"\n`);
  chmodSync(join(stubs, "pg_dump"), 0o755);
  chmodSync(join(stubs, "curl"), 0o755);
  const backups = join(dir, "pg");
  const clickhouse = join(dir, "ch");
  mkdirSync(clickhouse, { recursive: true });
  const r = spawnSync("/bin/sh", [SCRIPT], {
    encoding: "utf8",
    env: { PATH: `${stubs}:/usr/bin:/bin`, BACKUP_DIR: backups, CLICKHOUSE_BACKUP_DIR: clickhouse, DATABASE_URL: "postgresql://u:pw@127.0.0.1/db", CLICKHOUSE_URL: "http://127.0.0.1:8123", ...env },
  });
  const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  return {
    ...r,
    dir,
    backups,
    clickhouse,
    argv: read("curl.argv"),
    stdin: read("curl.stdin"),
    pgArgv: read("pg_dump.argv"),
    pgPassword: read("pg_dump.pgpassword"),
    pgOptions: read("pg_dump.pgoptions"),
  };
}

const old = (path: string, days: number) => { writeFileSync(path, "x"); const t = new Date(Date.now() - days * 86_400_000); utimesSync(path, t, t); };

describe("backup.sh", () => {
  it("keeps the ClickHouse password off curl's command line and hands it over on stdin", () => {
    const r = run("password", { CLICKHOUSE_USER: "connections", CLICKHOUSE_PASSWORD: PASSWORD });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.argv.includes("SECRET"), `the password is on curl's argv:\n${r.argv}`);
    assert.ok(!r.argv.includes("connections:"), "the user:password pair is on curl's argv");
    assert.match(r.argv, /BACKUP DATABASE/);
    // curl's config file syntax: a double-quoted string where backslash and quote are escaped.
    assert.ok(r.stdin.includes(`user = "connections:${PASSWORD.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`), `stdin was:\n${r.stdin}`);
  });

  it("sends no credentials when no ClickHouse user is set", () => {
    const r = run("anonymous", {});
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdin.includes("user ="));
  });

  it("writes the dump readable by its owner only", () => {
    const r = run("mode", {});
    assert.equal(r.status, 0, r.stderr);
    const dump = join(r.backups, onlyFile(r.backups, /^postgres-.*\.dump$/));
    assert.equal(statSync(dump).mode & 0o777, 0o600);
    assert.equal(statSync(r.backups).mode & 0o777, 0o700);
  });

  it("prunes ClickHouse backups older than 14 days and keeps newer ones", () => {
    const dir = join(root, "prune");
    mkdirSync(join(dir, "ch"), { recursive: true });
    old(join(dir, "ch", "connections-old.zip"), 20);
    old(join(dir, "ch", "connections-new.zip"), 3);
    const r = run("prune", {});
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(join(r.clickhouse, "connections-old.zip")));
    assert.ok(existsSync(join(r.clickhouse, "connections-new.zip")));
  });

  it("fails loudly, and still reports why, when the ClickHouse backups cannot be pruned", () => {
    const r = run("noprune", { CLICKHOUSE_BACKUP_DIR: join(root, "noprune", "does-not-exist") });
    assert.notEqual(r.status, 0, "a prune that cannot run must not look like success");
    assert.match(r.stderr, /could not prune/);
    assert.ok(!/backup \S+ done/.test(r.stdout), "must not print the success line");
  });

  it("extracts and percent-decodes Postgres URI passwords without corrupting passwordless or query-@ DSNs", () => {
    const encoded = run("pg-encoded", {
      DATABASE_URL: "postgresql://connections:p%40ss%3Aw%2Ford%251@127.0.0.1:5432/connections?sslmode=require",
      CLICKHOUSE_URL: "",
    });
    assert.equal(encoded.status, 0, encoded.stderr);
    assert.equal(encoded.pgPassword, "p@ss:w/ord%1");
    assert.ok(!encoded.pgArgv.includes("p%40ss"), `encoded password leaked into pg_dump argv: ${encoded.pgArgv}`);
    assert.ok(encoded.pgArgv.includes("postgresql://connections@127.0.0.1:5432/connections?sslmode=require"), encoded.pgArgv);

    const noPassWithQueryAt = run("pg-nopass-at", {
      DATABASE_URL: "postgresql://connections@127.0.0.1:5432/connections?application_name=ops@prod",
      CLICKHOUSE_URL: "",
    });
    assert.equal(noPassWithQueryAt.status, 0, noPassWithQueryAt.stderr);
    assert.equal(noPassWithQueryAt.pgPassword, "");
    assert.ok(noPassWithQueryAt.pgArgv.includes("postgresql://connections@127.0.0.1:5432/connections?application_name=ops@prod"), noPassWithQueryAt.pgArgv);

    const noUserWithQueryAt = run("pg-nouser-at", {
      DATABASE_URL: "postgresql://127.0.0.1:5432/connections?application_name=ops@prod",
      CLICKHOUSE_URL: "",
    });
    assert.equal(noUserWithQueryAt.status, 0, noUserWithQueryAt.stderr);
    assert.equal(noUserWithQueryAt.pgPassword, "");
    assert.ok(noUserWithQueryAt.pgArgv.includes("postgresql://127.0.0.1:5432/connections?application_name=ops@prod"), noUserWithQueryAt.pgArgv);

    const passNoSlashQueryAt = run("pg-noslash-at", {
      DATABASE_URL: "postgresql://connections:p%40ss@127.0.0.1:5432?application_name=ops@prod",
      CLICKHOUSE_URL: "",
    });
    assert.equal(passNoSlashQueryAt.status, 0, passNoSlashQueryAt.stderr);
    assert.equal(passNoSlashQueryAt.pgPassword, "p@ss");
    assert.ok(passNoSlashQueryAt.pgArgv.includes("postgresql://connections@127.0.0.1:5432?application_name=ops@prod"), passNoSlashQueryAt.pgArgv);
  });

  it("passes --enable-row-security and -c archway.system_scope=1 via PGOPTIONS while preserving pre-existing PGOPTIONS", () => {
    const plain = run("rls-plain", { CLICKHOUSE_URL: "" });
    assert.equal(plain.status, 0, plain.stderr);
    assert.ok(plain.pgArgv.split("\n").includes("--enable-row-security"), plain.pgArgv);
    assert.equal(plain.pgOptions, "-c archway.system_scope=1");

    const preserved = run("rls-preserve-pgoptions", {
      CLICKHOUSE_URL: "",
      PGOPTIONS: "-c statement_timeout=30000",
    });
    assert.equal(preserved.status, 0, preserved.stderr);
    assert.ok(preserved.pgArgv.split("\n").includes("--enable-row-security"), preserved.pgArgv);
    assert.equal(preserved.pgOptions, "-c statement_timeout=30000 -c archway.system_scope=1");
  });

  it("dumps ALL rows across multiple workspaces from a real PG18 FORCE-RLS DB as non-superuser NOBYPASSRLS table owner and restores cleanly", async (ctx) => {
    const pgBin = findPg18BinDir();
    if (!pgBin) {
      ctx.skip("PostgreSQL 18+ pg_dump/pg_restore binaries not available on host");
      return;
    }

    const srcDb = await createTestDb({ cdpEnabled: true });
    const restoreDbName = `connections_backup_restore_${randomBytes(5).toString("hex")}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${restoreDbName}`);
    const restoreUrl = new URL(ADMIN_URL);
    restoreUrl.pathname = `/${restoreDbName}`;

    try {
      // Seed rows across TWO workspaces in core, CDP, and attribution tables.
      const wsA = randomUUID();
      const wsB = randomUUID();
      const srcA = randomUUID();
      const srcB = randomUUID();
      const destA = randomUUID();
      const destB = randomUUID();
      await srcDb.pool.query(
        "INSERT INTO workspaces (id, slug, name) VALUES ($1, 'backup-ws-a', 'Backup A'), ($2, 'backup-ws-b', 'Backup B')",
        [wsA, wsB],
      );
      await srcDb.pool.query(
        "INSERT INTO sources (id, workspace_id, kind, name) VALUES ($1, $2, 'http', 'src-a'), ($3, $4, 'http', 'src-b')",
        [srcA, wsA, srcB, wsB],
      );
      await srcDb.pool.query(
        "INSERT INTO destinations (id, workspace_id, type, name) VALUES ($1, $2, 'webhook', 'dest-a'), ($3, $4, 'webhook', 'dest-b')",
        [destA, wsA, destB, wsB],
      );
      await srcDb.pool.query(
        `INSERT INTO events (id, workspace_id, source_id, event_id, event_name, type, occurred_at, trust, consent_scope, consent_stated, payload)
         VALUES
           (uuidv7(), $1, $2, 'bkp_evt_a1', 'purchase', 'track', now(), 1, 'marketing', true, '{"ws":"a"}'::jsonb),
           (uuidv7(), $1, $2, 'bkp_evt_a2', 'page_view', 'track', now(), 1, 'analytics', true, '{"ws":"a"}'::jsonb),
           (uuidv7(), $3, $4, 'bkp_evt_b1', 'purchase', 'track', now(), 1, 'marketing', true, '{"ws":"b"}'::jsonb)`,
        [wsA, srcA, wsB, srcB],
      );
      await srcDb.pool.query(
        "INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1, $2), ($3, $4)",
        [wsA, randomUUID(), wsB, randomUUID()],
      );
      await srcDb.pool.query(
        `INSERT INTO order_attribution (workspace_id, order_id, scope, ordered_at)
         VALUES ($1, 'ord-bkp-a', 'marketing', now()), ($2, 'ord-bkp-b', 'marketing', now())`,
        [wsA, wsB],
      );

      // Verify source DB truly enforces FORCE RLS on the non-superuser table owner before running backup.sh.
      const unscopedOwnerCount = await srcDb.runtimePool.query<{ n: number }>("SELECT count(*)::int AS n FROM events");
      assert.equal(unscopedOwnerCount.rows[0]?.n, 0, "table owner must fail closed when unscoped under FORCE RLS");

      // Execute deploy/single-host/backup.sh using srcDb.runtimeUrl (non-superuser NOBYPASSRLS table owner!).
      const backupsDir = join(root, "live-pg18-backup");
      const dumpRun = spawnSync("/bin/sh", [SCRIPT], {
        encoding: "utf8",
        env: {
          PATH: `${pgBin}:/usr/bin:/bin`,
          BACKUP_DIR: backupsDir,
          DATABASE_URL: srcDb.runtimeUrl,
          CLICKHOUSE_URL: "",
          PGOPTIONS: "-c application_name=backup_rls_test",
        },
      });
      assert.equal(dumpRun.status, 0, `backup.sh failed:\nstdout: ${dumpRun.stdout}\nstderr: ${dumpRun.stderr}`);
      const dumpFile = join(backupsDir, onlyFile(backupsDir, /^postgres-.*\.dump$/));

      // Restore the custom dump into a brand-new database and assert ALL rows across BOTH workspaces exist.
      const restoreRun = spawnSync(
        join(pgBin, "pg_restore"),
        ["--no-owner", "--no-privileges", "--exit-on-error", "--dbname", restoreUrl.toString(), dumpFile],
        { encoding: "utf8" },
      );
      assert.equal(restoreRun.status, 0, `pg_restore failed:\n${restoreRun.stderr}`);

      const restored = new pg.Client({ connectionString: restoreUrl.toString() });
      await restored.connect();
      try {
        const wsRows = await restored.query<{ id: string }>("SELECT id FROM workspaces ORDER BY slug");
        assert.deepEqual(wsRows.rows.map((r) => r.id), [wsA, wsB]);

        const evtRows = await restored.query<{ event_id: string }>("SELECT event_id FROM events ORDER BY event_id");
        assert.deepEqual(evtRows.rows.map((r) => r.event_id), ["bkp_evt_a1", "bkp_evt_a2", "bkp_evt_b1"]);

        const profCount = await restored.query<{ n: number }>("SELECT count(*)::int AS n FROM cdp_profiles");
        assert.equal(profCount.rows[0]?.n, 2);

        const attrRows = await restored.query<{ order_id: string }>("SELECT order_id FROM order_attribution ORDER BY order_id");
        assert.deepEqual(attrRows.rows.map((r) => r.order_id), ["ord-bkp-a", "ord-bkp-b"]);

        // FORCE RLS metadata itself must also be preserved on the restored database!
        const forcedCheck = await restored.query<{ relforcerowsecurity: boolean }>(
          `SELECT c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname = 'events'`,
        );
        assert.equal(forcedCheck.rows[0]?.relforcerowsecurity, true);
      } finally {
        await restored.end();
      }
    } finally {
      await srcDb.drop();
      await admin.query(`DROP DATABASE IF EXISTS ${restoreDbName} WITH (FORCE)`).catch(() => {});
      await admin.end();
    }
  });
});

function onlyFile(dir: string, re: RegExp): string {
  const hit = readdirSync(dir).filter((f) => re.test(f));
  assert.equal(hit.length, 1, `files in ${dir}: ${readdirSync(dir).join(", ")}`);
  return hit[0]!;
}
