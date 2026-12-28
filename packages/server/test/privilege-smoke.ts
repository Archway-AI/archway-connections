import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { sql } from "drizzle-orm";
import { cleanup } from "../../../scripts/privilege-fixture.mjs";
import { createDb, rlsScopeSql, withSystemScope, withWorkspaceScope } from "../src/db/client.ts";

const logins = ["connections_runtime", "connections_worker"] as const;

type Service = {
  environment: Record<string, string>;
  depends_on: Record<string, { condition: string }>;
  command?: string[] | null;
  entrypoint?: string[] | null;
};

export function composeServices(env = process.env) {
  const options = { env, timeout: 10_000, encoding: "utf8" } as const;
  const args = ["compose", "-f", "compose.quickstart.yml", "config", "--format", "json"];
  const result = spawnSync("docker", args, options);
  // The local PG-only workbench has Python + PyYAML but no Docker CLI.
  if (result.error && "code" in result.error && result.error.code === "ENOENT" && !env.CI) {
    const fallback = spawnSync("python3", ["-c", `
import json, os, re, yaml
def resolve(match):
    key, default = match.groups()
    return os.environ.get(key) or (default or "")
with open("compose.quickstart.yml") as stream:
    source = re.sub(r'[$]{([A-Z_]+)(?::[-?]([^}]*))?}', resolve, stream.read())
    print(json.dumps(yaml.safe_load(source)))
`], options);
    assert.equal(fallback.status, 0, "Install Docker Compose or PyYAML to check quickstart settings");
    return JSON.parse(fallback.stdout).services as Record<string, Service>;
  }
  assert.equal(result.status, 0, "docker compose config failed");
  return JSON.parse(result.stdout).services as Record<string, Service>;
}

export function checkServices(services: Record<string, Service>) {
  const init = services["db-init"]!;
  const api = services.connections!;
  const worker = services.worker!;
  assert.deepEqual(init.command, ["node", "scripts/quickstart-db-init.mjs"]);
  assert.equal(init.depends_on.postgres?.condition, "service_healthy");
  assert.equal(api.environment.RUN_WORKER, "0");
  assert.equal(api.command ?? undefined, undefined);
  assert.deepEqual(worker.command, ["node", "packages/server/src/worker-main.ts"]);
  for (const service of [api, worker]) {
    assert.equal(service.entrypoint ?? undefined, undefined);
    assert.equal(service.depends_on["db-init"]?.condition, "service_completed_successfully");
    assert.equal(service.environment.CONNECTIONS_MIGRATE, "0");
  }
  const urls = [init, api, worker].map(service => new URL(service.environment.DATABASE_URL!));
  for (const [index, name] of ["connections", ...logins].entries()) {
    const url = urls[index]!;
    assert.equal(url.username, name);
    assert.equal(url.host, "postgres:5432");
    assert.equal(url.pathname, "/connections");
  }
  assert.ok(urls[1]!.password === init.environment.CONNECTIONS_RUNTIME_PASSWORD);
  assert.ok(urls[2]!.password === init.environment.CONNECTIONS_WORKER_PASSWORD);
  return urls;
}

export function composeLogins(target: string | URL, runtime: string, worker: string) {
  const services = composeServices({
    PATH: process.env.PATH, CI: process.env.CI, HOME: process.env.HOME,
    CONNECTIONS_RUNTIME_PASSWORD: runtime, CONNECTIONS_WORKER_PASSWORD: worker,
    CONNECTIONS_SECRET_KEY: "fixture", CONNECTIONS_ADMIN_KEY: "fixture",
  });
  return checkServices(services).slice(1).map(login => {
    const url = new URL(target);
    url.username = login.username;
    url.password = login.password;
    return url.href;
  });
}

export async function preflight(pool: pg.Pool, role: string) {
  pool.options.statement_timeout = 10_000;
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ pid: number }>(`
      SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS timeout,
        session_user, current_user, rolcanlogin, rolinherit, rolsuper, rolbypassrls,
        rolcreatedb, rolcreaterole, rolreplication,
        datdba = r.oid AS owns_db, relowner = r.oid AS owns_table,
        row_security_active(c.oid) AS active
      FROM pg_roles r CROSS JOIN pg_database d CROSS JOIN pg_class c
      WHERE r.rolname = current_user AND d.datname = current_database()
        AND c.oid = 'public.sources'::regclass`);
    const { pid, ...identity } = rows[0]!;
    assert.deepEqual(identity, {
      timeout: "10s",
      session_user: role, current_user: role, rolcanlogin: true, rolinherit: false, rolsuper: false,
      rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false,
      owns_db: false, owns_table: false, active: true,
    });
    await assert.rejects(client.query("CREATE TEMP TABLE gate_temp (id int)"), { code: "42501" });
    return pid;
  } finally {
    client.release();
  }
}

async function deniedInsert(pool: pg.Pool, workspace: string, scope?: string) {
  const id = randomUUID();
  const client = await pool.connect();
  let original;
  try {
    await client.query("BEGIN");
    if (scope) await client.query(`SELECT ${rlsScopeSql({ kind: "workspace", workspaceId: scope })}`);
    await assert.rejects(client.query(
      "INSERT INTO public.sources (id, workspace_id, kind, name) VALUES ($1, $2, 'http', 'denied')",
      [id, workspace],
    ), { code: "42501" });
    return id;
  } catch (error) {
    original = error;
    throw error;
  } finally {
    try {
      await cleanup([() => client.query("ROLLBACK")], original);
    } finally {
      client.release();
    }
  }
}

export async function smoke(admin: pg.Pool, runtimeUrl: string, workerUrl: string, expected: readonly string[] = logins) {
  const api = createDb(runtimeUrl, { max: 1 });
  const worker = createDb(workerUrl, { max: 1 });
  const deadline = AbortSignal.timeout(60_000);
  api.pool.options.connectionTimeoutMillis = 5_000;
  worker.pool.options.connectionTimeoutMillis = 5_000;
  let original;
  try {
    await Promise.race([
      probe(admin, api, worker, expected),
      new Promise<never>((_, reject) => {
        deadline.addEventListener("abort", () => reject(new Error("Role smoke exceeded 60 seconds")), { once: true });
      }),
    ]);
  } catch (error) {
    original = error;
    throw error;
  } finally {
    await cleanup([() => api.pool.end(), () => worker.pool.end()], original);
  }
}

async function probe(
  admin: pg.Pool,
  api: ReturnType<typeof createDb>,
  worker: ReturnType<typeof createDb>,
  expected: readonly string[],
) {
  const apiPid = await preflight(api.pool, expected[0]!);
  const workerPid = await preflight(worker.pool, expected[1]!);
  const session = sql`SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS timeout`;
  const a = randomUUID(), b = randomUUID(), sourceA = randomUUID(), sourceB = randomUUID();
  const parents = {
    text: "INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, 'A'), ($3, $4, 'B')",
    values: [a, a, b, b],
    query_timeout: 10_000,
  };
  await admin.query(parents);
  await withWorkspaceScope(api.db, a, async tx => {
    assert.deepEqual((await tx.execute(session)).rows, [{ pid: apiPid, timeout: "10s" }]);
    await tx.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${sourceA}, ${a}, 'http', 'smoke-a')`);
  });
  await withWorkspaceScope(api.db, b, async tx => {
    await tx.execute(sql`INSERT INTO sources (id, workspace_id, kind, name) VALUES (${sourceB}, ${b}, 'http', 'smoke-b')`);
    const rows = await tx.execute(sql`SELECT id FROM sources WHERE id IN (${sourceA}, ${sourceB})`);
    assert.deepEqual(rows.rows, [{ id: sourceB }]);
    const changed = await tx.execute(sql`UPDATE sources SET name = 'wrong' WHERE id = ${sourceA} RETURNING id`);
    assert.equal(changed.rows.length, 0);
  });
  const wrong = await deniedInsert(api.pool, a, b);
  const unscoped = await deniedInsert(api.pool, a);
  await withWorkspaceScope(api.db, a, async tx => {
    const rows = await tx.execute(sql`SELECT id, name FROM sources WHERE id IN (${sourceA}, ${wrong}, ${unscoped})`);
    assert.deepEqual(rows.rows, [{ id: sourceA, name: "smoke-a" }]);
  });

  const visibility = sql`SELECT public.archway_is_system_scope() AS system,
    EXISTS(SELECT 1 FROM public.sources WHERE id = ${sourceA} AND workspace_id = ${a}) AS a,
    EXISTS(SELECT 1 FROM public.sources WHERE id = ${sourceB} AND workspace_id = ${b}) AS b`;
  for (const connection of [api, worker]) {
    const hidden = [{ system: false, a: false, b: false }];
    assert.deepEqual((await connection.db.execute(visibility)).rows, hidden);
    const scoped = await withSystemScope(connection.db, async tx => {
      const pid = connection === worker ? workerPid : apiPid;
      assert.deepEqual((await tx.execute(session)).rows, [{ pid, timeout: "10s" }]);
      return tx.execute(visibility);
    });
    assert.deepEqual(scoped.rows, connection === worker ? [{ system: true, a: true, b: true }] : hidden);
  }
}
