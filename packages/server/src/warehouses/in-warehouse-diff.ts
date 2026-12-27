import { validateReadOnlySql } from "@archwayai/connections-sdk";
import type { WarehouseParameter } from "@archwayai/connections-cdp";
import { ConsentScope } from "@archwayai/connections-spec";
import type pg from "pg";
import { MAX_WAREHOUSE_ROWS, malformed, incomplete, validateWarehouseSql, vendorCount, WarehouseSafeError } from "./common.ts";
import type { WarehouseRow } from "./common.ts";

/**
 * In-warehouse Reverse ETL diffing. The model, its hashes and the sync state stay in the customer's warehouse:
 * `archway_retl_state` holds only (sync_id, primary_key_hash, row_hash, last_consent_scope, updated_at).
 * Connections streams the changed rows out in keyset pages, so a model is no longer capped at 50,000 rows.
 */

export const IN_WAREHOUSE_DIALECTS = ["postgres", "clickhouse", "bigquery", "snowflake", "databricks", "redshift"] as const;
export type InWarehouseDialect = typeof IN_WAREHOUSE_DIALECTS[number];

declare const managedSql: unique symbol;
/** SQL built by the planners in this folder. Only these statements may write, and only to `archway_*` tables. */
export type ManagedSql = string & { readonly [managedSql]: true };
export const managed = (sql: string) => sql as ManagedSql;

export const RETL_STATE_TABLE = "archway_retl_state";
export const RETL_STAGE_TABLE = "archway_retl_stage";
export const DEFAULT_DIFF_PAGE_SIZE = 5_000;

type ColumnKind = "id" | "hash" | "scope" | "flag" | "timestamp";
type TableColumn = readonly [name: string, kind: ColumnKind, nullable?: boolean];
type MergeSpec = {
  target: string;
  source: string;
  scope: readonly [column: string, literal: string];
  key: string;
  values: readonly (readonly [target: string, source: string])[];
};

/** Everything that differs between warehouses, in one table. Statements above this layer are dialect-free. */
type DialectSql = {
  quote(identifier: string): string;
  text(expression: string): string;
  /** A non-null token per value, so NULL and the empty string hash differently. */
  token(expression: string): string;
  join(parts: readonly string[]): string;
  sha256(expression: string): string;
  /** First 32 bits of MD5 as an unsigned integer, mod 10,000. Identical in every dialect, so holdouts move with the data. */
  bucket(expression: string): string;
  concat(left: string, right: string): string;
  now: string;
  absent(expression: string): string;
  types: Record<ColumnKind, string>;
  nullable(type: string): string;
  notNull: string;
  tableOptions(keys: readonly string[], primary: boolean): string;
  merge(spec: MergeSpec): string[];
  /** True when the outer row's key is not in this run's stage. */
  notStaged(outer: string, source: string, scope: readonly [string, string], key: string): string;
  deleteMissing(target: string, source: string, scope: readonly [string, string], key: string): string;
  validateModel(sql: string): ReturnType<typeof validateReadOnlySql>;
};

const doubleQuote = (identifier: string) => `"${identifier}"`;
const backtick = (identifier: string) => `\`${identifier}\``;
const notInStage = (outer: string, source: string, [column, literal]: readonly [string, string], key: string) =>
  `${outer ? `${outer}.` : ""}${key} NOT IN (SELECT ${key} FROM ${source} WHERE ${column} = ${literal})`;
const deleteNotInStage = (target: string, source: string, scope: readonly [string, string], key: string) =>
  `DELETE FROM ${target} WHERE ${scope[0]} = ${scope[1]} AND ${notInStage("", source, scope, key)}`;
const columnList =(spec: MergeSpec) => [spec.scope[0], spec.key, ...spec.values.map(([target]) => target), "updated_at"];

function standardMerge(d: DialectSql, spec: MergeSpec, conditional: boolean): string[] {
  const [scopeColumn, scopeLiteral] = spec.scope;
  const sourceColumns = [scopeColumn, spec.key, ...spec.values.map(([, source]) => source)];
  const changed = spec.values.map(([target, source]) => `t.${target} <> s.${source}`).join(" OR ");
  return [
    `MERGE INTO ${spec.target} AS t USING (SELECT ${sourceColumns.join(", ")} FROM ${spec.source} WHERE ${scopeColumn} = ${scopeLiteral}) AS s` +
    ` ON t.${scopeColumn} = s.${scopeColumn} AND t.${spec.key} = s.${spec.key}` +
    ` WHEN MATCHED${conditional ? ` AND (${changed})` : ""} THEN UPDATE SET ${spec.values.map(([target, source]) => `${target} = s.${source}`).join(", ")}, updated_at = ${d.now}` +
    ` WHEN NOT MATCHED THEN INSERT (${columnList(spec).join(", ")}) VALUES (${sourceColumns.map((c) => `s.${c}`).join(", ")}, ${d.now})`,
  ];
}

const postgres: DialectSql = {
  quote: doubleQuote,
  text: (e) => `CAST(${e} AS TEXT)`,
  token: (e) => `COALESCE('s' || CAST(${e} AS TEXT), 'n')`,
  join: (parts) => `concat_ws(chr(31), ${parts.join(", ")})`,
  sha256: (e) => `encode(sha256(convert_to(${e}, 'UTF8')), 'hex')`,
  bucket: (e) => `(('x' || substr(md5(${e}), 1, 8))::bit(32)::bigint % 10000)`,
  concat: (l, r) => `${l} || ${r}`,
  now: "CURRENT_TIMESTAMP",
  absent: (e) => `${e} IS NULL`,
  types: { id: "TEXT", hash: "CHAR(64)", scope: "TEXT", flag: "SMALLINT", timestamp: "TIMESTAMPTZ" },
  nullable: (type) => type,
  notNull: " NOT NULL",
  tableOptions: () => "",
  merge(spec) {
    const [scopeColumn, scopeLiteral] = spec.scope;
    const sources = spec.values.map(([, source]) => source);
    const changed = spec.values.map(([target]) => `t.${target} IS DISTINCT FROM EXCLUDED.${target}`).join(" OR ");
    return [
      `INSERT INTO ${spec.target} AS t (${columnList(spec).join(", ")}) SELECT ${scopeColumn}, ${spec.key}, ${sources.join(", ")}, ${this.now}` +
      ` FROM ${spec.source} WHERE ${scopeColumn} = ${scopeLiteral}` +
      ` ON CONFLICT (${scopeColumn}, ${spec.key}) DO UPDATE SET ${spec.values.map(([target]) => `${target} = EXCLUDED.${target}`).join(", ")}, updated_at = EXCLUDED.updated_at` +
      ` WHERE ${changed}`,
    ];
  },
  // An anti-join: NOT IN over a large subquery can fall back to a quadratic plan when the hash set exceeds work_mem.
  notStaged: (outer, source, [column], key) =>
    `NOT EXISTS (SELECT 1 FROM ${source} q WHERE q.${column} = ${outer}.${column} AND q.${key} = ${outer}.${key})`,
  deleteMissing(target, source, scope, key) {
    return `DELETE FROM ${target} AS r WHERE r.${scope[0]} = ${scope[1]} AND ${this.notStaged("r", source, scope, key)}`;
  },
  validateModel: validateReadOnlySql,
};

const redshift: DialectSql = {
  ...postgres,
  text: (e) => `CAST(${e} AS VARCHAR(65535))`,
  token: (e) => `COALESCE('s' || CAST(${e} AS VARCHAR(65535)), 'n')`,
  join: (parts) => parts.join(" || CHR(31) || "),
  sha256: (e) => `SHA2(${e}, 256)`,
  bucket: (e) => `MOD(STRTOL(SUBSTRING(MD5(${e}), 1, 8), 16), 10000)`,
  now: "GETDATE()",
  types: { id: "VARCHAR(512)", hash: "CHAR(64)", scope: "VARCHAR(16)", flag: "SMALLINT", timestamp: "TIMESTAMPTZ" },
  tableOptions: (keys) => ` DISTKEY (${keys[keys.length - 1]}) SORTKEY (${keys.join(", ")})`,
  merge(spec) { return standardMerge(this, spec, false); },
  notStaged: notInStage,
  deleteMissing: deleteNotInStage,
  validateModel: validateWarehouseSql,
};

const snowflake: DialectSql = {
  ...postgres,
  text: (e) => `TO_VARCHAR(${e})`,
  token: (e) => `COALESCE('s' || TO_VARCHAR(${e}), 'n')`,
  join: (parts) => `CONCAT_WS(CHR(31), ${parts.join(", ")})`,
  sha256: (e) => `SHA2(${e}, 256)`,
  bucket: (e) => `MOD(TO_NUMBER(SUBSTR(MD5(${e}), 1, 8), 'XXXXXXXX'), 10000)`,
  now: "CURRENT_TIMESTAMP()",
  types: { id: "VARCHAR(512)", hash: "VARCHAR(64)", scope: "VARCHAR(16)", flag: "NUMBER(1, 0)", timestamp: "TIMESTAMP_TZ" },
  tableOptions: (keys) => ` CLUSTER BY (${keys.join(", ")})`,
  merge(spec) { return standardMerge(this, spec, true); },
  notStaged: notInStage,
  deleteMissing: deleteNotInStage,
  validateModel: validateWarehouseSql,
};

const bigquery: DialectSql = {
  ...postgres,
  quote: backtick,
  text: (e) => `CAST(${e} AS STRING)`,
  token: (e) => `COALESCE(CONCAT('s', CAST(${e} AS STRING)), 'n')`,
  join: (parts) => `ARRAY_TO_STRING([${parts.join(", ")}], CODE_POINTS_TO_STRING([31]))`,
  sha256: (e) => `TO_HEX(SHA256(${e}))`,
  bucket: (e) => `MOD(CAST(CONCAT('0x', SUBSTR(TO_HEX(MD5(${e})), 1, 8)) AS INT64), 10000)`,
  concat: (l, r) => `CONCAT(${l}, ${r})`,
  now: "CURRENT_TIMESTAMP()",
  types: { id: "STRING", hash: "STRING", scope: "STRING", flag: "INT64", timestamp: "TIMESTAMP" },
  tableOptions: (keys) => ` CLUSTER BY ${keys.join(", ")}`,
  merge(spec) { return standardMerge(this, spec, true); },
  validateModel: validateWarehouseSql,
};

const databricks: DialectSql = {
  ...bigquery,
  token: (e) => `COALESCE(concat('s', CAST(${e} AS STRING)), 'n')`,
  join: (parts) => `concat_ws(char(31), ${parts.join(", ")})`,
  sha256: (e) => `sha2(${e}, 256)`,
  bucket: (e) => `pmod(CAST(conv(substr(md5(${e}), 1, 8), 16, 10) AS BIGINT), 10000)`,
  concat: (l, r) => `concat(${l}, ${r})`,
  now: "current_timestamp()",
  types: { id: "STRING", hash: "STRING", scope: "STRING", flag: "SMALLINT", timestamp: "TIMESTAMP" },
  tableOptions: (keys) => ` USING DELTA CLUSTER BY (${keys.join(", ")})`,
};

const clickhouse: DialectSql = {
  ...bigquery,
  text: (e) => `toString(${e})`,
  token: (e) => `ifNull(concat('s', toString(${e})), 'n')`,
  join: (parts) => `arrayStringConcat([${parts.join(", ")}], char(31))`,
  sha256: (e) => `lower(hex(SHA256(${e})))`,
  bucket: (e) => `modulo(reinterpretAsUInt32(reverse(unhex(substring(hex(MD5(${e})), 1, 8)))), 10000)`,
  concat: (l, r) => `concat(${l}, ${r})`,
  now: "now64(3)",
  // join_use_nulls=0 (the default) fills a missed join with the empty string.
  absent: (e) => `(${e} IS NULL OR ${e} = '')`,
  types: { id: "String", hash: "String", scope: "LowCardinality(String)", flag: "UInt8", timestamp: "DateTime64(3, 'UTC')" },
  nullable: (type) => `Nullable(${type})`,
  notNull: "",
  tableOptions: (keys) => ` ENGINE = MergeTree ORDER BY (${keys.join(", ")})`,
  merge(spec) {
    const [scopeColumn, scopeLiteral] = spec.scope;
    const sources = spec.values.map(([, source]) => source);
    return [
      `DELETE FROM ${spec.target} WHERE ${scopeColumn} = ${scopeLiteral} AND ${spec.key} IN (SELECT ${spec.key} FROM ${spec.source} WHERE ${scopeColumn} = ${scopeLiteral})`,
      `INSERT INTO ${spec.target} (${columnList(spec).join(", ")}) SELECT ${scopeColumn}, assumeNotNull(${spec.key}), ${sources.join(", ")}, ${this.now}` +
      ` FROM ${spec.source} WHERE ${scopeColumn} = ${scopeLiteral}`,
    ];
  },
  validateModel: validateReadOnlySql,
};

export const WAREHOUSE_SQL_DIALECTS: Readonly<Record<InWarehouseDialect, DialectSql>> = {
  postgres, clickhouse, bigquery, snowflake, databricks, redshift,
};

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const GCP_PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const SYNC_KEY = /^[A-Za-z0-9_-]{1,128}$/;
const HASH = /^[0-9a-f]{64}$/;

export function sqlIdentifier(value: string, label: string): string {
  if (!IDENTIFIER.test(value)) throw new WarehouseSafeError(`invalid ${label} identifier`);
  return value;
}

/** A table in the dedicated state namespace: one or two validated, quoted parts plus the table name. */
export function stateTableName(dialect: InWarehouseDialect, namespace: readonly string[], table: string): string {
  if (namespace.length < 1 || namespace.length > 2) throw new WarehouseSafeError("invalid state namespace");
  namespace.forEach((part, index) => {
    const projectOk = dialect === "bigquery" && index === 0 && namespace.length === 2 && GCP_PROJECT.test(part);
    if (!projectOk) sqlIdentifier(part, "state namespace");
  });
  const d = WAREHOUSE_SQL_DIALECTS[dialect];
  return [...namespace, table].map((part) => d.quote(part)).join(".");
}

export function createTableSql(dialect: InWarehouseDialect, table: string, columns: readonly TableColumn[], keys: readonly string[], primary: boolean): ManagedSql {
  const d = WAREHOUSE_SQL_DIALECTS[dialect];
  const body = columns.map(([name, kind, nullable]) =>
    `${name} ${nullable ? d.nullable(d.types[kind]) : `${d.types[kind]}${d.notNull}`}`);
  const pk = primary && (dialect === "postgres" || dialect === "redshift" || dialect === "snowflake") ? [`PRIMARY KEY (${keys.join(", ")})`] : [];
  return managed(`CREATE TABLE IF NOT EXISTS ${table} (${[...body, ...pk].join(", ")})${d.tableOptions(keys, primary)}`);
}

export function mergeSql(dialect: InWarehouseDialect, spec: MergeSpec): ManagedSql[] {
  return WAREHOUSE_SQL_DIALECTS[dialect].merge(spec).map(managed);
}

export function deleteMissingSql(dialect: InWarehouseDialect, target: string, source: string, scope: readonly [string, string], key: string): ManagedSql {
  return managed(WAREHOUSE_SQL_DIALECTS[dialect].deleteMissing(target, source, scope, key));
}

export type InWarehouseSyncMode = "upsert" | "insert_only" | "diff";

export type InWarehouseDiffSpec = {
  readonly syncId: string;
  readonly dialect: InWarehouseDialect;
  /** Schema (or project/dataset, catalog/schema, database/schema) that holds the `archway_retl_*` tables. */
  readonly stateNamespace: readonly string[];
  readonly modelSql: string;
  readonly primaryKeyColumn: string;
  /** Mapped columns whose values make up the row hash. */
  readonly hashColumns: readonly string[];
  readonly consentColumn?: string;
  readonly defaultConsentScope: ConsentScope;
  readonly syncMode: InWarehouseSyncMode;
};

/** A pure, inspectable statement bundle. Nothing here has run; an executor runs it. */
export type InWarehouseDiffPlan = {
  readonly dialect: InWarehouseDialect;
  readonly syncId: string;
  readonly syncMode: InWarehouseSyncMode;
  readonly stateTable: string;
  readonly stageTable: string;
  /** Model columns streamed out for added and updated rows. Nothing else leaves the warehouse. */
  readonly selectColumns: readonly string[];
  readonly createStateTableSql: ManagedSql;
  readonly createStageTableSql: ManagedSql;
  readonly clearStageSql: ManagedSql;
  readonly stageSnapshotSql: ManagedSql;
  readonly stageCheckSql: ManagedSql;
  readonly diffCountsSql: ManagedSql;
  /** Every change, unordered. Page it with `pagedDeltasSql`. */
  readonly diffDeltasSql: ManagedSql;
  readonly commitStateSql: readonly ManagedSql[];
};

export function planInWarehouseDiff(spec: InWarehouseDiffSpec): InWarehouseDiffPlan {
  const { dialect, syncId, syncMode } = spec;
  if (!IN_WAREHOUSE_DIALECTS.includes(dialect)) throw new WarehouseSafeError("unsupported in-warehouse dialect");
  if (!SYNC_KEY.test(syncId)) throw new WarehouseSafeError("invalid sync id");
  if (!["upsert", "insert_only", "diff"].includes(syncMode)) throw new WarehouseSafeError("invalid sync mode");
  const defaultScope = ConsentScope.safeParse(spec.defaultConsentScope);
  if (!defaultScope.success) throw new WarehouseSafeError("invalid default consent scope");
  const d = WAREHOUSE_SQL_DIALECTS[dialect];
  const model = d.validateModel(spec.modelSql);
  if (!model.ok) throw new WarehouseSafeError(`invalid read-only SQL: ${model.error}`);

  const pk = sqlIdentifier(spec.primaryKeyColumn, "primary key column");
  if (spec.hashColumns.length > 256) throw new WarehouseSafeError("too many hash columns");
  const hashColumns = [...new Set(spec.hashColumns.map((column) => sqlIdentifier(column, "hash column")))].sort();
  const consentColumn = spec.consentColumn === undefined ? undefined : sqlIdentifier(spec.consentColumn, "consent column");
  const selectColumns = [...new Set([pk, ...hashColumns, ...(consentColumn ? [consentColumn] : [])])];
  if (selectColumns.some(column => /^archway_(change|pk_hash|row_hash|consent_scope|source_pk_hash|source_row_hash)$/i.test(column))) {
    throw new WarehouseSafeError("alias model columns that conflict with reserved delta fields");
  }

  const state = stateTableName(dialect, spec.stateNamespace, RETL_STATE_TABLE);
  const stage = stateTableName(dialect, spec.stateNamespace, RETL_STAGE_TABLE);
  const sync = `'${syncId}'`;
  const m = (column: string) => `m.${d.quote(column)}`;
  const pkHash = `CASE WHEN ${m(pk)} IS NULL THEN NULL ELSE ${d.sha256(d.token(m(pk)))} END`;
  const consentText = consentColumn ? `LOWER(TRIM(${d.text(m(consentColumn))}))` : undefined;
  const consent = consentText
    ? `CASE WHEN ${consentText} IN ('marketing', 'analytics', 'denied', 'unknown') THEN ${consentText} ELSE 'unknown' END`
    : `'${defaultScope.data}'`;
  const rowHash = d.sha256(d.join([...hashColumns.map((column) => d.token(m(column))), consent]));
  const modelSource = `(\n${model.sql}\n) AS m`;
  const scope = ["sync_id", sync] as const;
  const unstaged = (outer: string) => d.notStaged(outer, stage, scope, "primary_key_hash");
  const changed = syncMode === "insert_only"
    ? d.absent("t.primary_key_hash")
    : `${d.absent("t.primary_key_hash")} OR t.row_hash <> s.row_hash`;

  const deltas =
    `WITH archway_changes AS (` +
    `SELECT CASE WHEN ${d.absent("t.primary_key_hash")} THEN 'added' ELSE 'updated' END AS archway_change,` +
    ` s.primary_key_hash AS archway_pk_hash, s.row_hash AS archway_row_hash, s.consent_scope AS archway_consent_scope` +
    ` FROM ${stage} s LEFT JOIN ${state} t ON t.sync_id = s.sync_id AND t.primary_key_hash = s.primary_key_hash` +
    ` WHERE s.sync_id = ${sync} AND (${changed})` +
    (syncMode === "diff"
      ? ` UNION ALL SELECT 'removed' AS archway_change, r.primary_key_hash AS archway_pk_hash, r.row_hash AS archway_row_hash,` +
        ` r.last_consent_scope AS archway_consent_scope FROM ${state} r WHERE r.sync_id = ${sync} AND ${unstaged("r")}`
      : "") +
    `), archway_source AS (SELECT ${pkHash} AS archway_source_pk_hash, ` +
    (dialect === "postgres" ? `${rowHash} AS archway_source_row_hash, ` : "") +
    selectColumns.map((column) => `${m(column)} AS ${d.quote(column)}`).join(", ") +
    ` FROM ${modelSource})` +
    ` SELECT c.archway_change, c.archway_pk_hash, c.archway_row_hash, c.archway_consent_scope,` +
    ` ${selectColumns.map((column) => `src.${d.quote(column)}`).join(", ")}` +
    ` FROM archway_changes c LEFT JOIN archway_source src ON src.archway_source_pk_hash = c.archway_pk_hash` +
    (dialect === "postgres" ? " AND src.archway_source_row_hash = c.archway_row_hash" : "");

  const merge = mergeSql(dialect, { target: state, source: stage, scope, key: "primary_key_hash", values: [["row_hash", "row_hash"], ["last_consent_scope", "consent_scope"]] });
  const prune = syncMode === "diff" ? [deleteMissingSql(dialect, state, stage, scope, "primary_key_hash")] : [];
  return {
    dialect, syncId, syncMode, stateTable: state, stageTable: stage, selectColumns,
    createStateTableSql: createTableSql(dialect, state, [
      ["sync_id", "id"], ["primary_key_hash", "hash"], ["row_hash", "hash"], ["last_consent_scope", "scope"], ["updated_at", "timestamp"],
    ], ["sync_id", "primary_key_hash"], true),
    createStageTableSql: createTableSql(dialect, stage, [
      ["sync_id", "id"], ["primary_key_hash", "hash", true], ["row_hash", "hash"], ["consent_scope", "scope"],
    ], ["sync_id", "primary_key_hash"], false),
    clearStageSql: managed(`DELETE FROM ${stage} WHERE sync_id = ${sync}`),
    stageSnapshotSql: managed(
      `INSERT INTO ${stage} (sync_id, primary_key_hash, row_hash, consent_scope) SELECT ${sync}, ${pkHash}, ${rowHash}, ${consent} FROM ${modelSource}`,
    ),
    stageCheckSql: managed(
      `SELECT COUNT(*) AS staged_rows, COUNT(primary_key_hash) AS keyed_rows, COUNT(DISTINCT primary_key_hash) AS distinct_keys FROM ${stage} WHERE sync_id = ${sync}`,
    ),
    diffCountsSql: managed(
      `SELECT COUNT(CASE WHEN ${d.absent("t.primary_key_hash")} THEN 1 END) AS added_rows,` +
      ` COUNT(CASE WHEN NOT (${d.absent("t.primary_key_hash")}) AND t.row_hash <> s.row_hash THEN 1 END) AS changed_rows,` +
      ` COUNT(CASE WHEN NOT (${d.absent("t.primary_key_hash")}) AND t.row_hash = s.row_hash THEN 1 END) AS same_rows,` +
      ` (SELECT COUNT(*) FROM ${state} r WHERE r.sync_id = ${sync} AND ${unstaged("r")}) AS missing_rows` +
      ` FROM ${stage} s LEFT JOIN ${state} t ON t.sync_id = s.sync_id AND t.primary_key_hash = s.primary_key_hash WHERE s.sync_id = ${sync}`,
    ),
    diffDeltasSql: managed(deltas),
    commitStateSql: [
      // PostgreSQL sees stale cardinalities for newly inserted sync IDs. Never rescan a new baseline for removals.
      ...(dialect === "postgres" ? [...prune, ...merge] : [...merge, ...prune]),
      managed(`DELETE FROM ${stage} WHERE sync_id = ${sync}`),
    ],
  };
}

/** One keyset page of changes, ordered by primary key hash. The cursor and the limit are validated literals. */
export function pagedDeltasSql(plan: InWarehouseDiffPlan, afterHash: string, limit: number): ManagedSql {
  if (afterHash !== "" && !HASH.test(afterHash)) throw new WarehouseSafeError("invalid delta cursor");
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_WAREHOUSE_ROWS) throw new WarehouseSafeError("invalid delta page size");
  return managed(
    `SELECT * FROM (${plan.diffDeltasSql}) AS archway_deltas WHERE archway_pk_hash > '${afterHash}' ORDER BY archway_pk_hash LIMIT ${limit}`,
  );
}

/** Runs managed statements in one warehouse. Postgres and Redshift implement it; the other dialects are plan-only. */
export interface InWarehouseExecutor {
  readonly dialect: InWarehouseDialect;
  run(sql: ManagedSql, parameters?: readonly WarehouseParameter[]): Promise<void>;
  rows(sql: ManagedSql, parameters?: readonly WarehouseParameter[], maxRows?: number): Promise<WarehouseRow[]>;
  /** Runs `work` in one transaction. `rollback: true` discards every write, which is how a dry run stays side-effect free. */
  atomic<T>(work: () => Promise<T>, options: { rollback: boolean; snapshotKey?: string }): Promise<T>;
  streamDeltas?(query: ManagedSql, pageSize: number): AsyncIterable<WarehouseRow[]>;
}

/** Executes against a PostgreSQL client. Parameters bind positionally as `$1..$n` in plan order. */
export function postgresInWarehouseExecutor(client: pg.ClientBase, options: { statementTimeoutMs?: number } = {}): InWarehouseExecutor {
  const timeout = options.statementTimeoutMs ?? 120_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3_600_000) throw new WarehouseSafeError("invalid statement timeout");
  const values = (parameters: readonly WarehouseParameter[] = []) => parameters.map(({ value }) => value);
  return {
    dialect: "postgres",
    async run(sql, parameters) { await client.query(sql, values(parameters)); },
    async rows(sql, parameters, maxRows = MAX_WAREHOUSE_ROWS) {
      const result = await client.query(sql, values(parameters));
      if (result.rows.length > maxRows) throw new WarehouseSafeError("warehouse query returned more than the row limit", "limit");
      return result.rows as WarehouseRow[];
    },
    async *streamDeltas(query, pageSize) {
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_WAREHOUSE_ROWS) throw new WarehouseSafeError("invalid delta page size");
      await client.query(`DECLARE archway_delta_page NO SCROLL CURSOR FOR ${query} ORDER BY archway_pk_hash`);
      for (;;) {
        const { rows } = await client.query<WarehouseRow>(`FETCH FORWARD ${pageSize} FROM archway_delta_page`);
        if (rows.length) yield rows;
        if (rows.length < pageSize) break;
      }
      await client.query("CLOSE archway_delta_page");
    },
    async atomic(work, { rollback, snapshotKey }) {
      await client.query(snapshotKey ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
      try {
        await client.query(`SET LOCAL statement_timeout = ${timeout}`);
        if (snapshotKey) {
          const { rows } = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired", [snapshotKey]);
          if (!rows[0]?.acquired) throw new WarehouseSafeError("this warehouse sync is already running");
        }
        const result = await work();
        await client.query(rollback ? "ROLLBACK" : "COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    },
  };
}

export type InWarehouseDelta =
  | { readonly change: "added" | "updated"; readonly primaryKeyHash: string; readonly rowHash: string; readonly consentScope: ConsentScope; readonly row: WarehouseRow }
  | { readonly change: "removed"; readonly primaryKeyHash: string; readonly rowHash: string; readonly consentScope: ConsentScope };

export type InWarehouseDeltaBatch = { readonly index: number; readonly dryRun: boolean; readonly deltas: readonly InWarehouseDelta[] };

export type InWarehouseDiffSummary = {
  readonly dry_run: boolean;
  readonly rows_scanned: number;
  readonly added: number;
  readonly updated: number;
  readonly removed: number;
  readonly unchanged: number;
  readonly batches: number;
};

function readDelta(plan: InWarehouseDiffPlan, raw: WarehouseRow): InWarehouseDelta {
  const change = raw.archway_change;
  const primaryKeyHash = typeof raw.archway_pk_hash === "string" ? raw.archway_pk_hash.trim() : "";
  const rowHash = typeof raw.archway_row_hash === "string" ? raw.archway_row_hash.trim() : "";
  const scope = ConsentScope.safeParse(typeof raw.archway_consent_scope === "string" ? raw.archway_consent_scope.trim() : undefined);
  if (!HASH.test(primaryKeyHash) || !HASH.test(rowHash) || !scope.success) throw malformed();
  if (change === "removed") return { change, primaryKeyHash, rowHash, consentScope: scope.data };
  if (change !== "added" && change !== "updated") throw malformed();
  if (raw[plan.selectColumns[0]!] == null) throw incomplete();
  const row: WarehouseRow = {};
  for (const column of plan.selectColumns) Object.defineProperty(row, column, { value: raw[column] ?? null, enumerable: true });
  return { change, primaryKeyHash, rowHash, consentScope: scope.data, row };
}

async function* deltaPages(executor: InWarehouseExecutor, plan: InWarehouseDiffPlan, pageSize: number) {
  if (executor.streamDeltas) {
    yield* executor.streamDeltas(plan.diffDeltasSql, pageSize);
    return;
  }
  let after = "";
  for (;;) {
    const page = await executor.rows(pagedDeltasSql(plan, after, pageSize), [], pageSize);
    if (page.length) yield page;
    if (page.length < pageSize) return;
    after = String(page.at(-1)!.archway_pk_hash).trim();
  }
}

export async function runInWarehouseDiff(
  executor: InWarehouseExecutor,
  plan: InWarehouseDiffPlan,
  options: { dryRun?: boolean; pageSize?: number; onBatch?: (batch: InWarehouseDeltaBatch) => Promise<void> } = {},
): Promise<InWarehouseDiffSummary> {
  if (executor.dialect !== plan.dialect) throw new WarehouseSafeError("executor and plan dialects differ");
  const dryRun = options.dryRun ?? false;
  const pageSize = options.pageSize ?? DEFAULT_DIFF_PAGE_SIZE;
  pagedDeltasSql(plan, "", pageSize);
  return executor.atomic(async () => {
    for (const sql of [plan.createStateTableSql, plan.createStageTableSql, plan.clearStageSql, plan.stageSnapshotSql]) await executor.run(sql);
    const [check] = await executor.rows(plan.stageCheckSql, [], 1);
    const staged = vendorCount(check?.staged_rows);
    if (vendorCount(check?.keyed_rows) !== staged) throw new WarehouseSafeError("model returned rows without a primary key");
    if (vendorCount(check?.distinct_keys) !== staged) throw new WarehouseSafeError("model returned duplicate primary key values");
    // Both the newly committed baseline and the transient stage can have one-row estimates
    // before autovacuum sees them. That turns a removal check into a full rescan per key.
    if (plan.dialect === "postgres" && staged >= DEFAULT_DIFF_PAGE_SIZE) {
      await executor.run(managed(`ANALYZE ${plan.stateTable} (sync_id, primary_key_hash)`));
      await executor.run(managed(`ANALYZE ${plan.stageTable} (sync_id, primary_key_hash)`));
    }
    const [counts] = await executor.rows(plan.diffCountsSql, [], 1);
    const changedRows = vendorCount(counts?.changed_rows);
    const summary = {
      added: vendorCount(counts?.added_rows),
      updated: plan.syncMode === "insert_only" ? 0 : changedRows,
      removed: plan.syncMode === "diff" ? vendorCount(counts?.missing_rows) : 0,
      unchanged: vendorCount(counts?.same_rows) + (plan.syncMode === "insert_only" ? changedRows : 0),
    };
    let after = "";
    let batches = 0;
    let streamed = 0;
    const expected = summary.added + summary.updated + summary.removed;
    const pages = expected ? deltaPages(executor, plan, pageSize) : [];
    for await (const page of pages) {
      if (!page.length || page.length > pageSize || streamed + page.length > expected) throw incomplete();
      const deltas = page.map((raw) => readDelta(plan, raw));
      for (const delta of deltas) {
        if (delta.primaryKeyHash <= after) throw incomplete();
        after = delta.primaryKeyHash;
      }
      await options.onBatch?.({ index: batches, dryRun, deltas });
      batches++;
      streamed += deltas.length;
    }
    if (streamed !== expected) throw incomplete();
    if (!dryRun) for (const sql of plan.commitStateSql) await executor.run(sql);
    return { dry_run: dryRun, rows_scanned: staged, ...summary, batches };
  }, { rollback: dryRun, snapshotKey: `${plan.stateTable}:${plan.syncId}` });
}
