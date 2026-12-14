import { CDP_OPTIONAL_SQL } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { errorFacts } from "../safe-error.ts";
import * as schema from "./schema.ts";

export type Db = ReturnType<typeof createDb>["db"];

export function createDb(connectionString: string, options: { max?: number } = {}) {
  const pool = new pg.Pool({ connectionString, max: options.max ?? 10 });
  // An idle connection the server drops must not crash the process: the pool opens a new one on the next query.
  pool.on("error", (error) => process.stderr.write(JSON.stringify({ level: "warn", msg: "idle database client error", ...errorFacts(error) }) + "\n"));
  // A client checked out for a transaction has no pool listener. When the server restarts under it (failover, restart, kill), its 'error' event would crash the process,
  // so every client gets a permanent listener. The query or transaction that was using it fails with the same error and is retried by its caller.
  pool.on("connect", (client) => client.on("error", (error) => process.stderr.write(JSON.stringify({ level: "warn", msg: "database client error", ...errorFacts(error) }) + "\n")));
  const db = drizzle(pool, { schema });
  return { db, pool };
}

export const MIGRATIONS_DIR = new URL("../../migrations", import.meta.url).pathname;

/** Applies core Connections migrations (routing, rETL, order trace, and always-on privacy tombstones — zero CDP tables). */
export async function runMigrations(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
}

/** Applies optional CDP, Unified JourneyEngine, and Bell Inbox DDL idempotently on top of an existing Connections DB. */
export async function runCdpMigrations(db: Db): Promise<void> {
  const statements = CDP_OPTIONAL_SQL.split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await db.execute(sql.raw(stmt));
  }
}
