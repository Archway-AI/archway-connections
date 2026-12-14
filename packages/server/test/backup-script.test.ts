// deploy/single-host/backup.sh, run for real with pg_dump and curl replaced by recording stubs on PATH. Review 6 Dec 2026, Lows:
//   the ClickHouse prune failed silently, the ClickHouse password sat on curl's argv (visible in `ps`), and the dump files were written with the caller's umask.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const SCRIPT = new URL("../../../deploy/single-host/backup.sh", import.meta.url).pathname;
const PASSWORD = 'p@ss"w\\ord-SECRET-8841';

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
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/pg_dump.argv"\nprintf '%s' "\${PGPASSWORD-}" > "${dir}/pg_dump.pgpassword"\nfor a in "$@"; do case "$a" in --file=*) : > "\${a#--file=}";; esac; done\n`,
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
});

function onlyFile(dir: string, re: RegExp): string {
  const hit = readdirSync(dir).filter((f) => re.test(f));
  assert.equal(hit.length, 1, `files in ${dir}: ${readdirSync(dir).join(", ")}`);
  return hit[0]!;
}
