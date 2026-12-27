import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { CDP_BASE_SQL, CDP_LISTS_SQL } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { drizzle, NodePgTransaction } from "drizzle-orm/node-postgres";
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

/**
 * Returns the transaction-local `set_config(...)` SQL expression for `scope` (safe for embedding
 * in a simple-protocol `BEGIN; SELECT <rlsScopeSql>` preamble; workspaceId is strictly validated as lowercase UUID).
 */
export function rlsScopeSql(scope: RlsScope): string {
  if (scope.kind === "system") {
    return "set_config('archway.workspace_id', '', true), set_config('archway.system_scope', '1', true)";
  }
  const normalized = normalizeWorkspaceId(scope.workspaceId);
  return `set_config('archway.system_scope', '0', true), set_config('archway.workspace_id', '${normalized}', true)`;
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

/**
 * Runs `fn` inside a transaction with strictly transaction-local RLS scope for `workspaceId`
 * (`archway.workspace_id = <uuid>`, `archway.system_scope = '0'`), synced with AsyncLocalStorage.
 * Settings revert automatically on commit or rollback, and restore any outer scope when nested.
 */
export async function withWorkspaceScope<T>(
  db: Pick<Db, "transaction">,
  workspaceId: string,
  fn: (tx: DbTx) => Promise<T>,
  config?: DbTransactionConfig,
): Promise<T> {
  const normalized = normalizeWorkspaceId(workspaceId);
  if (rootDbs.has(db)) {
    return runWithWorkspaceScope(normalized, () => db.transaction(fn, config));
  }
  return runWithWorkspaceScope(normalized, () =>
    db.transaction(async (tx) => {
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
    }, config),
  );
}

/**
 * Runs `fn` inside a transaction with strictly transaction-local system scope
 * (`archway.system_scope = '1'`, `archway.workspace_id = ''`) for cross-workspace
 * background workers, maintenance jobs, or migrations, synced with AsyncLocalStorage.
 * Settings revert automatically on commit or rollback, and restore any outer scope when nested.
 */
export async function withSystemScope<T>(
  db: Pick<Db, "transaction">,
  fn: (tx: DbTx) => Promise<T>,
  config?: DbTransactionConfig,
): Promise<T> {
  if (rootDbs.has(db)) {
    return runWithSystemScope(() => db.transaction(fn, config));
  }
  return runWithSystemScope(() =>
    db.transaction(async (tx) => {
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
 * Checks out a pool client, opens a transaction with `scope` (combining BEGIN + SELECT set_config + optional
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
      `SELECT ${rlsScopeSql(normalizedScope)}`,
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
      await client.query(`begin${txConfigSql(config)}; select ${rlsScopeSql(scope)}`);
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
  // execute inside a short transaction-local scoped client (`BEGIN; SELECT set_config(...)`, query, `COMMIT`)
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
        await client.query(`begin; select ${rlsScopeSql(scope)}`);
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
async function assertNoneSkipped(db: Db, migrationsFolder: string): Promise<void> {
  const table = await db.execute<{ found: boolean }>(sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS found`);
  if (!table.rows[0]!.found) return;
  const applied = new Set((await db.execute<{ at: string }>(sql`SELECT created_at AS at FROM drizzle.__drizzle_migrations`)).rows.map((r) => Number(r.at)));
  const newest = Math.max(...applied);
  const { entries } = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")) as { entries: { tag: string; when: number }[] };
  const skipped = entries.filter((e) => e.when < newest && !applied.has(e.when)).map((e) => e.tag);
  if (skipped.length > 0) throw new Error(`these migrations are older than the newest one applied and never ran: ${skipped.join(", ")}. A build without them ran on this database first.`);
}

/** Applies core Connections migrations (routing, rETL, order trace, and always-on privacy tombstones — zero CDP tables). */
export async function runMigrations(db: Db, migrationsFolder = MIGRATIONS_DIR): Promise<void> {
  await runWithSystemScope(async () => {
    await assertNoneSkipped(db, migrationsFolder);
    await migrate(db, { migrationsFolder });
  });
}

/** Applies optional CDP, Unified JourneyEngine, and Bell Inbox DDL idempotently on top of an existing Connections DB. */
export async function runCdpMigrations(db: Db): Promise<void> {
  await runWithSystemScope(() =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('connections:cdp:migrate', 0))`);
      await tx.execute(sql`SELECT set_config('archway.system_scope', '1', true)`);
      await tx.execute(sql`CREATE TABLE IF NOT EXISTS cdp_schema_migrations (
        name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      await tx.execute(sql`DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connections_runtime') THEN
          REVOKE ALL ON TABLE public.cdp_schema_migrations FROM connections_runtime;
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
      ];
      let applied = 0;
      for (const { migration, file, ddl } of migrations) {
        const claimed = await tx.execute(sql`INSERT INTO cdp_schema_migrations(name) VALUES (${migration})
          ON CONFLICT DO NOTHING RETURNING name`);
        if (!claimed.rowCount) continue;
        applied += 1;
        if (ddl) {
          const statements = ddl.split(/;\s*(?:\n|$)/).map(s => s.trim()).filter(Boolean);
          for (const stmt of statements) await tx.execute(sql.raw(stmt));
        }
        await tx.execute(sql.raw(readFileSync(new URL(`../../migrations/${file}`, import.meta.url), "utf8")));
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
