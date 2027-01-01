import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHECK_SCRIPT = path.join(REPO_ROOT, "scripts", "check-db-contracts.mjs");

let scratchRoot;
before(() => {
  scratchRoot = mkdtempSync(path.join(tmpdir(), "connections-db-contracts-test-"));
});
after(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
});

function writeSyntheticRepo(name, overrides = {}) {
  const dir = path.join(scratchRoot, name);
  mkdirSync(path.join(dir, "packages", "server", "migrations", "meta"), { recursive: true });
  mkdirSync(path.join(dir, "packages", "server", "migrations", "cdp"), { recursive: true });
  mkdirSync(path.join(dir, "packages", "server", "db"), { recursive: true });
  mkdirSync(path.join(dir, "packages", "server", "src", "db"), { recursive: true });
  mkdirSync(path.join(dir, "deploy", "single-host"), { recursive: true });
  mkdirSync(path.join(dir, "scripts"), { recursive: true });

  const files = {
    "packages/server/migrations/0000_init.sql": [
      "CREATE TABLE public.workspaces (id uuid PRIMARY KEY);",
    ].join("\n"),
    "packages/server/migrations/0047_rls.sql": [
      "CREATE OR REPLACE FUNCTION public.archway_lookup_workspace(p_ref text)",
      "RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ BEGIN RETURN p_ref; END; $$;",
      "REVOKE ALL ON FUNCTION public.archway_lookup_workspace(text) FROM PUBLIC;",
    ].join("\n"),
    "packages/server/migrations/meta/_journal.json": JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: [
        { idx: 0, version: "7", when: 1000, tag: "0000_init", breakpoints: true },
        { idx: 1, version: "7", when: 2000, tag: "0047_rls", breakpoints: true },
      ],
    }),
    "packages/server/migrations/cdp/0011_cdp.sql": "CREATE TABLE IF NOT EXISTS public.cdp_profiles (id uuid PRIMARY KEY);\n",
    "packages/server/src/db/client.ts": 'const migrations = [{ file: "cdp/0011_cdp.sql" }];\n',
    "packages/server/db/schema.sql": [
      "CREATE FUNCTION public.archway_lookup_workspace(p_ref text) RETURNS text",
      "    LANGUAGE plpgsql SECURITY DEFINER",
      "    SET search_path TO 'pg_catalog', 'pg_temp'",
      "    AS $$ BEGIN RETURN p_ref; END; $$;",
      "CREATE TABLE public.workspaces (",
      "    id uuid NOT NULL",
      ");",
      "COMMENT ON TABLE public.workspaces IS 'Root multi-tenant workspace boundary table.';",
      "ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;",
      "ALTER TABLE public.workspaces FORCE ROW LEVEL SECURITY;",
      "CREATE POLICY archway_workspace_isolation ON public.workspaces USING ((( SELECT public.archway_is_system_scope() AS archway_is_system_scope) OR (id = ( SELECT public.archway_workspace_id() AS archway_workspace_id)))) WITH CHECK ((( SELECT public.archway_is_system_scope() AS archway_is_system_scope) OR (id = ( SELECT public.archway_workspace_id() AS archway_workspace_id))));",
      "CREATE TABLE public.cdp_profiles (",
      "    id uuid NOT NULL",
      ");",
      "COMMENT ON TABLE public.cdp_profiles IS 'Composable CDP resolved customer profiles.';",
      "ALTER TABLE public.cdp_profiles ENABLE ROW LEVEL SECURITY;",
      "ALTER TABLE public.cdp_profiles FORCE ROW LEVEL SECURITY;",
      "CREATE POLICY archway_workspace_isolation ON public.cdp_profiles USING ((( SELECT public.archway_is_system_scope() AS archway_is_system_scope) OR (id = ( SELECT public.archway_workspace_id() AS archway_workspace_id)))) WITH CHECK ((( SELECT public.archway_is_system_scope() AS archway_is_system_scope) OR (id = ( SELECT public.archway_workspace_id() AS archway_workspace_id))));",
      "CREATE VIEW public.consent_withdrawal_times WITH (security_invoker='true') AS SELECT 1;",
    ].join("\n"),
    "deploy/single-host/setup-app-role.sql": [
      "preauth_functions text[] := ARRAY[",
      "  'public.archway_lookup_workspace(text)'",
      "];",
      "admin_functions text[] := ARRAY[",
      "  'public.archway_apply_workspace_rls()'",
      "];",
      "REVOKE TEMP ON DATABASE connections FROM PUBLIC, connections_runtime, connections_worker;",
    ].join("\n"),
    "scripts/privilege-contract.mjs": [
      "export const PRIVILEGE_DEFINERS = ['archway_lookup_workspace'];",
      "export const PRIVILEGE_ADMINISTRATORS = ['archway_apply_workspace_rls'];",
      "export const PRIVILEGE_VIEWS = { 'public.consent_withdrawal_times': 'workspace_id' };",
    ].join("\n"),
    "packages/server/db/privileges-core.json": "{}",
    "packages/server/db/privileges-cdp.json": "{}",
    ...overrides,
  };

  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

describe("zero-Postgres static DB contract checker", () => {
  it("passes on the current repository with zero drift", () => {
    const res = spawnSync(process.execPath, [CHECK_SCRIPT], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Static DB contract OK/);
  });

  it("rejects duplicate core migration prefixes and unregistered SQL files", () => {
    const dir = writeSyntheticRepo("dup-prefix", {
      "packages/server/migrations/0047_extra_collision.sql": "SELECT 1;\n",
    });
    const res = spawnSync(process.execPath, [CHECK_SCRIPT, "--root", dir], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Unregistered core migration SQL file.*0047_extra_collision\.sql/);
    assert.match(res.stderr, /Duplicate 4-digit core migration prefix 0047/);
  });

  it("rejects SECURITY DEFINER functions missing search_path, PUBLIC revoke, or setup-app-role.sql entry", () => {
    const dir = writeSyntheticRepo("bad-definer", {
      "packages/server/migrations/0047_rls.sql": [
        "CREATE OR REPLACE FUNCTION public.archway_lookup_secret(p_ref text)",
        "RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN p_ref; END; $$;",
      ].join("\n"),
    });
    const res = spawnSync(process.execPath, [CHECK_SCRIPT, "--root", dir], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /archway_lookup_secret.*SET search_path = pg_catalog, pg_temp/);
    assert.match(res.stderr, /archway_lookup_secret.*REVOKE ALL ON FUNCTION/);
    assert.match(res.stderr, /drifted from migrations/);
  });

  it("rejects SECURITY DEFINER functions that omit pg_temp or do not place pg_temp last", () => {
    const cases = [
      {
        name: "schema-missing-pg-temp",
        migrationSearchPath: "pg_catalog, pg_temp",
        schemaSearchPath: "'pg_catalog'",
      },
      {
        name: "schema-pg-temp-first",
        migrationSearchPath: "pg_catalog, pg_temp",
        schemaSearchPath: "'pg_temp', 'pg_catalog'",
      },
      {
        name: "schema-single-quoted-list",
        migrationSearchPath: "pg_catalog, pg_temp",
        schemaSearchPath: "'pg_catalog, pg_temp'",
      },
      {
        name: "migration-0050-missing-pg-temp",
        migration0050: [
          "CREATE OR REPLACE FUNCTION public.archway_lookup_workspace(p_ref text)",
          "RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$ BEGIN RETURN p_ref; END; $$;",
          "REVOKE ALL ON FUNCTION public.archway_lookup_workspace(text) FROM PUBLIC;",
        ].join("\n"),
        schemaSearchPath: "'pg_catalog', 'pg_temp'",
      },
      {
        name: "migration-0050-alter-drops-pg-temp",
        migration0050: "ALTER FUNCTION public.archway_lookup_workspace(text) SET search_path = pg_catalog;\n",
        schemaSearchPath: "'pg_catalog', 'pg_temp'",
      },
      {
        name: "migration-0050-reset-search-path",
        migration0050: "ALTER FUNCTION public.archway_lookup_workspace(text) RESET search_path;\n",
        schemaSearchPath: "'pg_catalog', 'pg_temp'",
      },
      {
        name: "legacy-migration-unhardened",
        migrationSearchPath: "pg_catalog",
        schemaSearchPath: "'pg_catalog', 'pg_temp'",
      },
    ];

    for (const tc of cases) {
      const overrides = {
        "packages/server/migrations/0047_rls.sql": [
          "CREATE OR REPLACE FUNCTION public.archway_lookup_workspace(p_ref text)",
          `RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = ${tc.migrationSearchPath ?? "pg_catalog, pg_temp"} AS $$ BEGIN RETURN p_ref; END; $$;`,
          "REVOKE ALL ON FUNCTION public.archway_lookup_workspace(text) FROM PUBLIC;",
        ].join("\n"),
        "packages/server/db/schema.sql": [
          "CREATE FUNCTION public.archway_lookup_workspace(p_ref text) RETURNS text",
          "    LANGUAGE plpgsql SECURITY DEFINER",
          `    SET search_path TO ${tc.schemaSearchPath}`,
          "    AS $$ BEGIN RETURN p_ref; END; $$;",
          "CREATE TABLE public.workspaces (id uuid NOT NULL);",
          "COMMENT ON TABLE public.workspaces IS 'Root multi-tenant workspace boundary table.';",
          "ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;",
          "ALTER TABLE public.workspaces FORCE ROW LEVEL SECURITY;",
          "CREATE POLICY archway_workspace_isolation ON public.workspaces USING ((( SELECT public.archway_is_system_scope() AS archway_is_system_scope) OR (id = ( SELECT public.archway_workspace_id() AS archway_workspace_id)))) WITH CHECK ((( SELECT public.archway_is_system_scope() AS archway_is_system_scope) OR (id = ( SELECT public.archway_workspace_id() AS archway_workspace_id))));",
          "CREATE TABLE public.cdp_profiles (id uuid NOT NULL);",
          "COMMENT ON TABLE public.cdp_profiles IS 'Composable CDP resolved customer profiles.';",
          "ALTER TABLE public.cdp_profiles ENABLE ROW LEVEL SECURITY;",
          "ALTER TABLE public.cdp_profiles FORCE ROW LEVEL SECURITY;",
          "CREATE POLICY archway_workspace_isolation ON public.cdp_profiles USING ((( SELECT public.archway_is_system_scope() AS archway_is_system_scope) OR (id = ( SELECT public.archway_workspace_id() AS archway_workspace_id)))) WITH CHECK ((( SELECT public.archway_is_system_scope() AS archway_is_system_scope) OR (id = ( SELECT public.archway_workspace_id() AS archway_workspace_id))));",
          "CREATE VIEW public.consent_withdrawal_times WITH (security_invoker='true') AS SELECT 1;",
        ].join("\n"),
      };
      if (tc.migration0050) {
        overrides["packages/server/migrations/0050_change.sql"] = tc.migration0050;
        overrides["packages/server/migrations/meta/_journal.json"] = JSON.stringify({
          version: "7",
          dialect: "postgresql",
          entries: [
            { idx: 0, version: "7", when: 1000, tag: "0000_init", breakpoints: true },
            { idx: 1, version: "7", when: 2000, tag: "0047_rls", breakpoints: true },
            { idx: 2, version: "7", when: 3000, tag: "0050_change", breakpoints: true },
          ],
        });
      }
      const dir = writeSyntheticRepo(tc.name, overrides);
      const res = spawnSync(process.execPath, [CHECK_SCRIPT, "--root", dir], { encoding: "utf8" });
      assert.equal(res.status, 1, `${tc.name} must fail closed`);
      assert.match(res.stderr, /pg_temp/, `${tc.name} stderr must name pg_temp requirement: ${res.stderr}`);
    }
  });

  it("accepts a historical pre-0050 definer hardened by a forward 0050 ALTER FUNCTION migration", () => {
    const dir = writeSyntheticRepo("forward-hardened", {
      "packages/server/migrations/0047_rls.sql": [
        "CREATE OR REPLACE FUNCTION public.archway_lookup_workspace(p_ref text)",
        "RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$ BEGIN RETURN p_ref; END; $$;",
        "REVOKE ALL ON FUNCTION public.archway_lookup_workspace(text) FROM PUBLIC;",
      ].join("\n"),
      "packages/server/migrations/0050_harden.sql":
        "ALTER FUNCTION public.archway_lookup_workspace(text) SET search_path = pg_catalog, pg_temp;\n",
      "packages/server/migrations/meta/_journal.json": JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: [
          { idx: 0, version: "7", when: 1000, tag: "0000_init", breakpoints: true },
          { idx: 1, version: "7", when: 2000, tag: "0047_rls", breakpoints: true },
          { idx: 2, version: "7", when: 3000, tag: "0050_harden", breakpoints: true },
        ],
      }),
    });
    const res = spawnSync(process.execPath, [CHECK_SCRIPT, "--root", dir], { encoding: "utf8" });
    const errors = res.stderr
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("- "));
    const nonManifestErrors = errors.filter((line) => !line.includes("privileges-"));
    assert.deepEqual(nonManifestErrors, []);
    assert.ok(errors.length > 0, "expected synthetic empty privilege manifests to be reached without earlier DB errors");
  });

  it("rejects missing table comments, missing FORCE RLS, raw current_setting policy, and non-invoker views in schema.sql", () => {
    const dir = writeSyntheticRepo("bad-schema", {
      "packages/server/db/schema.sql": [
        "CREATE FUNCTION public.archway_lookup_workspace(p_ref text) RETURNS text",
        "    LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'pg_temp' AS $$ BEGIN RETURN p_ref; END; $$;",
        "CREATE TABLE public.workspaces (",
        "    id uuid NOT NULL",
        ");",
        "ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;",
        "CREATE POLICY archway_workspace_isolation ON public.workspaces USING (current_setting('app.workspace_id', true)::uuid = id);",
        "CREATE VIEW public.consent_withdrawal_times AS SELECT 1;",
      ].join("\n"),
    });
    const res = spawnSync(process.execPath, [CHECK_SCRIPT, "--root", dir], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Tables created in migrations are missing from packages\/server\/db\/schema\.sql \(cdp_profiles\)/);
    assert.match(res.stderr, /public\.workspaces.*missing a COMMENT ON TABLE/);
    assert.match(res.stderr, /public\.workspaces.*FORCE ROW LEVEL SECURITY/);
    assert.match(res.stderr, /not raw current_setting\(\)/);
    assert.match(res.stderr, /consent_withdrawal_times.*security_invoker = true/);
  });

  it("rejects setup-app-role.sql drift from schema.sql SECURITY DEFINER list", () => {
    const dir = writeSyntheticRepo("setup-drift", {
      "deploy/single-host/setup-app-role.sql": [
        "preauth_functions text[] := ARRAY[];",
        "admin_functions text[] := ARRAY[];",
      ].join("\n"),
    });
    const res = spawnSync(process.execPath, [CHECK_SCRIPT, "--root", dir], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /preauth_functions drifted.*archway_lookup_workspace/);
    assert.match(res.stderr, /admin_functions drifted.*archway_apply_workspace_rls/);
    assert.match(res.stderr, /revoke TEMP on the database from PUBLIC/);
  });
});
