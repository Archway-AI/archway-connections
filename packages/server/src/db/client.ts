import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { CDP_BASE_SQL, CDP_LISTS_SQL, journeyRlsScopeSql, LEGACY_SCOPE_EMPTY_SQL } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { drizzle, NodePgTransaction } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { PgDialect, type PgSession } from "drizzle-orm/pg-core";
import pg from "pg";
import { errorFacts } from "../safe-error.ts";
import * as schema from "./schema.ts";

export type Db = ReturnType<typeof createDb>["db"];
export type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbTransactionConfig = Parameters<Db["transaction"]>[1];

export const WORKSPACE_ID_GUC = "app.workspace_id" as const;
export const SYSTEM_SCOPE_GUC = "app.system_scope" as const;
/** @deprecated Historical key ignored by 0049 readers. Use the app.* setting for new scopes. */
export const LEGACY_WORKSPACE_ID_GUC = "archway.workspace_id" as const;
/** @deprecated Historical key ignored by 0049 readers. Use the app.* setting for new scopes. */
export const LEGACY_SYSTEM_SCOPE_GUC = "archway.system_scope" as const;

/**
 * Immutable PostgreSQL 18 Row Level Security scope carried across async execution via
 * AsyncLocalStorage. Never stores a checked-out pg.PoolClient across async I/O.
 */
export type RlsScope =
  | { readonly kind: "workspace"; readonly workspaceId: string }
  | { readonly kind: "system" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const rlsScopeStorage = new AsyncLocalStorage<RlsScope>();
const rootDbs = new WeakSet<object>();
const txScopes = new WeakMap<object, RlsScope>();

function sameScope(a: RlsScope | undefined, b: RlsScope): boolean {
  if (!a || a.kind !== b.kind) return false;
  return a.kind === "system" || (b.kind === "workspace" && a.workspaceId === b.workspaceId);
}

function normalizeWorkspaceId(workspaceId: string): string {
  const normalized = workspaceId.trim().toLowerCase();
  if (!UUID_RE.test(normalized)) {
    throw new Error("withWorkspaceScope: workspaceId must be a valid UUID");
  }
  return normalized;
}

/** Returns the active AsyncLocalStorage RLS scope, or undefined when unscoped (fail-closed under FORCE RLS). */
export function currentRlsScope(): RlsScope | undefined {
  return rlsScopeStorage.getStore();
}

function runInRlsScope<T>(scope: RlsScope, fn: () => T): T {
  return rlsScopeStorage.run(scope, () => {
    const result = fn();
    // Drizzle query builders (`db.select()...`, `db.insert()...`, `db.execute(...)`) are lazy
    // thenables whose `.execute()` runs only when `.then()` is invoked. Eagerly invoke `.then()`
    // synchronously inside the active AsyncLocalStorage frame so `await runWith*Scope(() => db.select()...)`
    // executes under the scope instead of losing ALS before `.then()` runs.
    if (
      result !== null &&
      typeof result === "object" &&
      !(result instanceof Promise) &&
      typeof (result as unknown as PromiseLike<unknown>).then === "function"
    ) {
      return new Promise((resolve, reject) => {
        (result as unknown as PromiseLike<unknown>).then(resolve, reject);
      }) as unknown as T;
    }
    return result;
  });
}

/** Runs `fn` with immutable workspace RLS scope metadata stored in AsyncLocalStorage. */
export function runWithWorkspaceScope<T>(workspaceId: string, fn: () => T): T {
  const normalized = normalizeWorkspaceId(workspaceId);
  return runInRlsScope({ kind: "workspace", workspaceId: normalized }, fn);
}

/** Runs `fn` with immutable system RLS scope metadata stored in AsyncLocalStorage. */
export function runWithSystemScope<T>(fn: () => T): T {
  return runInRlsScope({ kind: "system" }, fn);
}

/** Standalone transaction-local scope statement for the simple-protocol BEGIN preamble. */
export function rlsScopeSql(scope: RlsScope): string {
  return journeyRlsScopeSql(
    scope.kind === "workspace" ? { kind: "workspace", workspaceId: normalizeWorkspaceId(scope.workspaceId) } : scope,
  );
}

// The root owns the checkout and can inspect both simple-protocol results before
// handing it to a caller. Avoid compiling an anonymous block on every scoped read.
async function beginScoped(client: pg.PoolClient, scope: RlsScope, config?: DbTransactionConfig) {
  const workspace = scope.kind === "workspace" ? normalizeWorkspaceId(scope.workspaceId) : "";
  const results = await client.query(`begin${txConfigSql(config)};
    SELECT pg_catalog.set_config('app.workspace_id', '${workspace}', true),
           pg_catalog.set_config('app.system_scope', '${scope.kind === "system" ? "1" : "0"}', true)
    WHERE ${LEGACY_SCOPE_EMPTY_SQL}`);
  if (!Array.isArray(results) || results.length !== 2 || results[1]?.rowCount !== 1) {
    throw Object.assign(new Error("incompatible legacy RLS scope"), { code: "22023" });
  }
}

function txConfigSql(config?: DbTransactionConfig): string {
  if (!config) return "";
  const chunks: string[] = [];
  if (config.isolationLevel) chunks.push(`isolation level ${config.isolationLevel}`);
  if (config.accessMode) chunks.push(config.accessMode);
  if (typeof config.deferrable === "boolean") {
    chunks.push(config.deferrable ? "deferrable" : "not deferrable");
  }
  return chunks.length > 0 ? ` ${chunks.join(" ")}` : "";
}

type PriorGucs = {
  prev_app_ws: string | null;
  prev_app_sys: string | null;
};

async function readPriorGucs(tx: DbTx): Promise<PriorGucs> {
  // Read before binding because PostgreSQL may evaluate SELECT targets in any order.
  const res = await tx.execute<PriorGucs>(sql`
    SELECT
      current_setting('app.workspace_id', true) AS prev_app_ws,
      current_setting('app.system_scope', true) AS prev_app_sys
  `);
  return res.rows[0]!;
}

async function checkScopeReuse(tx: DbTx): Promise<void> {
  // Return a result instead of raising in SQL so the caller can still use its transaction.
  const clean = await tx.execute(sql`SELECT 1 WHERE ${sql.raw(LEGACY_SCOPE_EMPTY_SQL)}`);
  if (!clean.rowCount) {
    throw Object.assign(new Error("incompatible legacy RLS scope"), { code: "22023" });
  }
}

async function restorePriorGucs(tx: DbTx, prior: PriorGucs): Promise<void> {
  // A false guard skips both volatile calls. Throw inside the savepoint so
  // rollback also undoes the incompatible writer.
  const restored = await tx.execute(sql`
    SELECT
      set_config('app.workspace_id', ${prior.prev_app_ws ?? ""}, true),
      set_config('app.system_scope', ${prior.prev_app_sys ?? ""}, true)
    WHERE ${sql.raw(LEGACY_SCOPE_EMPTY_SQL)}
  `);
  if (!restored.rowCount) {
    throw Object.assign(new Error("incompatible legacy RLS scope"), { code: "22023" });
  }
}

/**
 * Runs `fn` inside a transaction with strictly transaction-local RLS scope for `workspaceId`
 * (`app.workspace_id` = `<uuid>`, `app.system_scope` = `'0'`),
 * synced with AsyncLocalStorage.
 *
 * Nesting contract:
 * - Root `db`: opens a dedicated transaction (`BEGIN; SELECT ...`), automatically reverted on commit/rollback.
 * - Same-scope active `tx` (without custom `config`): reuses the active transaction directly.
 * - Different-workspace active `tx`: rejected (open a separate transaction on root `db` instead).
 * - Unscoped or system-scoped active `tx`: opens a savepoint, reads prior GUCs in a dedicated statement BEFORE
 *   mutating, and unconditionally restores prior canonical GUCs (including `''`) before `RELEASE SAVEPOINT` (rolling back
 *   the savepoint automatically on error).
 */
export async function withWorkspaceScope<T>(
  db: Pick<Db, "transaction">,
  workspaceId: string,
  fn: (tx: DbTx) => Promise<T>,
  config?: DbTransactionConfig,
): Promise<T> {
  const normalized = normalizeWorkspaceId(workspaceId);
  const target: RlsScope = { kind: "workspace", workspaceId: normalized };
  if (rootDbs.has(db)) {
    return runWithWorkspaceScope(normalized, () => db.transaction(fn, config));
  }
  const activeTxScope = txScopes.get(db);
  if (!config && sameScope(activeTxScope, target) && sameScope(currentRlsScope(), target)) {
    const tx = db as unknown as DbTx;
    await checkScopeReuse(tx);
    return runWithWorkspaceScope(normalized, () => fn(tx));
  }
  if (activeTxScope?.kind === "workspace" && activeTxScope.workspaceId !== normalized) {
    throw new Error(
      "withWorkspaceScope: cannot switch to a different workspace inside an active workspace-scoped transaction; open a separate transaction instead",
    );
  }
  return runWithWorkspaceScope(normalized, () =>
    db.transaction(async (tx) => {
      const prior = await readPriorGucs(tx);
      await tx.execute(sql.raw(rlsScopeSql(target)));
      txScopes.set(tx, target);
      const result = await fn(tx);
      await restorePriorGucs(tx, prior);
      return result;
    }, config),
  );
}

/**
 * Runs `fn` inside a transaction with strictly transaction-local system scope
 * (`app.system_scope` = `'1'`, `app.workspace_id` = `''`) for authorized
 * cross-workspace background workers, maintenance jobs, or migrations, synced with AsyncLocalStorage.
 *
 * Nesting contract:
 * - Root `db`: opens a dedicated transaction (`BEGIN; SELECT ...`), automatically reverted on commit/rollback.
 * - Same-scope active `tx` (without custom `config`): reuses the active transaction directly.
 * - Workspace-scoped active `tx`: rejected (never escalate an active workspace transaction to system scope).
 * - Unscoped active `tx`: opens a savepoint, reads prior GUCs in a dedicated statement BEFORE mutating, and
 *   unconditionally restores prior canonical GUCs (including `''`) before `RELEASE SAVEPOINT`.
 */
export async function withSystemScope<T>(
  db: Pick<Db, "transaction">,
  fn: (tx: DbTx) => Promise<T>,
  config?: DbTransactionConfig,
): Promise<T> {
  const target: RlsScope = { kind: "system" };
  if (rootDbs.has(db)) {
    return runWithSystemScope(() => db.transaction(fn, config));
  }
  const activeTxScope = txScopes.get(db);
  if (!config && sameScope(activeTxScope, target) && sameScope(currentRlsScope(), target)) {
    const tx = db as unknown as DbTx;
    await checkScopeReuse(tx);
    return runWithSystemScope(() => fn(tx));
  }
  if (activeTxScope?.kind === "workspace") {
    throw new Error(
      "withSystemScope: cannot escalate an active workspace-scoped transaction to system scope; open a separate transaction instead",
    );
  }
  return runWithSystemScope(() =>
    db.transaction(async (tx) => {
      const prior = await readPriorGucs(tx);
      await tx.execute(sql.raw(rlsScopeSql(target)));
      txScopes.set(tx, target);
      const result = await fn(tx);
      await restorePriorGucs(tx, prior);
      return result;
    }, config),
  );
}

const nothingThrown = Symbol("nothing thrown");

export type ScopedClientOptions = {
  /** Custom BEGIN statement (e.g. `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`). */
  readonly beginSql?: string;
  /** Additional transaction-local SQL statements appended to the BEGIN preamble in the same round-trip. */
  readonly setupSql?: readonly string[];
  /** Always close and discard the underlying connection on any error (BEGIN, fn, or COMMIT) instead of issuing ROLLBACK. */
  readonly destroyOnError?: boolean;
};

/**
 * Checks out a pool client, opens a transaction with `scope` (combining BEGIN + guarded scope binding + optional
 * setupSql into a single round-trip), runs `fn(client)` inside AsyncLocalStorage scope, commits or rolls back
 * cleanly, and releases/destroys the client safely.
 */
export async function withScopedClient<T>(
  db: Pick<Db, "$client">,
  scope: RlsScope,
  fn: (client: pg.PoolClient) => Promise<T>,
  opts: ScopedClientOptions = {},
): Promise<T> {
  const normalizedScope: RlsScope =
    scope.kind === "system"
      ? { kind: "system" }
      : { kind: "workspace", workspaceId: normalizeWorkspaceId(scope.workspaceId) };
  const pool = db.$client as unknown as pg.Pool;
  const client = await pool.connect();
  let thrown: unknown = nothingThrown;
  let clean = false;
  try {
    const preamble = [
      opts.beginSql ?? "BEGIN",
      rlsScopeSql(normalizedScope),
      ...(opts.setupSql ?? []),
    ].join("; ");
    await client.query(preamble);
    let result: T;
    try {
      try {
        result = await rlsScopeStorage.run(normalizedScope, () => fn(client));
      } catch (error) {
        thrown = error;
        throw error;
      }
      await client.query("COMMIT");
    } catch (error) {
      if (!opts.destroyOnError && Object.is(error, thrown)) {
        await client.query("ROLLBACK");
      }
      throw error;
    }
    clean = true;
    return result;
  } catch (error) {
    clean = !opts.destroyOnError && Object.is(error, thrown);
    throw error;
  } finally {
    client.release(!clean);
  }
}

export function createDb(connectionString: string, options: { max?: number } = {}) {
  const pool = new pg.Pool({ connectionString, max: options.max ?? 10 });
  // An idle connection the server drops must not crash the process: the pool opens a new one on the next query.
  pool.on("error", (error) => process.stderr.write(JSON.stringify({ level: "warn", msg: "idle database client error", ...errorFacts(error) }) + "\n"));
  // A client checked out for a transaction has no pool listener. When the server restarts under it (failover, restart, kill), its 'error' event would crash the process,
  // so every client gets a permanent listener. The query or transaction that was using it fails with the same error and is retried by its caller.
  pool.on("connect", (client) => client.on("error", (error) => process.stderr.write(JSON.stringify({ level: "warn", msg: "database client error", ...errorFacts(error) }) + "\n")));
  const db = drizzle(pool, { schema });
  rootDbs.add(db);
  // Drizzle 0.45 takes a pool connection and sends BEGIN before its `try`. A BEGIN that fails (the server restarted, dropped the connection or cancelled the statement) then never gives the
  // connection back, and a pool that lost all its connections this way answers nothing more. Every transaction of this database starts in its session: `db.transaction` and Drizzle's
  // `migrate` both call it. So the session takes and gives back the connection here, and when an ALS RLS scope is active it combines BEGIN + transaction-local `set_config(...)` in one round-trip.
  // The connection is used again when the transaction committed, or when the function threw and ROLLBACK succeeded: Drizzle then gives back the error of the function itself. In every other
  // case BEGIN, COMMIT or ROLLBACK failed and the state of the connection is not known, so it is closed, which ends any transaction still open on it.
  const onConnection = new WeakMap<pg.PoolClient, NodePgDatabase<typeof schema>>();
  db._.session.transaction = async (run, config) => {
    const scope = currentRlsScope();
    const client = await pool.connect();
    let thrown: unknown = nothingThrown;
    let clean = false;
    try {
      let bound = onConnection.get(client);
      if (!bound) onConnection.set(client, (bound = drizzle(client, { schema })));
      if (!scope) {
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
      }
      const boundSession = bound._.session as unknown as {
        dialect: ConstructorParameters<typeof NodePgTransaction>[0];
        schema: ConstructorParameters<typeof NodePgTransaction>[2];
      };
      const tx = new NodePgTransaction(
        boundSession.dialect,
        bound._.session as ConstructorParameters<typeof NodePgTransaction>[1],
        boundSession.schema,
      ) as unknown as DbTx;
      txScopes.set(tx, scope);
      await beginScoped(client, scope, config);
      let result: Awaited<ReturnType<typeof run>>;
      try {
        try {
          result = await run(tx);
        } catch (error) {
          thrown = error;
          throw error;
        }
        await tx.execute(sql`commit`);
      } catch (error) {
        if (Object.is(error, thrown)) {
          await tx.execute(sql`rollback`);
        }
        throw error;
      }
      clean = true;
      return result;
    } catch (error) {
      clean = Object.is(error, thrown);
      throw error;
    } finally {
      client.release(!clean);
    }
  };

  // Standalone pool-backed Drizzle queries on root `db` (not `tx`): when an ALS RLS scope is active,
  // execute inside a short transaction-local scoped client (`BEGIN; SELECT ...`, query, `COMMIT`)
  // so no session-level GUC ever leaks across pooled connections. When no ALS scope is active, execute
  // directly on the pool so PG18 FORCE RLS fails closed (0 rows on SELECT, 42501 on INSERT).
  const origPrepareQuery = db._.session.prepareQuery.bind(db._.session);
  db._.session.prepareQuery = (
    query,
    fields,
    name,
    isResponseInArrayMode,
    customResultMapper,
    queryMetadata,
    cacheConfig,
  ) => {
    const base = origPrepareQuery(
      query,
      fields,
      name,
      isResponseInArrayMode,
      customResultMapper,
      queryMetadata,
      cacheConfig,
    );
    type PreparedQueryInternals = typeof base & {
      joinsNotNullableMap?: Record<string, boolean>;
      all?: (placeholderValues?: Record<string, unknown>) => Promise<unknown>;
    };
    const baseInternal = base as PreparedQueryInternals;
    const runScoped = async <R>(
      scope: RlsScope,
      invoke: (boundPrepared: PreparedQueryInternals) => Promise<R>,
    ): Promise<R> => {
      const client = await pool.connect();
      let thrown: unknown = nothingThrown;
      let clean = false;
      try {
        let bound = onConnection.get(client);
        if (!bound) onConnection.set(client, (bound = drizzle(client, { schema })));
        const boundPrepared = bound._.session.prepareQuery(
          query,
          fields,
          name,
          isResponseInArrayMode,
          customResultMapper,
          queryMetadata,
          cacheConfig,
        ) as PreparedQueryInternals;
        if (baseInternal.joinsNotNullableMap) {
          boundPrepared.joinsNotNullableMap = baseInternal.joinsNotNullableMap;
        }
        await beginScoped(client, scope);
        let result: R;
        try {
          try {
            result = await invoke(boundPrepared);
          } catch (error) {
            thrown = error;
            throw error;
          }
          await client.query("commit");
        } catch (error) {
          if (Object.is(error, thrown)) {
            await client.query("rollback");
          }
          throw error;
        }
        clean = true;
        return result;
      } catch (error) {
        clean = Object.is(error, thrown);
        throw error;
      } finally {
        client.release(!clean);
      }
    };
    const origExecute = base.execute.bind(base);
    base.execute = (placeholderValues) => {
      const scope = currentRlsScope();
      if (!scope) return origExecute(placeholderValues);
      return runScoped(scope, (bp) => bp.execute(placeholderValues));
    };
    if (typeof baseInternal.all === "function") {
      const origAll = baseInternal.all.bind(baseInternal);
      baseInternal.all = (placeholderValues) => {
        const scope = currentRlsScope();
        if (!scope) return origAll(placeholderValues);
        return runScoped(scope, (bp) => bp.all!(placeholderValues));
      };
    }
    return base;
  };

  return { db, pool };
}

export const MIGRATIONS_DIR = new URL("../../migrations", import.meta.url).pathname;

/**
 * Drizzle applies only what is newer than the newest migration applied, and it says nothing about an older one that never ran. This stops the start instead, before anything is applied.
 * A migration is known by its time in the journal, as Drizzle knows it, so two migrations with one time count as one.
 */
async function checkedJournal(db: Db, migrationsFolder: string) {
  const { entries } = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")) as { entries: { tag: string; when: number }[] };
  const table = await db.execute<{ found: boolean }>(sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS found`);
  if (!table.rows[0]!.found) return entries;
  const applied = new Set((await db.execute<{ at: string }>(sql`SELECT created_at AS at FROM drizzle.__drizzle_migrations`)).rows.map((r) => Number(r.at)));
  const newest = Math.max(...applied);
  const skipped = entries.filter((e) => e.when < newest && !applied.has(e.when)).map((e) => e.tag);
  if (skipped.length > 0) throw new Error(`these migrations are older than the newest one applied and never ran: ${skipped.join(", ")}. A build without them ran on this database first.`);
  return entries;
}

/** Applies core Connections migrations (routing, rETL, order trace, and always-on privacy tombstones — zero CDP tables). */
export async function runMigrations(db: Db, migrationsFolder = MIGRATIONS_DIR): Promise<void> {
  await runWithSystemScope(async () => {
    const journal = await checkedJournal(db, migrationsFolder);
    const config = { migrationsFolder };
    const migrations = readMigrationFiles(config);
    // 0025 forced legacy-only policies. Bracket only the pending 0026 backfill
    // inside Drizzle's transaction, preserving the hash of the original SQL.
    const backfill = migrations[journal.findIndex((entry) => entry.tag === "0026_compliance_certificates")];
    if (backfill) {
      backfill.sql.unshift("SET LOCAL archway.system_scope = '1'");
      backfill.sql.push("SET LOCAL archway.system_scope = ''");
    }
    // PgDialect.migrate expects the schema-erased session used by Drizzle's node-postgres migrator.
    await new PgDialect().migrate(migrations, db._.session as unknown as PgSession, config);
  });
}

const DOLLAR_TAG_RE = /^\$(?:[A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*)?\$/;

/**
 * Splits a PostgreSQL SQL script into individual top-level statements safely,
 * respecting `$$` / `$tag$` dollar-quoted blocks, single-quoted strings (including
 * `''` and `E'\''` escapes), double-quoted identifiers, `--` line comments, and
 * nested `/* ... *\/` block comments. Never splits inside procedural SQL bodies.
 */
export function splitSqlStatements(sqlText: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let hasCode = false;
  let i = 0;
  const len = sqlText.length;

  while (i < len) {
    const ch = sqlText[i]!;
    const next = i + 1 < len ? sqlText[i + 1] : "";

    // Line comment: -- ...\n
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sqlText[i] !== "\n") i += 1;
      continue;
    }

    // Nested block comment: /* ... /* ... */ ... */
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sqlText[i] === "/" && sqlText[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sqlText[i] === "*" && sqlText[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }

    // Escape string literal: E'...' or e'...'
    if (
      (ch === "E" || ch === "e") &&
      next === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sqlText[i - 1]!))
    ) {
      hasCode = true;
      i += 2;
      while (i < len) {
        if (sqlText[i] === "\\" && i + 1 < len) {
          i += 2;
        } else if (sqlText[i] === "'") {
          if (sqlText[i + 1] === "'") {
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      continue;
    }

    // Standard single-quoted string: '...'
    if (ch === "'") {
      hasCode = true;
      i += 1;
      while (i < len) {
        if (sqlText[i] === "'") {
          if (sqlText[i + 1] === "'") {
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      continue;
    }

    // Double-quoted identifier: "..."
    if (ch === '"') {
      hasCode = true;
      i += 1;
      while (i < len) {
        if (sqlText[i] === '"') {
          if (sqlText[i + 1] === '"') {
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      continue;
    }

    // Dollar-quoted string: $$...$$ or $tag$...$tag$
    if (ch === "$") {
      const match = DOLLAR_TAG_RE.exec(sqlText.slice(i));
      if (match) {
        const tag = match[0];
        hasCode = true;
        i += tag.length;
        const closeIdx = sqlText.indexOf(tag, i);
        if (closeIdx === -1) {
          i = len;
        } else {
          i = closeIdx + tag.length;
        }
        continue;
      }
    }

    if (ch === ";") {
      const piece = sqlText.slice(start, i).trim();
      if (hasCode && piece.length > 0) {
        statements.push(piece);
      }
      i += 1;
      start = i;
      hasCode = false;
      continue;
    }

    if (!/\s/.test(ch)) {
      hasCode = true;
    }
    i += 1;
  }

  const tail = sqlText.slice(start).trim();
  if (hasCode && tail.length > 0) {
    statements.push(tail);
  }
  return statements;
}

type CdpMigrationPrefix = "0011" | "0012" | "0013" | "0014" | "0027" | "0028" | "0029" | "0031" | "0038" | "0051" | "0052" | "0053";

/** Applies optional CDP, Unified JourneyEngine, and Bell Inbox DDL idempotently on top of an existing Connections DB. */
export async function runCdpMigrations(db: Db | DbTx, options: { through?: CdpMigrationPrefix } = {}): Promise<void> {
  await runWithSystemScope(() =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('connections:cdp:migrate', 0))`);
      await tx.execute(sql.raw(rlsScopeSql({ kind: "system" })));
      await tx.execute(sql`CREATE TABLE IF NOT EXISTS cdp_schema_migrations (
        name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      await tx.execute(sql`DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connections_runtime') THEN
          REVOKE ALL ON TABLE public.cdp_schema_migrations FROM connections_runtime;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connections_worker') THEN
          REVOKE ALL ON TABLE public.cdp_schema_migrations FROM connections_worker;
        END IF;
      END $$`);
      // Keep `migration` values byte-identical to historical rows in `cdp_schema_migrations`
      // so existing deployed databases never re-run already-applied optional CDP migrations.
      // Pure optional-CDP files live under `migrations/cdp/` to eliminate duplicate numeric
      // prefixes in `migrations/`; dual-run migrations (`0027`–`0029`) stay in `migrations/`.
      const migrations: { migration: string; file: string; ddl?: string }[] = [
        { migration: "0011_cdp_v1_1a_composable_core.sql", file: "cdp/0011_cdp_v1_1a_composable_core.sql", ddl: CDP_BASE_SQL },
        { migration: "0012_cdp_v1_1b_traits_and_cohort_outbox.sql", file: "cdp/0012_cdp_v1_1b_traits_and_cohort_outbox.sql" },
        { migration: "0013_cdp_cohort_consent.sql", file: "cdp/0013_cdp_cohort_consent.sql" },
        { migration: "0014_cdp_lists.sql", file: "cdp/0014_cdp_lists.sql", ddl: CDP_LISTS_SQL },
        // Also in the core journal: there they only refresh the RLS functions/collation on a core-only database (CDP DDL is guarded).
        { migration: "0027_cdp_campaigns_parity.sql", file: "0027_cdp_campaigns_parity.sql" },
        { migration: "0028_cdp_identities_lower_uuid_idx.sql", file: "0028_cdp_identities_lower_uuid_idx.sql" },
        { migration: "0029_frequency_caps_and_stripe_idx.sql", file: "0029_frequency_caps_and_stripe_idx.sql" },
        { migration: "0031_cdp_object_feeds.sql", file: "cdp/0031_cdp_object_feeds.sql" },
        { migration: "0038_cdp_klaviyo_test_jobs.sql", file: "cdp/0038_cdp_klaviyo_test_jobs.sql" },
        { migration: "0051_cdp_sync_recheck.sql", file: "cdp/0051_cdp_sync_recheck.sql" },
        { migration: "0052_cdp_sync_endpoints.sql", file: "cdp/0052_cdp_sync_endpoints.sql" },
        { migration: "0053_cdp_verified_consent_inputs.sql", file: "cdp/0053_cdp_verified_consent_inputs.sql" },
      ];
      // Historical 0027 and 0028 overwrite these two installers. Preserve
      // their installed bodies without replaying the core readers or definers.
      const canonicalPoliciesSince = 1799899200000; // 0047 in the immutable core journal
      const installed = await tx.execute<{ definition: string }>(sql`
        SELECT pg_catalog.pg_get_functiondef(signature::regprocedure) AS definition
        FROM (VALUES ('public.archway_apply_workspace_rls()'),
                     ('public.archway_force_workspace_rls()')) AS installers(signature)
        WHERE EXISTS (
          SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at >= ${canonicalPoliciesSince}
        )
      `);
      let applied = 0;
      for (const { migration, file, ddl } of migrations) {
        if (options.through && migration.slice(0, 4) > options.through) break;
        const claimed = await tx.execute(sql`INSERT INTO cdp_schema_migrations(name) VALUES (${migration})
          ON CONFLICT DO NOTHING RETURNING name`);
        if (!claimed.rowCount) continue;
        applied += 1;
        if (ddl) {
          for (const stmt of splitSqlStatements(ddl)) {
            await tx.execute(sql.raw(stmt));
          }
        }
        await tx.execute(sql.raw(readFileSync(new URL(`../../migrations/${file}`, import.meta.url), "utf8")));
        if (file === "0027_cdp_campaigns_parity.sql" || file === "0028_cdp_identities_lower_uuid_idx.sql") {
          for (const { definition } of installed.rows) await tx.execute(sql.raw(definition));
          // 0031 reads FORCE-protected custom objects before the final policy refresh.
          if (file === "0027_cdp_campaigns_parity.sql") await tx.execute(sql`SELECT public.archway_apply_workspace_rls()`);
        }
      }
      if (applied > 0) {
        await tx.execute(sql`DO $$ BEGIN
          IF to_regprocedure('public.archway_apply_workspace_rls()') IS NOT NULL THEN
            PERFORM public.archway_apply_workspace_rls();
          END IF;
          IF to_regprocedure('public.archway_force_workspace_rls()') IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relname = 'workspaces' AND c.relforcerowsecurity
             ) THEN
            PERFORM public.archway_force_workspace_rls();
          END IF;
          IF to_regprocedure('public.archway_apply_table_comments()') IS NOT NULL THEN
            PERFORM public.archway_apply_table_comments();
          END IF;
        END $$`);
      }
    }),
  );
}

/** Startup, recovery and schema generation must use the same core-first replay order. */
export async function runStartupMigrations(db: Db, cdpEnabled: boolean): Promise<void> {
  await runMigrations(db);
  if (cdpEnabled) await runCdpMigrations(db);
}
