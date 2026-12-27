// Snowflake event sink: one parameterized MERGE per batch through the SQL API.
// Facts, from docs.snowflake.com/en/developer-guide/sql-api:
//   POST https://{account}.snowflakecomputing.com/api/v2/statements with { statement, bindings, database, schema, warehouse, role, timeout }.
//   `?` placeholders take `bindings: { "1": { type: "TEXT", value } }`. 200 is a finished statement, 202 one still running, 422 a statement that failed.
//   Auth: `Authorization: Bearer <token>` with `X-Snowflake-Authorization-Token-Type` KEYPAIR_JWT, OAUTH or PROGRAMMATIC_ACCESS_TOKEN.
//   A key-pair JWT has iss `ACCOUNT.USER.SHA256:<public key fingerprint>`, sub `ACCOUNT.USER`, and lives at most an hour.
// The whole batch travels as ONE bound TEXT value (a JSON array) that the statement reads with PARSE_JSON. The statement text holds only checked
// identifiers, so no event value can change it. The MERGE keeps one row per (workspace_id, event_id): a copy replaces the stored one only with a higher row_version,
// so a retry or a lower-trust copy changes nothing. That makes the MERGE safe to run twice, which is why a 202 (still running) is simply retried.
import { createHash, createPublicKey } from "node:crypto";
import { failAll, httpError, okAll, request } from "@archwayai/connections-sdk";
import type { DeliveryError, DestinationAdapter, MappedItem, SendContext, SendResult } from "@archwayai/connections-sdk";
import { z } from "zod";
import {
  batchToken, classifyWarehouseError, dryRun, erasureEventIdHashes, erasureEventIds, erasureHashes, erasureInsertIds, erasureReceipt, loadRsaPrivateKey, mapWarehouseRow, parseJsonObject, signJwtRs256, sinkScrubber, WAREHOUSE_COLUMNS,
} from "./common.ts";
import type { ColumnKind, WarehouseErasure, WarehouseErasureSqlOptions, WarehouseEventRow } from "./common.ts";

/** An account stem: the part before `.snowflakecomputing.com`. Lower case, so the host is exactly what the admin typed. */
export const SNOWFLAKE_ACCOUNT = /^[a-z0-9][a-z0-9_-]{1,63}(?:\.[a-z0-9-]+)*$/;
/** Unquoted identifiers only: they are written into the statement text. */
export const SNOWFLAKE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,254}$/;

export const snowflakeSinkConfig = z.object({
  account: z.string().max(255).regex(SNOWFLAKE_ACCOUNT).refine((a) => !a.includes("snowflakecomputing"), "account is the stem before .snowflakecomputing.com"),
  database: z.string().regex(SNOWFLAKE_IDENTIFIER),
  schema: z.string().regex(SNOWFLAKE_IDENTIFIER),
  table: z.string().regex(SNOWFLAKE_IDENTIFIER).default("EVENTS"),
  warehouse: z.string().regex(SNOWFLAKE_IDENTIFIER).optional(),
  role: z.string().regex(SNOWFLAKE_IDENTIFIER).optional(),
});
export type SnowflakeSinkConfig = z.infer<typeof snowflakeSinkConfig>;

/** The statements endpoint. The host is built from a checked stem, never taken from config as a url. */
export function snowflakeStatementsUrl(account: string): string {
  if (!SNOWFLAKE_ACCOUNT.test(account) || account.includes("snowflakecomputing")) throw new Error("invalid Snowflake account");
  return `https://${account}.snowflakecomputing.com/api/v2/statements`;
}

const snowflakeTable = (database: string, schema: string, table: string): string => {
  if (![database, schema, table].every((n) => SNOWFLAKE_IDENTIFIER.test(n))) throw new Error("invalid Snowflake database, schema or table name");
  return `${database}.${schema}.${table}`;
};

/** How one field is read out of the bound JSON array. */
const SOURCE_EXPR: Record<ColumnKind, (col: string) => string> = {
  string: (c) => `value:${c}::STRING`,
  int64: (c) => `value:${c}::NUMBER(38,0)`,
  timestamp: (c) => `value:${c}::TIMESTAMP_TZ`,
  string_array: (c) => `value:${c}::ARRAY`,
  json: (c) => `PARSE_JSON(value:${c}::STRING)`,
};

/** The MERGE for one batch. Depends only on the table name: every batch to one table sends the same text. */
export function snowflakeMergeSql(database: string, schema: string, table: string): string {
  const names = WAREHOUSE_COLUMNS.map((c) => c.name);
  return [
    `MERGE INTO ${snowflakeTable(database, schema, table)} AS t`,
    "USING (",
    `  SELECT ${WAREHOUSE_COLUMNS.map((c) => `${SOURCE_EXPR[c.kind](c.name)} AS ${c.name}`).join(", ")}`,
    "  FROM TABLE(FLATTEN(INPUT => PARSE_JSON(?)))",
    "  QUALIFY ROW_NUMBER() OVER (PARTITION BY workspace_id, event_id ORDER BY row_version DESC) = 1",
    ") AS s",
    "ON t.workspace_id = s.workspace_id AND t.event_id = s.event_id",
    `WHEN MATCHED AND s.row_version > t.row_version THEN UPDATE SET ${names.map((n) => `t.${n} = s.${n}`).join(", ")}`,
    `WHEN NOT MATCHED THEN INSERT (${names.join(", ")}) VALUES (${names.map((n) => `s.${n}`).join(", ")})`,
  ].join("\n");
}

type SnowflakeAuth = { token: string; tokenType: "KEYPAIR_JWT" | "OAUTH" | "PROGRAMMATIC_ACCESS_TOKEN" } | { error: DeliveryError };

/** A programmatic access token, an OAuth token, or a key-pair JWT (`user` + `private_key`), in that order. */
export function snowflakeAuth(account: string, credentials: Record<string, string>, now: Date): SnowflakeAuth {
  if (credentials.programmatic_access_token) return { token: credentials.programmatic_access_token, tokenType: "PROGRAMMATIC_ACCESS_TOKEN" };
  if (credentials.oauth_token) return { token: credentials.oauth_token, tokenType: "OAUTH" };
  const { user, private_key, private_key_passphrase } = credentials;
  if (!user || !private_key) return { error: { message: "set programmatic_access_token, oauth_token, or user and private_key", code: "missing_credentials" } };
  const key = loadRsaPrivateKey(private_key, private_key_passphrase);
  if (!key) return { error: { message: "private_key is not an RSA private key of 2048 bits or more", code: "invalid_credentials" } };
  const fingerprint = createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest("base64");
  const subject = `${account.split(".")[0]}.${user}`.toUpperCase();
  const iat = Math.floor(now.getTime() / 1000);
  return { token: signJwtRs256(key, { iss: `${subject}.SHA256:${fingerprint}`, sub: subject, iat, exp: iat + 3540 }), tokenType: "KEYPAIR_JWT" };
}

async function send(items: MappedItem[], ctx: SendContext<SnowflakeSinkConfig>): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const { account, database, schema, table, warehouse, role } = ctx.config;
  const rows = items.map((i) => i.item as WarehouseEventRow);
  const summary = { table: `${database}.${schema}.${table}`, rows: rows.length, batch_token: batchToken(rows) };
  let url: string;
  try {
    url = snowflakeStatementsUrl(account);
  } catch {
    return { http: [], outcomes: failAll(items.length, { message: "invalid Snowflake account", code: "config_invalid" }) };
  }
  if (ctx.testMode) return dryRun(items.length, { method: "POST", url, request: summary });
  const auth = snowflakeAuth(account, ctx.credentials, ctx.now);
  if ("error" in auth) return { http: [], outcomes: failAll(items.length, auth.error) };
  const scrub = sinkScrubber(ctx.credentials, [auth.token]);
  const res = await request({
    fetch: ctx.fetch, method: "POST", url,
    headers: { authorization: `Bearer ${auth.token}`, "x-snowflake-authorization-token-type": auth.tokenType, accept: "application/json" },
    json: {
      statement: snowflakeMergeSql(database, schema, table),
      timeout: 60, database, schema,
      ...(warehouse ? { warehouse } : {}),
      ...(role ? { role } : {}),
      bindings: { 1: { type: "TEXT", value: JSON.stringify(rows) } },
      parameters: { MULTI_STATEMENT_COUNT: "1" },
    },
    summary, excerptChars: 0, timeoutMs: 75_000, signal: ctx.signal,
  });
  if (res.error) return scrub({ http: [res.record], outcomes: failAll(items.length, res.error) });
  if (res.status === 200) return scrub({ http: [res.record], outcomes: okAll(items.length) });
  if (res.status === 202) {
    res.record.responseExcerpt = "statement still running";
    return scrub({ http: [res.record], outcomes: failAll(items.length, { message: "Snowflake statement still running; the MERGE is safe to run again", code: "statement_pending" }) });
  }
  // The message can quote the statement or a bound value, so only the codes are kept.
  const body = parseJsonObject(res.text);
  const code = typeof body?.code === "string" ? body.code : undefined;
  const sqlState = typeof body?.sqlState === "string" ? body.sqlState : undefined;
  res.record.responseExcerpt = [code, sqlState].filter(Boolean).join(" ");
  const error: DeliveryError = { ...httpError(res, code), message: `HTTP ${res.status}${code ? ` ${code}` : ""}${sqlState ? ` (sqlState ${sqlState})` : ""}` };
  return scrub({ http: [res.record], outcomes: failAll(items.length, error) });
}

export const snowflakeSinkAdapter: DestinationAdapter<SnowflakeSinkConfig> = {
  type: "snowflake_sink",
  label: "Snowflake Event Sink",
  category: "analytics",
  limits: { maxBatchSize: 500, requestsPerSecond: 5 },
  credentialKeys: ["user", "private_key", "private_key_passphrase", "oauth_token", "programmatic_access_token"],
  configSchema: snowflakeSinkConfig,
  configProblem: (config) => (SNOWFLAKE_ACCOUNT.test(config.account) && !config.account.includes("snowflakecomputing") ? undefined : "invalid Snowflake account"),
  map: (event, ctx) => mapWarehouseRow(event, ctx.now),
  send,
  classify: (error) => (error.code === "statement_pending" ? "retry" : classifyWarehouseError(error)),
};

// ---------------------------------------------------------------------------------------------------------------------------------
// DDL and erasure

const SNOWFLAKE_TYPES: Record<ColumnKind, string> = { string: "STRING", int64: "NUMBER(38,0)", timestamp: "TIMESTAMP_TZ", string_array: "ARRAY", json: "VARIANT" };

/** The events table, clustered by workspace and day. */
export function snowflakeEventsTableDdl(database: string, schema: string, table: string): string {
  const columns = WAREHOUSE_COLUMNS.map((c) => `  ${c.name} ${SNOWFLAKE_TYPES[c.kind]}${c.required ? " NOT NULL" : ""}`);
  return [`CREATE TABLE IF NOT EXISTS ${snowflakeTable(database, schema, table)} (`, columns.join(",\n"), ")", "CLUSTER BY (workspace_id, TO_DATE(occurred_at))"].join("\n");
}

export type SnowflakeBindings = Record<string, { type: "TEXT"; value: string }>;

/** The DELETE for one person's rows in one workspace, as an SQL API statement with bindings. No value is in the SQL text. */
export function snowflakeErasureSql(
  database: string,
  schema: string,
  table: string,
  workspaceId: string,
  personKeyList: readonly string[],
  requestedAt: Date = new Date(),
  eventIdList: readonly string[] = [],
  receivedBefore?: Date,
  options?: WarehouseErasureSqlOptions,
): WarehouseErasure<SnowflakeBindings> {
  if (receivedBefore !== undefined && Number.isNaN(receivedBefore.getTime())) {
    throw new Error("erasure receivedBefore must be a valid Date");
  }
  const target = snowflakeTable(database, schema, table);
  const cleanEventIds = erasureEventIds(eventIdList);
  const cleanInsertIds = erasureInsertIds(options?.insertIds);
  const cleanInsertIdSet = new Set(cleanInsertIds);
  const cleanServerInsertIds = erasureInsertIds(options?.serverInsertIds).filter((id) => !cleanInsertIdSet.has(id));
  const allReceiptInsertIds = [...new Set([...cleanInsertIds, ...cleanServerInsertIds])].sort();
  const hasExplicit = cleanEventIds.length > 0 || cleanInsertIds.length > 0 || cleanServerInsertIds.length > 0;
  const hashes = erasureHashes(workspaceId, personKeyList, hasExplicit);
  const keepOtherPeople = Boolean(options?.keepOtherPeople);
  const browserOnly = options?.maxEventTrust !== undefined && options.maxEventTrust < 2;
  const allowedHashes = keepOtherPeople && hasExplicit
    ? erasureHashes(workspaceId, options?.allowedPersonKeys ?? personKeyList, true)
    : [];
  const ownershipClause = keepOtherPeople
    ? allowedHashes.length > 0
      ? "ARRAY_SIZE(ARRAY_EXCEPT(ARRAY_DISTINCT(COALESCE(person_key_hashes, ARRAY_CONSTRUCT())), PARSE_JSON(?)::ARRAY)) = 0"
      : "ARRAY_SIZE(COALESCE(person_key_hashes, ARRAY_CONSTRUCT())) = 0"
    : undefined;
  const cutoffIso = receivedBefore?.toISOString();
  const allowedJson = allowedHashes.length > 0 ? JSON.stringify(allowedHashes) : undefined;
  const params: SnowflakeBindings = { 1: { type: "TEXT", value: workspaceId } };
  let idx = 2;
  const bind = (value: string) => { params[idx++] = { type: "TEXT", value }; };
  const wrapGuards = (base: string, guards: readonly (string | undefined)[]): string => {
    const parts = [base, ...guards.filter((g): g is string => Boolean(g))];
    return parts.length > 1 ? `(${parts.join(" AND ")})` : base;
  };

  let hashClause: string | undefined;
  if (hashes.length > 0) {
    const rawHashClause = "ARRAYS_OVERLAP(person_key_hashes, PARSE_JSON(?)::ARRAY)";
    bind(JSON.stringify(hashes));
    if (cutoffIso) {
      hashClause = `(${rawHashClause} AND received_at <= TO_TIMESTAMP_TZ(?) AND occurred_at <= TO_TIMESTAMP_TZ(?))`;
      bind(cutoffIso);
      bind(cutoffIso);
    } else {
      hashClause = rawHashClause;
    }
  }
  let insertClause: string | undefined;
  if (cleanInsertIds.length > 0) {
    bind(JSON.stringify(cleanInsertIds));
    if (cutoffIso) bind(cutoffIso);
    if (keepOtherPeople && allowedJson) bind(allowedJson);
    insertClause = wrapGuards("ARRAY_CONTAINS(insert_id::VARIANT, PARSE_JSON(?)::ARRAY)", [
      cutoffIso ? "occurred_at <= TO_TIMESTAMP_TZ(?)" : undefined,
      browserOnly ? "trust < 2" : undefined,
      ownershipClause,
    ]);
  }
  let serverInsertClause: string | undefined;
  if (cleanServerInsertIds.length > 0) {
    bind(JSON.stringify(cleanServerInsertIds));
    if (cutoffIso) bind(cutoffIso);
    if (keepOtherPeople && allowedJson) bind(allowedJson);
    serverInsertClause = wrapGuards("ARRAY_CONTAINS(insert_id::VARIANT, PARSE_JSON(?)::ARRAY)", [
      cutoffIso ? "occurred_at <= TO_TIMESTAMP_TZ(?)" : undefined,
      "trust >= 2",
      ownershipClause,
    ]);
  }
  let eventClause: string | undefined;
  if (cleanEventIds.length > 0) {
    bind(JSON.stringify(cleanEventIds));
    if (cutoffIso) bind(cutoffIso);
    if (keepOtherPeople && allowedJson) bind(allowedJson);
    eventClause = wrapGuards("ARRAY_CONTAINS(event_id::VARIANT, PARSE_JSON(?)::ARRAY)", [
      cutoffIso ? "occurred_at <= TO_TIMESTAMP_TZ(?)" : undefined,
      keepOtherPeople || browserOnly ? "trust < 2" : undefined,
      ownershipClause,
    ]);
  }
  const clauses = [hashClause, insertClause, serverInsertClause, eventClause].filter((c): c is string => Boolean(c));
  const predicate = clauses.length > 1 ? `(${clauses.join(" OR ")})` : clauses[0]!;
  const sql = `DELETE FROM ${target} WHERE workspace_id = ? AND ${predicate}`;
  return {
    sql,
    params,
    receipt: erasureReceipt({
      sink: "snowflake_sink",
      workspaceId,
      target,
      personKeyHashes: hashes,
      ...(cleanEventIds.length > 0 ? { eventIdHashes: erasureEventIdHashes(workspaceId, cleanEventIds) } : {}),
      ...(allReceiptInsertIds.length > 0 ? { insertIds: allReceiptInsertIds } : {}),
      ...(receivedBefore ? { receivedBefore } : {}),
      sql,
      requestedAt,
    }),
  };
}
