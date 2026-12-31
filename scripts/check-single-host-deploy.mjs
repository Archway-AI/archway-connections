#!/usr/bin/env node
/**
 * Static and build-time contract checker for single-host bare-metal deployments (`deploy/single-host/`)
 * and Connections Studio standalone packaging (`apps/studio/`).
 *
 * Usage:
 *   node scripts/check-single-host-deploy.mjs [--root DIR] [--verify-studio-stage]
 *
 * Exits 0 only when all single-host unit files, env templates, release scripts, and Studio
 * standalone staging invariants hold. Every failure names the offending file and the canonical fix.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseCliArgs(argv) {
  let root = DEFAULT_ROOT;
  let verifyStudioStage = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) throw new Error("--root requires a directory path");
      root = path.resolve(next);
      i += 1;
    } else if (arg === "--verify-studio-stage") {
      verifyStudioStage = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/check-single-host-deploy.mjs [--root DIR] [--verify-studio-stage]");
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { root, verifyStudioStage };
}

function readRequired(root, relPath, errors) {
  const full = path.join(root, relPath);
  if (!existsSync(full)) {
    errors.push(`Missing required single-host deploy file: ${relPath}`);
    return null;
  }
  return readFileSync(full, "utf8");
}

function unitLines(content) {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith(";"));
}

function envKeys(content) {
  const map = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
    const val = line.slice(eq + 1).trim();
    map.set(key, val);
  }
  return map;
}

export function checkSingleHostDeploy(root = DEFAULT_ROOT, options = {}) {
  const errors = [];
  const deployDir = path.join(root, "deploy", "single-host");
  if (!existsSync(deployDir)) {
    return { ok: false, errors: ["Missing deploy/single-host directory"] };
  }

  // 1. Validate POSIX shell syntax and executable bit on all deploy/single-host/*.sh scripts.
  const shellScripts = readdirSync(deployDir)
    .filter((name) => name.endsWith(".sh"))
    .sort();
  if (!shellScripts.includes("deploy-release.sh")) {
    errors.push(
      "Missing canonical release script deploy/single-host/deploy-release.sh (single source of truth for owner migrations, setup-app-role.sql re-assertion, and Studio standalone staging).",
    );
  }
  for (const scriptName of shellScripts) {
    const rel = path.join("deploy", "single-host", scriptName);
    const full = path.join(root, rel);
    const st = statSync(full);
    if ((st.mode & 0o111) === 0) {
      errors.push(`${rel} must be executable (chmod +x ${rel}).`);
    }
    try {
      execFileSync("/bin/sh", ["-n", full], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      const detail = err?.stderr?.trim() || err?.message || "sh -n failed";
      errors.push(`${rel} failed POSIX sh -n syntax check: ${detail}`);
    }
  }

  // 2. Validate connections-api.service: least-privilege connections_runtime, no migrations, no in-process worker.
  const apiUnit = readRequired(root, "deploy/single-host/connections-api.service", errors);
  if (apiUnit !== null) {
    const lines = unitLines(apiUnit);
    if (!lines.includes("Environment=CONNECTIONS_MIGRATE=0")) {
      errors.push(
        "deploy/single-host/connections-api.service must set `Environment=CONNECTIONS_MIGRATE=0`; run migrations out-of-band via `deploy/single-host/deploy-release.sh --migrate`.",
      );
    }
    if (!lines.includes("Environment=RUN_WORKER=0")) {
      errors.push(
        "deploy/single-host/connections-api.service must set `Environment=RUN_WORKER=0` because `connections_runtime` is denied system scope; run background workers via `connections-worker@.service`.",
      );
    }
    if (/Migrations run when the first process starts/i.test(apiUnit)) {
      errors.push(
        "deploy/single-host/connections-api.service still claims API runs migrations on startup; remove the stale comment and use `deploy/single-host/deploy-release.sh --migrate`.",
      );
    }
    if (!lines.includes("EnvironmentFile=/etc/connections/connections.env")) {
      errors.push("deploy/single-host/connections-api.service must load `EnvironmentFile=/etc/connections/connections.env`.");
    }
    if (!lines.some((line) => line.startsWith("ExecStart=") && line.includes("packages/server/src/main.ts"))) {
      errors.push("deploy/single-host/connections-api.service must start `packages/server/src/main.ts`.");
    }
  }

  // 3. Validate connections-worker@.service: separate worker.env for connections_worker role, CONNECTIONS_MIGRATE=0.
  const workerUnit = readRequired(root, "deploy/single-host/connections-worker@.service", errors);
  if (workerUnit !== null) {
    const lines = unitLines(workerUnit);
    if (!lines.includes("Environment=CONNECTIONS_MIGRATE=0")) {
      errors.push("deploy/single-host/connections-worker@.service must set `Environment=CONNECTIONS_MIGRATE=0`.");
    }
    const baseIdx = lines.indexOf("EnvironmentFile=/etc/connections/connections.env");
    const workerIdx = lines.findIndex(
      (line) =>
        line === "EnvironmentFile=/etc/connections/worker.env" ||
        line === "EnvironmentFile=-/etc/connections/worker.env",
    );
    if (baseIdx === -1) {
      errors.push("deploy/single-host/connections-worker@.service must load `EnvironmentFile=/etc/connections/connections.env`.");
    }
    if (workerIdx === -1 || workerIdx <= baseIdx) {
      errors.push(
        "deploy/single-host/connections-worker@.service must load `EnvironmentFile=/etc/connections/worker.env` after `/etc/connections/connections.env` so workers authenticate as `connections_worker` instead of sharing API's `connections_runtime` credentials.",
      );
    }
    if (!lines.some((line) => line.startsWith("ExecStart=") && line.includes("packages/server/src/worker-main.ts"))) {
      errors.push("deploy/single-host/connections-worker@.service must start `packages/server/src/worker-main.ts`.");
    }
  }

  // 4. Validate connections-studio.service: runs staged Next.js standalone server with dedicated studio.env.
  const studioUnit = readRequired(root, "deploy/single-host/connections-studio.service", errors);
  if (studioUnit !== null) {
    const lines = unitLines(studioUnit);
    if (!lines.includes("WorkingDirectory=/opt/connections/apps/studio/.next/standalone")) {
      errors.push(
        "deploy/single-host/connections-studio.service must set `WorkingDirectory=/opt/connections/apps/studio/.next/standalone`.",
      );
    }
    if (!lines.includes("EnvironmentFile=/etc/connections/studio.env")) {
      errors.push("deploy/single-host/connections-studio.service must load `EnvironmentFile=/etc/connections/studio.env`.");
    }
    if (!lines.some((line) => line.startsWith("ExecStart=") && line.includes("apps/studio/server.js"))) {
      errors.push("deploy/single-host/connections-studio.service must execute `apps/studio/server.js`.");
    }
  }

  // 5. Validate connections-backup.service keeps owner override in backup.env after connections.env.
  const backupUnit = readRequired(root, "deploy/single-host/connections-backup.service", errors);
  if (backupUnit !== null) {
    const lines = unitLines(backupUnit);
    const baseIdx = lines.indexOf("EnvironmentFile=/etc/connections/connections.env");
    const backupIdx = lines.indexOf("EnvironmentFile=-/etc/connections/backup.env");
    if (baseIdx === -1 || backupIdx === -1 || backupIdx <= baseIdx) {
      errors.push(
        "deploy/single-host/connections-backup.service must load `EnvironmentFile=-/etc/connections/backup.env` after `/etc/connections/connections.env`.",
      );
    }
  }

  // 6. Validate env templates enforce owner / runtime / worker / Studio separation.
  const apiEnv = readRequired(root, "deploy/single-host/connections.env.example", errors);
  if (apiEnv !== null) {
    const keys = envKeys(apiEnv);
    if (!(keys.get("DATABASE_URL") ?? "").includes("connections_runtime")) {
      errors.push(
        "deploy/single-host/connections.env.example must document `connections_runtime` in `DATABASE_URL` (use `worker.env.example` for `connections_worker` and `migrations.env.example` for owner migrations).",
      );
    }
    if (keys.get("CONNECTIONS_MIGRATE") !== "0") {
      errors.push("deploy/single-host/connections.env.example must set `CONNECTIONS_MIGRATE=0`.");
    }
    if (keys.get("RUN_WORKER") !== "0") {
      errors.push("deploy/single-host/connections.env.example must set `RUN_WORKER=0`.");
    }
    if (keys.has("DATABASE_OWNER_URL")) {
      errors.push("deploy/single-host/connections.env.example must not include `DATABASE_OWNER_URL` (keep owner credentials in `migrations.env.example`).");
    }
  }

  const workerEnv = readRequired(root, "deploy/single-host/worker.env.example", errors);
  if (workerEnv !== null) {
    const keys = envKeys(workerEnv);
    if (!(keys.get("DATABASE_URL") ?? "").includes("connections_worker")) {
      errors.push("deploy/single-host/worker.env.example must document `connections_worker` in `DATABASE_URL`.");
    }
    if (keys.get("CONNECTIONS_MIGRATE") !== "0") {
      errors.push("deploy/single-host/worker.env.example must set `CONNECTIONS_MIGRATE=0`.");
    }
    if (keys.has("DATABASE_OWNER_URL")) {
      errors.push("deploy/single-host/worker.env.example must not include `DATABASE_OWNER_URL`.");
    }
  }

  const migrationsEnv = readRequired(root, "deploy/single-host/migrations.env.example", errors);
  if (migrationsEnv !== null) {
    const keys = envKeys(migrationsEnv);
    const ownerVal = keys.get("DATABASE_OWNER_URL") ?? "";
    if (!keys.has("DATABASE_OWNER_URL") || ownerVal.includes("connections_runtime") || ownerVal.includes("connections_worker")) {
      errors.push(
        "deploy/single-host/migrations.env.example must define `DATABASE_OWNER_URL` for the database owner role (never `connections_runtime` or `connections_worker`).",
      );
    }
  }

  const studioEnv = readRequired(root, "deploy/single-host/studio.env.example", errors);
  if (studioEnv !== null) {
    const keys = envKeys(studioEnv);
    for (const requiredKey of ["APP_ORIGIN", "CONNECTIONS_API_URL", "CONSOLE_OIDC_ISSUER", "CONSOLE_OIDC_CLIENT_ID", "STUDIO_CSRF_SECRET"]) {
      if (!keys.has(requiredKey)) {
        errors.push(`deploy/single-host/studio.env.example must define \`${requiredKey}\`.`);
      }
    }
    for (const key of keys.keys()) {
      if (key.startsWith("NEXT_PUBLIC_")) {
        errors.push(
          `deploy/single-host/studio.env.example must not define \`${key}\`; use server-runtime CONSOLE_OIDC_* / APP_ORIGIN variables so Studio standalone builds stay portable.`,
        );
      }
    }
  }

  // 7. Validate scripts/migrate-only.mjs and deploy-release.sh wiring.
  const migrateScript = readRequired(root, "scripts/migrate-only.mjs", errors);
  if (migrateScript !== null) {
    try {
      execFileSync(process.execPath, ["--check", path.join(root, "scripts", "migrate-only.mjs")], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      errors.push(`scripts/migrate-only.mjs failed node --check: ${err?.stderr?.trim() || err?.message}`);
    }
    if (!migrateScript.includes("DATABASE_OWNER_URL") || !migrateScript.includes("connections_runtime") || !migrateScript.includes("connections_worker")) {
      errors.push(
        "scripts/migrate-only.mjs must require `DATABASE_OWNER_URL` and reject `connections_runtime`/`connections_worker`.",
      );
    }
  }

  const deployRelease = readRequired(root, "deploy/single-host/deploy-release.sh", errors);
  if (deployRelease !== null) {
    for (const token of [
      "scripts/migrate-only.mjs",
      "deploy/single-host/setup-app-role.sql",
      "DATABASE_OWNER_URL",
      ".next/static",
      "apps/studio/server.js",
      "NEXT_PUBLIC_",
    ]) {
      if (!deployRelease.includes(token)) {
        errors.push(`deploy/single-host/deploy-release.sh is missing required contract reference: ${token}`);
      }
    }
  }

  // 8. Validate Studio standalone & dynamic runtime OIDC config invariants.
  const nextConfig = readRequired(root, "apps/studio/next.config.ts", errors);
  if (nextConfig !== null && !/output\s*:\s*["']standalone["']/.test(nextConfig)) {
    errors.push('apps/studio/next.config.ts must keep `output: "standalone"` for single-host and container packaging.');
  }

  const studioLayout = readRequired(root, "apps/studio/src/app/layout.tsx", errors);
  if (studioLayout !== null) {
    if (!/export\s+const\s+dynamic\s*=\s*["']force-dynamic["']/.test(studioLayout)) {
      errors.push(
        'apps/studio/src/app/layout.tsx must export `dynamic = "force-dynamic"` so server-runtime CONSOLE_OIDC_* config is never frozen at build time.',
      );
    }
    if (!studioLayout.includes("resolveServerOidcConfig")) {
      errors.push("apps/studio/src/app/layout.tsx must inject runtime OIDC config via `resolveServerOidcConfig()`.");
    }
  }

  const studioDockerfile = readRequired(root, "apps/studio/Dockerfile", errors);
  if (studioDockerfile !== null) {
    if (!studioDockerfile.includes("apps/studio/.next/standalone") || !studioDockerfile.includes("apps/studio/.next/static")) {
      errors.push("apps/studio/Dockerfile must copy both `apps/studio/.next/standalone` and `apps/studio/.next/static`.");
    }
  }

  // 9. Optional live standalone build staging verification (runs in CI studio job after `next build`).
  if (options.verifyStudioStage && errors.length === 0) {
    try {
      execFileSync(
        "/bin/sh",
        [
          path.join(root, "deploy", "single-host", "deploy-release.sh"),
          "--repo-root",
          root,
          "--stage-studio",
          "--skip-build",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      errors.push(
        `deploy/single-host/deploy-release.sh --stage-studio --skip-build failed: ${err?.stderr?.trim() || err?.message}`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { root, verifyStudioStage } = parseCliArgs(process.argv.slice(2));
  const result = checkSingleHostDeploy(root, { verifyStudioStage });
  if (!result.ok) {
    console.error("Single-host deploy contract check FAILED:");
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `Single-host deploy contract OK${verifyStudioStage ? " (including Studio standalone staging verification)" : ""}.`,
  );
}
