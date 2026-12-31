// deploy/single-host/backup.sh, run for real with pg_dump and curl replaced by recording stubs on PATH. Review 6 Dec 2026, Lows:
//   the ClickHouse prune failed silently, the ClickHouse password sat on curl's argv (visible in `ps`), and the dump files were written with the caller's umask.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { assertServiceRejected, assertStalePolicyRejected, drillCli, drillConnection, findPg18BinDir } from "./backup-drill.ts";
import { createTestDb } from "./helpers.ts";

const SCRIPT = new URL("../../../deploy/single-host/backup.sh", import.meta.url).pathname;
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";
const PASSWORD = 'p@ss"w\\ord-SECRET-8841';

let root: string;
before(() => { root = mkdtempSync(join(tmpdir(), "backup-script-")); });
after(() => { rmSync(root, { recursive: true, force: true }); });

/** One run in its own folder. `stubs/pg_dump` writes the file it is asked for and records PGPASSFILE/PGPASSWORD/PGOPTIONS; `stubs/pg_restore` validates `--list`; `stubs/curl` records its argv and stdin. */
function run(
  name: string,
  env: Record<string, string>,
  opts: { failPgDump?: boolean; failPgRestore?: boolean } = {},
) {
  const dir = join(root, name);
  const stubs = join(dir, "stubs");
  mkdirSync(stubs, { recursive: true });
  writeFileSync(join(stubs, "psql"), `#!/bin/sh\necho "${env.STUB_SCOPE ?? "t"}"\n`, { mode: 0o755 });
  writeFileSync(
    join(stubs, "pg_dump"),
    `#!/bin/sh
printf '%s\\n' "$@" > "${dir}/pg_dump.argv"
printf '%s' "\${PGPASSWORD-}" > "${dir}/pg_dump.pgpassword"
printf '%s' "\${PGOPTIONS-}" > "${dir}/pg_dump.pgoptions"
printf '%s' "\${PGPASSFILE-}" > "${dir}/pg_dump.pgpassfile_path"
if [ -n "\${PGPASSFILE-}" ] && [ -f "$PGPASSFILE" ]; then
  cat "$PGPASSFILE" > "${dir}/pg_dump.pgpassfile_content"
  ls -ld "$PGPASSFILE" > "${dir}/pg_dump.pgpassfile_ls"
fi
for a in "$@"; do case "$a" in --file=*) printf 'PGDMP-stub' > "\${a#--file=}";; esac; done
${opts.failPgDump ? "echo 'simulated pg_dump crash' >&2\nexit 2\n" : ""}
`,
  );
  writeFileSync(
    join(stubs, "pg_restore"),
    `#!/bin/sh
printf '%s\\n' "$@" > "${dir}/pg_restore.argv"
${opts.failPgRestore ? "echo 'simulated corrupt archive' >&2\nexit 1\n" : "exit 0\n"}
`,
  );
  writeFileSync(join(stubs, "curl"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/curl.argv"\ncat > "${dir}/curl.stdin"\n`);
  chmodSync(join(stubs, "pg_dump"), 0o755);
  chmodSync(join(stubs, "pg_restore"), 0o755);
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
    pgRestoreArgv: read("pg_restore.argv"),
    pgPassword: read("pg_dump.pgpassword"),
    pgPassfilePath: read("pg_dump.pgpassfile_path"),
    pgPassfileContent: read("pg_dump.pgpassfile_content"),
    pgPassfileLs: read("pg_dump.pgpassfile_ls"),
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

  it("extracts and percent-decodes Postgres URI passwords into a private 0600 PGPASSFILE without leaking PGPASSWORD or argv, and cleans up", () => {
    const encoded = run("pg-encoded", {
      DATABASE_URL: "postgresql://connections:p%40ss%3Aw%2Ford%251@127.0.0.1:5432/connections?sslmode=require",
      CLICKHOUSE_URL: "",
    });
    assert.equal(encoded.status, 0, encoded.stderr);
    assert.equal(encoded.pgPassword, "", "PGPASSWORD must remain unset when using PGPASSFILE");
    assert.equal(encoded.pgPassfileContent, "*:*:*:connections:p@ss\\:w/ord%1\n");
    assert.match(encoded.pgPassfileLs, /^-rw-------/, `PGPASSFILE must be 0600, saw: ${encoded.pgPassfileLs}`);
    assert.ok(encoded.pgPassfilePath && !existsSync(encoded.pgPassfilePath), "temp PGPASSFILE must be removed on exit");
    assert.ok(!encoded.pgArgv.includes("p%40ss"), `encoded password leaked into pg_dump argv: ${encoded.pgArgv}`);
    assert.ok(encoded.pgArgv.includes("postgresql://connections@127.0.0.1:5432/connections?sslmode=require"), encoded.pgArgv);

    const noPassWithQueryAt = run("pg-nopass-at", {
      DATABASE_URL: "postgresql://connections@127.0.0.1:5432/connections?application_name=ops@prod",
      CLICKHOUSE_URL: "",
    });
    assert.equal(noPassWithQueryAt.status, 0, noPassWithQueryAt.stderr);
    assert.equal(noPassWithQueryAt.pgPassword, "");
    assert.equal(noPassWithQueryAt.pgPassfilePath, "");
    assert.ok(noPassWithQueryAt.pgArgv.includes("postgresql://connections@127.0.0.1:5432/connections?application_name=ops@prod"), noPassWithQueryAt.pgArgv);

    const noUserWithQueryAt = run("pg-nouser-at", {
      DATABASE_URL: "postgresql://127.0.0.1:5432/connections?application_name=ops@prod",
      CLICKHOUSE_URL: "",
    });
    assert.equal(noUserWithQueryAt.status, 0, noUserWithQueryAt.stderr);
    assert.equal(noUserWithQueryAt.pgPassword, "");
    assert.equal(noUserWithQueryAt.pgPassfilePath, "");
    assert.ok(noUserWithQueryAt.pgArgv.includes("postgresql://127.0.0.1:5432/connections?application_name=ops@prod"), noUserWithQueryAt.pgArgv);

    const passNoSlashQueryAt = run("pg-noslash-at", {
      DATABASE_URL: "postgresql://connections:p%40ss@127.0.0.1:5432?application_name=ops@prod",
      CLICKHOUSE_URL: "",
    });
    assert.equal(passNoSlashQueryAt.status, 0, passNoSlashQueryAt.stderr);
    assert.equal(passNoSlashQueryAt.pgPassword, "");
    assert.equal(passNoSlashQueryAt.pgPassfileContent, "*:*:*:connections:p@ss\n");
    assert.ok(!existsSync(passNoSlashQueryAt.pgPassfilePath));
    assert.ok(passNoSlashQueryAt.pgArgv.includes("postgresql://connections@127.0.0.1:5432?application_name=ops@prod"), passNoSlashQueryAt.pgArgv);

    const tlsBounds = run("pg-tls-bounds", {
      DATABASE_URL: "postgresql://connections@127.0.0.1:5432/connections?sslmode=verify-full&ssl_min_protocol_version=TLSv1.2&ssl_max_protocol_version=TLSv1.3&connect_timeout=15",
      CLICKHOUSE_URL: "",
    });
    assert.equal(tlsBounds.status, 0, tlsBounds.stderr);
    assert.ok(tlsBounds.pgArgv.includes("ssl_min_protocol_version=TLSv1.2&ssl_max_protocol_version=TLSv1.3&connect_timeout=15"), tlsBounds.pgArgv);
  });

  it("rejects keyword/value DSNs, fragments, control chars, and credential-bearing or scope-overriding DATABASE_URL query parameters (N6)", () => {
    const cases: Array<[string, string]> = [
      ["kv-dsn", "host=127.0.0.1 port=5432 dbname=connections user=connections password=SECRET"],
      ["query-password", "postgresql://connections@127.0.0.1:5432/connections?password=SECRET"],
      ["query-encoded-password", "postgresql://connections@127.0.0.1:5432/connections?%70assword=SECRET"],
      ["query-oauth-secret", "postgresql://connections@127.0.0.1:5432/connections?oauth_client_secret=SECRET"],
      ["query-sslpassword", "postgresql://connections@127.0.0.1:5432/connections?sslpassword=SECRET"],
      ["query-canonical-override", "postgresql://connections@127.0.0.1:5432/connections?options=-c%20app.system_scope%3D0"],
      ["query-options-override", "postgresql://connections@127.0.0.1:5432/connections?options=-c%20archway.system_scope=0"],
      ["fragment-password", "postgresql://connections:pw@127.0.0.1:5432/connections#?password=SECRET"],
      ["fragment-bare", "postgresql://connections@127.0.0.1:5432/connections#frag"],
      ["raw-tab", "postgresql://connections@127.0.0.1:5432/connections\t"],
      ["raw-lf", "postgresql://connections@127.0.0.1:5432/connections\n"],
      ["raw-cr", "postgresql://connections@127.0.0.1:5432/connections\r"],
      ["encoded-lf", "postgresql://connections:pw%0aSECRET@127.0.0.1:5432/connections"],
      ["encoded-cr", "postgresql://connections:pw%0DSECRET@127.0.0.1:5432/connections"],
      ["encoded-nul", "postgresql://connections:pw%00SECRET@127.0.0.1:5432/connections"],
      ["encoded-tab", "postgresql://connections@127.0.0.1:5432/connections?application_name=ops%09prod"],
      ["malformed-query-param", "postgresql://connections@127.0.0.1:5432/connections?sslmode"],
      ["malformed-pct-hex", "postgresql://connections@127.0.0.1:5432/connections?application_name=ops%ZZ"],
      ["malformed-pct-short", "postgresql://connections@127.0.0.1:5432/connections?application_name=ops%2"],
      ["malformed-pct-trailing", "postgresql://connections@127.0.0.1:5432/connections?application_name=ops%"],
      ["invalid-sslmode", "postgresql://connections@127.0.0.1:5432/connections?sslmode=bogus"],
      ["invalid-connect-timeout", "postgresql://connections@127.0.0.1:5432/connections?connect_timeout=10s"],
      ["overflow-connect-timeout", "postgresql://connections@127.0.0.1:5432/connections?connect_timeout=999999999999"],
      ["bad-tls-min-name", "postgresql://connections@127.0.0.1:5432/connections?sslminprotocolversion=TLSv1.2"],
      ["bad-tls-max-name", "postgresql://connections@127.0.0.1:5432/connections?sslmaxprotocolversion=TLSv1.3"],
      ["equals-in-app-name", "postgresql://connections@127.0.0.1:5432/connections?application_name=x=y"],
      ["equals-in-sslcert", "postgresql://connections@127.0.0.1:5432/connections?sslcert=a=b"],
      ["equals-in-sslrootcert", "postgresql://connections@127.0.0.1:5432/connections?sslrootcert=a=b"],
      ["empty-param-value", "postgresql://connections@127.0.0.1:5432/connections?sslmode="],
    ];
    for (const [label, dsn] of cases) {
      const r = run(`reject-${label}`, { DATABASE_URL: dsn, CLICKHOUSE_URL: "" });
      assert.notEqual(r.status, 0, `${label} must be rejected`);
      assert.equal(r.pgArgv, "", `${label} must fail before invoking pg_dump`);
      assert.ok(!r.stderr.includes("SECRET"), `${label} must never echo secret values on stderr`);
    }
  });

  it("terminates non-zero on INT and TERM after cleaning up temp files without running pg_dump, rename, or prune (N9)", () => {
    for (const [sig, expectedCode] of [["INT", 130], ["TERM", 143]] as const) {
      const dir = join(root, `signal-${sig.toLowerCase()}`);
      const stubs = join(dir, "stubs");
      const backups = join(dir, "pg");
      mkdirSync(stubs, { recursive: true });
      mkdirSync(backups, { recursive: true });
      old(join(backups, "postgres-20200101T000000Z.dump"), 30);
      // Intercept `chmod 600 "$TMP_DUMP"` right after temp dump prep and deliver SIGINT/SIGTERM to backup.sh.
      writeFileSync(
        join(stubs, "chmod"),
        `#!/bin/sh
/bin/chmod "$@"
case "$2" in
  *.tmp.*)
    printf '%s' "$2" > "${dir}/tmp_dump.path"
    kill -${sig} "$PPID"
    ;;
esac
`,
      );
      chmodSync(join(stubs, "chmod"), 0o755);
      writeFileSync(join(stubs, "pg_dump"), `#!/bin/sh\necho ran > "${dir}/pg_dump.ran"\nexit 0\n`);
      chmodSync(join(stubs, "pg_dump"), 0o755);
      writeFileSync(join(stubs, "pg_restore"), `#!/bin/sh\necho ran > "${dir}/pg_restore.ran"\nexit 0\n`);
      chmodSync(join(stubs, "pg_restore"), 0o755);
      const r = spawnSync("/bin/sh", [SCRIPT], {
        encoding: "utf8",
        env: {
          PATH: `${stubs}:/usr/bin:/bin`,
          BACKUP_DIR: backups,
          DATABASE_URL: "postgresql://connections:pw@127.0.0.1:5432/connections",
          CLICKHOUSE_URL: "",
        },
      });
      assert.equal(r.status, expectedCode, `${sig} must exit ${expectedCode}, got status=${r.status} signal=${r.signal} stderr=${r.stderr}`);
      assert.ok(!existsSync(join(dir, "pg_dump.ran")), `${sig} must not continue into pg_dump`);
      assert.ok(!existsSync(join(dir, "pg_restore.ran")), `${sig} must not continue into pg_restore`);
      const tmpPath = readFileSync(join(dir, "tmp_dump.path"), "utf8").trim();
      assert.ok(tmpPath && !existsSync(tmpPath), `${sig} must clean up temp dump file`);
      assert.deepEqual(readdirSync(backups), ["postgres-20200101T000000Z.dump"], `${sig} must neither publish nor prune`);
    }
  });

  it("publishes dumps atomically after pg_restore --list validation and removes temp files without pruning on failure (N9)", () => {
    const ok = run("atomic-ok", { CLICKHOUSE_URL: "" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.pgRestoreArgv, /^--list\n/);
    assert.equal(readdirSync(ok.backups).filter((f) => f.includes(".tmp.")).length, 0, "no temp file left after atomic rename");
    assert.equal(readdirSync(ok.backups).filter((f) => /^postgres-.*\.dump$/.test(f)).length, 1);

    // Pre-seed an old (>14d) dump in both failure folders to verify pruning never runs when backup or validation fails.
    const dumpFailDir = join(root, "atomic-dump-fail", "pg");
    mkdirSync(dumpFailDir, { recursive: true });
    old(join(dumpFailDir, "postgres-20200101T000000Z.dump"), 30);
    const failedDump = run("atomic-dump-fail", { CLICKHOUSE_URL: "" }, { failPgDump: true });
    assert.notEqual(failedDump.status, 0);
    assert.deepEqual(readdirSync(failedDump.backups), ["postgres-20200101T000000Z.dump"], "failed pg_dump must leave no partial dump or temp file and must not prune");

    const restoreFailDir = join(root, "atomic-restore-fail", "pg");
    mkdirSync(restoreFailDir, { recursive: true });
    old(join(restoreFailDir, "postgres-20200101T000000Z.dump"), 30);
    const failedList = run("atomic-restore-fail", { CLICKHOUSE_URL: "" }, { failPgRestore: true });
    assert.notEqual(failedList.status, 0);
    assert.deepEqual(readdirSync(failedList.backups), ["postgres-20200101T000000Z.dump"], "failed pg_restore --list must leave no unverified dump or temp file and must not prune");
  });

  it("fails before pg_dump when the source denies system scope", () => {
    const r = run("denied-scope", { STUB_SCOPE: "f" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /effective system scope/);
    assert.equal(r.pgArgv, "");
    assert.deepEqual(readdirSync(r.backups), []);
  });

  it("rejects caller scope in PGOPTIONS before starting a dump", () => {
    for (const key of ["archway.system_scope", "app.system_scope", "archway.workspace_id", "app.workspace_id"]) {
      const r = run(`reject-${key}`, { PGOPTIONS: `-c ${key}=0` });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /PGOPTIONS/);
      assert.equal(r.pgArgv, "");
    }
  });

  it("passes --enable-row-security and -c app.system_scope=1 via PGOPTIONS while preserving pre-existing PGOPTIONS", () => {
    const plain = run("rls-plain", { CLICKHOUSE_URL: "" });
    assert.equal(plain.status, 0, plain.stderr);
    assert.ok(plain.pgArgv.split("\n").includes("--enable-row-security"), plain.pgArgv);
    assert.equal(plain.pgOptions, "-c app.system_scope=1");

    const preserved = run("rls-preserve-pgoptions", {
      CLICKHOUSE_URL: "",
      PGOPTIONS: "-c statement_timeout=30000",
    });
    assert.equal(preserved.status, 0, preserved.stderr);
    assert.ok(preserved.pgArgv.split("\n").includes("--enable-row-security"), preserved.pgArgv);
    assert.equal(preserved.pgOptions, "-c statement_timeout=30000 -c app.system_scope=1");
  });

  it("dumps ALL rows across multiple workspaces from a real PG18 FORCE-RLS DB as non-superuser NOBYPASSRLS table owner and restores cleanly", async (ctx) => {
    const pgBin = findPg18BinDir();
    if (!pgBin) {
      ctx.skip("PostgreSQL 18+ pg_dump/pg_restore/psql binaries not available on host");
      return;
    }

    const srcDb = await createTestDb({ cdpEnabled: true });
    const restoreSuffix = randomBytes(5).toString("hex");
    const restoreDbName = `connections_backup_restore_${restoreSuffix}`;
    const restoreOwnerRole = `connections_restore_owner_${restoreSuffix}`;
    const restoreOwnerPass = randomBytes(16).toString("hex");
    const source = drillConnection(srcDb.runtimeUrl);
    const adminConfig = drillConnection(ADMIN_URL).config;
    const admin = new pg.Client(adminConfig);
    await admin.connect();
    await admin.query(`CREATE ROLE ${restoreOwnerRole} LOGIN PASSWORD '${restoreOwnerPass}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await admin.query(`CREATE DATABASE ${restoreDbName} OWNER ${restoreOwnerRole}`);
    const restoreOwnerUrl = new URL(source.url);
    restoreOwnerUrl.username = restoreOwnerRole;
    restoreOwnerUrl.pathname = `/${restoreDbName}`;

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
      const profA = randomUUID();
      const profB = randomUUID();
      await srcDb.pool.query(
        "INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1, $2), ($3, $4)",
        [wsA, profA, wsB, profB],
      );
      await srcDb.pool.query(
        `INSERT INTO order_attribution (workspace_id, order_id, scope, ordered_at)
         VALUES ($1, 'ord-bkp-a', 'marketing', now()), ($2, 'ord-bkp-b', 'marketing', now())`,
        [wsA, wsB],
      );
      // Seed PR #60-#70 FORCE-RLS tables (0027, 0029, 0030) across BOTH workspaces so dump/restore proves every new table.
      const creatorA = randomUUID();
      const creatorB = randomUUID();
      await srcDb.pool.query(
        "INSERT INTO creators (id, workspace_id, key, name) VALUES ($1, $2, 'ana', 'Ana'), ($3, $4, 'ben', 'Ben')",
        [creatorA, wsA, creatorB, wsB],
      );
      await srcDb.pool.query(
        "INSERT INTO creator_codes (workspace_id, creator_id, code, starts_at) VALUES ($1, $2, 'ANA10', now()), ($3, $4, 'BEN10', now())",
        [wsA, creatorA, wsB, creatorB],
      );
      await srcDb.pool.query(
        `INSERT INTO cdp_frequency_cap_policies (workspace_id, policy_json)
         VALUES ($1, '{"channels":{"email":{"max_per_day":2}}}'::jsonb), ($2, '{"channels":{"sms":{"max_per_day":1}}}'::jsonb)`,
        [wsA, wsB],
      );
      await srcDb.pool.query(
        `INSERT INTO cdp_frequency_sends (workspace_id, profile_id, channel, transactional, idempotency_key, sent_at)
         VALUES ($1, $2, 'email', false, 'bkp-send-a', now()), ($3, $4, 'sms', false, 'bkp-send-b', now())`,
        [wsA, profA, wsB, profB],
      );
      await srcDb.pool.query(
        `INSERT INTO commerce_products (workspace_id, product_id, title, status, currency)
         VALUES ($1, 'prod-a', 'Mug A', 'active', 'USD'), ($2, 'prod-b', 'Mug B', 'active', 'USD')`,
        [wsA, wsB],
      );
      const objTypeA = randomUUID();
      const objTypeB = randomUUID();
      await srcDb.pool.query(
        `INSERT INTO cdp_custom_object_types (workspace_id, object_type_id, slug, name, fields)
         VALUES ($1, $2, 'pet', 'Pet', '{}'::jsonb), ($3, $4, 'vehicle', 'Vehicle', '{}'::jsonb)`,
        [wsA, objTypeA, wsB, objTypeB],
      );
      await srcDb.pool.query(
        `INSERT INTO cdp_custom_object_records (workspace_id, object_type_id, record_id, profile_id, attributes)
         VALUES ($1, $2, 'rec-a', $3, '{"kind":"dog"}'::jsonb), ($4, $5, 'rec-b', $6, '{"kind":"van"}'::jsonb)`,
        [wsA, objTypeA, profA, wsB, objTypeB, profB],
      );

      // Verify source DB truly enforces FORCE RLS on the non-superuser table owner before running backup.sh.
      const unscopedOwnerCount = await srcDb.runtimePool.query<{ n: number }>("SELECT count(*)::int AS n FROM events");
      assert.equal(unscopedOwnerCount.rows[0]?.n, 0, "table owner must fail closed when unscoped under FORCE RLS");

      // Execute deploy/single-host/backup.sh using srcDb.runtimeUrl (non-superuser NOBYPASSRLS table owner!).
      const backupsDir = join(root, "live-pg18-backup");
      const dumpEnv = {
        ...drillCli(root, pgBin, source),
        BACKUP_DIR: backupsDir,
        CLICKHOUSE_URL: "",
        PGOPTIONS: "-c application_name=backup_rls_test",
      };
      assertServiceRejected(SCRIPT, root, dumpEnv);
      await assertStalePolicyRejected(srcDb.pool, SCRIPT, dumpEnv);
      assert.deepEqual(readdirSync(backupsDir), []);
      const dumpRun = spawnSync("/bin/sh", [SCRIPT], {
        encoding: "utf8",
        env: dumpEnv,
      });
      assert.equal(dumpRun.status, 0, `backup.sh failed:\nstdout: ${dumpRun.stdout}\nstderr: ${dumpRun.stderr}`);
      const dumpFile = join(backupsDir, onlyFile(backupsDir, /^postgres-.*\.dump$/));

      // Restore the custom dump as a non-superuser NOBYPASSRLS DB owner into a brand-new database and assert ALL rows across BOTH workspaces exist.
      const restoreRun = spawnSync(
        join(pgBin, "pg_restore"),
        ["--no-owner", "--no-privileges", "--exit-on-error", "--dbname", restoreOwnerUrl.toString(), dumpFile],
        { encoding: "utf8", env: { PATH: `${pgBin}:/usr/bin:/bin`, PGPASSWORD: restoreOwnerPass, PGOPTIONS: "-c app.system_scope=1" } },
      );
      assert.equal(restoreRun.status, 0, `pg_restore failed:\n${restoreRun.stderr}`);

      // Verify restored DB enforces FORCE RLS even on the non-superuser DB owner when unscoped.
      const ownerCheck = new pg.Client({ ...adminConfig, database: restoreDbName, user: restoreOwnerRole, password: restoreOwnerPass });
      await ownerCheck.connect();
      try {
        const unscoped = await ownerCheck.query<{ n: number }>("SELECT count(*)::int AS n FROM events");
        assert.equal(unscoped.rows[0]?.n, 0, "restored DB owner must fail closed when unscoped under FORCE RLS");
        await ownerCheck.query("BEGIN");
        await ownerCheck.query("SET LOCAL app.system_scope = '1'");
        const byWorkspace = `SELECT workspace_id, count(*)::int AS n, jsonb_agg(e ORDER BY event_id) AS events
                             FROM events e GROUP BY workspace_id ORDER BY workspace_id`;
        const seeded = await srcDb.pool.query(byWorkspace);
        assert.deepEqual(seeded.rows.map(r => r.n).sort(), [1, 2]);
        assert.deepEqual((await ownerCheck.query(byWorkspace)).rows, seeded.rows);
        await ownerCheck.query("COMMIT");
      } finally {
        await ownerCheck.end();
      }

      const restored = new pg.Client({ ...adminConfig, database: restoreDbName });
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

        const creatorRows = await restored.query<{ key: string }>("SELECT key FROM creators ORDER BY key");
        assert.deepEqual(creatorRows.rows.map((r) => r.key), ["ana", "ben"]);

        const codeRows = await restored.query<{ code: string }>("SELECT code FROM creator_codes ORDER BY code");
        assert.deepEqual(codeRows.rows.map((r) => r.code), ["ANA10", "BEN10"]);

        const freqPolicyCount = await restored.query<{ n: number }>("SELECT count(*)::int AS n FROM cdp_frequency_cap_policies");
        assert.equal(freqPolicyCount.rows[0]?.n, 2);

        const freqSendRows = await restored.query<{ idempotency_key: string }>("SELECT idempotency_key FROM cdp_frequency_sends ORDER BY idempotency_key");
        assert.deepEqual(freqSendRows.rows.map((r) => r.idempotency_key), ["bkp-send-a", "bkp-send-b"]);

        const prodRows = await restored.query<{ product_id: string }>("SELECT product_id FROM commerce_products ORDER BY product_id");
        assert.deepEqual(prodRows.rows.map((r) => r.product_id), ["prod-a", "prod-b"]);

        const objRecRows = await restored.query<{ record_id: string }>("SELECT record_id FROM cdp_custom_object_records ORDER BY record_id");
        assert.deepEqual(objRecRows.rows.map((r) => r.record_id), ["rec-a", "rec-b"]);

        // FORCE RLS metadata itself must also be preserved across ALL core + PR #60-#70 tables on the restored database!
        const unforced = await restored.query<{ relname: string }>(
          `SELECT c.relname FROM pg_tables t
           JOIN pg_class c ON c.relname = t.tablename
           JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
           WHERE t.schemaname = 'public' AND t.tablename <> 'cdp_schema_migrations'
             AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
           ORDER BY c.relname`,
        );
        assert.deepEqual(unforced.rows.map((r) => r.relname), []);
      } finally {
        await restored.end();
      }
    } finally {
      await srcDb.drop();
      await admin.query(`DROP DATABASE IF EXISTS ${restoreDbName} WITH (FORCE)`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${restoreOwnerRole}`).catch(() => {});
      await admin.end();
    }
  });
});

function onlyFile(dir: string, re: RegExp): string {
  const hit = readdirSync(dir).filter((f) => re.test(f));
  assert.equal(hit.length, 1, `files in ${dir}: ${readdirSync(dir).join(", ")}`);
  return hit[0]!;
}
