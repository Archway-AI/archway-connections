import { createHash } from "node:crypto";
import { AudienceCompileError, compileWarehouseAudience } from "@archwayai/connections-cdp";
import type { SchemaGraph, WarehouseAudienceOptions, WarehouseBinding, WarehouseParameter, WarehouseQuery } from "@archwayai/connections-cdp";
import { MAX_WAREHOUSE_ROWS, malformed, incomplete, vendorCount, WarehouseSafeError } from "./common.ts";
import type { WarehouseRow } from "./common.ts";
import {
  createTableSql, deleteMissingSql, managed, mergeSql, stateTableName, SYNC_KEY, WAREHOUSE_SQL_DIALECTS,
} from "./in-warehouse-diff.ts";
import type { InWarehouseExecutor, ManagedSql } from "./in-warehouse-diff.ts";

/**
 * Mode 3: the audience is computed, partitioned and diffed inside the warehouse. Connections reads member ids in
 * cursor pages and turns the changes into cohort deltas. It never copies the warehouse table.
 */

export const MATERIALIZE_DIALECTS = ["bigquery", "snowflake", "databricks", "redshift", "postgres"] as const;
export type MaterializeDialect = typeof MATERIALIZE_DIALECTS[number];

export const AUDIENCE_STATE_TABLE = "archway_audience_state";
export const AUDIENCE_STAGE_TABLE = "archway_audience_stage";
export const HOLDOUT_BUCKETS = 10_000;

/** A compiled audience that returns one `profile_id` column, with parameters in the dialect's own markers. */
export type AudienceMemberQuery = {
  readonly dialect: MaterializeDialect;
  readonly sql: string;
  readonly parameters: readonly WarehouseParameter[];
};

export type HoldoutSpec = {
  /** Share held out, in basis points (0 to 10,000). */
  readonly bps: number;
  /** Changing the salt reshuffles who is held out. */
  readonly salt: string;
};

const SALT = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PROFILE_ID = 512;

/**
 * Compiles AudienceIR for one warehouse. BigQuery, Snowflake and Databricks use the shared compiler as is.
 * Postgres and Redshift reuse its double-quoted Snowflake form with three dialect rewrites, each checked to have applied.
 * The compiler checks every column against both the `segmentation` and `warehouse_export` policies and refuses otherwise.
 */
export function compileAudienceMembers(
  dialect: MaterializeDialect, ir: unknown, graph: SchemaGraph, binding: WarehouseBinding, options: WarehouseAudienceOptions = {},
): AudienceMemberQuery {
  if (dialect === "bigquery" || dialect === "snowflake" || dialect === "databricks") {
    const compiled = compileWarehouseAudience(dialect, ir, graph, binding, options);
    return { dialect, sql: compiled.sql, parameters: compiled.parameters };
  }
  if (dialect !== "postgres" && dialect !== "redshift") throw new AudienceCompileError("Unsupported materialization dialect.");
  const compiled = compileWarehouseAudience("snowflake", ir, graph, binding, options);
  let sql = compiled.sql
    .replace(/TO_TIMESTAMP_TZ\(\?\)/g, "CAST(? AS TIMESTAMPTZ)")
    .replace(/POSITION\(LOWER\(\?\), LOWER\(([a-z0-9]+\."[A-Za-z_][A-Za-z0-9_]*")\)\) > 0/g, "STRPOS(LOWER($1), LOWER(?)) > 0");
  if (/TO_TIMESTAMP_TZ|POSITION\(/.test(sql)) throw new AudienceCompileError("Audience uses syntax this dialect cannot run.");
  let index = 0;
  sql = sql.replace(/\?/g, () => (dialect === "postgres" ? `$${++index}` : `:p${++index}`));
  if (index !== compiled.parameters.length) throw new AudienceCompileError("Audience parameters do not match their markers.");
  return { dialect, sql, parameters: compiled.parameters };
}

/** The JavaScript twin of the in-warehouse bucket expression, for checks and for tests. */
export function holdoutBucket(salt: string, profileId: string): number {
  return Number.parseInt(createHash("md5").update(`${salt}:${profileId}`).digest("hex").slice(0, 8), 16) % HOLDOUT_BUCKETS;
}

function checkHoldout({ bps, salt }: HoldoutSpec): void {
  if (!Number.isInteger(bps) || bps < 0 || bps > HOLDOUT_BUCKETS) throw new WarehouseSafeError("invalid holdout basis points");
  if (!SALT.test(salt)) throw new WarehouseSafeError("invalid holdout salt");
}

function bucketSql(dialect: MaterializeDialect, salt: string, profile: string): string {
  const d = WAREHOUSE_SQL_DIALECTS[dialect];
  return d.bucket(d.concat(`'${salt}:'`, d.text(profile)));
}

function cursorParameter(members: AudienceMemberQuery, cursor: string): { marker: string; parameter: WarehouseParameter } {
  const parameter = { name: "archway_cursor", type: "string", value: cursor } as const;
  switch (members.dialect) {
    case "bigquery": return { marker: "@archway_cursor", parameter };
    case "snowflake": return { marker: "?", parameter };
    case "postgres": return { marker: `$${members.parameters.length + 1}`, parameter };
    default: return { marker: ":archway_cursor", parameter };
  }
}

/**
 * One cursor page of members with their holdout bucket, ordered by profile id. Read-only, so it runs through the
 * existing read-only drivers. The cursor binds last, which keeps Snowflake's positional order.
 */
export function memberPageQuery(members: AudienceMemberQuery, holdout: HoldoutSpec, cursor: string, limit: number): WarehouseQuery {
  checkHoldout(holdout);
  if (cursor.length > MAX_PROFILE_ID) throw new WarehouseSafeError("invalid member cursor");
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_WAREHOUSE_ROWS) throw new WarehouseSafeError("invalid member page size");
  const d = WAREHOUSE_SQL_DIALECTS[members.dialect];
  const profile = `a.${d.quote("profile_id")}`;
  if (cursor === "") {
    return {
      sql: `SELECT ${profile} AS ${d.quote("profile_id")}, ${bucketSql(members.dialect, holdout.salt, profile)} AS ${d.quote("holdout_bucket")}` +
        ` FROM (${members.sql}) AS a ORDER BY ${profile} LIMIT ${limit}`,
      parameters: [...members.parameters],
    };
  }
  const { marker, parameter } = cursorParameter(members, cursor);
  return {
    sql: `SELECT ${profile} AS ${d.quote("profile_id")}, ${bucketSql(members.dialect, holdout.salt, profile)} AS ${d.quote("holdout_bucket")}` +
      ` FROM (${members.sql}) AS a WHERE ${profile} > ${marker} ORDER BY ${profile} LIMIT ${limit}`,
    parameters: [...members.parameters, parameter],
  };
}

function readProfileId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PROFILE_ID) throw malformed();
  return value;
}

export type MaterializationPreview = {
  readonly members: number;
  readonly held_out: number;
  readonly eligible: number;
  readonly pages: number;
  readonly complete: boolean;
  /** Pass back as `cursor` to continue an incomplete preview. */
  readonly next_cursor: string | null;
};

/** Counts members and holdouts page by page through a read-only query function. Nothing is written anywhere. */
export async function previewWarehouseMaterialization(
  query: (query: WarehouseQuery, maxRows: number) => Promise<WarehouseRow[]>,
  members: AudienceMemberQuery,
  holdout: HoldoutSpec,
  options: { pageSize: number; maxPages: number; cursor?: string },
): Promise<MaterializationPreview> {
  if (!Number.isInteger(options.maxPages) || options.maxPages < 1 || options.maxPages > 1000) throw new WarehouseSafeError("invalid page budget");
  let cursor = options.cursor ?? "";
  let total = 0;
  let held = 0;
  let pages = 0;
  while (pages < options.maxPages) {
    const rows = await query(memberPageQuery(members, holdout, cursor, options.pageSize), options.pageSize);
    pages++;
    for (const row of rows) {
      // The warehouse collation orders ids, so only progress is checked here, not JavaScript string order.
      const id = readProfileId(row.profile_id);
      if (id === cursor) throw incomplete();
      const bucket = vendorCount(row.holdout_bucket);
      if (bucket >= HOLDOUT_BUCKETS) throw malformed();
      if (bucket < holdout.bps) held++;
      total++;
      cursor = id;
    }
    if (rows.length < options.pageSize) {
      return { members: total, held_out: held, eligible: total - held, pages, complete: true, next_cursor: null };
    }
  }
  return { members: total, held_out: held, eligible: total - held, pages, complete: false, next_cursor: cursor };
}

export type WarehouseMaterializationPlan = {
  readonly dialect: MaterializeDialect;
  readonly audienceId: string;
  readonly holdout: HoldoutSpec;
  readonly parameters: readonly WarehouseParameter[];
  readonly stateTable: string;
  readonly stageTable: string;
  readonly createStateTableSql: ManagedSql;
  readonly createStageTableSql: ManagedSql;
  readonly clearStageSql: ManagedSql;
  /** Uses `parameters`. Writes (audience_id, profile_id, held_out) for every current member. */
  readonly stageMembersSql: ManagedSql;
  readonly stageCountsSql: ManagedSql;
  /** One row per member whose cohort membership changes: entered, exited or newly held out. */
  readonly deltaSql: ManagedSql;
  readonly commitStateSql: readonly ManagedSql[];
};

/** Plans stateful materialization. The state holds opaque profile ids (never contact data) so exits can be named. */
export function planWarehouseMaterialization(input: {
  audienceId: string;
  members: AudienceMemberQuery;
  holdout: HoldoutSpec;
  stateNamespace: readonly string[];
}): WarehouseMaterializationPlan {
  const { audienceId, members, holdout } = input;
  if (!SYNC_KEY.test(audienceId)) throw new WarehouseSafeError("invalid audience id");
  checkHoldout(holdout);
  const dialect = members.dialect;
  const d = WAREHOUSE_SQL_DIALECTS[dialect];
  const state = stateTableName(dialect, input.stateNamespace, AUDIENCE_STATE_TABLE);
  const stage = stateTableName(dialect, input.stateNamespace, AUDIENCE_STAGE_TABLE);
  const audience = `'${audienceId}'`;
  const scope = ["audience_id", audience] as const;
  const profile = `a.${d.quote("profile_id")}`;
  const columns = [["audience_id", "id"], ["profile_id", "id"], ["held_out", "flag"]] as const;
  // -1: not a member, 0: active member, 1: held out.
  const delta =
    `SELECT c.profile_id AS profile_id, CASE WHEN c.cur = 0 AND c.prev <> 0 THEN 'entered' WHEN c.prev = 0 AND c.cur <> 0 THEN 'exited'` +
    ` WHEN c.cur = 1 AND c.prev = -1 THEN 'held_out' END AS change FROM (` +
    `SELECT COALESCE(s.profile_id, t.profile_id) AS profile_id,` +
    ` CASE WHEN s.profile_id IS NULL THEN -1 ELSE s.held_out END AS cur, CASE WHEN t.profile_id IS NULL THEN -1 ELSE t.held_out END AS prev` +
    ` FROM (SELECT profile_id, held_out FROM ${stage} WHERE audience_id = ${audience}) s` +
    ` FULL OUTER JOIN (SELECT profile_id, held_out FROM ${state} WHERE audience_id = ${audience}) t ON s.profile_id = t.profile_id` +
    `) c WHERE (c.cur = 0 AND c.prev <> 0) OR (c.prev = 0 AND c.cur <> 0) OR (c.cur = 1 AND c.prev = -1)`;
  return {
    dialect, audienceId, holdout, parameters: members.parameters, stateTable: state, stageTable: stage,
    createStateTableSql: createTableSql(dialect, state, [...columns, ["updated_at", "timestamp"]], ["audience_id", "profile_id"], true),
    createStageTableSql: createTableSql(dialect, stage, columns, ["audience_id", "profile_id"], false),
    clearStageSql: managed(`DELETE FROM ${stage} WHERE audience_id = ${audience}`),
    stageMembersSql: managed(
      `INSERT INTO ${stage} (audience_id, profile_id, held_out) SELECT ${audience}, ${profile},` +
      ` CASE WHEN ${bucketSql(dialect, holdout.salt, profile)} < ${holdout.bps} THEN 1 ELSE 0 END FROM (${members.sql}) AS a`,
    ),
    stageCountsSql: managed(
      `SELECT COUNT(*) AS members, COUNT(DISTINCT profile_id) AS distinct_members, COUNT(CASE WHEN held_out = 1 THEN 1 END) AS held_out` +
      ` FROM ${stage} WHERE audience_id = ${audience}`,
    ),
    deltaSql: managed(delta),
    commitStateSql: [
      ...mergeSql(dialect, { target: state, source: stage, scope, key: "profile_id", values: [["held_out", "held_out"]] }),
      deleteMissingSql(dialect, state, stage, scope, "profile_id"),
      managed(`DELETE FROM ${stage} WHERE audience_id = ${audience}`),
    ],
  };
}

function pagedDeltaQuery(plan: WarehouseMaterializationPlan, cursor: string, limit: number): { sql: ManagedSql; parameters: WarehouseParameter[] } {
  if (cursor.length > MAX_PROFILE_ID) throw new WarehouseSafeError("invalid member cursor");
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_WAREHOUSE_ROWS) throw new WarehouseSafeError("invalid member page size");
  if (cursor === "") {
    return {
      sql: managed(`SELECT * FROM (${plan.deltaSql}) AS d ORDER BY d.profile_id LIMIT ${limit}`),
      parameters: [],
    };
  }
  const marker = plan.dialect === "postgres" ? "$1" : plan.dialect === "bigquery" ? "@archway_cursor" : plan.dialect === "snowflake" ? "?" : ":archway_cursor";
  return {
    sql: managed(`SELECT * FROM (${plan.deltaSql}) AS d WHERE d.profile_id > ${marker} ORDER BY d.profile_id LIMIT ${limit}`),
    parameters: [{ name: "archway_cursor", type: "string", value: cursor }],
  };
}

export type CohortDeltaMember = { readonly profileId: string; readonly idempotencyKey: string };

/** One page of membership changes, ready for the cohort sync outbox. Held-out members are reported, never sent. */
export type CohortDeltaBatch = {
  readonly audienceId: string;
  readonly index: number;
  readonly dryRun: boolean;
  readonly entered: readonly CohortDeltaMember[];
  readonly exited: readonly CohortDeltaMember[];
  readonly heldOut: readonly string[];
  readonly nextCursor: string | null;
};

export type MaterializationResult = {
  readonly dry_run: boolean;
  readonly members: number;
  readonly held_out: number;
  readonly entered: number;
  readonly exited: number;
  readonly newly_held_out: number;
  readonly batches: number;
};

const RUN_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * Stages members with their holdout flag, streams entered/exited/held-out pages, then commits the new state, in one
 * transaction. A failed batch rolls back the state, so a retry with the same `runKey` yields the same idempotency keys.
 */
export async function runWarehouseMaterialization(
  executor: InWarehouseExecutor,
  plan: WarehouseMaterializationPlan,
  options: { runKey: string; dryRun?: boolean; pageSize?: number; onBatch?: (batch: CohortDeltaBatch) => Promise<void> },
): Promise<MaterializationResult> {
  if (executor.dialect !== plan.dialect) throw new WarehouseSafeError("executor and plan dialects differ");
  if (!RUN_KEY.test(options.runKey)) throw new WarehouseSafeError("invalid run key");
  const dryRun = options.dryRun ?? false;
  const pageSize = options.pageSize ?? 5_000;
  pagedDeltaQuery(plan, "", pageSize);
  const key = (action: string, profileId: string) =>
    createHash("sha256").update(JSON.stringify([plan.audienceId, action, profileId, options.runKey])).digest("hex");
  return executor.atomic(async () => {
    for (const sql of [plan.createStateTableSql, plan.createStageTableSql, plan.clearStageSql]) await executor.run(sql);
    await executor.run(plan.stageMembersSql, plan.parameters);
    const [counts] = await executor.rows(plan.stageCountsSql, [], 1);
    const members = vendorCount(counts?.members);
    if (vendorCount(counts?.distinct_members) !== members) throw new WarehouseSafeError("audience returned duplicate profile ids");
    let cursor = "";
    let batches = 0;
    const totals = { entered: 0, exited: 0, newly_held_out: 0 };
    for (;;) {
      const { sql, parameters } = pagedDeltaQuery(plan, cursor, pageSize);
      const rows = await executor.rows(sql, parameters, pageSize);
      if (rows.length === 0) break;
      const entered: CohortDeltaMember[] = [];
      const exited: CohortDeltaMember[] = [];
      const heldOut: string[] = [];
      for (const row of rows) {
        const id = readProfileId(row.profile_id);
        if (id === cursor) throw incomplete();
        cursor = id;
        if (row.change === "entered") entered.push({ profileId: id, idempotencyKey: key("add", id) });
        else if (row.change === "exited") exited.push({ profileId: id, idempotencyKey: key("remove", id) });
        else if (row.change === "held_out") heldOut.push(id);
        else throw malformed();
      }
      const more = rows.length === pageSize;
      await options.onBatch?.({ audienceId: plan.audienceId, index: batches, dryRun, entered, exited, heldOut, nextCursor: more ? cursor : null });
      batches++;
      totals.entered += entered.length;
      totals.exited += exited.length;
      totals.newly_held_out += heldOut.length;
      if (!more) break;
    }
    if (!dryRun) for (const sql of plan.commitStateSql) await executor.run(sql);
    return { dry_run: dryRun, members, held_out: vendorCount(counts?.held_out), ...totals, batches };
  }, { rollback: dryRun });
}
