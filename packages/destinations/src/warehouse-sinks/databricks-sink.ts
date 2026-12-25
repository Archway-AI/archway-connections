// Databricks SQL warehouse event sink: one parameterized MERGE per batch through the Statement Execution API.
// Facts, from docs.databricks.com/api/workspace/statementexecution:
//   POST https://{host}/api/2.0/sql/statements with { statement, warehouse_id, catalog, schema, parameters: [{ name, value, type }], wait_timeout, on_wait_timeout }.
//   `:name` markers take `parameters`. wait_timeout is "0s" or 5s..50s; with on_wait_timeout CONTINUE a slow statement comes back PENDING or RUNNING.
//   GET /api/2.0/sql/statements/{statement_id} polls it; POST .../{statement_id}/cancel stops it. status.state is PENDING, RUNNING, SUCCEEDED,
//   FAILED, CANCELED or CLOSED; a FAILED statement carries status.error { error_code, message }. HTTP errors answer { error_code, message }.
//   Auth: `Authorization: Bearer <token>`: a personal access token, or an OAuth M2M token from POST https://{host}/oidc/v1/token
//   (client_credentials, scope all-apis, HTTP Basic client_id:client_secret).
// The whole batch travels as ONE bound STRING (a JSON array) that the statement reads with from_json. The statement text holds only checked
// identifiers and fixed types, so no event value can change it. The MERGE keeps one row per (workspace_id, insert_id) and replaces it only with a
// higher row_version, so a retry changes nothing: a timeout, a conflict or a lost answer is simply retried.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as sleepMs } from "node:timers/promises";
import { createPinnedFetch, failAll, httpError, isBlockedHostname, okAll, request, resolvePublicDns } from "@archwayai/connections-sdk";
import type { DeliveryError, DestinationAdapter, DnsLookupFn, ErrorClass, HttpRecord, HttpResult, MappedItem, SendContext, SendResult } from "@archwayai/connections-sdk";
import { z } from "zod";
import { batchToken, classifyWarehouseError, dryRun, erasureEventIdHashes, erasureEventIds, erasureHashes, erasureInsertIds, mapWarehouseRow, parseJsonObject, sinkScrubber, WAREHOUSE_SCHEMA_VERSION } from "./common.ts";
import type { ColumnKind, WarehouseErasureReceipt, WarehouseErasureSqlOptions, WarehouseEventRow } from "./common.ts";
import { openTableColumns } from "./parquet-writer.ts";
import type { OpenTableColumn } from "./parquet-writer.ts";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Unity Catalog names written into the statement text. Quoted with backticks too, so reserved words such as `default` work. */
export const DATABRICKS_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/;
const WAREHOUSE_ID = /^[A-Za-z0-9]{8,64}$/;
const STATEMENT_ID = /^[A-Za-z0-9-]{1,128}$/;

/** Why a workspace host may not be used, or undefined. An origin only: https, port 443, a public DNS name, no credentials, path or query. */
export function databricksHostProblem(host: string): string | undefined {
  let u: URL;
  try {
    u = new URL(host);
  } catch {
    return "host is not a valid https url";
  }
  if (u.protocol !== "https:") return "host must be https";
  if (u.username || u.password) return "host must not embed credentials";
  if (u.search || u.hash || (u.pathname !== "/" && u.pathname !== "") || host.includes("?") || host.includes("#")) return "host must be an origin only, with no path, query or fragment";
  if (u.port && u.port !== "443") return "host must use port 443";
  const hostname = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) return "host must be a DNS name, not an IP address";
  if (isBlockedHostname(hostname) || !hostname.includes(".")) return `host ${hostname} is private or reserved`;
  return undefined;
}

export const databricksSinkConfig = z.object({
  host: z.string().max(300).superRefine((h, ctx) => {
    const problem = databricksHostProblem(h);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  }),
  warehouseId: z.string().regex(WAREHOUSE_ID),
  catalog: z.string().regex(DATABRICKS_IDENTIFIER),
  schema: z.string().regex(DATABRICKS_IDENTIFIER),
  table: z.string().regex(DATABRICKS_IDENTIFIER).default("events"),
  tableFormat: z.enum(["delta", "iceberg"]).default("delta"),
  /** MERGE WITH SCHEMA EVOLUTION: a column the warehouse rows gain is added to the table on the next batch. */
  autoEvolveSchema: z.boolean().default(false),
  timeoutMs: z.number().int().min(5_000).max(300_000).default(30_000),
});
export type DatabricksSinkConfig = z.infer<typeof databricksSinkConfig>;
type TableRef = Pick<DatabricksSinkConfig, "catalog" | "schema" | "table">;

const quoted = (c: TableRef): string => {
  if (![c.catalog, c.schema, c.table].every((n) => DATABRICKS_IDENTIFIER.test(n))) throw new Error("invalid Databricks catalog, schema or table name");
  return `\`${c.catalog}\`.\`${c.schema}\`.\`${c.table}\``;
};

/** The statements endpoint, from a checked host. */
export function databricksStatementsUrl(host: string): string {
  const problem = databricksHostProblem(host);
  if (problem) throw new Error(problem);
  return `${new URL(host).origin}/api/2.0/sql/statements`;
}

/**
 * Resolves the workspace host, checks every A/AAAA record is a public unicast address, and returns a fetch pinned to those addresses,
 * so DNS rebinding cannot point the token at a private or metadata host.
 */
export async function resolveDatabricksFetch(host: string, lookupFn?: DnsLookupFn): Promise<{ ok: true; fetch: typeof fetch & { close?: () => void } } | { ok: false; error: DeliveryError }> {
  const problem = databricksHostProblem(host);
  if (problem) return { ok: false, error: { message: problem, code: "url_not_allowed" } };
  const hostname = new URL(host).hostname;
  const resolved = await resolvePublicDns(hostname, lookupFn);
  if (!resolved.ok) {
    return resolved.kind === "lookup_failed"
      ? { ok: false, error: { message: `Databricks host ${resolved.error}`, network: true, ambiguous: false } }
      : { ok: false, error: { message: `Databricks host ${resolved.error}`, code: "url_not_allowed" } };
  }
  return { ok: true, fetch: createPinnedFetch(hostname, resolved.addresses) };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// SQL

const DATABRICKS_TYPES: Record<ColumnKind, string> = { string: "STRING", int64: "BIGINT", timestamp: "TIMESTAMP", string_array: "ARRAY<STRING>", json: "STRING" };

export type DatabricksParameter = { name: string; value: string; type: "STRING" };
export type DatabricksStatement = { sql: string; parameters: DatabricksParameter[] };

/** The events table in Unity Catalog, Delta or managed Iceberg, clustered by workspace and time. */
export function databricksEventsTableDdl(config: TableRef & Pick<DatabricksSinkConfig, "tableFormat">, extraColumns: readonly OpenTableColumn[] = []): string {
  const columns = openTableColumns(extraColumns).map((c) => `  \`${c.name}\` ${DATABRICKS_TYPES[c.kind]}${c.required ? " NOT NULL" : ""}`);
  const properties = config.tableFormat === "delta"
    ? `TBLPROPERTIES ('delta.columnMapping.mode' = 'name', 'delta.minReaderVersion' = '2', 'delta.minWriterVersion' = '5', 'archway.schema_version' = '${WAREHOUSE_SCHEMA_VERSION}')`
    : `TBLPROPERTIES ('archway.schema_version' = '${WAREHOUSE_SCHEMA_VERSION}')`;
  return [
    `CREATE TABLE IF NOT EXISTS ${quoted(config)} (`,
    columns.join(",\n"),
    ")",
    config.tableFormat === "delta" ? "USING DELTA" : "USING ICEBERG",
    "CLUSTER BY (`workspace_id`, `occurred_at`)",
    properties,
  ].join("\n");
}

/** `ALTER TABLE ... ADD COLUMNS` for new nullable columns. Throws on an empty list, a bad or identity-shaped name, a taken name or a required column. */
export function databricksSchemaEvolutionSql(config: TableRef, addedColumns: readonly OpenTableColumn[]): string {
  if (addedColumns.length === 0) throw new Error("no columns to add");
  const checked = openTableColumns(addedColumns).slice(-addedColumns.length);
  return `ALTER TABLE ${quoted(config)} ADD COLUMNS (${checked.map((c) => `\`${c.name}\` ${DATABRICKS_TYPES[c.kind]}`).join(", ")})`;
}

/**
 * The MERGE for one batch. The statement text depends only on the table, the columns and `autoEvolveSchema`; the rows, sorted by insert_id
 * and cut to the known columns, are the one `:rows` parameter. Keeps the highest row_version per (workspace_id, insert_id).
 */
export function databricksMergeSql(
  config: TableRef & Pick<DatabricksSinkConfig, "autoEvolveSchema">,
  rows: readonly (WarehouseEventRow & Readonly<Record<string, unknown>>)[],
  extraColumns: readonly OpenTableColumn[] = [],
): DatabricksStatement {
  if (rows.length === 0) throw new Error("a MERGE needs at least one row");
  const columns = openTableColumns(extraColumns);
  const names = columns.map((c) => c.name);
  const shape = `ARRAY<STRUCT<${columns.map((c) => `\`${c.name}\`: ${DATABRICKS_TYPES[c.kind]}`).join(", ")}>>`;
  const evolve = Boolean(config.autoEvolveSchema);
  const sql = [
    `MERGE ${evolve ? "WITH SCHEMA EVOLUTION " : ""}INTO ${quoted(config)} AS t`,
    "USING (",
    `  SELECT * FROM inline(from_json(:rows, '${shape}'))`,
    "  QUALIFY ROW_NUMBER() OVER (PARTITION BY `workspace_id`, `insert_id` ORDER BY `row_version` DESC) = 1",
    ") AS s",
    "ON t.`workspace_id` = s.`workspace_id` AND t.`insert_id` = s.`insert_id`",
    `WHEN MATCHED AND s.\`row_version\` > t.\`row_version\` THEN UPDATE SET ${evolve ? "*" : names.map((n) => `t.\`${n}\` = s.\`${n}\``).join(", ")}`,
    `WHEN NOT MATCHED THEN INSERT ${evolve ? "*" : `(${names.map((n) => `\`${n}\``).join(", ")}) VALUES (${names.map((n) => `s.\`${n}\``).join(", ")})`}`,
  ].join("\n");
  const sorted = [...rows].sort((a, b) => (a.insert_id < b.insert_id ? -1 : a.insert_id > b.insert_id ? 1 : 0));
  const value = JSON.stringify(sorted.map((r) => Object.fromEntries(names.map((n) => [n, r[n] ?? null]))));
  return { sql, parameters: [{ name: "rows", value, type: "STRING" }] };
}

/** `erasureReceipt` from common.ts, for a sink type common.ts does not list yet. Same fields, same digest layout, so `verifyErasureReceipt` accepts it. */
export type DatabricksErasureReceipt = Omit<WarehouseErasureReceipt, "sink"> & { sink: "databricks_sink" };

const receiptDigest = (r: Omit<DatabricksErasureReceipt, "receipt_id">): string =>
  sha256(JSON.stringify(
    r.insert_ids !== undefined
      ? [r.kind, r.sink, r.workspace_id, r.target, r.person_key_hashes, r.statement_sha256, r.requested_at, r.event_id_hashes ?? null, r.received_before ?? null, r.insert_ids]
      : r.received_before !== undefined
        ? [r.kind, r.sink, r.workspace_id, r.target, r.person_key_hashes, r.statement_sha256, r.requested_at, r.event_id_hashes ?? null, r.received_before]
        : r.event_id_hashes !== undefined
          ? [r.kind, r.sink, r.workspace_id, r.target, r.person_key_hashes, r.statement_sha256, r.requested_at, r.event_id_hashes]
          : [r.kind, r.sink, r.workspace_id, r.target, r.person_key_hashes, r.statement_sha256, r.requested_at],
  ));

export function databricksErasureReceipt(o: {
  workspaceId: string;
  target: string;
  personKeyHashes: readonly string[];
  eventIdHashes?: readonly string[];
  insertIds?: readonly string[];
  receivedBefore?: Date;
  sql: string;
  requestedAt: Date;
}): DatabricksErasureReceipt {
  const eventIdHashes = o.eventIdHashes && o.eventIdHashes.length > 0 ? [...new Set(o.eventIdHashes)].sort() : undefined;
  const insertIds = o.insertIds && o.insertIds.length > 0 ? [...new Set(o.insertIds)].sort() : undefined;
  if (o.receivedBefore !== undefined && Number.isNaN(o.receivedBefore.getTime())) {
    throw new Error("erasure receivedBefore must be a valid Date");
  }
  const receivedBefore = o.receivedBefore ? o.receivedBefore.toISOString() : undefined;
  const body: Omit<DatabricksErasureReceipt, "receipt_id"> = {
    kind: "archway.warehouse_erasure.v1",
    sink: "databricks_sink",
    workspace_id: o.workspaceId,
    target: o.target,
    person_key_hashes: [...new Set(o.personKeyHashes)].sort(),
    ...(eventIdHashes ? { event_id_hashes: eventIdHashes } : {}),
    ...(insertIds ? { insert_ids: insertIds } : {}),
    ...(receivedBefore ? { received_before: receivedBefore } : {}),
    statement_sha256: sha256(o.sql),
    requested_at: o.requestedAt.toISOString(),
  };
  return { ...body, receipt_id: receiptDigest(body) };
}

export const verifyDatabricksErasureReceipt = (r: DatabricksErasureReceipt): boolean => {
  const { receipt_id, ...body } = r;
  return r.kind === "archway.warehouse_erasure.v1" && r.sink === "databricks_sink" && receipt_id === receiptDigest(body);
};

/** The DELETE for one person's rows in one workspace, with named parameters only, and its receipt. */
export function databricksErasureSql(
  config: TableRef,
  workspaceId: string,
  personKeyList: readonly string[],
  requestedAt: Date = new Date(),
  eventIdList: readonly string[] = [],
  receivedBefore?: Date,
  options?: WarehouseErasureSqlOptions,
): DatabricksStatement & { receipt: DatabricksErasureReceipt } {
  if (receivedBefore !== undefined && Number.isNaN(receivedBefore.getTime())) {
    throw new Error("erasure receivedBefore must be a valid Date");
  }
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
      ? "size(array_except(coalesce(person_key_hashes, array()), from_json(:allowed_person_key_hashes, 'ARRAY<STRING>'))) = 0"
      : "size(coalesce(person_key_hashes, array())) = 0"
    : undefined;
  const wrapGuards = (base: string, guards: readonly (string | undefined)[]): string => {
    const parts = [base, ...guards.filter((g): g is string => Boolean(g))];
    return parts.length > 1 ? `(${parts.join(" AND ")})` : base;
  };
  const rawHashClause = "arrays_overlap(person_key_hashes, from_json(:person_key_hashes, 'ARRAY<STRING>'))";
  const hashClause = hashes.length > 0
    ? (receivedBefore
      ? `(${rawHashClause} AND received_at <= CAST(:received_before AS TIMESTAMP) AND occurred_at <= CAST(:received_before AS TIMESTAMP))`
      : rawHashClause)
    : undefined;
  const insertClause = cleanInsertIds.length > 0
    ? wrapGuards("array_contains(from_json(:insert_ids, 'ARRAY<STRING>'), insert_id)", [
      receivedBefore ? "occurred_at <= CAST(:received_before AS TIMESTAMP)" : undefined,
      browserOnly ? "trust < 2" : undefined,
      ownershipClause,
    ])
    : undefined;
  const serverInsertClause = cleanServerInsertIds.length > 0
    ? wrapGuards("array_contains(from_json(:server_insert_ids, 'ARRAY<STRING>'), insert_id)", [
      receivedBefore ? "occurred_at <= CAST(:received_before AS TIMESTAMP)" : undefined,
      "trust >= 2",
      ownershipClause,
    ])
    : undefined;
  const eventClause = cleanEventIds.length > 0
    ? wrapGuards("array_contains(from_json(:event_ids, 'ARRAY<STRING>'), event_id)", [
      receivedBefore ? "occurred_at <= CAST(:received_before AS TIMESTAMP)" : undefined,
      keepOtherPeople || browserOnly ? "trust < 2" : undefined,
      ownershipClause,
    ])
    : undefined;
  const clauses = [hashClause, insertClause, serverInsertClause, eventClause].filter((c): c is string => Boolean(c));
  const predicate = clauses.length > 1 ? `(${clauses.join(" OR ")})` : clauses[0]!;
  const sql = `DELETE FROM ${quoted(config)} WHERE workspace_id = :workspace_id AND ${predicate}`;
  const parameters: DatabricksParameter[] = [
    { name: "workspace_id", value: workspaceId, type: "STRING" },
    ...(hashes.length > 0 ? [{ name: "person_key_hashes", value: JSON.stringify(hashes), type: "STRING" as const }] : []),
    ...(receivedBefore && clauses.length > 0 ? [{ name: "received_before", value: receivedBefore.toISOString(), type: "STRING" as const }] : []),
    ...(cleanInsertIds.length > 0 ? [{ name: "insert_ids", value: JSON.stringify(cleanInsertIds), type: "STRING" as const }] : []),
    ...(cleanServerInsertIds.length > 0 ? [{ name: "server_insert_ids", value: JSON.stringify(cleanServerInsertIds), type: "STRING" as const }] : []),
    ...(cleanEventIds.length > 0 ? [{ name: "event_ids", value: JSON.stringify(cleanEventIds), type: "STRING" as const }] : []),
    ...(keepOtherPeople && hasExplicit && allowedHashes.length > 0
      ? [{ name: "allowed_person_key_hashes", value: JSON.stringify(allowedHashes), type: "STRING" as const }]
      : []),
  ];
  const target = `${config.catalog}.${config.schema}.${config.table}`;
  return {
    sql,
    parameters,
    receipt: databricksErasureReceipt({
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

// ---------------------------------------------------------------------------------------------------------------------------------
// Auth

type CachedToken = { token: string; expiresAtMs: number };
/** Per injected fetch, so each test's fake has its own cache; production's one global fetch shares tokens across batches. */
const tokenCaches = new WeakMap<typeof fetch, Map<string, CachedToken>>();
const MAX_CACHED_TOKENS = 256;

type DatabricksToken = { token?: string; basic?: string; record?: HttpRecord; error?: DeliveryError; cacheKey?: string };

/** A personal access token as given, or an OAuth M2M token for a service principal, cached until a minute before it expires. */
async function databricksToken(origin: string, ctx: SendContext<DatabricksSinkConfig>, fetchFn: typeof fetch): Promise<DatabricksToken> {
  const { personal_access_token, client_id, client_secret } = ctx.credentials;
  if (personal_access_token) return { token: personal_access_token };
  if (!client_id || !client_secret) return { error: { message: "set personal_access_token, or client_id and client_secret of a service principal", code: "missing_credentials" } };
  const cacheKey = sha256(JSON.stringify([origin, client_id, client_secret]));
  let cache = tokenCaches.get(ctx.fetch);
  if (!cache) tokenCaches.set(ctx.fetch, (cache = new Map()));
  const nowMs = ctx.now.getTime();
  const hit = cache.get(cacheKey);
  if (hit && nowMs < hit.expiresAtMs) return { token: hit.token, cacheKey };
  const basic = `Basic ${Buffer.from(`${client_id}:${client_secret}`).toString("base64")}`;
  const r = await request({
    fetch: fetchFn, method: "POST", url: `${origin}/oidc/v1/token`,
    headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    rawBody: new URLSearchParams({ grant_type: "client_credentials", scope: "all-apis" }).toString(),
    summary: { grant_type: "client_credentials", scope: "all-apis" }, excerptChars: 0, timeoutMs: 15_000, signal: ctx.signal,
  });
  if (r.error) return { basic, record: r.record, error: r.error };
  const body = parseJsonObject(r.text);
  const token = typeof body?.access_token === "string" ? body.access_token : undefined;
  if (r.status === 200 && token) {
    const ttl = Math.min(3_540_000, (typeof body?.expires_in === "number" ? body.expires_in : 3600) * 1000 - 60_000);
    if (ttl > 0) {
      if (cache.size >= MAX_CACHED_TOKENS) cache.delete(cache.keys().next().value!);
      cache.set(cacheKey, { token, expiresAtMs: nowMs + ttl });
    }
    return { token, basic, record: r.record, cacheKey };
  }
  const code = typeof body?.error === "string" ? body.error.slice(0, 64) : undefined;
  r.record.responseExcerpt = code ?? "";
  // A wrong or revoked client answers 400 or 401: park the destination either way.
  const status = code === "invalid_client" || code === "unauthorized_client" ? 401 : r.status;
  return { basic, record: r.record, error: { message: `token endpoint HTTP ${r.status}${code ? `: ${code}` : ""}`, status, code } };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Statement errors

/** Statement error classes (the `[CLASS]` that opens a Databricks error message) and the code each becomes. Any other class drops the batch. */
const STATEMENT_ERRORS: readonly { match: RegExp; code: string }[] = [
  // Another writer committed first: the MERGE is safe to run again.
  { match: /^(?:DELTA_CONCURRENT_|CONCURRENT_|DELTA_METADATA_CHANGED|DELTA_PROTOCOL_CHANGED)/, code: "statement_conflict" },
  // The table, a column or a grant is missing: a settings problem no retry fixes, so the destination is parked.
  { match: /^(?:TABLE_OR_VIEW_NOT_FOUND|SCHEMA_NOT_FOUND|CATALOG_NOT_FOUND|UNRESOLVED_COLUMN|INSUFFICIENT_PERMISSIONS|PERMISSION_DENIED|DELTA_MERGE_UNRESOLVED_EXPRESSION|DELTA_MISSING_COLUMN|DELTA_FAILED_TO_MERGE_FIELDS)/, code: "config_invalid" },
];

/** What each code this sink sets means to the worker. Codes not listed fall through to `classifyWarehouseError`. */
const CODE_CLASS = new Map<string, ErrorClass>([
  ["statement_pending", "retry"],
  ["statement_timeout", "retry"],
  ["statement_conflict", "retry"],
  ["statement_canceled", "retry"],
  ["statement_failed", "drop"],
]);

export const classifyDatabricksError = (error: DeliveryError): ErrorClass => (error.code ? CODE_CLASS.get(error.code) : undefined) ?? classifyWarehouseError(error);

/** The error class and code only: a Databricks message can quote the statement or a bound value. */
function statementError(raw: unknown): DeliveryError {
  const e = raw && typeof raw === "object" ? (raw as { error_code?: unknown; message?: unknown }) : {};
  const errorCode = typeof e.error_code === "string" ? e.error_code.slice(0, 64) : undefined;
  const errorClass = typeof e.message === "string" ? /^\s*\[([A-Z][A-Z0-9_]*(?:\.[A-Z0-9_]+)?)\]/.exec(e.message)?.[1] : undefined;
  const code = (errorClass && STATEMENT_ERRORS.find((s) => s.match.test(errorClass))?.code) ?? "statement_failed";
  return { message: `statement FAILED${errorCode ? ` ${errorCode}` : ""}${errorClass ? ` [${errorClass}]` : ""}`, code };
}

function httpFailure(res: HttpResult): DeliveryError {
  const body = parseJsonObject(res.text);
  const errorCode = typeof body?.error_code === "string" ? body.error_code.slice(0, 64) : undefined;
  res.record.responseExcerpt = errorCode ?? "";
  // A warehouse id that names nothing is a settings problem.
  const code = res.status === 404 && errorCode === "RESOURCE_DOES_NOT_EXIST" ? "config_invalid" : errorCode;
  return { ...httpError(res, code), message: `HTTP ${res.status}${errorCode ? ` ${errorCode}` : ""}` };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Send

export type DatabricksSinkDeps = {
  /** Waits between polls. Default: a real timer that stops on abort. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Milliseconds on a monotonic clock. Default: performance.now. */
  clock?: () => number;
  /** DNS for the SSRF check when sending with the global fetch. Default: the system resolver. */
  lookup?: DnsLookupFn;
};

const POLL_FIRST_MS = 250;
const POLL_MAX_MS = 2_000;
const STATE = /^(?:PENDING|RUNNING|SUCCEEDED|FAILED|CANCELED|CLOSED)$/;

type Statement = { id?: string; state?: string; error?: unknown };
const parseStatement = (text: string): Statement => {
  const body = parseJsonObject(text);
  const status = body?.status && typeof body.status === "object" ? (body.status as Record<string, unknown>) : undefined;
  return {
    id: typeof body?.statement_id === "string" && STATEMENT_ID.test(body.statement_id) ? body.statement_id : undefined,
    state: typeof status?.state === "string" && STATE.test(status.state) ? status.state : undefined,
    error: status?.error,
  };
};

function makeSend(deps: DatabricksSinkDeps) {
  const sleep = deps.sleep ?? ((ms: number, signal?: AbortSignal) => sleepMs(ms, undefined, { signal }));
  const clock = deps.clock ?? (() => performance.now());

  return async function send(items: MappedItem[], ctx: SendContext<DatabricksSinkConfig>): Promise<SendResult> {
    if (items.length === 0) return { http: [], outcomes: [] };
    const config = ctx.config;
    let url: string;
    let statement: DatabricksStatement;
    try {
      url = databricksStatementsUrl(config.host);
    } catch (e) {
      return { http: [], outcomes: failAll(items.length, { message: (e as Error).message, code: "url_not_allowed" }) };
    }
    try {
      statement = databricksMergeSql(config, items.map((i) => i.item as WarehouseEventRow));
    } catch (e) {
      return { http: [], outcomes: failAll(items.length, { message: (e as Error).message, code: "config_invalid" }) };
    }
    const rows = items.map((i) => i.item as WarehouseEventRow);
    const summary = { table: `${config.catalog}.${config.schema}.${config.table}`, format: config.tableFormat, rows: rows.length, batch_token: batchToken(rows) };
    if (ctx.testMode) return dryRun(items.length, { method: "POST", url, request: summary });

    let fetchFn: typeof fetch & { close?: () => void } = ctx.fetch;
    if (ctx.fetch === globalThis.fetch) {
      const pinned = await resolveDatabricksFetch(config.host, deps.lookup);
      if (!pinned.ok) return { http: [], outcomes: failAll(items.length, pinned.error) };
      fetchFn = pinned.fetch;
    }
    const http: HttpRecord[] = [];
    const derived: (string | undefined)[] = [];
    const finish = (outcomes: SendResult["outcomes"]): SendResult => sinkScrubber(ctx.credentials, derived)({ http, outcomes });
    const fail = (error: DeliveryError) => finish(failAll(items.length, error));

    try {
      const origin = new URL(config.host).origin;
      const auth = await databricksToken(origin, ctx, fetchFn);
      derived.push(auth.token, auth.basic);
      if (auth.record) http.push(auth.record);
      if (!auth.token) return fail(auth.error ?? { message: "no access token", code: "missing_credentials" });
      const headers = { authorization: `Bearer ${auth.token}`, accept: "application/json" };
      const forgetOn401 = (status: number | undefined) => {
        if (status === 401 && auth.cacheKey) tokenCaches.get(ctx.fetch)?.delete(auth.cacheKey);
      };

      const deadline = clock() + config.timeoutMs;
      const waitSeconds = Math.min(10, Math.floor(config.timeoutMs / 2000));
      const submitted = await request({
        fetch: fetchFn, method: "POST", url, headers,
        json: {
          statement: statement.sql, warehouse_id: config.warehouseId, catalog: config.catalog, schema: config.schema, parameters: statement.parameters,
          wait_timeout: waitSeconds >= 5 ? `${waitSeconds}s` : "0s", on_wait_timeout: "CONTINUE", disposition: "INLINE", format: "JSON_ARRAY",
        },
        summary, excerptChars: 0, timeoutMs: config.timeoutMs, signal: ctx.signal,
      });
      http.push(submitted.record);
      if (submitted.error) return fail(submitted.error);
      if (submitted.status !== 200) {
        forgetOn401(submitted.status);
        return fail(httpFailure(submitted));
      }
      let current = parseStatement(submitted.text);
      if (!current.state) return fail({ message: "Statement API answered without a statement state", code: "statement_pending" });
      submitted.record.responseExcerpt = current.state;

      let delay = POLL_FIRST_MS;
      while (current.state === "PENDING" || current.state === "RUNNING") {
        if (!current.id) return fail({ message: "Statement API answered without a statement id", code: "statement_pending" });
        if (clock() + delay >= deadline) {
          const cancel = await request({ fetch: fetchFn, method: "POST", url: `${url}/${current.id}/cancel`, headers, summary: { cancel: true }, excerptChars: 0, timeoutMs: 10_000, signal: ctx.signal });
          http.push(cancel.record);
          return fail({ message: `statement still ${current.state} after ${config.timeoutMs} ms; canceled, and the MERGE is safe to run again`, code: "statement_timeout" });
        }
        try {
          await sleep(delay, ctx.signal);
        } catch {
          return fail({ message: "send aborted while the statement was running", network: true, ambiguous: true });
        }
        delay = Math.min(delay * 2, POLL_MAX_MS);
        const polled = await request({ fetch: fetchFn, method: "GET", url: `${url}/${current.id}`, headers, summary: { poll: true }, excerptChars: 0, timeoutMs: 15_000, signal: ctx.signal });
        http.push(polled.record);
        if (polled.error) return fail(polled.error);
        if (polled.status !== 200) {
          forgetOn401(polled.status);
          return fail(httpFailure(polled));
        }
        const next = parseStatement(polled.text);
        polled.record.responseExcerpt = next.state ?? "";
        if (!next.state) return fail({ message: "Statement API answered without a statement state", code: "statement_pending" });
        current = { ...next, id: next.id ?? current.id };
      }
      if (current.state === "SUCCEEDED") return finish(okAll(items.length));
      if (current.state === "FAILED") {
        const error = statementError(current.error);
        http.at(-1)!.responseExcerpt = error.message;
        return fail(error);
      }
      return fail({ message: `statement ${current.state}; the MERGE is safe to run again`, code: "statement_canceled" });
    } finally {
      fetchFn.close?.();
    }
  };
}

/** The sink with injected timing and DNS, for tests. */
export function createDatabricksSinkAdapter(deps: DatabricksSinkDeps = {}): DestinationAdapter<DatabricksSinkConfig> {
  return {
    type: "databricks_sink",
    label: "Databricks SQL Event Sink (Delta / Iceberg)",
    category: "analytics",
    limits: { maxBatchSize: 500, requestsPerSecond: 5 },
    credentialKeys: ["personal_access_token", "client_id", "client_secret"],
    configSchema: databricksSinkConfig,
    configProblem: (config) => databricksHostProblem(config.host),
    map: (event, ctx) => mapWarehouseRow(event, ctx.now),
    send: makeSend(deps),
    classify: classifyDatabricksError,
  };
}

export const databricksSinkAdapter: DestinationAdapter<DatabricksSinkConfig> = createDatabricksSinkAdapter();
