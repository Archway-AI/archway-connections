import { readFileSync } from "node:fs";
import { CDP_BASE_SQL, CDP_LISTS_SQL } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { errorFacts } from "../safe-error.ts";
import * as schema from "./schema.ts";

export type Db = ReturnType<typeof createDb>["db"];
export type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbTransactionConfig = Parameters<Db["transaction"]>[1];

export const WORKSPACE_ID_GUC = "archway.workspace_id" as const;
export const SYSTEM_SCOPE_GUC = "archway.system_scope" as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function normalizeWorkspaceId(workspaceId: string): string {
  const normalized = workspaceId.trim().toLowerCase();
  if (!UUID_RE.test(normalized)) {
    throw new Error("withWorkspaceScope: workspaceId must be a valid UUID");
  }
  return normalized;
}

/**
 * Runs `fn` inside a transaction with strictly transaction-local RLS scope for `workspaceId`
 * (`archway.workspace_id = <uuid>`, `archway.system_scope = '0'`).
 * Settings revert automatically on commit or rollback, and restore any outer scope when nested.
 */
export async function withWorkspaceScope<T>(
  db: Pick<Db, "transaction">,
  workspaceId: string,
  fn: (tx: DbTx) => Promise<T>,
  config?: DbTransactionConfig,
): Promise<T> {
  const normalized = normalizeWorkspaceId(workspaceId);
  return db.transaction(async (tx) => {
    const prev = await tx.execute<{ prev_ws: string | null; prev_sys: string | null }>(sql`
      SELECT
        current_setting('archway.workspace_id', true) AS prev_ws,
        current_setting('archway.system_scope', true) AS prev_sys,
        set_config('archway.system_scope', '0', true),
        set_config('archway.workspace_id', ${normalized}, true)
    `);
    const prior = prev.rows[0];
    const result = await fn(tx);
    if (prior && (prior.prev_ws || prior.prev_sys)) {
      await tx.execute(sql`
        SELECT
          set_config('archway.workspace_id', ${prior.prev_ws ?? ""}, true),
          set_config('archway.system_scope', ${prior.prev_sys ?? ""}, true)
      `);
    }
    return result;
  }, config);
}

/**
 * Runs `fn` inside a transaction with strictly transaction-local system scope
 * (`archway.system_scope = '1'`, `archway.workspace_id = ''`) for cross-workspace
 * background workers, maintenance jobs, or migrations.
 * Settings revert automatically on commit or rollback, and restore any outer scope when nested.
 */
export async function withSystemScope<T>(
  db: Pick<Db, "transaction">,
  fn: (tx: DbTx) => Promise<T>,
  config?: DbTransactionConfig,
): Promise<T> {
  return db.transaction(async (tx) => {
    const prev = await tx.execute<{ prev_ws: string | null; prev_sys: string | null }>(sql`
      SELECT
        current_setting('archway.workspace_id', true) AS prev_ws,
        current_setting('archway.system_scope', true) AS prev_sys,
        set_config('archway.workspace_id', '', true),
        set_config('archway.system_scope', '1', true)
    `);
    const prior = prev.rows[0];
    const result = await fn(tx);
    if (prior && (prior.prev_ws || prior.prev_sys)) {
      await tx.execute(sql`
        SELECT
          set_config('archway.workspace_id', ${prior.prev_ws ?? ""}, true),
          set_config('archway.system_scope', ${prior.prev_sys ?? ""}, true)
      `);
    }
    return result;
  }, config);
}

const nothingThrown = Symbol("nothing thrown");

export function createDb(connectionString: string, options: { max?: number } = {}) {
  const pool = new pg.Pool({ connectionString, max: options.max ?? 10 });
  // An idle connection the server drops must not crash the process: the pool opens a new one on the next query.
  pool.on("error", (error) => process.stderr.write(JSON.stringify({ level: "warn", msg: "idle database client error", ...errorFacts(error) }) + "\n"));
  // A client checked out for a transaction has no pool listener. When the server restarts under it (failover, restart, kill), its 'error' event would crash the process,
  // so every client gets a permanent listener. The query or transaction that was using it fails with the same error and is retried by its caller.
  pool.on("connect", (client) => client.on("error", (error) => process.stderr.write(JSON.stringify({ level: "warn", msg: "database client error", ...errorFacts(error) }) + "\n")));
  const db = drizzle(pool, { schema });
  // Drizzle 0.45 takes a pool connection and sends BEGIN before its `try`. A BEGIN that fails (the server restarted, dropped the connection or cancelled the statement) then never gives the
  // connection back, and a pool that lost all its connections this way answers nothing more. Every transaction of this database starts in its session: `db.transaction` and Drizzle's
  // `migrate` both call it. So the session takes and gives back the connection here, and Drizzle runs the transaction on that connection as before: BEGIN, the function, COMMIT or ROLLBACK,
  // and a savepoint for a transaction inside.
  // The connection is used again when the transaction committed, or when the function threw and ROLLBACK succeeded: Drizzle then gives back the error of the function itself. In every other
  // case BEGIN, COMMIT or ROLLBACK failed and the state of the connection is not known, so it is closed, which ends any transaction still open on it.
  const onConnection = new WeakMap<pg.PoolClient, NodePgDatabase<typeof schema>>();
  db._.session.transaction = async (run, config) => {
    const client = await pool.connect();
    let thrown: unknown = nothingThrown;
    let clean = false;
    try {
      let bound = onConnection.get(client);
      if (!bound) onConnection.set(client, (bound = drizzle(client, { schema })));
      const result = await bound.transaction(async (tx) => {
        try {
          return await run(tx);
        } catch (error) {
          thrown = error;
          throw error;
        }
      }, config);
      clean = true;
      return result;
    } catch (error) {
      clean = Object.is(error, thrown);
      throw error;
    } finally {
      client.release(!clean);
    }
  };
  return { db, pool };
}

export const MIGRATIONS_DIR = new URL("../../migrations", import.meta.url).pathname;

/** Applies core Connections migrations (routing, rETL, order trace, and always-on privacy tombstones — zero CDP tables). */
export async function runMigrations(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
}

/** Applies optional CDP, Unified JourneyEngine, and Bell Inbox DDL idempotently on top of an existing Connections DB. */
export async function runCdpMigrations(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('connections:cdp:migrate', 0))`);
    await tx.execute(sql`SELECT set_config('archway.system_scope', '1', true)`);
    await tx.execute(sql`CREATE TABLE IF NOT EXISTS cdp_schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const migrations = [
      { migration: "0011_cdp_v1_1a_composable_core.sql", ddl: CDP_BASE_SQL },
      { migration: "0012_cdp_v1_1b_traits_and_cohort_outbox.sql" },
      { migration: "0013_cdp_cohort_consent.sql" },
      { migration: "0014_cdp_lists.sql", ddl: CDP_LISTS_SQL },
    ];
    let applied = 0;
    for (const { migration, ddl } of migrations) {
      const claimed = await tx.execute(sql`INSERT INTO cdp_schema_migrations(name) VALUES (${migration})
        ON CONFLICT DO NOTHING RETURNING name`);
      if (!claimed.rowCount) continue;
      applied += 1;
      if (ddl) {
        const statements = ddl.split(/;\s*(?:\n|$)/).map(s => s.trim()).filter(Boolean);
        for (const stmt of statements) await tx.execute(sql.raw(stmt));
      }
      await tx.execute(sql.raw(readFileSync(new URL(`../../migrations/${migration}`, import.meta.url), "utf8")));
    }
    if (applied > 0) {
      await tx.execute(sql`DO $$ BEGIN IF to_regprocedure('public.archway_apply_workspace_rls()') IS NOT NULL THEN PERFORM public.archway_apply_workspace_rls(); END IF; END $$`);
    }
  });
}
