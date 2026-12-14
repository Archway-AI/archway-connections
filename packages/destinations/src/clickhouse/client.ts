// A small ClickHouse HTTP client: one query per request (https://clickhouse.com/docs/interfaces/http). Used by the adapter's tests, the schema loader,
// the delivery-log export, the backfill and erasure. The adapter's own send() goes through the SDK's `request` so its HTTP record is logged like the others.
// Credentials travel in X-ClickHouse-User / X-ClickHouse-Key headers, never in the URL.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readBoundedText } from "@archwayai/connections-sdk";

export type ClickHouseTarget = { url: string; user?: string; password?: string; database?: string; fetch?: typeof fetch };

/** Database and table names are interpolated into SQL, so they are checked. */
export const CH_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const DEFAULT_DATABASE = "connections";

export class ClickHouseError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ClickHouseError";
    this.status = status;
  }
}

export const dbOf = (target: ClickHouseTarget): string => target.database ?? DEFAULT_DATABASE;

export const chAuthHeaders = (user?: string, password?: string): Record<string, string> => ({
  ...(user ? { "x-clickhouse-user": user } : {}),
  ...(password ? { "x-clickhouse-key": password } : {}),
});

/** The settings every insert carries. wait_for_async_insert makes a flush error reach the caller, so it becomes a retry. */
export const insertSettings = (token: string): Record<string, string> => ({ async_insert: "1", wait_for_async_insert: "1", async_insert_deduplicate: "1", insert_deduplication_token: token });

/** A string as a ClickHouse SQL literal. */
export const chString = (value: string): string => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/** Runs one statement. `settings` become URL parameters; `body` is the data of an INSERT whose statement is in the URL (`query`). */
export async function chQuery(
  target: ClickHouseTarget,
  sql: string,
  o: { settings?: Record<string, string | number>; data?: string; signal?: AbortSignal; database?: string; timeoutMs?: number; maxResponseBytes?: number } = {},
): Promise<string> {
  const url = new URL(target.url);
  url.search = "";
  url.hash = "";
  const database = o.database ?? target.database;
  if (database) url.searchParams.set("database", database);
  for (const [k, v] of Object.entries(o.settings ?? {})) url.searchParams.set(k, String(v));
  // A statement with data (INSERT ... FORMAT) goes in the URL; the data is the body. Any other statement is the body.
  if (o.data !== undefined) url.searchParams.set("query", sql);
  const signals = [AbortSignal.timeout(o.timeoutMs ?? 30_000), ...(o.signal ? [o.signal] : [])];
  const res = await (target.fetch ?? fetch)(url, {
    method: "POST",
    headers: chAuthHeaders(target.user, target.password),
    body: o.data ?? sql,
    redirect: "manual",
    signal: AbortSignal.any(signals),
  });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new ClickHouseError(res.status, `ClickHouse HTTP ${res.status} redirect refused`);
  }
  const { text } = await readBoundedText(res, o.maxResponseBytes ?? 32 * 1024 * 1024, { throwOnOverflow: true });
  if (!res.ok) throw new ClickHouseError(res.status, `ClickHouse HTTP ${res.status}: ${text.slice(0, 300).trim()}`);
  return text;
}

/** `SELECT ... FORMAT TabSeparated` as rows of strings. */
export async function chRows(target: ClickHouseTarget, sql: string, settings?: Record<string, string | number>): Promise<string[][]> {
  const text = await chQuery(target, `${sql} FORMAT TabSeparated`, { settings });
  return text.trim() === "" ? [] : text.trimEnd().split("\n").map((line) => line.split("\t"));
}

const BUNDLED_SCHEMA_DIR = fileURLToPath(new URL("./sql", import.meta.url));
const REPO_SCHEMA_DIR = fileURLToPath(new URL("../../../../clickhouse", import.meta.url));
export const SCHEMA_DIR = existsSync(BUNDLED_SCHEMA_DIR) ? BUNDLED_SCHEMA_DIR : REPO_SCHEMA_DIR;

/** The statements of one schema file: comment lines removed, split on a semicolon that ends a line. */
export const statementsOf = (sql: string): string[] =>
  sql.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n").split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean);

/**
 * Creates the database and every table in `clickhouse/*.sql`, in file name order. Idempotent: each statement is IF NOT EXISTS.
 * Plain files, applied over HTTP, so the same step works against the compose container and the native server.
 */
export async function applySchema(target: ClickHouseTarget, o: { dir?: string } = {}): Promise<{ database: string; files: string[] }> {
  const database = target.database ?? DEFAULT_DATABASE;
  if (!CH_IDENTIFIER.test(database)) throw new Error(`invalid ClickHouse database name: ${database}`);
  const dir = o.dir ?? SCHEMA_DIR;
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  await chQuery(target, `CREATE DATABASE IF NOT EXISTS ${database}`, { database: "default" });
  for (const file of files) for (const statement of statementsOf(readFileSync(join(dir, file), "utf8"))) await chQuery({ ...target, database }, statement);
  return { database, files };
}
