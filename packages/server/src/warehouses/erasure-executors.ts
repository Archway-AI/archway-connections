// Erasure executors for the warehouse event sinks: each runs the sink's own parameterized DELETE for one person in one workspace and waits for it.
// The statements, bindings and receipts come from @archwayai/connections-destinations; nothing here builds SQL. Each executor is an ErasureSink named
// `<type>:<destination id>`, which is the name lifecycle.ts looks for, so a configured sink replaces the `warehouse_erasure_sink_not_configured` result.
// Facts:
//   BigQuery jobs.query: POST https://bigquery.googleapis.com/bigquery/v2/projects/{projectId}/queries; `jobComplete: false` is polled with
//     GET .../queries/{jobId} (getQueryResults). DML over rows still in the streaming buffer fails with a message naming the streaming buffer.
//   Snowflake SQL API: POST https://{account}.snowflakecomputing.com/api/v2/statements; 200 finished, 202 running (poll GET .../statements/{handle}),
//     422 failed.
//   Databricks Statement Execution: POST https://{host}/api/2.0/sql/statements; PENDING and RUNNING are polled with GET .../statements/{id}.
// Every path fails closed: only a finished, successful statement resolves. Every thrown message is scrubbed of credentials and the tokens made from them.
// The DELETEs match rows by person key hash and, when provided (such as keepOtherPeople erasures that delete iid-only rows in Postgres),
// by bound event_id list as well. There is no whole-workspace DELETE, so eraseWorkspace is left out and a workspace erasure stays blocked.
import { setTimeout as sleepMs } from "node:timers/promises";
import {
  bigQueryErasureSql, bigQuerySinkAdapter, bigQuerySinkConfig, databricksErasureSql, databricksHostProblem, databricksSinkAdapter, databricksSinkConfig, databricksStatementsUrl,
  resolveDatabricksFetch, snowflakeAuth, snowflakeErasureSql, snowflakeSinkAdapter, snowflakeSinkConfig, snowflakeStatementsUrl, verifyDatabricksErasureReceipt, verifyErasureReceipt,
} from "@archwayai/connections-destinations";
import type { BigQuerySinkConfig, DatabricksErasureReceipt, DatabricksSinkConfig, SnowflakeSinkConfig, WarehouseErasureReceipt, WarehouseErasureSqlOptions } from "@archwayai/connections-destinations";
import { makeScrubber, request } from "@archwayai/connections-sdk";
import type { CredentialSource, DnsLookupFn } from "@archwayai/connections-sdk";
import type { z } from "zod";
import type { ErasureSink } from "../deps.ts";
import { loadRsaKey, signJwt } from "./common.ts";

export type WarehouseErasureSinkType = "bigquery_sink" | "snowflake_sink" | "databricks_sink";

type ErasureReceipt = WarehouseErasureReceipt | DatabricksErasureReceipt;

/**
 * One finished erasure. More than 1,000 event ids run as one statement per 1,000 (the person keys go in the first), and only then are the
 * chunk fields set: `receipt` covers every person key and event id, and `chunkReceipts` holds the receipt of each statement that ran.
 */
export type WarehouseErasureExecutionReceipt = {
  sink: WarehouseErasureSinkType;
  destinationId: string;
  /** The verified receipt: of the statement that ran, or of the whole erasure when it ran in chunks. Hashes only. */
  receipt: ErasureReceipt;
  /** Snowflake statement handle or Databricks statement id; the first chunk's when it ran in chunks. */
  statementId?: string;
  /** BigQuery job id; the first chunk's when it ran in chunks. */
  jobId?: string;
  /** When the warehouse reported it; the sum over the chunks that reported one. */
  rowsDeleted?: number;
  executedAt: string;
  /** Statements run, when more than one. */
  chunkCount?: number;
  /** The verified receipt of each statement, in the order they ran. */
  chunkReceipts?: ErasureReceipt[];
  /** BigQuery: every job id, in the order the statements ran. */
  jobIds?: string[];
  /** Snowflake and Databricks: every statement id, in the order the statements ran. */
  statementIds?: string[];
};

export type WarehouseErasureErrorCode =
  | "bigquery_streaming_buffer_retry"
  | "config_invalid"
  | "receipt_invalid"
  | "workspace_mismatch"
  | "no_person_keys"
  | "missing_credentials"
  | "invalid_credentials"
  | "url_not_allowed"
  | "network_error"
  | "http_error"
  | "invalid_response"
  | "statement_failed"
  | "statement_canceled"
  | "statement_pending"
  | "erasure_failed";

/** Why an erasure did not finish. `retryable` says whether running it again later can succeed; lifecycle keeps the sealed retry payload either way. */
export class WarehouseErasureError extends Error {
  override name = "WarehouseErasureError";
  readonly code: WarehouseErasureErrorCode;
  readonly retryable: boolean;
  readonly status?: number;
  constructor(code: WarehouseErasureErrorCode, message: string, o: { retryable: boolean; status?: number }) {
    super(message);
    this.code = code;
    this.retryable = o.retryable;
    if (o.status !== undefined) this.status = o.status;
  }
}

const fail = (code: WarehouseErasureErrorCode, message: string, retryable = false, status?: number) => new WarehouseErasureError(code, message, { retryable, status });

/** Timing and transport, shared by every executor. Tests pass a fake fetch, a no-op sleep and a small poll budget. */
export type WarehouseErasureRuntime = {
  /** Default globalThis.fetch. With the global fetch, Databricks pins the host's public DNS answer. */
  fetch?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Between polls of a running statement. Default 1000. */
  pollIntervalMs?: number;
  /** Polls before a running statement fails as retryable. Default 10. */
  maxPolls?: number;
  /** Per HTTP request. Default 60 000, above Databricks' 30 s wait. */
  timeoutMs?: number;
  /** DNS for the Databricks host check. Default: the system resolver. */
  lookup?: DnsLookupFn;
};

type ExecutorOptions<C extends z.ZodType> = WarehouseErasureRuntime & {
  destinationId: string;
  /** When set, an erasure for another workspace is refused. */
  workspaceId?: string;
  config: z.input<C>;
  credentials: Record<string, string>;
  /** Called once per finished erasure with its verified receipt. */
  onReceipt?: (receipt: WarehouseErasureExecutionReceipt) => void | Promise<void>;
};

export type BigQueryErasureSinkOptions = ExecutorOptions<typeof bigQuerySinkConfig>;
export type SnowflakeErasureSinkOptions = ExecutorOptions<typeof snowflakeSinkConfig>;
export type DatabricksErasureSinkOptions = ExecutorOptions<typeof databricksSinkConfig>;

type Run = {
  fetch: typeof fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  pollIntervalMs: number;
  maxPolls: number;
  timeoutMs: number;
  lookup?: DnsLookupFn;
  credentials: Record<string, string>;
  /** Registers a token made from the credentials, so it is scrubbed too. */
  secret: (value: string | undefined) => void;
  /** Taken once per erasure, so every chunk's receipt and the whole erasure's receipt carry the same requested_at. */
  requestedAt: Date;
};

type Executed = Pick<WarehouseErasureExecutionReceipt, "receipt" | "statementId" | "jobId" | "rowsDeleted">;
type Execute<C> = (config: C, workspaceId: string, personKeys: string[], eventIds: string[], run: Run, receivedBefore?: Date, sqlOptions?: WarehouseErasureSqlOptions) => Promise<Executed>;
/** The verified receipt of the sink's DELETE for these keys and event ids, built without running it. */
type BuildReceipt<C> = (config: C, workspaceId: string, personKeys: string[], eventIds: string[], requestedAt: Date, receivedBefore?: Date, sqlOptions?: WarehouseErasureSqlOptions) => ErasureReceipt;
type Sink<C> = { receipt: BuildReceipt<C>; execute: Execute<C> };

const MAX_EVENT_IDS_PER_STATEMENT = 1_000;

/** Each credential value, and each line of a PEM key, so a key quoted line by line is caught too. */
function credentialSecrets(credentials: Record<string, string>): string[] {
  const out: string[] = [];
  for (const v of Object.values(credentials)) {
    if (!v) continue;
    out.push(v);
    if (v.includes("-----BEGIN")) for (const line of v.split(/\r?\n/)) if (line.length >= 16 && !line.startsWith("-----")) out.push(line.trim());
  }
  return out;
}

/** Every chunk's ids, receipts, and summed row count under the receipt of the whole erasure. */
function chunked(receipt: ErasureReceipt, runs: readonly Executed[]): Omit<WarehouseErasureExecutionReceipt, "sink" | "destinationId" | "executedAt"> {
  const jobIds = runs.flatMap((r) => (r.jobId ? [r.jobId] : []));
  const statementIds = runs.flatMap((r) => (r.statementId ? [r.statementId] : []));
  const counts = runs.flatMap((r) => (r.rowsDeleted !== undefined ? [r.rowsDeleted] : []));
  return {
    receipt,
    ...(statementIds.length > 0 ? { statementId: statementIds[0], statementIds } : {}),
    ...(jobIds.length > 0 ? { jobId: jobIds[0], jobIds } : {}),
    ...(counts.length > 0 ? { rowsDeleted: counts.reduce((a, b) => a + b, 0) } : {}),
    chunkCount: runs.length,
    chunkReceipts: runs.map((r) => r.receipt),
  };
}

function executorSink<C extends z.ZodType>(sink: WarehouseErasureSinkType, schema: C, opts: ExecutorOptions<C>, def: Sink<z.output<C>>): ErasureSink {
  const parsed = schema.safeParse(opts.config);
  if (!parsed.success) throw fail("config_invalid", `${sink} config is invalid`);
  const config = parsed.data;
  const now = opts.now ?? (() => new Date());
  return {
    name: `${sink}:${opts.destinationId}`,
    async erase(input) {
      const secrets = credentialSecrets(opts.credentials);
      const scrub = (text: string) => makeScrubber(secrets)(text);
      try {
        if (opts.workspaceId !== undefined && input.workspaceId !== opts.workspaceId) throw fail("workspace_mismatch", `${sink}:${opts.destinationId} belongs to another workspace`);
        // A shared browser's instance id alone must not take another person's rows: lifecycle.ts drops `iid:` keys the same way,
        // and passes provenance-pinned `insertIds` (or guarded `eventIds`) plus `allowedPersonKeys` so subject/browser rows
        // deleted in Postgres are deleted from warehouses without ever matching another buyer's rows.
        const keys = input.personKeys.filter((k) => typeof k === "string" && k.length > 0 && !(input.keepOtherPeople && k.startsWith("iid:")));
        const eventIds = [...new Set((input.eventIds ?? []).filter((id) => typeof id === "string" && id.length > 0))].sort();
        const insertIds = [...new Set((input.insertIds ?? []).filter((id) => typeof id === "string" && id.length > 0))].sort();
        const insertIdSet = new Set(insertIds);
        const serverInsertIds = [...new Set((input.serverInsertIds ?? []).filter((id) => typeof id === "string" && id.length > 0 && !insertIdSet.has(id)))].sort();
        if (keys.length === 0 && eventIds.length === 0 && insertIds.length === 0 && serverInsertIds.length === 0) throw fail("no_person_keys", "the warehouse DELETE matches by person key, insert id, or event id, and none was given");
        const allowedPersonKeys = input.keepOtherPeople
          ? [...new Set((input.allowedPersonKeys ?? input.personKeys).filter((k) => typeof k === "string" && k.length > 0))].sort()
          : undefined;
        const baseSqlOptions = (chunkInsertIds: readonly string[], chunkServerInsertIds: readonly string[]): WarehouseErasureSqlOptions | undefined => {
          if (!input.keepOtherPeople && chunkInsertIds.length === 0 && chunkServerInsertIds.length === 0 && input.maxEventTrust === undefined) return undefined;
          return {
            ...(chunkInsertIds.length > 0 ? { insertIds: chunkInsertIds } : {}),
            ...(chunkServerInsertIds.length > 0 ? { serverInsertIds: chunkServerInsertIds } : {}),
            ...(input.keepOtherPeople ? { keepOtherPeople: true, allowedPersonKeys } : {}),
            ...(input.maxEventTrust !== undefined ? { maxEventTrust: input.maxEventTrust } : {}),
          };
        };
        const runCtx: Run = {
          fetch: opts.fetch ?? globalThis.fetch, now, sleep: opts.sleep ?? ((ms) => sleepMs(ms)),
          pollIntervalMs: opts.pollIntervalMs ?? 1_000, maxPolls: opts.maxPolls ?? 10, timeoutMs: opts.timeoutMs ?? 60_000, lookup: opts.lookup,
          credentials: opts.credentials, secret: (v) => { if (v) secrets.push(v); }, requestedAt: now(),
        };
        type Chunk = { insertIds: string[]; serverInsertIds: string[]; eventIds: string[] };
        const chunks: Chunk[] = [];
        const pushSlices = (field: keyof Chunk, list: readonly string[]) => {
          for (let offset = 0; offset < list.length; offset += MAX_EVENT_IDS_PER_STATEMENT) {
            const slice = list.slice(offset, offset + MAX_EVENT_IDS_PER_STATEMENT);
            const last = chunks[chunks.length - 1];
            if (
              offset === 0 &&
              last &&
              last[field].length === 0 &&
              last.insertIds.length + last.serverInsertIds.length + last.eventIds.length + slice.length <= MAX_EVENT_IDS_PER_STATEMENT
            ) {
              last[field] = slice;
            } else {
              chunks.push({ insertIds: [], serverInsertIds: [], eventIds: [], [field]: slice });
            }
          }
        };
        pushSlices("insertIds", insertIds);
        pushSlices("serverInsertIds", serverInsertIds);
        pushSlices("eventIds", eventIds);
        if (chunks.length === 0) chunks.push({ insertIds: [], serverInsertIds: [], eventIds: [] });
        // Built before any DELETE runs, so a receipt that does not verify stops the erasure before it starts.
        const whole = chunks.length > 1 ? def.receipt(config, input.workspaceId, keys, eventIds, runCtx.requestedAt, input.receivedBefore, baseSqlOptions(insertIds, serverInsertIds)) : undefined;
        const runs: Executed[] = [];
        for (const [i, chunk] of chunks.entries()) {
          runs.push(await def.execute(config, input.workspaceId, i === 0 ? keys : [], chunk.eventIds, runCtx, input.receivedBefore, baseSqlOptions(chunk.insertIds, chunk.serverInsertIds)));
        }
        const done = whole ? chunked(whole, runs) : runs[0]!;
        await opts.onReceipt?.({ sink, destinationId: opts.destinationId, ...done, executedAt: now().toISOString() });
      } catch (e) {
        if (e instanceof WarehouseErasureError) throw new WarehouseErasureError(e.code, scrub(e.message), { retryable: e.retryable, status: e.status });
        throw fail("erasure_failed", scrub(`${sink} erasure failed: ${(e as Error)?.message ?? String(e)}`).slice(0, 300));
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// HTTP

type Answer = { status: number; body: Record<string, unknown> | undefined };

const objectOf = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

async function call(run: Run, vendor: string, o: { method: "GET" | "POST"; url: string; headers: Record<string, string>; json?: unknown; rawBody?: string; fetch?: typeof fetch }): Promise<Answer> {
  const res = await request({ fetch: o.fetch ?? run.fetch, method: o.method, url: o.url, headers: o.headers, json: o.json, rawBody: o.rawBody, summary: {}, excerptChars: 0, timeoutMs: run.timeoutMs });
  if (res.error) throw fail("network_error", `${vendor} request failed: ${res.error.message}`, true);
  let body: Record<string, unknown> | undefined;
  try {
    body = objectOf(JSON.parse(res.text));
  } catch {
    body = undefined;
  }
  return { status: res.status ?? 0, body };
}

/** A vendor's error code, never its message: a message can quote the statement or a bound value. */
const safeCode = (v: unknown): string | undefined => (typeof v === "string" && /^[\w.-]{1,64}$/.test(v) ? v : undefined);

function httpFailure(vendor: string, status: number, code?: string): WarehouseErasureError {
  const retryable = status === 408 || status === 429 || status >= 500;
  return fail(status === 401 || status === 403 ? "invalid_credentials" : "http_error", `${vendor} HTTP ${status}${code ? ` ${code}` : ""}`, retryable, status);
}

const countOf = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : undefined;
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

/** Polls `next` while `pending`, at most `maxPolls` times; then `exhausted` is thrown. */
async function pollWhile<T>(run: Run, first: T, pending: (t: T) => boolean, next: (t: T) => Promise<T>, exhausted: () => WarehouseErasureError): Promise<T> {
  let current = first;
  for (let polls = 0; pending(current); polls++) {
    if (polls >= run.maxPolls) throw exhausted();
    await run.sleep(run.pollIntervalMs);
    current = await next(current);
  }
  return current;
}

function checkedReceipt<R extends { workspace_id: string; sink: string }>(receipt: R, sink: WarehouseErasureSinkType, workspaceId: string, verify: (r: R) => boolean): R {
  if (!verify(receipt) || receipt.sink !== sink || receipt.workspace_id !== workspaceId) throw fail("receipt_invalid", `${sink} erasure receipt does not verify`);
  return receipt;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// BigQuery

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const BIGQUERY_SCOPE = "https://www.googleapis.com/auth/bigquery";
const BIGQUERY_JOB_ID = /^[A-Za-z0-9_-]{1,1024}$/;
const BIGQUERY_LOCATION = /^[A-Za-z0-9-]{1,64}$/;

/** The `access_token` credential as given, or a service-account JWT (`client_email` + `private_key`) exchanged for a BigQuery token. */
async function googleToken(run: Run): Promise<string> {
  const { access_token, client_email, private_key, private_key_id } = run.credentials;
  if (access_token) return access_token;
  if (!client_email || !private_key) throw fail("missing_credentials", "set access_token, or client_email and private_key of a service account");
  let key;
  try {
    key = loadRsaKey(private_key, "bigquery");
  } catch {
    throw fail("invalid_credentials", "private_key is not an RSA private key of 2048 bits or more");
  }
  const iat = Math.floor(run.now().getTime() / 1000);
  const assertion = signJwt(key, { iss: client_email, scope: BIGQUERY_SCOPE, aud: GOOGLE_TOKEN_URL, iat, exp: iat + 3600 }, private_key_id || undefined);
  run.secret(assertion);
  const r = await call(run, "Google token endpoint", {
    method: "POST", url: GOOGLE_TOKEN_URL, headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    rawBody: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
  });
  const token = typeof r.body?.access_token === "string" ? r.body.access_token : undefined;
  if (r.status === 200 && token) {
    run.secret(token);
    return token;
  }
  const code = safeCode(r.body?.error);
  if (code === "invalid_grant" || code === "unauthorized_client") throw fail("invalid_credentials", `Google token endpoint HTTP ${r.status} ${code}`, false, r.status);
  throw httpFailure("Google token endpoint", r.status, code);
}

/** Throws unless the answer is a 200 without job errors. A streaming-buffer refusal is its own retryable code. */
function checkBigQuery(r: Answer): Record<string, unknown> {
  const error = objectOf(r.body?.error);
  const statusError = objectOf(r.body?.status)?.errorResult;
  const errors = [
    ...(Array.isArray(error?.errors) ? error.errors : []),
    ...(Array.isArray(r.body?.errors) ? r.body.errors : []),
    ...(r.body?.errorResult ? [r.body.errorResult] : []),
    ...(statusError ? [statusError] : []),
  ].map(objectOf);
  const messages = [error?.message, ...errors.map((e) => e?.message)].filter((m): m is string => typeof m === "string");
  if (messages.some((m) => /streaming buffer/i.test(m))) {
    throw fail("bigquery_streaming_buffer_retry", "BigQuery refused the DELETE: rows are still in the streaming buffer; run it again after the buffer flushes (about 30 minutes)", true, r.status);
  }
  const reason = safeCode(errors.find((e) => e?.reason)?.reason);
  if (r.status !== 200) throw httpFailure("BigQuery", r.status, reason);
  if (!r.body) throw fail("invalid_response", "BigQuery answered without a JSON body", true, r.status);
  if (errors.length > 0) throw fail("statement_failed", `BigQuery job failed${reason ? ` ${reason}` : ""}`, false, r.status);
  return r.body;
}

/** The DELETE from `bigQueryErasureSql` through jobs.query, polled with getQueryResults until the job completes. */
export function createBigQueryErasureSink(opts: BigQueryErasureSinkOptions): ErasureSink {
  const wholeReceipt: BuildReceipt<BigQuerySinkConfig> = (c, workspaceId, personKeys, eventIds, requestedAt, receivedBefore, sqlOptions) =>
    checkedReceipt(bigQueryErasureSql(c.projectId, c.datasetId, c.tableId, workspaceId, personKeys, requestedAt, eventIds, receivedBefore, sqlOptions).receipt, "bigquery_sink", workspaceId, verifyErasureReceipt);
  return executorSink("bigquery_sink", bigQuerySinkConfig, opts, { receipt: wholeReceipt, execute: async (c: BigQuerySinkConfig, workspaceId, personKeys, eventIds, run, receivedBefore, sqlOptions) => {
    const erasure = bigQueryErasureSql(c.projectId, c.datasetId, c.tableId, workspaceId, personKeys, run.requestedAt, eventIds, receivedBefore, sqlOptions);
    const receipt = checkedReceipt(erasure.receipt, "bigquery_sink", workspaceId, verifyErasureReceipt);
    const token = await googleToken(run);
    const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
    const queries = `https://bigquery.googleapis.com/bigquery/v2/projects/${c.projectId}/queries`;
    const waitMs = Math.min(10_000, run.timeoutMs);
    const first = checkBigQuery(await call(run, "BigQuery", {
      method: "POST", url: queries, headers,
      json: { query: erasure.sql, useLegacySql: false, parameterMode: "NAMED", queryParameters: erasure.params, timeoutMs: waitMs },
    }));
    const job = objectOf(first.jobReference);
    const jobId = typeof job?.jobId === "string" && BIGQUERY_JOB_ID.test(job.jobId) ? job.jobId : undefined;
    const location = typeof job?.location === "string" && BIGQUERY_LOCATION.test(job.location) ? job.location : undefined;
    const done = await pollWhile(run, first, (b) => b.jobComplete !== true, async () => {
      if (!jobId) throw fail("invalid_response", "BigQuery job is not complete and has no job id", true);
      const query = new URLSearchParams({ ...(location ? { location } : {}), timeoutMs: String(waitMs), maxResults: "0" });
      return checkBigQuery(await call(run, "BigQuery", { method: "GET", url: `${queries}/${jobId}?${query}`, headers }));
    }, () => fail("statement_pending", `BigQuery job still running after ${run.maxPolls} polls; the DELETE is safe to run again`, true));
    return { receipt, ...(jobId ? { jobId } : {}), ...(countOf(done.numDmlAffectedRows) !== undefined ? { rowsDeleted: countOf(done.numDmlAffectedRows) } : {}) };
  } });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Snowflake

const SNOWFLAKE_HANDLE = /^[A-Za-z0-9-]{1,128}$/;

type SnowflakeAnswer = { running: boolean; handle?: string; body: Record<string, unknown> };

/** 200 finished, 202 running; anything else throws with the vendor's code and SQLSTATE only. */
function parseSnowflake(r: Answer): SnowflakeAnswer {
  if (r.status === 200 || r.status === 202) {
    const h = r.body?.statementHandle;
    return { running: r.status === 202, handle: typeof h === "string" && SNOWFLAKE_HANDLE.test(h) ? h : undefined, body: r.body ?? {} };
  }
  const code = safeCode(r.body?.code);
  const sqlState = safeCode(r.body?.sqlState);
  const detail = `${code ? ` ${code}` : ""}${sqlState ? ` (sqlState ${sqlState})` : ""}`;
  if (r.status === 422) throw fail("statement_failed", `Snowflake statement failed: HTTP 422${detail}`, false, 422);
  const e = httpFailure("Snowflake", r.status);
  throw new WarehouseErasureError(e.code, `${e.message}${detail}`, { retryable: e.retryable, status: r.status });
}

/** The DELETE from `snowflakeErasureSql` through the SQL API; a 202 is polled by statement handle until it answers 200. */
export function createSnowflakeErasureSink(opts: SnowflakeErasureSinkOptions): ErasureSink {
  const wholeReceipt: BuildReceipt<SnowflakeSinkConfig> = (c, workspaceId, personKeys, eventIds, requestedAt, receivedBefore, sqlOptions) =>
    checkedReceipt(snowflakeErasureSql(c.database, c.schema, c.table, workspaceId, personKeys, requestedAt, eventIds, receivedBefore, sqlOptions).receipt, "snowflake_sink", workspaceId, verifyErasureReceipt);
  return executorSink("snowflake_sink", snowflakeSinkConfig, opts, { receipt: wholeReceipt, execute: async (c: SnowflakeSinkConfig, workspaceId, personKeys, eventIds, run, receivedBefore, sqlOptions) => {
    const erasure = snowflakeErasureSql(c.database, c.schema, c.table, workspaceId, personKeys, run.requestedAt, eventIds, receivedBefore, sqlOptions);
    const receipt = checkedReceipt(erasure.receipt, "snowflake_sink", workspaceId, verifyErasureReceipt);
    const url = snowflakeStatementsUrl(c.account);
    const auth = snowflakeAuth(c.account, run.credentials, run.now());
    if ("error" in auth) throw fail(auth.error.code === "invalid_credentials" ? "invalid_credentials" : "missing_credentials", auth.error.message);
    run.secret(auth.token);
    const headers = { authorization: `Bearer ${auth.token}`, "x-snowflake-authorization-token-type": auth.tokenType, accept: "application/json" };
    const first = parseSnowflake(await call(run, "Snowflake", {
      method: "POST", url, headers,
      json: {
        statement: erasure.sql, bindings: erasure.params, database: c.database, schema: c.schema, warehouse: c.warehouse, role: c.role,
        timeout: 60, parameters: { MULTI_STATEMENT_COUNT: "1" },
      },
    }));
    const done = await pollWhile(run, first, (a) => a.running, async (a) => {
      if (!a.handle) throw fail("invalid_response", "Snowflake statement is running and has no statement handle", true, 202);
      const next = parseSnowflake(await call(run, "Snowflake", { method: "GET", url: `${url}/${a.handle}`, headers }));
      return { ...next, handle: next.handle ?? a.handle };
    }, () => fail("statement_pending", `Snowflake statement still running after ${run.maxPolls} polls; the DELETE is safe to run again`, true, 202));
    const stats = objectOf(done.body.stats);
    const data = Array.isArray(done.body.data) && Array.isArray(done.body.data[0]) ? (done.body.data[0] as unknown[])[0] : undefined;
    const rowsDeleted = countOf(stats?.numRowsDeleted) ?? countOf(data);
    return { receipt, ...(done.handle ? { statementId: done.handle } : {}), ...(rowsDeleted !== undefined ? { rowsDeleted } : {}) };
  } });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Databricks

const DATABRICKS_STATEMENT_ID = /^[A-Za-z0-9-]{1,128}$/;
const DATABRICKS_STATE = /^(?:PENDING|RUNNING|SUCCEEDED|FAILED|CANCELED|CLOSED)$/;

/** A personal access token (`personal_access_token`, or `access_token`), else an OAuth M2M token for a service principal. */
async function databricksToken(run: Run, origin: string, fetchFn: typeof fetch): Promise<string> {
  const { personal_access_token, access_token, client_id, client_secret } = run.credentials;
  const pat = personal_access_token || access_token;
  if (pat) return pat;
  if (!client_id || !client_secret) throw fail("missing_credentials", "set personal_access_token, or client_id and client_secret of a service principal");
  const basic = `Basic ${Buffer.from(`${client_id}:${client_secret}`).toString("base64")}`;
  run.secret(basic);
  const r = await call(run, "Databricks token endpoint", {
    fetch: fetchFn, method: "POST", url: `${origin}/oidc/v1/token`,
    headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    rawBody: new URLSearchParams({ grant_type: "client_credentials", scope: "all-apis" }).toString(),
  });
  const token = typeof r.body?.access_token === "string" ? r.body.access_token : undefined;
  if (r.status === 200 && token) {
    run.secret(token);
    return token;
  }
  const code = safeCode(r.body?.error);
  if (code === "invalid_client" || code === "unauthorized_client") throw fail("invalid_credentials", `Databricks token endpoint HTTP ${r.status} ${code}`, false, r.status);
  throw httpFailure("Databricks token endpoint", r.status, code);
}

type Statement = { id?: string; state?: string; body: Record<string, unknown> };

function parseStatement(r: Answer): Statement {
  if (r.status !== 200) throw httpFailure("Databricks", r.status, safeCode(r.body?.error_code));
  const status = objectOf(r.body?.status);
  const id = r.body?.statement_id;
  const state = status?.state;
  if (typeof state !== "string" || !DATABRICKS_STATE.test(state)) throw fail("invalid_response", "Databricks answered without a statement state", true, r.status);
  return { id: typeof id === "string" && DATABRICKS_STATEMENT_ID.test(id) ? id : undefined, state, body: r.body ?? {} };
}

/** The DELETE from `databricksErasureSql` through the Statement Execution API, polled while PENDING or RUNNING. Only SUCCEEDED resolves. */
export function createDatabricksErasureSink(opts: DatabricksErasureSinkOptions): ErasureSink {
  const wholeReceipt: BuildReceipt<DatabricksSinkConfig> = (c, workspaceId, personKeys, eventIds, requestedAt, receivedBefore, sqlOptions) =>
    checkedReceipt(databricksErasureSql(c, workspaceId, personKeys, requestedAt, eventIds, receivedBefore, sqlOptions).receipt, "databricks_sink", workspaceId, verifyDatabricksErasureReceipt);
  return executorSink("databricks_sink", databricksSinkConfig, opts, { receipt: wholeReceipt, execute: async (c: DatabricksSinkConfig, workspaceId, personKeys, eventIds, run, receivedBefore, sqlOptions) => {
    const erasure = databricksErasureSql(c, workspaceId, personKeys, run.requestedAt, eventIds, receivedBefore, sqlOptions);
    const receipt = checkedReceipt(erasure.receipt, "databricks_sink", workspaceId, verifyDatabricksErasureReceipt);
    const problem = databricksHostProblem(c.host);
    if (problem) throw fail("url_not_allowed", problem);
    const url = databricksStatementsUrl(c.host);
    let fetchFn: typeof fetch & { close?: () => void } = run.fetch;
    if (run.fetch === globalThis.fetch) {
      // The token goes only to an address the host's public DNS answered with: no rebinding to a private or metadata address.
      const pinned = await resolveDatabricksFetch(c.host, run.lookup);
      if (!pinned.ok) throw fail(pinned.error.code === "url_not_allowed" ? "url_not_allowed" : "network_error", pinned.error.message, pinned.error.network === true);
      fetchFn = pinned.fetch;
    }
    try {
      const token = await databricksToken(run, new URL(c.host).origin, fetchFn);
      const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
      const first = parseStatement(await call(run, "Databricks", {
        fetch: fetchFn, method: "POST", url, headers,
        json: { statement: erasure.sql, warehouse_id: c.warehouseId, catalog: c.catalog, schema: c.schema, parameters: erasure.parameters, wait_timeout: "30s", on_wait_timeout: "CONTINUE" },
      }));
      let id = first.id;
      const done = await pollWhile(run, first, (s) => s.state === "PENDING" || s.state === "RUNNING", async () => {
        if (!id) throw fail("invalid_response", "Databricks statement is running and has no statement id", true);
        const next = parseStatement(await call(run, "Databricks", { fetch: fetchFn, method: "GET", url: `${url}/${id}`, headers }));
        id = next.id ?? id;
        return next;
      }, () => fail("statement_pending", `Databricks statement still running after ${run.maxPolls} polls; the DELETE is safe to run again`, true));
      if (done.state === "FAILED") {
        const error = objectOf(objectOf(done.body.status)?.error);
        const errorCode = safeCode(error?.error_code);
        const errorClass = typeof error?.message === "string" ? /^\s*\[([A-Z][A-Z0-9_]*(?:\.[A-Z0-9_]+)?)\]/.exec(error.message)?.[1] : undefined;
        const conflict = errorClass !== undefined && /^(?:DELTA_CONCURRENT_|CONCURRENT_)/.test(errorClass);
        throw fail("statement_failed", `Databricks statement FAILED${errorCode ? ` ${errorCode}` : ""}${errorClass ? ` [${errorClass}]` : ""}`, conflict);
      }
      if (done.state !== "SUCCEEDED") throw fail("statement_canceled", `Databricks statement ${done.state}; the DELETE is safe to run again`, true);
      const result = objectOf(done.body.result);
      const firstRow = Array.isArray(result?.data_array) && Array.isArray(result.data_array[0]) ? (result.data_array[0] as unknown[])[0] : undefined;
      const rowsDeleted = countOf(firstRow);
      return { receipt, ...(id ? { statementId: id } : {}), ...(rowsDeleted !== undefined ? { rowsDeleted } : {}) };
    } finally {
      fetchFn.close?.();
    }
  } });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Workspace runner

/** One stored destination row, as the runner needs it. */
export type WarehouseErasureDestination = { id: string; type: string; config: unknown; credentialRef?: string | null };
export type WarehouseErasureOutcome = { ok: boolean; error?: string; receipt?: WarehouseErasureExecutionReceipt };
export type WorkspaceWarehouseErasureRunnerDeps = WarehouseErasureRuntime & { credentials: CredentialSource };
export type WorkspaceWarehouseErasureInput = { workspaceId: string; destinations: readonly WarehouseErasureDestination[]; personKeys: string[]; eventIds?: string[]; insertIds?: string[]; serverInsertIds?: string[]; allowedPersonKeys?: string[]; maxEventTrust?: number; receivedBefore?: Date; keepOtherPeople?: boolean };

type Executor = { credentialKeys: readonly string[]; create: (opts: ExecutorOptions<z.ZodType>) => ErasureSink };

/** The warehouse sinks with an automated DELETE. object_storage_sink is not here: its objects are rewritten, which lifecycle reports as pending. */
const EXECUTORS: Readonly<Record<WarehouseErasureSinkType, Executor>> = {
  bigquery_sink: { credentialKeys: bigQuerySinkAdapter.credentialKeys, create: createBigQueryErasureSink as Executor["create"] },
  snowflake_sink: { credentialKeys: snowflakeSinkAdapter.credentialKeys, create: createSnowflakeErasureSink as Executor["create"] },
  databricks_sink: { credentialKeys: databricksSinkAdapter.credentialKeys, create: createDatabricksErasureSink as Executor["create"] },
};

const outcomeError = (e: unknown): string =>
  e instanceof WarehouseErasureError ? `${e.code}${e.status !== undefined ? ` HTTP ${e.status}` : ""}` : "erasure_failed";

/**
 * Runs the erasure on every BigQuery, Snowflake and Databricks destination of a workspace, one after another, and returns one outcome per
 * `<type>:<id>`. Each config is checked by its sink's schema and each credential set is read from `deps.credentials` for this erasure only.
 * Other destination types, object_storage_sink included, are left out of the result.
 */
export function createWorkspaceWarehouseErasureRunner(deps: WorkspaceWarehouseErasureRunnerDeps): (input: WorkspaceWarehouseErasureInput) => Promise<Record<string, WarehouseErasureOutcome>> {
  const { credentials: source, ...runtime } = deps;
  return async (input) => {
    const out: Record<string, WarehouseErasureOutcome> = {};
    for (const d of input.destinations) {
      if (!Object.hasOwn(EXECUTORS, d.type)) continue;
      const executor = EXECUTORS[d.type as WarehouseErasureSinkType];
      const key = `${d.type}:${d.id}`;
      let credentials: Record<string, string>;
      try {
        credentials = await source.get({ workspaceId: input.workspaceId, destinationId: d.id, type: d.type, ref: d.credentialRef ?? null, keys: executor.credentialKeys });
      } catch {
        out[key] = { ok: false, error: "missing_credentials" };
        continue;
      }
      let receipt: WarehouseErasureExecutionReceipt | undefined;
      try {
        const sink = executor.create({ ...runtime, destinationId: d.id, workspaceId: input.workspaceId, config: d.config, credentials, onReceipt: (r) => { receipt = r; } });
        await sink.erase({
          workspaceId: input.workspaceId,
          personKeys: input.personKeys,
          eventIds: input.eventIds ?? [],
          ...(input.insertIds?.length ? { insertIds: input.insertIds } : {}),
          ...(input.serverInsertIds?.length ? { serverInsertIds: input.serverInsertIds } : {}),
          ...(input.allowedPersonKeys ? { allowedPersonKeys: input.allowedPersonKeys } : {}),
          ...(input.maxEventTrust !== undefined ? { maxEventTrust: input.maxEventTrust } : {}),
          ...(input.receivedBefore ? { receivedBefore: input.receivedBefore } : {}),
          ...(input.keepOtherPeople ? { keepOtherPeople: true } : {}),
        });
        out[key] = receipt ? { ok: true, receipt } : { ok: false, error: "erasure_failed" };
      } catch (e) {
        out[key] = { ok: false, error: outcomeError(e) };
      }
    }
    return out;
  };
}
