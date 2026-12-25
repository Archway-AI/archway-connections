// BigQuery event sink: one `tabledata.insertAll` streaming insert per batch.
// Facts, from cloud.google.com/bigquery/docs/reference/rest/v2/tabledata/insertAll and .../streaming-data-into-bigquery:
//   POST https://bigquery.googleapis.com/bigquery/v2/projects/{projectId}/datasets/{datasetId}/tables/{tableId}/insertAll
//   Body: { skipInvalidRows, ignoreUnknownValues, rows: [{ insertId, json }] }. insertId deduplicates on a best-effort basis for about a minute.
//   A 200 can still carry insertErrors: [{ index, errors: [{ reason, location, message }] }]. With skipInvalidRows the other rows are stored,
//   so only the rows named there fail. A row with reason `stopped` was valid but not stored because another row failed.
//   Rate and quota errors come back as 403 with reason rateLimitExceeded or quotaExceeded: they are retried, not parked.
//   Auth: an OAuth bearer token with the bigquery.insertdata or bigquery scope.
// insertId is best-effort, so a duplicate can still land. Readers keep the highest row_version per (workspace_id, event_id); docs/warehouse-sinks.md has the query.
import { failAll, httpError, okAll, request } from "@archwayai/connections-sdk";
import type { DeliveryError, DestinationAdapter, ItemOutcome, MappedItem, SendContext, SendResult } from "@archwayai/connections-sdk";
import { z } from "zod";
import {
  batchToken, classifyWarehouseError, dryRun, erasureEventIdHashes, erasureEventIds, erasureHashes, erasureInsertIds, erasureReceipt, forgetGoogleToken, googleAccessToken, mapWarehouseRow, parseJsonObject, sinkScrubber, WAREHOUSE_COLUMNS,
} from "./common.ts";
import type { ColumnKind, WarehouseErasure, WarehouseErasureSqlOptions, WarehouseEventRow } from "./common.ts";

export const BIGQUERY_PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const BIGQUERY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,1023}$/;
const BIGQUERY_SCOPE = "https://www.googleapis.com/auth/bigquery.insertdata";

export const bigQuerySinkConfig = z.object({
  projectId: z.string().regex(BIGQUERY_PROJECT_ID),
  datasetId: z.string().regex(BIGQUERY_NAME),
  tableId: z.string().regex(BIGQUERY_NAME).default("events"),
});
export type BigQuerySinkConfig = z.infer<typeof bigQuerySinkConfig>;

export const bigQueryInsertAllUrl = (c: BigQuerySinkConfig): string =>
  `https://bigquery.googleapis.com/bigquery/v2/projects/${c.projectId}/datasets/${c.datasetId}/tables/${c.tableId}/insertAll`;

/** Reasons a retry can fix. Anything else on a single row (`invalid`) is the row itself and is dropped. */
const RETRY_REASONS = new Set(["stopped", "backendError", "internalError", "timeout", "rateLimitExceeded", "quotaExceeded"]);

type InsertError = { index?: unknown; errors?: unknown };

/** One outcome per row: ok unless insertErrors names the row. The reason a row failed for is the first that is not `stopped`. */
function rowOutcomes(count: number, insertErrors: InsertError[]): ItemOutcome[] {
  const outcomes: ItemOutcome[] = okAll(count);
  for (const e of insertErrors) {
    if (!Number.isSafeInteger(e.index) || (e.index as number) < 0 || (e.index as number) >= count) continue;
    const reasons = (Array.isArray(e.errors) ? e.errors : []).map((x) => (x as { reason?: unknown })?.reason).filter((r): r is string => typeof r === "string");
    const reason = reasons.find((r) => r !== "stopped") ?? reasons[0] ?? "invalid";
    outcomes[e.index as number] = { ok: false, error: { message: `BigQuery rejected the row: ${reason}`, code: reason } };
  }
  return outcomes;
}

async function send(items: MappedItem[], ctx: SendContext<BigQuerySinkConfig>): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const rows = items.map((i) => i.item as WarehouseEventRow);
  const url = bigQueryInsertAllUrl(ctx.config);
  const summary = { table: `${ctx.config.projectId}.${ctx.config.datasetId}.${ctx.config.tableId}`, rows: rows.length, batch_token: batchToken(rows) };
  if (ctx.testMode) return dryRun(items.length, { method: "POST", url, request: summary });
  const auth = await googleAccessToken(ctx, BIGQUERY_SCOPE);
  const scrub = sinkScrubber(ctx.credentials, [auth.token, auth.assertion]);
  const http = auth.record ? [auth.record] : [];
  if (!auth.token) return scrub({ http, outcomes: failAll(items.length, auth.error ?? { message: "no access token", code: "missing_credentials" }) });
  const res = await request({
    fetch: ctx.fetch, method: "POST", url,
    headers: { authorization: `Bearer ${auth.token}` },
    json: { skipInvalidRows: true, ignoreUnknownValues: false, rows: rows.map((r) => ({ insertId: r.insert_id, json: r })) },
    summary, excerptChars: 0, timeoutMs: 30_000, signal: ctx.signal,
  });
  http.push(res.record);
  if (res.error) return scrub({ http, outcomes: failAll(items.length, res.error) });
  const body = parseJsonObject(res.text);
  if (res.status !== undefined && res.status >= 200 && res.status < 300) {
    const insertErrors = Array.isArray(body?.insertErrors) ? (body.insertErrors as InsertError[]) : [];
    res.record.responseExcerpt = insertErrors.length ? `insertErrors: ${insertErrors.length}` : "";
    return scrub({ http, outcomes: rowOutcomes(items.length, insertErrors) });
  }
  // The message can quote a value from the request, so only the reason is kept.
  const first = (body?.error as { errors?: { reason?: unknown }[] } | undefined)?.errors?.[0]?.reason;
  const reason = typeof first === "string" ? first : undefined;
  res.record.responseExcerpt = reason ?? "";
  if (res.status === 401) forgetGoogleToken(ctx, BIGQUERY_SCOPE);
  const error: DeliveryError = { ...httpError(res, reason), message: `HTTP ${res.status}${reason ? ` ${reason}` : ""}` };
  return scrub({ http, outcomes: failAll(items.length, error) });
}

function classify(error: DeliveryError) {
  if (error.code && RETRY_REASONS.has(error.code)) return "retry" as const;
  // A row-level rejection has no HTTP status of its own: the request succeeded and this one row is bad.
  if (error.status === undefined && !error.network && error.code && error.code !== "missing_credentials" && error.code !== "invalid_credentials") return "drop" as const;
  return classifyWarehouseError(error);
}

export const bigQuerySinkAdapter: DestinationAdapter<BigQuerySinkConfig> = {
  type: "bigquery_sink",
  label: "BigQuery Event Sink",
  category: "analytics",
  // Google recommends about 500 rows per insertAll request.
  limits: { maxBatchSize: 500, requestsPerSecond: 10 },
  credentialKeys: ["client_email", "private_key", "private_key_id", "access_token"],
  configSchema: bigQuerySinkConfig,
  map: (event, ctx) => mapWarehouseRow(event, ctx.now),
  send,
  classify,
};

// ---------------------------------------------------------------------------------------------------------------------------------
// DDL and erasure

const BIGQUERY_TYPES: Record<ColumnKind, string> = { string: "STRING", int64: "INT64", timestamp: "TIMESTAMP", string_array: "ARRAY<STRING>", json: "STRING" };

function bigQueryTable(projectId: string, datasetId: string, tableId: string): string {
  if (!BIGQUERY_PROJECT_ID.test(projectId) || !BIGQUERY_NAME.test(datasetId) || !BIGQUERY_NAME.test(tableId)) throw new Error("invalid BigQuery project, dataset or table name");
  return `\`${projectId}.${datasetId}.${tableId}\``;
}

/** The events table: partitioned by day of occurred_at, clustered by workspace and event name. Arrays are REPEATED, which BigQuery never marks NOT NULL. */
export function bigQueryEventsTableDdl(projectId: string, datasetId: string, tableId: string): string {
  const columns = WAREHOUSE_COLUMNS.map((c) => `  ${c.name} ${BIGQUERY_TYPES[c.kind]}${c.required && c.kind !== "string_array" ? " NOT NULL" : ""}`);
  return [
    `CREATE TABLE IF NOT EXISTS ${bigQueryTable(projectId, datasetId, tableId)} (`,
    columns.join(",\n"),
    ")",
    "PARTITION BY DATE(occurred_at)",
    "CLUSTER BY workspace_id, event_name",
    `OPTIONS (description = "Archway Connections events, warehouse schema v1")`,
  ].join("\n");
}

export type BigQueryQueryParameter =
  | { name: string; parameterType: { type: "STRING" }; parameterValue: { value: string } }
  | { name: string; parameterType: { type: "TIMESTAMP" }; parameterValue: { value: string } }
  | { name: string; parameterType: { type: "ARRAY"; arrayType: { type: "STRING" } }; parameterValue: { arrayValues: { value: string }[] } };

/**
 * The DELETE for one person's rows in one workspace, with named parameters for `jobs.query` (`parameterMode: "NAMED"`). No value is in the SQL text.
 * BigQuery refuses DML on rows still in the streaming buffer (about the last 30 minutes): run it again after that window if it fails so.
 */
export function bigQueryErasureSql(
  projectId: string,
  datasetId: string,
  tableId: string,
  workspaceId: string,
  personKeyList: readonly string[],
  requestedAt: Date = new Date(),
  eventIdList: readonly string[] = [],
  receivedBefore?: Date,
  options?: WarehouseErasureSqlOptions,
): WarehouseErasure<BigQueryQueryParameter[]> {
  if (receivedBefore !== undefined && Number.isNaN(receivedBefore.getTime())) {
    throw new Error("erasure receivedBefore must be a valid Date");
  }
  const target = bigQueryTable(projectId, datasetId, tableId);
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
      ? "NOT EXISTS (SELECT 1 FROM UNNEST(person_key_hashes) AS k WHERE k NOT IN UNNEST(@allowed_person_key_hashes))"
      : "ARRAY_LENGTH(person_key_hashes) = 0"
    : undefined;
  const wrapGuards = (base: string, guards: readonly (string | undefined)[]): string => {
    const parts = [base, ...guards.filter((g): g is string => Boolean(g))];
    return parts.length > 1 ? `(${parts.join(" AND ")})` : base;
  };
  const rawHashClause = "EXISTS (SELECT 1 FROM UNNEST(person_key_hashes) AS k WHERE k IN UNNEST(@person_key_hashes))";
  const hashClause = hashes.length > 0
    ? (receivedBefore
      ? `(${rawHashClause} AND received_at <= @received_before AND occurred_at <= @received_before)`
      : rawHashClause)
    : undefined;
  const insertClause = cleanInsertIds.length > 0
    ? wrapGuards("insert_id IN UNNEST(@insert_ids)", [
      receivedBefore ? "occurred_at <= @received_before" : undefined,
      browserOnly ? "trust < 2" : undefined,
      ownershipClause,
    ])
    : undefined;
  const serverInsertClause = cleanServerInsertIds.length > 0
    ? wrapGuards("insert_id IN UNNEST(@server_insert_ids)", [
      receivedBefore ? "occurred_at <= @received_before" : undefined,
      "trust >= 2",
      ownershipClause,
    ])
    : undefined;
  const eventClause = cleanEventIds.length > 0
    ? wrapGuards("event_id IN UNNEST(@event_ids)", [
      receivedBefore ? "occurred_at <= @received_before" : undefined,
      keepOtherPeople || browserOnly ? "trust < 2" : undefined,
      ownershipClause,
    ])
    : undefined;
  const clauses = [hashClause, insertClause, serverInsertClause, eventClause].filter((c): c is string => Boolean(c));
  const predicate = clauses.length > 1 ? `(${clauses.join(" OR ")})` : clauses[0]!;
  const sql = `DELETE FROM ${target} WHERE workspace_id = @workspace_id AND ${predicate}`;
  const params: BigQueryQueryParameter[] = [
    { name: "workspace_id", parameterType: { type: "STRING" }, parameterValue: { value: workspaceId } },
    ...(hashes.length > 0
      ? [{ name: "person_key_hashes", parameterType: { type: "ARRAY" as const, arrayType: { type: "STRING" as const } }, parameterValue: { arrayValues: hashes.map((value) => ({ value })) } }]
      : []),
    ...(receivedBefore && clauses.length > 0
      ? [{ name: "received_before", parameterType: { type: "TIMESTAMP" as const }, parameterValue: { value: receivedBefore.toISOString() } }]
      : []),
    ...(cleanInsertIds.length > 0
      ? [{ name: "insert_ids", parameterType: { type: "ARRAY" as const, arrayType: { type: "STRING" as const } }, parameterValue: { arrayValues: cleanInsertIds.map((value) => ({ value })) } }]
      : []),
    ...(cleanServerInsertIds.length > 0
      ? [{ name: "server_insert_ids", parameterType: { type: "ARRAY" as const, arrayType: { type: "STRING" as const } }, parameterValue: { arrayValues: cleanServerInsertIds.map((value) => ({ value })) } }]
      : []),
    ...(cleanEventIds.length > 0
      ? [{ name: "event_ids", parameterType: { type: "ARRAY" as const, arrayType: { type: "STRING" as const } }, parameterValue: { arrayValues: cleanEventIds.map((value) => ({ value })) } }]
      : []),
    ...(keepOtherPeople && hasExplicit && allowedHashes.length > 0
      ? [{ name: "allowed_person_key_hashes", parameterType: { type: "ARRAY" as const, arrayType: { type: "STRING" as const } }, parameterValue: { arrayValues: allowedHashes.map((value) => ({ value })) } }]
      : []),
  ];
  return {
    sql,
    params,
    receipt: erasureReceipt({
      sink: "bigquery_sink",
      workspaceId,
      target: `${projectId}.${datasetId}.${tableId}`,
      personKeyHashes: hashes,
      ...(cleanEventIds.length > 0 ? { eventIdHashes: erasureEventIdHashes(workspaceId, cleanEventIds) } : {}),
      ...(allReceiptInsertIds.length > 0 ? { insertIds: allReceiptInsertIds } : {}),
      ...(receivedBefore ? { receivedBefore } : {}),
      sql,
      requestedAt,
    }),
  };
}
