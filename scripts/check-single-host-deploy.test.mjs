import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEPLOY_SCRIPT = path.join(REPO_ROOT, "deploy", "single-host", "deploy-release.sh");
const CHECK_SCRIPT = path.join(REPO_ROOT, "scripts", "check-single-host-deploy.mjs");

let scratchRoot;
before(() => {
  scratchRoot = mkdtempSync(path.join(tmpdir(), "connections-deploy-test-"));
});
after(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
});

function makeStubRepo(name) {
  const dir = path.join(scratchRoot, name);
  mkdirSync(path.join(dir, "scripts"), { recursive: true });
  mkdirSync(path.join(dir, "deploy", "single-host"), { recursive: true });
  mkdirSync(path.join(dir, "apps", "studio", ".next", "standalone", "apps", "studio", ".next"), { recursive: true });
  mkdirSync(path.join(dir, "apps", "studio", ".next", "static", "chunks"), { recursive: true });
  mkdirSync(path.join(dir, "apps", "studio", "public"), { recursive: true });

  writeFileSync(path.join(dir, "scripts", "migrate-only.mjs"), "console.log('stub migrate-only');\n");
  writeFileSync(path.join(dir, "scripts", "db-privileges.mjs"), "console.log('stub db-privileges');\n");
  writeFileSync(path.join(dir, "deploy", "single-host", "setup-app-role.sql"), "-- stub role setup\n");
  writeFileSync(
    path.join(dir, "apps", "studio", ".next", "standalone", "apps", "studio", "server.js"),
    "// standalone server\n",
  );
  writeFileSync(
    path.join(dir, "apps", "studio", ".next", "standalone", "apps", "studio", ".next", "BUILD_ID"),
    "test-build-id\n",
  );
  writeFileSync(
    path.join(dir, "apps", "studio", ".next", "static", "chunks", "app.js"),
    "console.log('chunk');\n",
  );
  writeFileSync(path.join(dir, "apps", "studio", "public", "robots.txt"), "User-agent: *\n");
  return dir;
}

function makeStubBins(dir, opts = {}) {
  const binDir = path.join(dir, "stub-bin");
  mkdirSync(binDir, { recursive: true });

  const nodeBin = path.join(binDir, "stub-node");
  writeFileSync(
    nodeBin,
    `#!/bin/sh
printf 'STUB_NODE args=%s db_url_set=%s owner_set=%s cdp=%s priv_target_set=%s\\n' \
  "$*" \
  "$([ -n "\${DATABASE_URL:-}" ] && echo yes || echo no)" \
  "$([ -n "\${DATABASE_OWNER_URL:-}" ] && echo yes || echo no)" \
  "\${CONNECTIONS_CDP_ENABLED:-unset}" \
  "$([ -n "\${PRIVILEGE_TARGET_URL:-}" ] && echo yes || echo no)"
exit ${opts.failNode ? 1 : 0}
`,
  );
  chmodSync(nodeBin, 0o755);

  const psqlBin = path.join(binDir, "stub-psql");
  writeFileSync(
    psqlBin,
    `#!/bin/sh
pgpass_mode="none"
if [ -n "\${PGPASSFILE:-}" ] && [ -f "$PGPASSFILE" ]; then
  pgpass_mode="$(ls -ld "$PGPASSFILE" | awk '{print $1}')"
fi
printf 'STUB_PSQL args=%s pgpassword_set=%s pgpass_mode=%s\\n' \
  "$*" \
  "$([ -n "\${PGPASSWORD:-}" ] && echo yes || echo no)" \
  "$pgpass_mode"
exit ${opts.failPsql ? 1 : 0}
`,
  );
  chmodSync(psqlBin, 0o755);

  const pnpmBin = path.join(binDir, "stub-pnpm");
  writeFileSync(
    pnpmBin,
    `#!/bin/sh
printf 'STUB_PNPM args=%s telemetry=%s\\n' "$*" "\${NEXT_TELEMETRY_DISABLED:-unset}"
exit ${opts.failPnpm ? 1 : 0}
`,
  );
  chmodSync(pnpmBin, 0o755);

  return { nodeBin, psqlBin, pnpmBin };
}

function runDeploy(args, env = {}) {
  const cleanEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? scratchRoot,
    TMPDIR: scratchRoot,
    ...env,
  };
  return spawnSync("/bin/sh", [DEPLOY_SCRIPT, ...args], {
    encoding: "utf8",
    env: cleanEnv,
  });
}

describe("single-host deploy-release.sh & contract checker", () => {
  it("passes static single-host deploy contract check on the current repository", () => {
    const res = spawnSync(process.execPath, [CHECK_SCRIPT], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Single-host deploy contract OK/);
  });

  it("rejects --migrate when DATABASE_OWNER_URL is missing or uses a least-privilege role", () => {
    const repo = makeStubRepo("migrate-reject");
    const bins = makeStubBins(repo);

    const noOwner = runDeploy(["--repo-root", repo, "--migrate"], {
      DATABASE_URL: "postgresql://connections_runtime:pw@127.0.0.1:5432/connections",
      NODE_BIN: bins.nodeBin,
      PSQL_BIN: bins.psqlBin,
    });
    assert.equal(noOwner.status, 1);
    assert.match(noOwner.stderr, /DATABASE_OWNER_URL is required/);

    for (const badRole of ["connections_runtime", "connections_worker"]) {
      const badRes = runDeploy(["--repo-root", repo, "--migrate"], {
        DATABASE_OWNER_URL: `postgresql://${badRole}:pw@127.0.0.1:5432/connections`,
        NODE_BIN: bins.nodeBin,
        PSQL_BIN: bins.psqlBin,
      });
      assert.equal(badRes.status, 1);
      assert.match(badRes.stderr, new RegExp(badRole));
    }
  });

  it("runs migrations as owner without runtime DATABASE_URL, then unconditionally re-asserts setup-app-role.sql off-argv", () => {
    const repo = makeStubRepo("migrate-order");
    const bins = makeStubBins(repo);
    const migEnv = path.join(repo, "migrations.env");
    writeFileSync(
      migEnv,
      [
        "DATABASE_OWNER_URL=postgresql://connections:OWNER_SECRET_991@127.0.0.1:5432/connections",
        "DATABASE_ADMIN_URL=postgresql://postgres:ADMIN_SECRET_882@127.0.0.1:5432/connections",
        "CONNECTIONS_CDP_ENABLED=1",
      ].join("\n") + "\n",
    );

    const res = runDeploy(
      ["--repo-root", repo, "--migrate", "--migrations-env", migEnv, "--verify-privileges"],
      {
        DATABASE_URL: "postgresql://connections_runtime:should_be_unset@127.0.0.1:5432/connections",
        NODE_BIN: bins.nodeBin,
        PSQL_BIN: bins.psqlBin,
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const lines = res.stdout.trim().split("\n");
    assert.equal(lines.length, 3, `expected migrate -> psql -> privileges, got:\n${res.stdout}`);

    // Step 1: migrate-only runs with owner URL and runtime DATABASE_URL explicitly unset.
    assert.match(lines[0] ?? "", /^STUB_NODE args=.*migrate-only\.mjs db_url_set=no owner_set=yes cdp=1/);
    // Step 2: setup-app-role.sql re-asserted via private 0600 PGPASSFILE, password kept off argv & PGPASSWORD.
    assert.match(lines[1] ?? "", /^STUB_PSQL args=-v ON_ERROR_STOP=1 --dbname postgresql:\/\/postgres@127\.0\.0\.1:5432\/connections -f .*setup-app-role\.sql pgpassword_set=no pgpass_mode=-rw-------/);
    assert.equal(res.stdout.includes("ADMIN_SECRET_882"), false, "admin password leaked to stdout/argv");
    assert.equal(res.stdout.includes("OWNER_SECRET_991"), false, "owner password leaked to stdout/argv");
    // Step 3: privilege manifest verification runs with cdp profile + explicit owner/setup roles.
    assert.match(lines[2] ?? "", /^STUB_NODE args=.*db-privileges\.mjs --check --profile cdp --owner connections --setup postgres/);
  });

  it("fails closed when setup-app-role.sql re-assertion fails after migrations", () => {
    const repo = makeStubRepo("migrate-psql-fail");
    const bins = makeStubBins(repo, { failPsql: true });
    const res = runDeploy(["--repo-root", repo, "--migrate"], {
      DATABASE_OWNER_URL: "postgresql://connections:pw@127.0.0.1:5432/connections",
      NODE_BIN: bins.nodeBin,
      PSQL_BIN: bins.psqlBin,
    });
    assert.equal(res.status, 1);
    assert.match(res.stdout, /STUB_NODE.*migrate-only\.mjs/);
    assert.match(res.stdout, /STUB_PSQL.*setup-app-role\.sql/);
  });

  it("blocks NEXT_PUBLIC_* build-time leaks and stages .next/static + public into standalone", () => {
    const repo = makeStubRepo("studio-stage");
    const bins = makeStubBins(repo);

    const leaked = runDeploy(["--repo-root", repo, "--stage-studio", "--skip-build"], {
      NEXT_PUBLIC_OIDC_ISSUER_URL: "https://staging-console.example.com",
      PNPM_BIN: bins.pnpmBin,
    });
    assert.equal(leaked.status, 1);
    assert.match(leaked.stderr, /NEXT_PUBLIC_OIDC_ISSUER_URL/);

    // Verify fails before staging because .next/standalone/apps/studio/.next/static does not exist yet.
    const beforeStage = runDeploy(["--repo-root", repo, "--verify-studio"]);
    assert.equal(beforeStage.status, 1);
    assert.match(beforeStage.stderr, /missing staged Studio static assets directory/);

    // Stage copies .next/static and public/ cleanly and passes verification.
    const staged = runDeploy(["--repo-root", repo, "--stage-studio", "--skip-build"], {
      PNPM_BIN: bins.pnpmBin,
    });
    assert.equal(staged.status, 0, staged.stderr);
    assert.match(staged.stdout, /Studio standalone stage OK/);
    assert.equal(
      existsSync(path.join(repo, "apps", "studio", ".next", "standalone", "apps", "studio", ".next", "static", "chunks", "app.js")),
      true,
    );
    assert.equal(
      existsSync(path.join(repo, "apps", "studio", ".next", "standalone", "apps", "studio", "public", "robots.txt")),
      true,
    );

    const afterStage = runDeploy(["--repo-root", repo, "--verify-studio"]);
    assert.equal(afterStage.status, 0, afterStage.stderr);
  });

  it("enforces owner/API/worker/Studio env separation in --check-env", () => {
    const dir = path.join(scratchRoot, "env-check");
    mkdirSync(dir, { recursive: true });
    const mig = path.join(dir, "migrations.env");
    const api = path.join(dir, "connections.env");
    const wrk = path.join(dir, "worker.env");
    const stu = path.join(dir, "studio.env");

    writeFileSync(mig, "DATABASE_OWNER_URL=postgresql://connections:pw@127.0.0.1:5432/connections\n");
    writeFileSync(api, "DATABASE_URL=postgresql://connections_runtime:pw@127.0.0.1:5432/connections\nCONNECTIONS_MIGRATE=0\nRUN_WORKER=0\n");
    writeFileSync(wrk, "DATABASE_URL=postgresql://connections_worker:pw@127.0.0.1:5432/connections\nCONNECTIONS_MIGRATE=0\n");
    writeFileSync(stu, "APP_ORIGIN=https://connections.example.com\nCONNECTIONS_API_URL=http://127.0.0.1:8787\nCONSOLE_OIDC_ISSUER=https://console.example.com\n");

    const ok = runDeploy([
      "--check-env",
      "--migrations-env", mig,
      "--api-env", api,
      "--worker-env", wrk,
      "--studio-env", stu,
    ]);
    assert.equal(ok.status, 0, ok.stderr);

    // Reject API running as owner role or missing CONNECTIONS_MIGRATE=0.
    const badApi = path.join(dir, "bad-api.env");
    writeFileSync(badApi, "DATABASE_URL=postgresql://connections:pw@127.0.0.1:5432/connections\nCONNECTIONS_MIGRATE=1\n");
    const failApi = runDeploy(["--check-env", "--api-env", badApi]);
    assert.equal(failApi.status, 1);
    assert.match(failApi.stderr, /connections_runtime/);

    // Reject API and worker pointing at the exact same env file.
    const sharedEnv = runDeploy(["--check-env", "--api-env", api, "--worker-env", api]);
    assert.equal(sharedEnv.status, 1);
    assert.match(sharedEnv.stderr, /connections_worker/);

    // Reject Studio env containing NEXT_PUBLIC_OIDC_*.
    const badStudio = path.join(dir, "bad-studio.env");
    writeFileSync(badStudio, "APP_ORIGIN=https://connections.example.com\nCONNECTIONS_API_URL=http://127.0.0.1:8787\nNEXT_PUBLIC_OIDC_ISSUER_URL=https://console.example.com\n");
    const failStudio = runDeploy(["--check-env", "--studio-env", badStudio]);
    assert.equal(failStudio.status, 1);
    assert.match(failStudio.stderr, /NEXT_PUBLIC_/);
  });

  it("rejects drifted single-host units via check-single-host-deploy.mjs --root", () => {
    const badRoot = path.join(scratchRoot, "drifted-root");
    mkdirSync(path.join(badRoot, "deploy", "single-host"), { recursive: true });
    writeFileSync(
      path.join(badRoot, "deploy", "single-host", "connections-api.service"),
      "[Service]\nEnvironmentFile=/etc/connections/connections.env\n# Migrations run when the first process starts.\nExecStart=/usr/bin/node packages/server/src/main.ts\n",
    );
    writeFileSync(
      path.join(badRoot, "deploy", "single-host", "connections-worker@.service"),
      "[Service]\nEnvironmentFile=/etc/connections/connections.env\nEnvironment=CONNECTIONS_MIGRATE=0\nExecStart=/usr/bin/node packages/server/src/worker-main.ts\n",
    );
    const res = spawnSync(process.execPath, [CHECK_SCRIPT, "--root", badRoot], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /CONNECTIONS_MIGRATE=0/);
    assert.match(res.stderr, /worker\.env/);
    assert.match(res.stderr, /deploy-release\.sh/);
  });
});
