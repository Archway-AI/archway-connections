// deploy/single-host/offbox-backup-and-restore-drill.sh verification:
//   - syntax validity (`sh -n`)
//   - --dry-run configuration validation, DSN password redaction, multi-database planning, and secret safety
//   - rejection of invalid/duplicate DB identifiers, query-string passwords, and private age keys
//   - full encrypted multi-DB backup, SHA256SUMS manifest, aws & rclone upload ordering, --verify-restore
//     (pg_restore --list + ephemeral RESTORE_TEST_DATABASE_URL check & cleanup), corrupt dump failure,
//     owner-only permissions (0600/0700), and local retention pruning + loud prune failure reporting.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import { assertServiceRejected, assertStalePolicyRejected, drillCli, drillConnection, findPg18BinDir } from "./backup-drill.ts";
import { createTestDb, TEST_OWNER_ROLE } from "./helpers.ts";

const SCRIPT = new URL("../../../deploy/single-host/offbox-backup-and-restore-drill.sh", import.meta.url).pathname;
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";
const AGE_PUBKEY = "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p";
const SECRET_A = "p@ss:w/ord%1-SECRET-ALPHA";
const SECRET_B = "s3cr3t-BETA-9912";
const VERIFY_SECRET = "verify-SECRET-7711";

let root: string;
before(() => {
  root = mkdtempSync(join(tmpdir(), "offbox-backup-script-"));
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});

type RunOpts = {
  args?: string[];
  env?: Record<string, string>;
  withStubs?: boolean;
  uploaderBin?: "aws" | "rclone" | "both";
  corruptRestoreList?: boolean;
  verifyTableCount?: string;
  failPruneFind?: boolean;
};

function setupRun(name: string, opts: RunOpts = {}) {
  const dir = join(root, name);
  const backups = join(dir, "backups");
  const remote = join(dir, "remote");
  const stubs = join(dir, "stubs");
  mkdirSync(dir, { recursive: true });
  mkdirSync(remote, { recursive: true });

  let pathEnv = "/usr/bin:/bin";
  if (opts.withStubs) {
    mkdirSync(stubs, { recursive: true });
    pathEnv = `${stubs}:/usr/bin:/bin`;

    writeFileSync(
      join(stubs, "pg_dump"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/pg_dump.calls"
printf '%s\\n' "\${PGPASSWORD-}" >> "${dir}/pg_dump.passwords"
printf '%s\\n' "\${PGOPTIONS-}" >> "${dir}/pg_dump.pgoptions"
for a in "$@"; do
  case "$a" in
    --file=*) printf 'PGDMP-PAYLOAD:%s\\n' "\${a#--file=}" > "\${a#--file=}" ;;
  esac
done
`,
    );
    chmodSync(join(stubs, "pg_dump"), 0o755);

    writeFileSync(
      join(stubs, "age"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/age.calls"
out=""
in_file=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -r|-R) shift ;;
    -o) shift; out="$1" ;;
    *) in_file="$1" ;;
  esac
  shift
done
printf 'AGE-ENCRYPTED:' > "$out"
cat "$in_file" >> "$out"
`,
    );
    chmodSync(join(stubs, "age"), 0o755);

    writeFileSync(
      join(stubs, "pg_restore"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/pg_restore.calls"
printf '%s\\n' "\${PGPASSWORD-}" >> "${dir}/pg_restore.passwords"
for a in "$@"; do
  if [ "$a" = "--list" ]; then
    ${opts.corruptRestoreList ? "echo 'corrupt archive' >&2; exit 1" : "echo 'TABLE public workspaces'; exit 0"}
  fi
done
exit 0
`,
    );
    chmodSync(join(stubs, "pg_restore"), 0o755);

    writeFileSync(
      join(stubs, "psql"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/psql.calls"
printf '%s\\n' "\${PGPASSWORD-}" >> "${dir}/psql.passwords"
for a in "$@"; do
  case "$a" in
    *"archway_is_system_scope"*) echo "\${STUB_SCOPE:-t}"; exit 0 ;;
    *"information_schema.tables"*)
      printf '%s\\n' "${opts.verifyTableCount ?? "27"}"
      exit 0
      ;;
  esac
done
cat >/dev/null
exit 0
`,
    );
    chmodSync(join(stubs, "psql"), 0o755);

    const uploaderBin = opts.uploaderBin ?? "both";
    if (uploaderBin === "aws" || uploaderBin === "both") {
      writeFileSync(
        join(stubs, "aws"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/upload.calls"
# Last non-flag argument is destination; one before it is local source.
prev=""
last=""
for a in "$@"; do
  case "$a" in
    --*) ;;
    *) prev="$last"; last="$a" ;;
  esac
done
# Record uploaded filename order.
printf '%s\\n' "\${last##*/}" >> "${dir}/upload.order"
cp "$prev" "${remote}/\${last##*/}"
`,
      );
      chmodSync(join(stubs, "aws"), 0o755);
    }

    if (uploaderBin === "rclone" || uploaderBin === "both") {
      writeFileSync(
        join(stubs, "rclone"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/upload.calls"
prev=""
last=""
for a in "$@"; do
  case "$a" in
    --*) ;;
    *) prev="$last"; last="$a" ;;
  esac
done
printf '%s\\n' "\${last##*/}" >> "${dir}/upload.order"
cp "$prev" "${remote}/\${last##*/}"
`,
      );
      chmodSync(join(stubs, "rclone"), 0o755);
    }

    if (opts.failPruneFind) {
      writeFileSync(join(stubs, "find"), `#!/bin/sh\nexit 1\n`);
      chmodSync(join(stubs, "find"), 0o755);
    }
  }

  const baseEnv: Record<string, string> = {
    PATH: pathEnv,
    BACKUP_DIR: backups,
    BACKUP_STAMP: "20261223T033000Z",
    AGE_RECIPIENT: AGE_PUBKEY,
    OFFBOX_S3_URI: "s3://example-backups/postgres",
    DATABASE_URL: `postgresql://connections:${encodeURIComponent(SECRET_A)}@127.0.0.1:5432/connections?sslmode=require`,
    ...opts.env,
  };

  const res = spawnSync("/bin/sh", [SCRIPT, ...(opts.args ?? [])], {
    encoding: "utf8",
    env: baseEnv,
  });

  const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  return {
    ...res,
    dir,
    backups,
    remote,
    pgDumpCalls: read("pg_dump.calls"),
    pgDumpPasswords: read("pg_dump.passwords"),
    pgDumpOptions: read("pg_dump.pgoptions"),
    ageCalls: read("age.calls"),
    pgRestoreCalls: read("pg_restore.calls"),
    pgRestorePasswords: read("pg_restore.passwords"),
    psqlCalls: read("psql.calls"),
    psqlPasswords: read("psql.passwords"),
    uploadCalls: read("upload.calls"),
    uploadOrder: read("upload.order"),
  };
}

describe("offbox-backup-and-restore-drill.sh", () => {
  it("fails before pg_dump or upload when the source denies system scope", () => {
    const r = setupRun("denied-scope", { withStubs: true, env: { STUB_SCOPE: "f" } });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /effective system scope/);
    assert.equal(r.pgDumpCalls, "");
    assert.deepEqual(readdirSync(r.remote), []);
  });

  it("passes POSIX sh -n syntax validation and has executable permissions", () => {
    const check = spawnSync("/bin/sh", ["-n", SCRIPT], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    const mode = statSync(SCRIPT).mode;
    assert.ok((mode & 0o111) !== 0, "script must be executable");
  });

  it("supports --dry-run with multi-DB BACKUP_DATABASE_URLS, redacting all passwords from stdout/stderr", () => {
    const r = setupRun("dry-run-multi", {
      args: ["--dry-run", "--verify-restore"],
      env: {
        DATABASE_URL: "",
        BACKUP_DATABASE_URLS: [
          "# primary and companion databases",
          `connections=postgresql://connections:${encodeURIComponent(SECRET_A)}@127.0.0.1:5432/connections?application_name=ops@prod`,
          `companion_app=postgresql://companion:${encodeURIComponent(SECRET_B)}@127.0.0.1:5432/companion_app`,
        ].join("\n"),
        OFFBOX_S3_ENDPOINT: "https://s3.example.invalid",
        RESTORE_TEST_DATABASE_URL: `postgresql://restore_drill:${encodeURIComponent(VERIFY_SECRET)}@127.0.0.1:5432/restore_verify`,
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(r.backups), "--dry-run must not create backup directories");
    assert.match(r.stdout, /mode=dry-run/);
    assert.match(r.stdout, /verify_restore=true/);
    assert.match(r.stdout, /plan db=connections dsn=postgresql:\/\/connections@127\.0\.0\.1:5432\/connections\?application_name=ops@prod/);
    assert.match(r.stdout, /plan db=companion_app dsn=postgresql:\/\/companion@127\.0\.0\.1:5432\/companion_app/);
    assert.match(r.stdout, /plan verify-restore db=connections target_dsn=postgresql:\/\/restore_drill@127\.0\.0\.1:5432\/restore_verify/);
    assert.match(r.stdout, /plan manifest=.*\/20261223T033000Z\/SHA256SUMS/);

    for (const secret of [SECRET_A, encodeURIComponent(SECRET_A), SECRET_B, VERIFY_SECRET, "SECRET"]) {
      assert.ok(!r.stdout.includes(secret), `secret leaked into dry-run stdout: ${secret}`);
      assert.ok(!r.stderr.includes(secret), `secret leaked into dry-run stderr: ${secret}`);
    }
  });

  it("rejects invalid DB identifiers, duplicate names, query-string passwords, and private age keys", () => {
    const badName = setupRun("bad-name", {
      args: ["--dry-run"],
      env: { BACKUP_DATABASE_URLS: "../escape=postgresql://u:pw@127.0.0.1:5432/db" },
    });
    assert.notEqual(badName.status, 0);
    assert.match(badName.stderr, /invalid database identifier/);

    const leadingDigit = setupRun("digit-name", {
      args: ["--dry-run"],
      env: { BACKUP_DATABASE_URLS: "123db=postgresql://u:pw@127.0.0.1:5432/db" },
    });
    assert.notEqual(leadingDigit.status, 0);
    assert.match(leadingDigit.stderr, /invalid database identifier/);

    const duplicate = setupRun("dup-name", {
      args: ["--dry-run"],
      env: {
        BACKUP_DATABASE_URLS: [
          "connections=postgresql://u@127.0.0.1:5432/db1",
          "connections=postgresql://u@127.0.0.1:5432/db2",
        ].join("\n"),
      },
    });
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /duplicate database identifier/);

    const queryPass = setupRun("query-pass", {
      args: ["--dry-run"],
      env: { DATABASE_URL: "postgresql://u@127.0.0.1:5432/db?sslmode=require&password=leaked-query-secret" },
    });
    assert.notEqual(queryPass.status, 0);
    assert.match(queryPass.stderr, /must not pass password in query parameters/);
    assert.ok(!queryPass.stderr.includes("leaked-query-secret"));

    const fakePrivateKey = ["AGE", "SECRET", "KEY", `1${"Q".repeat(58)}`].join("-");
    const privKey = setupRun("private-age-key", {
      args: ["--dry-run"],
      env: { AGE_RECIPIENT: fakePrivateKey },
    });
    assert.notEqual(privKey.status, 0);
    assert.match(privKey.stderr, /never a private key/);
  });

  it("rejects inherited scope and URI options on any target before the first dump", () => {
    for (const key of ["archway.system_scope", "app.system_scope", "archway.workspace_id", "app.workspace_id"]) {
      const inherited = setupRun(`inherited-${key}`, { withStubs: true, env: { PGOPTIONS: `-c ${key}=0` } });
      assert.notEqual(inherited.status, 0);
      assert.match(inherited.stderr, /PGOPTIONS/);
      assert.equal(inherited.pgDumpCalls, "");

      const override = setupRun(`override-${key}`, {
        withStubs: true,
        env: {
          BACKUP_DATABASE_URLS: [
            "first=postgresql://u@127.0.0.1:5432/db1",
            `second=postgresql://u@127.0.0.1:5432/db2?sslmode=require&%6fptions=-c%20${key}%3D0`,
          ].join("\n"),
        },
      });
      assert.notEqual(override.status, 0);
      assert.match(override.stderr, /override dump options/);
      assert.equal(override.pgDumpCalls, "");
    }
  });

  it("dumps multiple DBs with decoded PGPASSWORD off argv, verifies restore, encrypts with age, writes SHA256SUMS, uploads manifest last, and prunes old stamps", () => {
    const dir = join(root, "full-run");
    const backups = join(dir, "backups");
    const oldStamp = join(backups, "20261101T033000Z");
    const recentStamp = join(backups, "20261222T033000Z");
    mkdirSync(oldStamp, { recursive: true });
    mkdirSync(recentStamp, { recursive: true });
    writeFileSync(join(oldStamp, "connections.dump.age"), "old");
    writeFileSync(join(recentStamp, "connections.dump.age"), "recent");
    const oldTime = new Date(Date.now() - 20 * 86_400_000);
    const recentTime = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(oldStamp, oldTime, oldTime);
    utimesSync(recentStamp, recentTime, recentTime);

    const r = setupRun("full-run", {
      args: ["--verify-restore"],
      withStubs: true,
      uploaderBin: "aws",
      env: {
        DATABASE_URL: "",
        BACKUP_DATABASE_URLS: [
          `connections=postgresql://connections:${encodeURIComponent(SECRET_A)}@127.0.0.1:5432/connections?sslmode=require`,
          `companion_app=postgresql://companion@127.0.0.1:5432/companion_app`,
        ].join("\n"),
        PGOPTIONS: "-c statement_timeout=30000",
        OFFBOX_S3_ENDPOINT: "https://s3.example.invalid",
        RESTORE_TEST_DATABASE_URL: `postgresql://restore_drill:${encodeURIComponent(VERIFY_SECRET)}@127.0.0.1:5432/restore_verify`,
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /offbox-backup 20261223T033000Z done \(databases=2, verify_restore=true\)/);

    // Every pg_dump call includes --enable-row-security and preserves caller PGOPTIONS without duplicating across DB iterations.
    const dumpCallLines = r.pgDumpCalls.trim().split("\n");
    assert.equal(dumpCallLines.length, 2);
    for (const line of dumpCallLines) {
      assert.match(line, /(^| )--enable-row-security( |$)/);
    }
    assert.deepEqual(r.pgDumpOptions.trim().split("\n"), [
      "-c statement_timeout=30000 -c app.system_scope=1",
      "-c statement_timeout=30000 -c app.system_scope=1",
    ]);

    const checks = r.psqlCalls.split("\n").filter(line => line.includes("AND public.archway_is_system_scope()"));
    assert.equal(checks.length, 2);
    assert.match(checks[0]!, /connections@127\.0\.0\.1:5432\/connections\?sslmode=require/);
    assert.match(checks[1]!, /companion@127\.0\.0\.1:5432\/companion_app/);

    // Passwords stayed off every argv and did not leak across DB entries (DB 2 has no password).
    assert.ok(!r.pgDumpCalls.includes("SECRET"), `password leaked into pg_dump argv:\n${r.pgDumpCalls}`);
    assert.ok(!r.pgRestoreCalls.includes("SECRET"), `password leaked into pg_restore argv:\n${r.pgRestoreCalls}`);
    assert.ok(!r.psqlCalls.includes("SECRET"), `password leaked into psql argv:\n${r.psqlCalls}`);
    assert.deepEqual(r.pgDumpPasswords.split("\n").slice(0, 2), [SECRET_A, ""]);
    assert.ok(r.psqlPasswords.includes(VERIFY_SECRET));

    // Owner-only permissions on backup dir, stamp dir, encrypted dumps, and SHA256SUMS.
    const stampDir = join(r.backups, "20261223T033000Z");
    assert.equal(statSync(r.backups).mode & 0o777, 0o700);
    assert.equal(statSync(stampDir).mode & 0o777, 0o700);
    const encConn = join(stampDir, "connections.dump.age");
    const encComp = join(stampDir, "companion_app.dump.age");
    const manifestPath = join(stampDir, "SHA256SUMS");
    assert.equal(statSync(encConn).mode & 0o777, 0o600);
    assert.equal(statSync(manifestPath).mode & 0o777, 0o600);

    // Verify SHA256SUMS matches encrypted files byte-for-byte.
    const sha256 = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
    const manifestLines = readFileSync(manifestPath, "utf8").trim().split("\n");
    assert.deepEqual(manifestLines, [
      `${sha256(encConn)}  connections.dump.age`,
      `${sha256(encComp)}  companion_app.dump.age`,
    ]);

    // Encrypted dumps uploaded before SHA256SUMS commit marker, with custom endpoint.
    assert.deepEqual(r.uploadOrder.trim().split("\n"), [
      "connections.dump.age",
      "companion_app.dump.age",
      "SHA256SUMS",
    ]);
    assert.match(r.uploadCalls, /--endpoint-url https:\/\/s3\.example\.invalid s3 cp/);

    // Local retention pruned 20-day-old stamp and kept 2-day-old + current stamp.
    assert.ok(!existsSync(oldStamp), "expected 20-day-old stamp to be pruned");
    assert.ok(existsSync(recentStamp), "expected 2-day-old stamp to be retained");
    assert.ok(existsSync(stampDir), "expected current stamp to be retained");
  });

  it("supports rclone copyto uploader when configured or auto-detected", () => {
    const r = setupRun("rclone-run", {
      withStubs: true,
      uploaderBin: "rclone",
      env: {
        OFFBOX_UPLOADER: "rclone",
        OFFBOX_S3_URI: "s3://example-backups/postgres",
        OFFBOX_S3_ENDPOINT: "https://s3.example.invalid",
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.uploadCalls, /copyto --s3-endpoint https:\/\/s3\.example\.invalid .* :s3:example-backups\/postgres\/20261223T033000Z\/connections\.dump\.age/);
    assert.deepEqual(r.uploadOrder.trim().split("\n"), ["connections.dump.age", "SHA256SUMS"]);
  });

  it("fails non-zero without uploading when --verify-restore detects a corrupt dump or 0 restored tables", () => {
    const corrupt = setupRun("corrupt-dump", {
      args: ["--verify-restore"],
      withStubs: true,
      uploaderBin: "aws",
      corruptRestoreList: true,
    });
    assert.notEqual(corrupt.status, 0);
    assert.match(corrupt.stderr, /pg_restore --list failed/);
    assert.equal(corrupt.uploadCalls, "", "corrupt dump must never be uploaded");

    const emptyTables = setupRun("empty-restore", {
      args: ["--verify-restore"],
      withStubs: true,
      uploaderBin: "aws",
      verifyTableCount: "0",
      env: {
        RESTORE_TEST_DATABASE_URL: "postgresql://restore_drill@127.0.0.1:5432/restore_verify",
      },
    });
    assert.notEqual(emptyTables.status, 0);
    assert.match(emptyTables.stderr, /restored 0 user tables/);
    assert.equal(emptyTables.uploadCalls, "", "failed restore drill must never upload");
  });

  it("fails loudly when local pruning fails instead of printing a success line", () => {
    const r = setupRun("prune-fail", {
      withStubs: true,
      uploaderBin: "aws",
      failPruneFind: true,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /could not prune/);
    assert.ok(!/offbox-backup \S+ done/.test(r.stdout), "must not print success line on prune failure");
  });

  it("dumps and --verify-restore checks a real PG18 FORCE-RLS DB as non-superuser NOBYPASSRLS table owner across multiple workspaces", async (ctx) => {
    const pgBin = findPg18BinDir();
    if (!pgBin) {
      ctx.skip("PostgreSQL 18+ pg_dump/pg_restore/psql binaries not available on host");
      return;
    }

    const srcDb = await createTestDb({ cdpEnabled: true });
    const verifyDbName = `connections_offbox_verify_${randomBytes(5).toString("hex")}`;
    const inspectDbName = `connections_offbox_inspect_${randomBytes(5).toString("hex")}`;
    const source = drillConnection(srcDb.runtimeUrl);
    const verify = drillConnection(ADMIN_URL, verifyDbName);
    const admin = new pg.Client(drillConnection(ADMIN_URL).config);
    await admin.connect();
    await admin.query(`CREATE DATABASE ${verifyDbName}`);
    await admin.query(`CREATE DATABASE ${inspectDbName} OWNER ${TEST_OWNER_ROLE}`);
    const inspect = drillConnection(srcDb.runtimeUrl, inspectDbName);

    try {
      const wsA = randomUUID();
      const wsB = randomUUID();
      const srcA = randomUUID();
      const srcB = randomUUID();
      await srcDb.pool.query(
        "INSERT INTO workspaces (id, slug, name) VALUES ($1, 'offbox-ws-a', 'Offbox A'), ($2, 'offbox-ws-b', 'Offbox B')",
        [wsA, wsB],
      );
      await srcDb.pool.query(
        "INSERT INTO sources (id, workspace_id, kind, name) VALUES ($1, $2, 'http', 'src-a'), ($3, $4, 'http', 'src-b')",
        [srcA, wsA, srcB, wsB],
      );
      await srcDb.pool.query(
        `INSERT INTO events (id, workspace_id, source_id, event_id, event_name, type, occurred_at, trust, consent_scope, consent_stated, payload)
         VALUES
           (uuidv7(), $1, $2, 'offbox_evt_a1', 'purchase', 'track', now(), 1, 'marketing', true, '{}'::jsonb),
           (uuidv7(), $3, $4, 'offbox_evt_b1', 'purchase', 'track', now(), 1, 'marketing', true, '{}'::jsonb)`,
        [wsA, srcA, wsB, srcB],
      );
      const profA = randomUUID();
      const profB = randomUUID();
      await srcDb.pool.query(
        "INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1, $2), ($3, $4)",
        [wsA, profA, wsB, profB],
      );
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
        `INSERT INTO cdp_frequency_sends (workspace_id, profile_id, channel, transactional, idempotency_key, sent_at)
         VALUES ($1, $2, 'email', false, 'offbox-send-a', now()), ($3, $4, 'sms', false, 'offbox-send-b', now())`,
        [wsA, profA, wsB, profB],
      );

      // Confirm unscoped non-superuser table owner sees 0 rows under FORCE RLS.
      const unscoped = await srcDb.runtimePool.query<{ n: number }>("SELECT count(*)::int AS n FROM events");
      assert.equal(unscoped.rows[0]?.n, 0);

      // Stub only `age` (pass-through copy so we can inspect the real custom dump) and `aws` (local copy).
      const liveDir = join(root, "live-offbox-pg18");
      const stubs = join(liveDir, "stubs");
      const remote = join(liveDir, "remote");
      const backups = join(liveDir, "backups");
      mkdirSync(stubs, { recursive: true });
      mkdirSync(remote, { recursive: true });

      writeFileSync(
        join(stubs, "age"),
        `#!/bin/sh
out=""
in_file=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -r|-R) shift ;;
    -o) shift; out="$1" ;;
    *) in_file="$1" ;;
  esac
  shift
done
cp "$in_file" "$out"
`,
      );
      chmodSync(join(stubs, "age"), 0o755);

      writeFileSync(
        join(stubs, "aws"),
        `#!/bin/sh
prev=""
last=""
for a in "$@"; do
  case "$a" in
    --*) ;;
    *) prev="$last"; last="$a" ;;
  esac
done
cp "$prev" "${remote}/\${last##*/}"
`,
      );
      chmodSync(join(stubs, "aws"), 0o755);

      const cli = drillCli(liveDir, pgBin, source, verify);
      const dumpEnv = {
        ...cli,
        PATH: `${stubs}:${cli.PATH}`,
        BACKUP_DIR: backups,
        BACKUP_STAMP: "20261223T040000Z",
        AGE_RECIPIENT: AGE_PUBKEY,
        OFFBOX_S3_URI: "s3://example-backups/postgres",
        OFFBOX_UPLOADER: "aws",
        PGOPTIONS: "-c application_name=offbox_rls_test",
      };
      assertServiceRejected(SCRIPT, liveDir, dumpEnv);
      assert.ok(!existsSync(backups));
      await assertStalePolicyRejected(srcDb.pool, SCRIPT, dumpEnv);
      assert.deepEqual(readdirSync(backups, { recursive: true }).filter(name => /\.dump/.test(String(name))), []);
      assert.deepEqual(readdirSync(remote), []);
      const res = spawnSync("/bin/sh", [SCRIPT, "--verify-restore"], {
        encoding: "utf8",
        env: dumpEnv,
      });
      assert.equal(res.status, 0, `offbox script failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
      assert.match(res.stdout, /offbox-backup 20261223T040000Z done \(databases=1, verify_restore=true\)/);

      // Restore the captured real custom dump and verify BOTH workspaces' rows are intact.
      const capturedDump = join(remote, "connections.dump.age");
      assert.ok(existsSync(capturedDump), "expected uploaded dump artifact");
      const restoreRes = spawnSync(
        join(pgBin, "pg_restore"),
        ["--no-owner", "--no-privileges", "--exit-on-error", "--dbname", inspect.url.toString(), capturedDump],
        { encoding: "utf8", env: { PATH: `${pgBin}:/usr/bin:/bin`, PGPASSWORD: inspect.config.password } },
      );
      assert.equal(restoreRes.status, 0, `pg_restore failed:\n${restoreRes.stderr}`);

      const inspected = new pg.Client(inspect.config);
      await inspected.connect();
      try {
        assert.equal((await inspected.query("SELECT count(*)::int AS n FROM events")).rows[0].n, 0);
        await inspected.query("BEGIN");
        await inspected.query("SET LOCAL app.system_scope = '1'");
        const wsRows = await inspected.query<{ id: string }>("SELECT id FROM workspaces ORDER BY slug");
        assert.deepEqual(wsRows.rows.map((r) => r.id), [wsA, wsB]);
        const byWorkspace = `SELECT workspace_id, count(*)::int AS n, jsonb_agg(e ORDER BY event_id) AS events
                             FROM events e GROUP BY workspace_id ORDER BY workspace_id`;
        const seeded = await srcDb.pool.query(byWorkspace);
        assert.deepEqual(seeded.rows.map(r => r.n), [1, 1]);
        assert.deepEqual((await inspected.query(byWorkspace)).rows, seeded.rows);
        const profCount = await inspected.query<{ n: number }>("SELECT count(*)::int AS n FROM cdp_profiles");
        assert.equal(profCount.rows[0]?.n, 2);
        const codeRows = await inspected.query<{ code: string }>("SELECT code FROM creator_codes ORDER BY code");
        assert.deepEqual(codeRows.rows.map((r) => r.code), ["ANA10", "BEN10"]);
        const freqSendRows = await inspected.query<{ idempotency_key: string }>("SELECT idempotency_key FROM cdp_frequency_sends ORDER BY idempotency_key");
        assert.deepEqual(freqSendRows.rows.map((r) => r.idempotency_key), ["offbox-send-a", "offbox-send-b"]);
        await inspected.query("COMMIT");
      } finally {
        await inspected.end();
      }
    } finally {
      await srcDb.drop();
      await admin.query(`DROP DATABASE IF EXISTS ${verifyDbName} WITH (FORCE)`).catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS ${inspectDbName} WITH (FORCE)`).catch(() => {});
      await admin.end();
    }
  });
});
