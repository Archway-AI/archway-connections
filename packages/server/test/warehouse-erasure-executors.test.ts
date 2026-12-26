import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  bigQueryErasureSql, bigQuerySinkAdapter, databricksErasureSql, databricksSinkAdapter, snowflakeErasureSql, snowflakeSinkAdapter, verifyDatabricksErasureReceipt, verifyErasureReceipt,
} from "@archwayai/connections-destinations";
import type { DatabricksErasureReceipt, WarehouseErasureReceipt } from "@archwayai/connections-destinations";
import type { CredentialRequest } from "@archwayai/connections-sdk";
import type { ErasureSink } from "../src/deps.ts";
import { errorLabel } from "../src/safe-error.ts";
import { eraseFromClickHouse } from "../src/sinks/clickhouse-log.ts";
import {
  createBigQueryErasureSink, createDatabricksErasureSink, createSnowflakeErasureSink, createWorkspaceWarehouseErasureRunner, WarehouseErasureError,
} from "../src/warehouses/erasure-executors.ts";
import type { WarehouseErasureExecutionReceipt } from "../src/warehouses/erasure-executors.ts";

const WS = "0198a000-0000-7000-8000-000000000001";
const OTHER_WS = "0198a000-0000-7000-8000-000000000002";
const NOW = new Date("2026-12-06T12:00:00.000Z");
const KEYS = ["em:5f2b0c3a", "uid:cust_42", "iid:cid_shared_1"];
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PEM_LINE = PEM.split("\n")[3]!;

const BQ_CONFIG = { projectId: "acme-analytics", datasetId: "archway", tableId: "events" };
const BQ_QUERIES = "https://bigquery.googleapis.com/bigquery/v2/projects/acme-analytics/queries";
const SF_CONFIG = { account: "acme-xy12345", database: "ANALYTICS", schema: "ARCHWAY", table: "EVENTS", warehouse: "LOAD_WH", role: "ARCHWAY_ERASER" };
const SF_URL = "https://acme-xy12345.snowflakecomputing.com/api/v2/statements";
const DBX_HOST = "https://dbc-a1b2c3d4-e5f6.cloud.databricks.com";
const DBX_CONFIG = { host: DBX_HOST, warehouseId: "1234567890abcdef", catalog: "main", schema: "archway" };
const DBX_URL = `${DBX_HOST}/api/2.0/sql/statements`;

type Call = { method: string; url: string; headers: Record<string, string>; text: string; json: Record<string, unknown> | undefined };
type Answer = (call: Call) => Response | Promise<Response>;

/** A fetch that answers each call with the next scripted answer, and fails the test on an unscripted call. */
function scripted(answers: Answer[]) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const text = typeof init?.body === "string" ? init.body : "";
    let json: Record<string, unknown> | undefined;
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = undefined; }
    const call = { method: init?.method ?? "GET", url: String(input), headers, text, json };
    calls.push(call);
    const answer = answers[calls.length - 1];
    if (!answer) throw new Error(`unscripted call ${call.method} ${call.url}`);
    return answer(call);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}
const json = (body: unknown, status = 200): Answer => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const throwing = (message: string): Answer => () => { throw new TypeError(message); };

function timing() {
  const sleeps: number[] = [];
  return { sleeps, runtime: { now: () => NOW, sleep: async (ms: number) => { sleeps.push(ms); }, pollIntervalMs: 5 } };
}

async function eraseError(sink: ErasureSink, input: Partial<Parameters<ErasureSink["erase"]>[0]> = {}): Promise<WarehouseErasureError> {
  try {
    await sink.erase({ workspaceId: WS, personKeys: KEYS, eventIds: [], ...input });
  } catch (e) {
    assert.ok(e instanceof WarehouseErasureError, `a WarehouseErasureError, got ${String(e)}`);
    return e;
  }
  assert.fail("the erasure resolved");
}

const erase = (sink: ErasureSink, input: Partial<Parameters<ErasureSink["erase"]>[0]> = {}) => sink.erase({ workspaceId: WS, personKeys: KEYS, eventIds: [], ...input });

function assertNoSecrets(value: unknown, secrets: readonly string[]) {
  const text = typeof value === "string" ? value : JSON.stringify(value, Object.getOwnPropertyNames(value as object));
  for (const s of secrets) assert.ok(!text.includes(s), `secret leaked: ${s.slice(0, 8)}…`);
}

// ---------------------------------------------------------------------------------------------------------------------------------

describe("BigQuery erasure executor", () => {
  const TOKEN = { access_token: "ya29.bq_erasure_unit_token_0123456789" };

  it("runs the sink's DELETE through jobs.query with named parameters, and reports a verified receipt", async () => {
    const { fetch, calls } = scripted([json({ jobComplete: true, jobReference: { jobId: "job_erase_1", location: "EU" }, numDmlAffectedRows: "3" })]);
    const receipts: WarehouseErasureExecutionReceipt[] = [];
    const sink = createBigQueryErasureSink({ destinationId: "dest_bq", workspaceId: WS, config: BQ_CONFIG, credentials: TOKEN, fetch, ...timing().runtime, onReceipt: (r) => { receipts.push(r); } });
    assert.equal(sink.name, "bigquery_sink:dest_bq");
    await erase(sink);
    const want = bigQueryErasureSql("acme-analytics", "archway", "events", WS, KEYS, NOW);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.url, BQ_QUERIES);
    assert.equal(calls[0]!.headers.authorization, `Bearer ${TOKEN.access_token}`);
    assert.deepEqual(calls[0]!.json, { query: want.sql, useLegacySql: false, parameterMode: "NAMED", queryParameters: want.params, timeoutMs: 10_000 });
    assert.ok(!calls[0]!.text.includes("cust_42"), "no person key in the request: hashes only");
    assert.equal(receipts.length, 1);
    const r = receipts[0]!;
    assert.deepEqual({ sink: r.sink, destinationId: r.destinationId, jobId: r.jobId, rowsDeleted: r.rowsDeleted, executedAt: r.executedAt }, { sink: "bigquery_sink", destinationId: "dest_bq", jobId: "job_erase_1", rowsDeleted: 3, executedAt: NOW.toISOString() });
    assert.deepEqual(r.receipt, want.receipt);
    assert.ok(verifyErasureReceipt(r.receipt as WarehouseErasureReceipt));
  });

  it("mints a BigQuery token from a service account, then polls an unfinished job until it completes", async () => {
    const { fetch, calls } = scripted([
      json({ access_token: "ya29.bq_minted_0123456789", expires_in: 3599 }),
      json({ jobComplete: false, jobReference: { projectId: "acme-analytics", jobId: "job_async_7", location: "EU" } }),
      json({ jobComplete: false, jobReference: { jobId: "job_async_7" } }),
      json({ jobComplete: true, jobReference: { jobId: "job_async_7" }, numDmlAffectedRows: "2" }),
    ]);
    const t = timing();
    let receipt: WarehouseErasureExecutionReceipt | undefined;
    const sink = createBigQueryErasureSink({ destinationId: "dest_bq", config: BQ_CONFIG, credentials: { client_email: "eraser@acme-analytics.iam.gserviceaccount.com", private_key: PEM, private_key_id: "kid1" }, fetch, ...t.runtime, onReceipt: (r) => { receipt = r; } });
    await erase(sink);
    assert.equal(calls[0]!.url, "https://oauth2.googleapis.com/token");
    const assertion = new URLSearchParams(calls[0]!.text).get("assertion")!;
    const claims = JSON.parse(Buffer.from(assertion.split(".")[1]!, "base64url").toString());
    assert.equal(claims.scope, "https://www.googleapis.com/auth/bigquery");
    assert.equal(claims.iss, "eraser@acme-analytics.iam.gserviceaccount.com");
    assert.equal(calls[1]!.headers.authorization, "Bearer ya29.bq_minted_0123456789");
    for (const poll of calls.slice(2)) {
      assert.equal(poll.method, "GET");
      assert.equal(poll.url, `${BQ_QUERIES}/job_async_7?location=EU&timeoutMs=10000&maxResults=0`);
    }
    assert.deepEqual(t.sleeps, [5, 5]);
    assert.equal(receipt?.rowsDeleted, 2);
    assert.equal(receipt?.jobId, "job_async_7");
  });

  it("fails closed as retryable when the job is still running after maxPolls", async () => {
    const running = json({ jobComplete: false, jobReference: { jobId: "job_slow" } });
    const { fetch, calls } = scripted([running, running, running]);
    let receipt: unknown;
    const e = await eraseError(createBigQueryErasureSink({ destinationId: "dest_bq", config: BQ_CONFIG, credentials: TOKEN, fetch, ...timing().runtime, maxPolls: 2, onReceipt: (r) => { receipt = r; } }));
    assert.equal(e.code, "statement_pending");
    assert.equal(e.retryable, true);
    assert.equal(calls.length, 3);
    assert.equal(receipt, undefined, "no receipt without a finished DELETE");
  });

  it("names BigQuery's streaming-buffer refusal as a typed retryable error, on submit and on a poll", async () => {
    const message = "UPDATE or DELETE statement over table acme-analytics.archway.events would affect rows in the streaming buffer, which is not supported";
    const submit = scripted([json({ error: { code: 400, message, errors: [{ reason: "invalidQuery", message }] } }, 400)]);
    const e = await eraseError(createBigQueryErasureSink({ destinationId: "dest_bq", config: BQ_CONFIG, credentials: TOKEN, fetch: submit.fetch, ...timing().runtime }));
    assert.equal(e.code, "bigquery_streaming_buffer_retry");
    assert.equal(e.retryable, true);
    assert.equal(e.status, 400);
    assert.equal(errorLabel(e), "WarehouseErasureError bigquery_streaming_buffer_retry", "lifecycle's safe label keeps the code");

    const polled = scripted([json({ jobComplete: false, jobReference: { jobId: "job_sb" } }), json({ jobComplete: true, errors: [{ reason: "invalidQuery", message }] })]);
    const p = await eraseError(createBigQueryErasureSink({ destinationId: "dest_bq", config: BQ_CONFIG, credentials: TOKEN, fetch: polled.fetch, ...timing().runtime }));
    assert.equal(p.code, "bigquery_streaming_buffer_retry");
  });

  it("fails closed on 401, 500 and job errors, keeping only the reason", async () => {
    for (const [answer, code, retryable, status] of [
      [json({ error: { code: 401, message: "Request had invalid authentication credentials", errors: [{ reason: "authError" }] } }, 401), "invalid_credentials", false, 401],
      [json({ error: { code: 500, message: "backend", errors: [{ reason: "backendError" }] } }, 500), "http_error", true, 500],
      [json({ jobComplete: true, errors: [{ reason: "invalidQuery", message: "Unrecognized name: person_key_hashes at [1:80]" }] }), "statement_failed", false, 200],
    ] as const) {
      const { fetch } = scripted([answer]);
      const e = await eraseError(createBigQueryErasureSink({ destinationId: "dest_bq", config: BQ_CONFIG, credentials: TOKEN, fetch, ...timing().runtime }));
      assert.deepEqual({ code: e.code, retryable: e.retryable, status: e.status }, { code, retryable, status });
      assert.ok(!e.message.includes("person_key_hashes at"), "the vendor message is not repeated");
    }
  });

  it("scrubs the token, the JWT assertion and the private key from every error", async () => {
    const minted = "ya29.bq_minted_secret_0123456789";
    let assertion = "";
    const { fetch } = scripted([
      (c) => { assertion = new URLSearchParams(c.text).get("assertion")!; return new Response(JSON.stringify({ access_token: minted }), { status: 200 }); },
      () => { throw new TypeError(`socket hang up with Bearer ${minted} after ${assertion} and ${PEM_LINE}`); },
    ]);
    const e = await eraseError(createBigQueryErasureSink({ destinationId: "dest_bq", config: BQ_CONFIG, credentials: { client_email: "eraser@acme-analytics.iam.gserviceaccount.com", private_key: PEM }, fetch, ...timing().runtime }));
    assert.equal(e.code, "network_error");
    assert.equal(e.retryable, true);
    assert.match(e.message, /\[redacted\]/);
    assertNoSecrets(e, [minted, assertion, PEM_LINE]);

    const direct = scripted([throwing(`refused for ${TOKEN.access_token}`)]);
    const d = await eraseError(createBigQueryErasureSink({ destinationId: "dest_bq", config: BQ_CONFIG, credentials: TOKEN, fetch: direct.fetch, ...timing().runtime }));
    assertNoSecrets(d, [TOKEN.access_token]);
  });

  it("refuses without credentials, for another workspace, or without person keys, and sends nothing", async () => {
    const { fetch, calls } = scripted([]);
    const base = { destinationId: "dest_bq", workspaceId: WS, config: BQ_CONFIG, fetch, ...timing().runtime };
    assert.equal((await eraseError(createBigQueryErasureSink({ ...base, credentials: {} }))).code, "missing_credentials");
    assert.equal((await eraseError(createBigQueryErasureSink({ ...base, credentials: TOKEN }), { workspaceId: OTHER_WS })).code, "workspace_mismatch");
    assert.equal((await eraseError(createBigQueryErasureSink({ ...base, credentials: TOKEN }), { personKeys: [] })).code, "no_person_keys");
    assert.equal((await eraseError(createBigQueryErasureSink({ ...base, credentials: TOKEN }), { personKeys: ["iid:cid_shared_1"], keepOtherPeople: true })).code, "no_person_keys");
    assert.equal(calls.length, 0);
    assert.throws(() => createBigQueryErasureSink({ ...base, credentials: TOKEN, config: { projectId: "Bad Project`", datasetId: "x" } }), (e: unknown) => e instanceof WarehouseErasureError && e.code === "config_invalid");
  });

  it("drops instance-id keys when the browser is shared, so another person's rows stay", async () => {
    const { fetch, calls } = scripted([json({ jobComplete: true })]);
    await erase(createBigQueryErasureSink({ destinationId: "dest_bq", config: BQ_CONFIG, credentials: TOKEN, fetch, ...timing().runtime }), { keepOtherPeople: true });
    const want = bigQueryErasureSql("acme-analytics", "archway", "events", WS, ["em:5f2b0c3a", "uid:cust_42"], NOW);
    assert.deepEqual((calls[0]!.json as { queryParameters: unknown }).queryParameters, want.params);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

describe("Snowflake erasure executor", () => {
  const PAT = { programmatic_access_token: "sf_pat_erasure_unit_0123456789abcdef" };

  it("runs the sink's DELETE with bindings through the SQL API with a programmatic access token", async () => {
    const { fetch, calls } = scripted([json({ code: "090001", statementHandle: "01b2c3d4-0000-1111-0000-000000000001", stats: { numRowsDeleted: 4 }, data: [["4"]] })]);
    let receipt: WarehouseErasureExecutionReceipt | undefined;
    const sink = createSnowflakeErasureSink({ destinationId: "dest_sf", config: SF_CONFIG, credentials: PAT, fetch, ...timing().runtime, onReceipt: (r) => { receipt = r; } });
    assert.equal(sink.name, "snowflake_sink:dest_sf");
    await erase(sink);
    const want = snowflakeErasureSql("ANALYTICS", "ARCHWAY", "EVENTS", WS, KEYS, NOW);
    assert.equal(calls[0]!.url, SF_URL);
    assert.equal(calls[0]!.headers.authorization, `Bearer ${PAT.programmatic_access_token}`);
    assert.equal(calls[0]!.headers["x-snowflake-authorization-token-type"], "PROGRAMMATIC_ACCESS_TOKEN");
    assert.deepEqual(calls[0]!.json, {
      statement: want.sql, bindings: want.params, database: "ANALYTICS", schema: "ARCHWAY", warehouse: "LOAD_WH", role: "ARCHWAY_ERASER", timeout: 60, parameters: { MULTI_STATEMENT_COUNT: "1" },
    });
    assert.deepEqual(receipt?.receipt, want.receipt);
    assert.ok(verifyErasureReceipt(receipt!.receipt as WarehouseErasureReceipt));
    assert.equal(receipt?.statementId, "01b2c3d4-0000-1111-0000-000000000001");
    assert.equal(receipt?.rowsDeleted, 4);
  });

  it("signs a key-pair JWT, and polls a 202 by statement handle until it answers 200", async () => {
    const handle = "01b2c3d4-0000-1111-0000-000000000002";
    const { fetch, calls } = scripted([
      json({ code: "333334", message: "Asynchronous execution in progress.", statementHandle: handle, statementStatusUrl: `/api/v2/statements/${handle}` }, 202),
      json({ code: "333334", statementHandle: handle }, 202),
      json({ code: "090001", statementHandle: handle, data: [["1"]] }),
    ]);
    const t = timing();
    let receipt: WarehouseErasureExecutionReceipt | undefined;
    await erase(createSnowflakeErasureSink({ destinationId: "dest_sf", config: SF_CONFIG, credentials: { user: "ERASER", private_key: PEM }, fetch, ...t.runtime, onReceipt: (r) => { receipt = r; } }));
    assert.equal(calls[0]!.headers["x-snowflake-authorization-token-type"], "KEYPAIR_JWT");
    const claims = JSON.parse(Buffer.from(calls[0]!.headers.authorization!.slice("Bearer ".length).split(".")[1]!, "base64url").toString());
    assert.equal(claims.sub, "ACME-XY12345.ERASER");
    assert.match(claims.iss, /^ACME-XY12345\.ERASER\.SHA256:/);
    assert.deepEqual(calls.slice(1).map((c) => `${c.method} ${c.url}`), [`GET ${SF_URL}/${handle}`, `GET ${SF_URL}/${handle}`]);
    assert.deepEqual(t.sleeps, [5, 5]);
    assert.equal(receipt?.statementId, handle);
    assert.equal(receipt?.rowsDeleted, 1);
  });

  it("fails closed as retryable while the statement is still running after maxPolls", async () => {
    const running = json({ code: "333334", statementHandle: "01b2c3d4-0000-1111-0000-000000000003" }, 202);
    const { fetch, calls } = scripted([running, running]);
    const e = await eraseError(createSnowflakeErasureSink({ destinationId: "dest_sf", config: SF_CONFIG, credentials: PAT, fetch, ...timing().runtime, maxPolls: 1 }));
    assert.deepEqual({ code: e.code, retryable: e.retryable }, { code: "statement_pending", retryable: true });
    assert.equal(calls.length, 2);
  });

  it("fails closed on 422, 401 and 503, keeping the code and SQLSTATE but not the message", async () => {
    for (const [answer, code, retryable] of [
      [json({ code: "002003", sqlState: "42S02", message: "SQL compilation error: Object 'ANALYTICS.ARCHWAY.EVENTS' does not exist or not authorized." }, 422), "statement_failed", false],
      [json({ code: "390303", message: "Invalid OAuth access token." }, 401), "invalid_credentials", false],
      [json({ code: "000605", message: "unavailable" }, 503), "http_error", true],
    ] as const) {
      const { fetch } = scripted([answer]);
      const e = await eraseError(createSnowflakeErasureSink({ destinationId: "dest_sf", config: SF_CONFIG, credentials: PAT, fetch, ...timing().runtime }));
      assert.deepEqual({ code: e.code, retryable: e.retryable }, { code, retryable });
      assert.ok(!/does not exist|Invalid OAuth/.test(e.message));
    }
    const { fetch } = scripted([json({ code: "002003", sqlState: "42S02" }, 422)]);
    assert.equal((await eraseError(createSnowflakeErasureSink({ destinationId: "dest_sf", config: SF_CONFIG, credentials: PAT, fetch, ...timing().runtime }))).message, "Snowflake statement failed: HTTP 422 002003 (sqlState 42S02)");
  });

  it("scrubs the access token, the signed JWT and the private key from every error", async () => {
    let jwt = "";
    const { fetch } = scripted([(c) => { jwt = c.headers.authorization!.slice("Bearer ".length); throw new TypeError(`reset ${jwt} ${PEM_LINE}`); }]);
    const e = await eraseError(createSnowflakeErasureSink({ destinationId: "dest_sf", config: SF_CONFIG, credentials: { user: "ERASER", private_key: PEM }, fetch, ...timing().runtime }));
    assert.equal(e.code, "network_error");
    assertNoSecrets(e, [jwt, PEM_LINE]);
    const pat = scripted([throwing(`reset ${PAT.programmatic_access_token}`)]);
    assertNoSecrets(await eraseError(createSnowflakeErasureSink({ destinationId: "dest_sf", config: SF_CONFIG, credentials: PAT, fetch: pat.fetch, ...timing().runtime })), [PAT.programmatic_access_token]);
  });

  it("refuses without credentials and sends nothing", async () => {
    const { fetch, calls } = scripted([]);
    const e = await eraseError(createSnowflakeErasureSink({ destinationId: "dest_sf", config: SF_CONFIG, credentials: {}, fetch, ...timing().runtime }));
    assert.equal(e.code, "missing_credentials");
    assert.equal(calls.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

describe("Databricks erasure executor", () => {
  const PAT = { personal_access_token: "dapi_erasure_unit_0123456789abcdef" };
  const M2M = { client_id: "sp-eraser-0001", client_secret: "dose_secret_erasure_0123456789" };
  const state = (s: string, extra: Record<string, unknown> = {}) => json({ statement_id: "01ef-erase-0001", status: { state: s }, ...extra });

  it("runs the sink's DELETE with a personal access token and succeeds only on SUCCEEDED", async () => {
    const { fetch, calls } = scripted([state("SUCCEEDED", { result: { data_array: [["5"]] } })]);
    let receipt: WarehouseErasureExecutionReceipt | undefined;
    const sink = createDatabricksErasureSink({ destinationId: "dest_dbx", config: DBX_CONFIG, credentials: PAT, fetch, ...timing().runtime, onReceipt: (r) => { receipt = r; } });
    assert.equal(sink.name, "databricks_sink:dest_dbx");
    await erase(sink);
    const want = databricksErasureSql({ catalog: "main", schema: "archway", table: "events" }, WS, KEYS, NOW);
    assert.equal(calls[0]!.url, DBX_URL);
    assert.equal(calls[0]!.headers.authorization, `Bearer ${PAT.personal_access_token}`);
    assert.deepEqual(calls[0]!.json, {
      statement: want.sql, warehouse_id: "1234567890abcdef", catalog: "main", schema: "archway", parameters: want.parameters, wait_timeout: "30s", on_wait_timeout: "CONTINUE",
    });
    assert.deepEqual(receipt?.receipt, want.receipt);
    assert.ok(verifyDatabricksErasureReceipt(receipt!.receipt as DatabricksErasureReceipt));
    assert.equal(receipt?.statementId, "01ef-erase-0001");
    assert.equal(receipt?.rowsDeleted, 5);
  });

  it("exchanges OAuth M2M client credentials for a token, then polls PENDING and RUNNING to SUCCEEDED", async () => {
    const { fetch, calls } = scripted([json({ access_token: "dbx_oauth_minted_0123456789", expires_in: 3600 }), state("PENDING"), state("RUNNING"), state("SUCCEEDED")]);
    const t = timing();
    let receipt: WarehouseErasureExecutionReceipt | undefined;
    await erase(createDatabricksErasureSink({ destinationId: "dest_dbx", config: DBX_CONFIG, credentials: M2M, fetch, ...t.runtime, onReceipt: (r) => { receipt = r; } }));
    assert.equal(calls[0]!.url, `${DBX_HOST}/oidc/v1/token`);
    assert.equal(calls[0]!.headers.authorization, `Basic ${Buffer.from(`${M2M.client_id}:${M2M.client_secret}`).toString("base64")}`);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0]!.text)), { grant_type: "client_credentials", scope: "all-apis" });
    assert.equal(calls[1]!.headers.authorization, "Bearer dbx_oauth_minted_0123456789");
    assert.deepEqual(calls.slice(2).map((c) => `${c.method} ${c.url}`), [`GET ${DBX_URL}/01ef-erase-0001`, `GET ${DBX_URL}/01ef-erase-0001`]);
    assert.deepEqual(t.sleeps, [5, 5]);
    assert.equal(receipt?.statementId, "01ef-erase-0001");
  });

  it("fails closed on FAILED, CANCELED, CLOSED, poll exhaustion and HTTP errors", async () => {
    const failed = state("FAILED", { status: { state: "FAILED", error: { error_code: "BAD_REQUEST", message: "[TABLE_OR_VIEW_NOT_FOUND] The table `main`.`archway`.`events` cannot be found." } } });
    for (const [answers, code, retryable, extra] of [
      [[failed], "statement_failed", false, { message: "Databricks statement FAILED BAD_REQUEST [TABLE_OR_VIEW_NOT_FOUND]" }],
      [[state("PENDING"), state("CANCELED")], "statement_canceled", true, {}],
      [[state("CLOSED")], "statement_canceled", true, {}],
      [[state("RUNNING"), state("RUNNING"), state("RUNNING")], "statement_pending", true, {}],
      [[json({ error_code: "PERMISSION_DENIED", message: "no" }, 403)], "invalid_credentials", false, { status: 403 }],
      [[json({ status: {} })], "invalid_response", true, {}],
    ] as const) {
      const { fetch } = scripted([...answers]);
      const e = await eraseError(createDatabricksErasureSink({ destinationId: "dest_dbx", config: DBX_CONFIG, credentials: PAT, fetch, ...timing().runtime, maxPolls: 2 }));
      assert.equal(e.code, code);
      assert.equal(e.retryable, retryable);
      for (const [k, v] of Object.entries(extra)) assert.equal((e as unknown as Record<string, unknown>)[k], v);
      assert.ok(!e.message.includes("cannot be found"), "the vendor message is not repeated");
    }
  });

  it("refuses private, loopback and metadata hosts in config, and a public name whose DNS answers a private address, before any request", async (t) => {
    for (const host of ["https://10.0.0.5", "https://127.0.0.1", "https://169.254.169.254", "https://localhost", "https://metadata.google.internal", "http://dbc-a1b2c3d4-e5f6.cloud.databricks.com"]) {
      assert.throws(() => createDatabricksErasureSink({ destinationId: "dest_dbx", config: { ...DBX_CONFIG, host }, credentials: PAT }), (e: unknown) => e instanceof WarehouseErasureError && e.code === "config_invalid", host);
    }
    const spy = t.mock.method(globalThis, "fetch", async () => { throw new Error("no request may leave"); });
    for (const address of ["10.0.0.8", "169.254.169.254", "127.0.0.1"]) {
      const sink = createDatabricksErasureSink({ destinationId: "dest_dbx", config: DBX_CONFIG, credentials: PAT, ...timing().runtime, lookup: async () => [{ address, family: 4 }] });
      const e = await eraseError(sink);
      assert.equal(e.code, "url_not_allowed", address);
      assert.equal(e.retryable, false);
    }
    assert.equal(spy.mock.callCount(), 0);
  });

  it("scrubs the personal access token, the client secret and the minted token from every error", async () => {
    const pat = scripted([throwing(`reset ${PAT.personal_access_token}`)]);
    assertNoSecrets(await eraseError(createDatabricksErasureSink({ destinationId: "dest_dbx", config: DBX_CONFIG, credentials: PAT, fetch: pat.fetch, ...timing().runtime })), [PAT.personal_access_token]);
    const basic = Buffer.from(`${M2M.client_id}:${M2M.client_secret}`).toString("base64");
    const m2m = scripted([json({ access_token: "dbx_oauth_minted_secret_0123456789" }), throwing(`reset Bearer dbx_oauth_minted_secret_0123456789 Basic ${basic} ${M2M.client_secret}`)]);
    const e = await eraseError(createDatabricksErasureSink({ destinationId: "dest_dbx", config: DBX_CONFIG, credentials: M2M, fetch: m2m.fetch, ...timing().runtime }));
    assert.equal(e.code, "network_error");
    assertNoSecrets(e, ["dbx_oauth_minted_secret_0123456789", basic, M2M.client_secret]);
    const refused = scripted([json({ error: "invalid_client", error_description: `bad ${M2M.client_secret}` }, 401)]);
    assert.equal((await eraseError(createDatabricksErasureSink({ destinationId: "dest_dbx", config: DBX_CONFIG, credentials: M2M, fetch: refused.fetch, ...timing().runtime }))).code, "invalid_credentials");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

describe("workspace warehouse erasure runner", () => {
  it("erases every BigQuery, Snowflake and Databricks destination with its own credentials, and leaves object storage to lifecycle", async () => {
    const requests: CredentialRequest[] = [];
    const credentials = {
      async get(r: CredentialRequest): Promise<Record<string, string>> {
        requests.push(r);
        if (r.destinationId === "d_sf_nocreds") throw new Error("missing credentials: programmatic_access_token");
        return ({
          bigquery_sink: { access_token: "ya29.runner_bq_0123456789" },
          snowflake_sink: { programmatic_access_token: "sf_runner_pat_0123456789" },
          databricks_sink: { personal_access_token: "dapi_runner_0123456789" },
        } as Record<string, Record<string, string>>)[r.type] ?? {};
      },
    };
    const urls: string[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      urls.push(`${init?.method} ${url}`);
      if (url.startsWith("https://bigquery.googleapis.com/")) return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_runner" }, numDmlAffectedRows: "7" }), { status: 200 });
      if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) return new Response(JSON.stringify({ statementHandle: "01b2-runner", stats: { numRowsDeleted: 2 } }), { status: 200 });
      if (url.startsWith(DBX_HOST)) return new Response(JSON.stringify({ statement_id: "01ef-runner", status: { state: "SUCCEEDED" } }), { status: 200 });
      throw new Error(`unexpected request ${url}`);
    }) as typeof globalThis.fetch;

    const run = createWorkspaceWarehouseErasureRunner({ credentials, fetch, now: () => NOW, sleep: async () => {}, pollIntervalMs: 1 });
    const result = await run({
      workspaceId: WS,
      personKeys: KEYS,
      destinations: [
        { id: "d_bq", type: "bigquery_sink", config: BQ_CONFIG, credentialRef: "bq-ref" },
        { id: "d_sf", type: "snowflake_sink", config: SF_CONFIG },
        { id: "d_dbx", type: "databricks_sink", config: DBX_CONFIG },
        { id: "d_lake", type: "object_storage_sink", config: { provider: "s3", bucket: "acme-lake", region: "us-east-1" } },
        { id: "d_meta", type: "meta", config: {} },
        { id: "d_bq_bad", type: "bigquery_sink", config: { projectId: "x" } },
        { id: "d_sf_nocreds", type: "snowflake_sink", config: SF_CONFIG },
      ],
    });

    assert.deepEqual(Object.keys(result).sort(), ["bigquery_sink:d_bq", "bigquery_sink:d_bq_bad", "databricks_sink:d_dbx", "snowflake_sink:d_sf", "snowflake_sink:d_sf_nocreds"]);
    assert.equal(result["object_storage_sink:d_lake"], undefined, "object storage stays object_storage_rewrite_pending in lifecycle");
    assert.deepEqual(result["bigquery_sink:d_bq_bad"], { ok: false, error: "config_invalid" });
    assert.deepEqual(result["snowflake_sink:d_sf_nocreds"], { ok: false, error: "missing_credentials" });

    const bq = result["bigquery_sink:d_bq"]!;
    assert.equal(bq.ok, true);
    assert.deepEqual({ sink: bq.receipt!.sink, destinationId: bq.receipt!.destinationId, rowsDeleted: bq.receipt!.rowsDeleted, jobId: bq.receipt!.jobId }, { sink: "bigquery_sink", destinationId: "d_bq", rowsDeleted: 7, jobId: "job_runner" });
    assert.ok(verifyErasureReceipt(bq.receipt!.receipt as WarehouseErasureReceipt));
    const sf = result["snowflake_sink:d_sf"]!;
    assert.equal(sf.ok, true);
    assert.equal(sf.receipt!.statementId, "01b2-runner");
    assert.ok(verifyErasureReceipt(sf.receipt!.receipt as WarehouseErasureReceipt));
    const dbx = result["databricks_sink:d_dbx"]!;
    assert.equal(dbx.ok, true);
    assert.ok(verifyDatabricksErasureReceipt(dbx.receipt!.receipt as DatabricksErasureReceipt));
    for (const o of [bq, sf, dbx]) assert.equal(o.receipt!.receipt.workspace_id, WS);

    assert.deepEqual(requests.map((r) => [r.type, r.destinationId, r.ref, [...r.keys]]), [
      ["bigquery_sink", "d_bq", "bq-ref", [...bigQuerySinkAdapter.credentialKeys]],
      ["snowflake_sink", "d_sf", null, [...snowflakeSinkAdapter.credentialKeys]],
      ["databricks_sink", "d_dbx", null, [...databricksSinkAdapter.credentialKeys]],
      ["bigquery_sink", "d_bq_bad", null, [...bigQuerySinkAdapter.credentialKeys]],
      ["snowflake_sink", "d_sf_nocreds", null, [...snowflakeSinkAdapter.credentialKeys]],
    ]);
    assert.ok(requests.every((r) => r.workspaceId === WS));
    assert.equal(urls.length, 3, "one statement per warehouse; nothing for object storage, meta, bad config or missing credentials");
    assertNoSecrets(result, ["ya29.runner_bq_0123456789", "sf_runner_pat_0123456789", "dapi_runner_0123456789"]);
  });

  it("reports a failed warehouse as its error code and status, and still runs the others", async () => {
    const credentials = { get: async () => ({ access_token: "ya29.runner_fail_0123456789", personal_access_token: "dapi_runner_fail_0123456789" }) };
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://bigquery.googleapis.com/")) return new Response(JSON.stringify({ error: { code: 400, message: "would affect rows in the streaming buffer" } }), { status: 400 });
      return new Response(JSON.stringify({ statement_id: "01ef-ok", status: { state: "SUCCEEDED" } }), { status: 200 });
    }) as typeof globalThis.fetch;
    const result = await createWorkspaceWarehouseErasureRunner({ credentials, fetch, now: () => NOW })({
      workspaceId: WS, personKeys: KEYS,
      destinations: [{ id: "d_bq", type: "bigquery_sink", config: BQ_CONFIG }, { id: "d_dbx", type: "databricks_sink", config: DBX_CONFIG }],
    });
    assert.deepEqual(result["bigquery_sink:d_bq"], { ok: false, error: "bigquery_streaming_buffer_retry HTTP 400" });
    assert.equal(result["databricks_sink:d_dbx"]!.ok, true);
  });

  it("erases iid-only events by bound eventIds when keepOtherPeople drops iid person keys across all three warehouses", async () => {
    const credentials = {
      get: async (r: CredentialRequest): Promise<Record<string, string>> => ({
        bigquery_sink: { access_token: "ya29.runner_eid_bq_0123456789" },
        snowflake_sink: { programmatic_access_token: "sf_runner_eid_pat_0123456789" },
        databricks_sink: { personal_access_token: "dapi_runner_eid_0123456789" },
      } as Record<string, Record<string, string>>)[r.type] ?? {},
    };
    const bodies: Record<string, Record<string, unknown>> = {};
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.startsWith("https://bigquery.googleapis.com/")) {
        bodies.bq = parsed;
        return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_eid" }, numDmlAffectedRows: "2" }), { status: 200 });
      }
      if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
        bodies.sf = parsed;
        return new Response(JSON.stringify({ statementHandle: "01b2-eid", stats: { numRowsDeleted: 2 } }), { status: 200 });
      }
      if (url.startsWith(DBX_HOST)) {
        bodies.dbx = parsed;
        return new Response(JSON.stringify({ statement_id: "01ef-eid", status: { state: "SUCCEEDED" }, result: { data_array: [["2"]] } }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof globalThis.fetch;

    const result = await createWorkspaceWarehouseErasureRunner({ credentials, fetch, now: () => NOW })({
      workspaceId: WS,
      personKeys: ["iid:cid_shared_1"],
      eventIds: ["evt_anon_1", "evt_anon_2"],
      keepOtherPeople: true,
      destinations: [
        { id: "d_bq", type: "bigquery_sink", config: BQ_CONFIG },
        { id: "d_sf", type: "snowflake_sink", config: SF_CONFIG },
        { id: "d_dbx", type: "databricks_sink", config: DBX_CONFIG },
      ],
    });
    assert.equal(result["bigquery_sink:d_bq"]!.ok, true);
    assert.equal(result["snowflake_sink:d_sf"]!.ok, true);
    assert.equal(result["databricks_sink:d_dbx"]!.ok, true);
    assert.match(String(bodies.bq!.query), /event_id IN UNNEST\(@event_ids\)/);
    assert.match(String(bodies.sf!.statement), /ARRAY_CONTAINS\(event_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\)/);
    assert.match(String(bodies.dbx!.statement), /array_contains\(from_json\(:event_ids, 'ARRAY<STRING>'\), event_id\)/);
    assert.ok(verifyErasureReceipt(result["bigquery_sink:d_bq"]!.receipt!.receipt as WarehouseErasureReceipt));
    assert.ok(verifyErasureReceipt(result["snowflake_sink:d_sf"]!.receipt!.receipt as WarehouseErasureReceipt));
    assert.ok(verifyDatabricksErasureReceipt(result["databricks_sink:d_dbx"]!.receipt!.receipt as DatabricksErasureReceipt));
    assert.equal((result["bigquery_sink:d_bq"]!.receipt!.receipt as WarehouseErasureReceipt).event_id_hashes?.length, 2);
  });

  it("enforces receivedBefore cutoff in BigQuery, Snowflake, and Databricks DELETE statements and verifies cutoff receipts", async () => {
    const credentials = {
      get: async (r: CredentialRequest): Promise<Record<string, string>> => ({
        bigquery_sink: { access_token: "ya29.runner_cut_bq_0123456789" },
        snowflake_sink: { programmatic_access_token: "sf_runner_cut_pat_0123456789" },
        databricks_sink: { personal_access_token: "dapi_runner_cut_0123456789" },
      } as Record<string, Record<string, string>>)[r.type] ?? {},
    };
    const cutoff = new Date("2026-12-25T10:05:00.000Z");
    const bodies: Record<string, Record<string, unknown>> = {};
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.startsWith("https://bigquery.googleapis.com/")) {
        bodies.bq = parsed;
        return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_cut" }, numDmlAffectedRows: "1" }), { status: 200 });
      }
      if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
        bodies.sf = parsed;
        return new Response(JSON.stringify({ statementHandle: "01b2-cut", stats: { numRowsDeleted: 1 } }), { status: 200 });
      }
      if (url.startsWith(DBX_HOST)) {
        bodies.dbx = parsed;
        return new Response(JSON.stringify({ statement_id: "01ef-cut", status: { state: "SUCCEEDED" }, result: { data_array: [["1"]] } }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof globalThis.fetch;

    const result = await createWorkspaceWarehouseErasureRunner({ credentials, fetch, now: () => NOW })({
      workspaceId: WS,
      personKeys: ["em:5f2b0c3a"],
      eventIds: ["evt_pre_cutoff_1"],
      receivedBefore: cutoff,
      keepOtherPeople: true,
      destinations: [
        { id: "d_bq", type: "bigquery_sink", config: BQ_CONFIG },
        { id: "d_sf", type: "snowflake_sink", config: SF_CONFIG },
        { id: "d_dbx", type: "databricks_sink", config: DBX_CONFIG },
      ],
    });
    assert.equal(result["bigquery_sink:d_bq"]!.ok, true);
    assert.equal(result["snowflake_sink:d_sf"]!.ok, true);
    assert.equal(result["databricks_sink:d_dbx"]!.ok, true);

    // BigQuery: named TIMESTAMP @received_before bounds person_key_hashes (never unbounded).
    assert.match(String(bodies.bq!.query), /received_at <= @received_before AND occurred_at <= @received_before/);
    const bqParams = bodies.bq!.queryParameters as Array<{ name: string; parameterType: { type: string }; parameterValue: { value?: string } }>;
    assert.deepEqual(
      bqParams.find((p) => p.name === "received_before"),
      { name: "received_before", parameterType: { type: "TIMESTAMP" }, parameterValue: { value: cutoff.toISOString() } },
    );
    const bqReceipt = result["bigquery_sink:d_bq"]!.receipt!.receipt as WarehouseErasureReceipt;
    assert.equal(bqReceipt.received_before, cutoff.toISOString());
    assert.ok(verifyErasureReceipt(bqReceipt));
    assert.equal(verifyErasureReceipt({ ...bqReceipt, received_before: "2099-01-01T00:00:00.000Z" }), false);

    // Snowflake: TO_TIMESTAMP_TZ(?) bounds person_key_hashes with cutoff bindings.
    assert.match(String(bodies.sf!.statement), /received_at <= TO_TIMESTAMP_TZ\(\?\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\)/);
    const sfBindings = bodies.sf!.bindings as Record<string, { type: string; value: string }>;
    assert.equal(sfBindings["3"]?.value, cutoff.toISOString());
    assert.equal(sfBindings["4"]?.value, cutoff.toISOString());
    const sfReceipt = result["snowflake_sink:d_sf"]!.receipt!.receipt as WarehouseErasureReceipt;
    assert.equal(sfReceipt.received_before, cutoff.toISOString());
    assert.ok(verifyErasureReceipt(sfReceipt));
    assert.equal(verifyErasureReceipt({ ...sfReceipt, received_before: "2099-01-01T00:00:00.000Z" }), false);

    // Databricks: CAST(:received_before AS TIMESTAMP) bounds person_key_hashes with named cutoff parameter.
    assert.match(String(bodies.dbx!.statement), /received_at <= CAST\(:received_before AS TIMESTAMP\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\)/);
    const dbxParams = bodies.dbx!.parameters as Array<{ name: string; value: string; type: string }>;
    assert.deepEqual(
      dbxParams.find((p) => p.name === "received_before"),
      { name: "received_before", value: cutoff.toISOString(), type: "STRING" },
    );
    const dbxReceipt = result["databricks_sink:d_dbx"]!.receipt!.receipt as DatabricksErasureReceipt;
    assert.equal(dbxReceipt.received_before, cutoff.toISOString());
    assert.ok(verifyDatabricksErasureReceipt(dbxReceipt));
    assert.equal(verifyDatabricksErasureReceipt({ ...dbxReceipt, received_before: "2099-01-01T00:00:00.000Z" }), false);
  });

  it("ClickHouse orderIds and eventIds erasure constrains DELETE to authenticated server commerce rows, exact order IDs, and occurred_at/received_at cutoffs", async () => {
    const queries: string[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const q = String(init?.body ?? "");
      queries.push(q);
      if (q.startsWith("SELECT count()")) return new Response("0\n", { status: 200 });
      return new Response("", { status: 200 });
    }) as typeof globalThis.fetch;
    const cutoff = new Date("2026-12-25T10:05:00.000Z");
    await eraseFromClickHouse(
      { url: "http://127.0.0.1:8123", database: "connections", fetch },
      { workspaceId: WS, personKeys: ["em:buyer_a_hash"], eventIds: ["purchase_772"], orderIds: ["551", "552_ext"], receivedBefore: cutoff, keepOtherPeople: true, purge: false },
    );
    const keyDelete = queries.find((q) => q.startsWith("DELETE FROM events") && q.includes("hasAny(person_keys, ['em:buyer_a_hash'])"));
    assert.ok(keyDelete, `expected personKeys DELETE query in ${JSON.stringify(queries)}`);
    assert.match(keyDelete, /received_at <= '2026-12-25 10:05:00\.000' AND occurred_at <= '2026-12-25 10:05:00\.000'/);
    const orderDelete = queries.find((q) => q.startsWith("DELETE FROM events") && q.includes("trimBoth(coalesce(order_id, '')) IN ('551', '552_ext')"));
    assert.ok(orderDelete, `expected exact orderIds DELETE query in ${JSON.stringify(queries)}`);
    assert.match(orderDelete, /trust >= 2 AND event_name IN \('purchase', 'refund'\)/);
    assert.match(orderDelete, /event_id IN \('purchase_551', 'purchase_552_ext'\)/);
    assert.match(orderDelete, /notEmpty\(trimBoth\(JSONExtractString\(properties_json, 'refund_id'\)\)\)/);
    assert.match(orderDelete, /empty\(trimBoth\(JSONExtractString\(properties_json, 'refund_id'\)\)\) AND arrayStringConcat\(arrayPopBack\(arrayPopFront\(splitByChar\('_', event_id\)\)\), '_'\) IN \('551', '552_ext'\)/);
    assert.ok(!orderDelete.includes("splitByChar('_', event_id)[2]"), `orderIds DELETE must never truncate underscore order IDs via [2]: ${orderDelete}`);
    assert.match(orderDelete, /occurred_at <= '2026-12-25 10:05:00\.000'/);
    assert.ok(!orderDelete.includes("received_at <="), `orderIds DELETE must bound occurred_at (not worker mapping received_at): ${orderDelete}`);
    const idDelete = queries.find((q) => q.startsWith("DELETE FROM events") && q.includes("event_id IN ('purchase_772')"));
    assert.ok(idDelete, `expected eventIds DELETE query in ${JSON.stringify(queries)}`);
    assert.match(idDelete, /occurred_at <= '2026-12-25 10:05:00\.000'/);
    assert.match(idDelete, /NOT \(trust >= 2 AND \(startsWith\(event_id, 'purchase_'\) OR startsWith\(event_id, 'refund_'\)\)\)/);
  });

  it("propagates provenance insertIds, receivedBefore, trust < 2, and allowedPersonKeys across every statement chunk and verifies receipts", async () => {
    const credentials = {
      get: async (r: CredentialRequest): Promise<Record<string, string>> => ({
        bigquery_sink: { access_token: "ya29.chunk_bq_0123456789" },
        snowflake_sink: { programmatic_access_token: "sf_chunk_pat_0123456789" },
        databricks_sink: { personal_access_token: "dapi_chunk_0123456789" },
      } as Record<string, Record<string, string>>)[r.type] ?? {},
    };
    const cutoff = new Date("2026-12-25T10:05:00.000Z");
    const bqBodies: Record<string, unknown>[] = [];
    const sfBodies: Record<string, unknown>[] = [];
    const dbxBodies: Record<string, unknown>[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.startsWith("https://bigquery.googleapis.com/")) {
        bqBodies.push(parsed);
        return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: `job_ch_${bqBodies.length}` }, numDmlAffectedRows: "1" }), { status: 200 });
      }
      if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
        sfBodies.push(parsed);
        return new Response(JSON.stringify({ statementHandle: `01b2-ch-${sfBodies.length}`, stats: { numRowsDeleted: 1 } }), { status: 200 });
      }
      if (url.startsWith(DBX_HOST)) {
        dbxBodies.push(parsed);
        return new Response(JSON.stringify({ statement_id: `01ef-ch-${dbxBodies.length}`, status: { state: "SUCCEEDED" }, result: { data_array: [["1"]] } }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof globalThis.fetch;

    const manyInsertIds = Array.from({ length: 1_050 }, (_, i) => `${String(i).padStart(64, "0")}`);
    const result = await createWorkspaceWarehouseErasureRunner({ credentials, fetch, now: () => NOW })({
      workspaceId: WS,
      personKeys: ["em:5f2b0c3a"],
      allowedPersonKeys: ["em:5f2b0c3a", "iid:shared_browser"],
      insertIds: manyInsertIds,
      maxEventTrust: 1,
      receivedBefore: cutoff,
      keepOtherPeople: true,
      destinations: [
        { id: "d_bq", type: "bigquery_sink", config: BQ_CONFIG },
        { id: "d_sf", type: "snowflake_sink", config: SF_CONFIG },
        { id: "d_dbx", type: "databricks_sink", config: DBX_CONFIG },
      ],
    });
    assert.equal(result["bigquery_sink:d_bq"]!.ok, true);
    assert.equal(result["snowflake_sink:d_sf"]!.ok, true);
    assert.equal(result["databricks_sink:d_dbx"]!.ok, true);
    assert.equal(bqBodies.length, 2);
    assert.equal(sfBodies.length, 2);
    assert.equal(dbxBodies.length, 2);
    // Chunk 2 MUST STILL enforce occurred_at <= cutoff, trust < 2, and allowed_person_key_hashes subset!
    for (const q of bqBodies.map((b) => String(b.query))) {
      assert.match(q, /insert_id IN UNNEST\(@insert_ids\) AND occurred_at <= @received_before AND trust < 2 AND NOT EXISTS \(SELECT 1 FROM UNNEST\(person_key_hashes\) AS k WHERE k NOT IN UNNEST\(@allowed_person_key_hashes\)\)/);
    }
    for (const q of sfBodies.map((b) => String(b.statement))) {
      assert.match(q, /ARRAY_CONTAINS\(insert_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust < 2 AND ARRAY_SIZE\(ARRAY_EXCEPT\(ARRAY_DISTINCT\(COALESCE\(person_key_hashes, ARRAY_CONSTRUCT\(\)\)\), PARSE_JSON\(\?\)::ARRAY\)\) = 0/);
    }
    for (const q of dbxBodies.map((b) => String(b.statement))) {
      assert.match(q, /array_contains\(from_json\(:insert_ids, 'ARRAY<STRING>'\), insert_id\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust < 2 AND size\(array_except\(coalesce\(person_key_hashes, array\(\)\), from_json\(:allowed_person_key_hashes, 'ARRAY<STRING>'\)\)\) = 0/);
    }
    const bqReceipt = result["bigquery_sink:d_bq"]!.receipt!.receipt as WarehouseErasureReceipt;
    const sfReceipt = result["snowflake_sink:d_sf"]!.receipt!.receipt as WarehouseErasureReceipt;
    const dbxReceipt = result["databricks_sink:d_dbx"]!.receipt!.receipt as DatabricksErasureReceipt;
    assert.equal(bqReceipt.insert_ids?.length, 1_050);
    assert.equal(verifyErasureReceipt(bqReceipt), true);
    assert.equal(verifyErasureReceipt({ ...bqReceipt, insert_ids: ["0".repeat(64)] }), false);
    assert.equal(verifyErasureReceipt(sfReceipt), true);
    assert.equal(verifyDatabricksErasureReceipt(dbxReceipt), true);
    assert.equal(verifyDatabricksErasureReceipt({ ...dbxReceipt, insert_ids: ["0".repeat(64)] }), false);
  });

  it("separates browser insertIds (trust < 2) and serverInsertIds (trust >= 2) with independent occurred_at and ownership guards across all three warehouses and multi-chunk statements", async () => {
    const credentials = {
      get: async (r: CredentialRequest): Promise<Record<string, string>> => ({
        bigquery_sink: { access_token: "ya29.split_bq_0123456789" },
        snowflake_sink: { programmatic_access_token: "sf_split_pat_0123456789" },
        databricks_sink: { personal_access_token: "dapi_split_0123456789" },
      } as Record<string, Record<string, string>>)[r.type] ?? {},
    };
    const cutoff = new Date("2026-12-25T10:05:00.000Z");
    const browserIds = Array.from({ length: 1_001 }, (_, i) => `b${String(i).padStart(63, "0")}`);
    const serverIds = [`s${"1".repeat(63)}`, `s${"2".repeat(63)}`];
    const bqBodies: Record<string, unknown>[] = [];
    const sfBodies: Record<string, unknown>[] = [];
    const dbxBodies: Record<string, unknown>[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.startsWith("https://bigquery.googleapis.com/")) {
        bqBodies.push(parsed);
        return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: `job_sp_${bqBodies.length}` }, numDmlAffectedRows: "1" }), { status: 200 });
      }
      if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
        sfBodies.push(parsed);
        return new Response(JSON.stringify({ statementHandle: `01b2-sp-${sfBodies.length}`, stats: { numRowsDeleted: 1 } }), { status: 200 });
      }
      if (url.startsWith(DBX_HOST)) {
        dbxBodies.push(parsed);
        return new Response(JSON.stringify({ statement_id: `01ef-sp-${dbxBodies.length}`, status: { state: "SUCCEEDED" }, result: { data_array: [["1"]] } }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof globalThis.fetch;

    const result = await createWorkspaceWarehouseErasureRunner({ credentials, fetch, now: () => NOW })({
      workspaceId: WS,
      personKeys: [],
      allowedPersonKeys: ["iid:shared_browser"],
      insertIds: browserIds,
      serverInsertIds: serverIds,
      maxEventTrust: 1,
      receivedBefore: cutoff,
      keepOtherPeople: true,
      destinations: [
        { id: "d_bq", type: "bigquery_sink", config: BQ_CONFIG },
        { id: "d_sf", type: "snowflake_sink", config: SF_CONFIG },
        { id: "d_dbx", type: "databricks_sink", config: DBX_CONFIG },
      ],
    });
    assert.equal(result["bigquery_sink:d_bq"]!.ok, true);
    assert.equal(result["snowflake_sink:d_sf"]!.ok, true);
    assert.equal(result["databricks_sink:d_dbx"]!.ok, true);
    // 1,001 browser IDs + 2 server IDs => chunk 1 (1,000 browser), chunk 2 (1 browser + 2 server).
    assert.equal(bqBodies.length, 2);
    assert.equal(sfBodies.length, 2);
    assert.equal(dbxBodies.length, 2);

    // BigQuery: browser clause keeps explicit trust < 2; server clause keeps explicit trust >= 2; both enforce cutoff + ownership!
    for (const q of bqBodies.map((b) => String(b.query))) {
      assert.match(q, /insert_id IN UNNEST\(@insert_ids\) AND occurred_at <= @received_before AND trust < 2 AND NOT EXISTS \(SELECT 1 FROM UNNEST\(person_key_hashes\) AS k WHERE k NOT IN UNNEST\(@allowed_person_key_hashes\)\)/);
    }
    assert.match(String(bqBodies[1]!.query), /insert_id IN UNNEST\(@server_insert_ids\) AND occurred_at <= @received_before AND trust >= 2 AND NOT EXISTS \(SELECT 1 FROM UNNEST\(person_key_hashes\) AS k WHERE k NOT IN UNNEST\(@allowed_person_key_hashes\)\)/);

    // Snowflake: verify exact placeholder count matches bindings and both trust < 2 and trust >= 2 clauses are guarded!
    for (const b of sfBodies) {
      const stmt = String(b.statement);
      const qCount = (stmt.match(/\?/g) ?? []).length;
      assert.equal(Object.keys(b.bindings as Record<string, unknown>).length, qCount);
      assert.match(stmt, /ARRAY_CONTAINS\(insert_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust < 2 AND ARRAY_SIZE\(ARRAY_EXCEPT\(ARRAY_DISTINCT\(COALESCE\(person_key_hashes, ARRAY_CONSTRUCT\(\)\)\), PARSE_JSON\(\?\)::ARRAY\)\) = 0/);
    }
    assert.match(String(sfBodies[1]!.statement), /ARRAY_CONTAINS\(insert_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust >= 2 AND ARRAY_SIZE\(ARRAY_EXCEPT\(ARRAY_DISTINCT\(COALESCE\(person_key_hashes, ARRAY_CONSTRUCT\(\)\)\), PARSE_JSON\(\?\)::ARRAY\)\) = 0/);

    // Databricks: both browser (trust < 2) and server (trust >= 2) clauses independently guarded!
    for (const q of dbxBodies.map((b) => String(b.statement))) {
      assert.match(q, /array_contains\(from_json\(:insert_ids, 'ARRAY<STRING>'\), insert_id\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust < 2 AND size\(array_except\(coalesce\(person_key_hashes, array\(\)\), from_json\(:allowed_person_key_hashes, 'ARRAY<STRING>'\)\)\) = 0/);
    }
    assert.match(String(dbxBodies[1]!.statement), /array_contains\(from_json\(:server_insert_ids, 'ARRAY<STRING>'\), insert_id\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust >= 2 AND size\(array_except\(coalesce\(person_key_hashes, array\(\)\), from_json\(:allowed_person_key_hashes, 'ARRAY<STRING>'\)\)\) = 0/);

    const bqReceipt = result["bigquery_sink:d_bq"]!.receipt!.receipt as WarehouseErasureReceipt;
    const sfReceipt = result["snowflake_sink:d_sf"]!.receipt!.receipt as WarehouseErasureReceipt;
    const dbxReceipt = result["databricks_sink:d_dbx"]!.receipt!.receipt as DatabricksErasureReceipt;
    assert.equal(bqReceipt.insert_ids?.length, 1_003);
    assert.equal(sfReceipt.insert_ids?.length, 1_003);
    assert.equal(dbxReceipt.insert_ids?.length, 1_003);
    assert.equal(verifyErasureReceipt(bqReceipt), true);
    assert.equal(verifyErasureReceipt(sfReceipt), true);
    assert.equal(verifyDatabricksErasureReceipt(dbxReceipt), true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

type TwinRequest = { method: string; path: string; headers: IncomingHttpHeaders; body: string; json: Record<string, unknown> | undefined };
type TwinReply = { status: number; body: unknown };

/**
 * A real HTTP server on 127.0.0.1, and a fetch that sends each request to it over TCP with the global fetch. Only the scheme and authority
 * change: path, query, method, headers and body go as the executor wrote them. `upstreams` keeps the host each request was meant for.
 */
async function digitalTwin(route: (req: TwinRequest) => TwinReply) {
  const requests: TwinRequest[] = [];
  const upstreams: string[] = [];
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const body = Buffer.concat(parts).toString("utf8");
      let parsed: Record<string, unknown> | undefined;
      try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { parsed = undefined; }
      const r: TwinRequest = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body, json: parsed };
      requests.push(r);
      const reply = route(r);
      res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const original = new URL(input instanceof Request ? input.url : String(input));
    upstreams.push(original.host);
    const target = `http://127.0.0.1:${port}${original.pathname}${original.search}`;
    return input instanceof Request ? globalThis.fetch(new Request(target, input), init) : globalThis.fetch(target, init);
  }) as typeof globalThis.fetch;
  const close = () => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((e) => (e ? reject(e) : resolve()));
  });
  return { fetch, requests, upstreams, close };
}

const notFound: TwinReply = { status: 404, body: { error: "no_route" } };
const loopEventIds = (n: number) => Array.from({ length: n }, (_, i) => `evt_loop_${String(i).padStart(5, "0")}`);
type AnyReceipt = WarehouseErasureReceipt | DatabricksErasureReceipt;

/** The receipt of a chunked erasure: the whole erasure's receipt, then each statement's, all verified and holding hashes only. */
function assertChunked(r: WarehouseErasureExecutionReceipt | undefined, want: { receipt: AnyReceipt; chunkReceipts: AnyReceipt[]; verify: (r: AnyReceipt) => boolean; secrets: string[] }) {
  assert.ok(r, "a receipt");
  assert.ok(want.verify(r.receipt), "the whole erasure's receipt verifies");
  assert.deepEqual(r.receipt, want.receipt);
  assert.equal(r.chunkCount, want.chunkReceipts.length);
  assert.deepEqual(r.chunkReceipts, want.chunkReceipts);
  for (const c of r.chunkReceipts!) {
    assert.ok(want.verify(c), "each chunk's receipt verifies");
    assert.equal(c.requested_at, r.receipt.requested_at, "one requested_at per erasure");
  }
  assert.deepEqual(r.chunkReceipts!.map((c) => c.person_key_hashes.length), [r.receipt.person_key_hashes.length, 0], "person keys go in the first statement only");
  assertNoSecrets(JSON.stringify(r), want.secrets);
}

describe("loopback HTTP digital-twin E2E", () => {
  it("BigQuery: 1,250 event ids run as two jobs.query DELETEs, each polled over real HTTP, under one verified receipt", async () => {
    const TOKEN = "ya29.bq_loopback_token_0123456789";
    const rows: Record<string, string> = { job_loop_1: "7", job_loop_2: "3" };
    let posts = 0;
    const twin = await digitalTwin((r) => {
      if (r.method === "POST" && r.path === "/bigquery/v2/projects/acme-analytics/queries") {
        return { status: 200, body: { jobComplete: false, jobReference: { projectId: "acme-analytics", jobId: `job_loop_${++posts}`, location: "US" } } };
      }
      const poll = /^\/bigquery\/v2\/projects\/acme-analytics\/queries\/(job_loop_\d)\?location=US&timeoutMs=10000&maxResults=0$/.exec(r.path);
      if (r.method === "GET" && poll) return { status: 200, body: { jobComplete: true, jobReference: { jobId: poll[1] }, numDmlAffectedRows: rows[poll[1]!] } };
      return notFound;
    });
    try {
      const ids = loopEventIds(1250);
      let receipt: WarehouseErasureExecutionReceipt | undefined;
      await erase(createBigQueryErasureSink({ destinationId: "dest_bq", workspaceId: WS, config: BQ_CONFIG, credentials: { access_token: TOKEN }, fetch: twin.fetch, ...timing().runtime, onReceipt: (r) => { receipt = r; } }), { eventIds: ids });

      const queries = "/bigquery/v2/projects/acme-analytics/queries";
      assert.deepEqual(twin.requests.map((r) => `${r.method} ${r.path}`), [
        `POST ${queries}`, `GET ${queries}/job_loop_1?location=US&timeoutMs=10000&maxResults=0`,
        `POST ${queries}`, `GET ${queries}/job_loop_2?location=US&timeoutMs=10000&maxResults=0`,
      ]);
      assert.deepEqual(twin.upstreams, Array(4).fill("bigquery.googleapis.com"));
      for (const r of twin.requests) assert.equal(r.headers.authorization, `Bearer ${TOKEN}`);
      const first = bigQueryErasureSql("acme-analytics", "archway", "events", WS, KEYS, NOW, ids.slice(0, 1000));
      const second = bigQueryErasureSql("acme-analytics", "archway", "events", WS, [], NOW, ids.slice(1000));
      const [post1, , post2] = twin.requests;
      assert.deepEqual(post1!.json, { query: first.sql, useLegacySql: false, parameterMode: "NAMED", queryParameters: first.params, timeoutMs: 10_000 });
      assert.deepEqual(post2!.json, { query: second.sql, useLegacySql: false, parameterMode: "NAMED", queryParameters: second.params, timeoutMs: 10_000 });
      type Param = { name: string; parameterValue: { arrayValues?: unknown[] } };
      const params = (r: TwinRequest) => r.json!.queryParameters as Param[];
      assert.deepEqual(params(post1!).map((p) => p.name), ["workspace_id", "person_key_hashes", "event_ids"]);
      assert.deepEqual(params(post2!).map((p) => p.name), ["workspace_id", "event_ids"]);
      assert.equal(params(post1!).find((p) => p.name === "event_ids")!.parameterValue.arrayValues!.length, 1000);
      assert.equal(params(post2!).find((p) => p.name === "event_ids")!.parameterValue.arrayValues!.length, 250);

      assertChunked(receipt, {
        receipt: bigQueryErasureSql("acme-analytics", "archway", "events", WS, KEYS, NOW, ids).receipt,
        chunkReceipts: [first.receipt, second.receipt],
        verify: (r) => verifyErasureReceipt(r as WarehouseErasureReceipt),
        secrets: [TOKEN, ...KEYS, ids[0]!, ids[1249]!],
      });
      assert.equal(receipt!.receipt.event_id_hashes!.length, 1250);
      assert.deepEqual(receipt!.chunkReceipts!.map((c) => c.event_id_hashes!.length), [1000, 250]);
      assert.deepEqual(receipt!.jobIds, ["job_loop_1", "job_loop_2"]);
      assert.equal(receipt!.jobId, "job_loop_1");
      assert.equal(receipt!.statementIds, undefined);
      assert.equal(receipt!.rowsDeleted, 10);
    } finally {
      await twin.close();
    }
  });

  it("BigQuery: exactly 1,000 event ids run as one statement whose receipt has no chunk fields", async () => {
    const twin = await digitalTwin((r) => (r.method === "POST" ? { status: 200, body: { jobComplete: true, jobReference: { jobId: "job_single" }, numDmlAffectedRows: "4" } } : notFound));
    try {
      const ids = loopEventIds(1000);
      let receipt: WarehouseErasureExecutionReceipt | undefined;
      await erase(createBigQueryErasureSink({ destinationId: "dest_bq", config: BQ_CONFIG, credentials: { access_token: "ya29.bq_loopback_single_0123456789" }, fetch: twin.fetch, ...timing().runtime, onReceipt: (r) => { receipt = r; } }), { eventIds: ids });
      assert.equal(twin.requests.length, 1);
      assert.deepEqual(Object.keys(receipt!).sort(), ["destinationId", "executedAt", "jobId", "receipt", "rowsDeleted", "sink"]);
      assert.deepEqual(receipt!.receipt, bigQueryErasureSql("acme-analytics", "archway", "events", WS, KEYS, NOW, ids).receipt);
    } finally {
      await twin.close();
    }
  });

  it("Snowflake: 1,050 event ids run as two SQL API statements, 202 then 200 over real HTTP, under one verified receipt", async () => {
    const PAT = "sf_pat_loopback_0123456789abcdef";
    const handle = (n: number) => `01b2c3d4-0000-2222-0000-00000000000${n}`;
    const rows: Record<string, number> = { [handle(1)]: 6, [handle(2)]: 1 };
    let posts = 0;
    const twin = await digitalTwin((r) => {
      if (r.method === "POST" && r.path === "/api/v2/statements") return { status: 202, body: { code: "333334", message: "Asynchronous execution in progress.", statementHandle: handle(++posts) } };
      const poll = /^\/api\/v2\/statements\/([0-9a-f-]+)$/.exec(r.path);
      if (r.method === "GET" && poll && rows[poll[1]!] !== undefined) return { status: 200, body: { code: "090001", statementHandle: poll[1], stats: { numRowsDeleted: rows[poll[1]!] } } };
      return notFound;
    });
    try {
      const ids = loopEventIds(1050);
      let receipt: WarehouseErasureExecutionReceipt | undefined;
      await erase(createSnowflakeErasureSink({ destinationId: "dest_sf", workspaceId: WS, config: SF_CONFIG, credentials: { programmatic_access_token: PAT }, fetch: twin.fetch, ...timing().runtime, onReceipt: (r) => { receipt = r; } }), { eventIds: ids });

      assert.deepEqual(twin.requests.map((r) => `${r.method} ${r.path}`), [
        "POST /api/v2/statements", `GET /api/v2/statements/${handle(1)}`, "POST /api/v2/statements", `GET /api/v2/statements/${handle(2)}`,
      ]);
      assert.deepEqual(twin.upstreams, Array(4).fill("acme-xy12345.snowflakecomputing.com"));
      for (const r of twin.requests) {
        assert.equal(r.headers.authorization, `Bearer ${PAT}`);
        assert.equal(r.headers["x-snowflake-authorization-token-type"], "PROGRAMMATIC_ACCESS_TOKEN");
      }
      const first = snowflakeErasureSql("ANALYTICS", "ARCHWAY", "EVENTS", WS, KEYS, NOW, ids.slice(0, 1000));
      const second = snowflakeErasureSql("ANALYTICS", "ARCHWAY", "EVENTS", WS, [], NOW, ids.slice(1000));
      const statement = (e: typeof first) => ({
        statement: e.sql, bindings: e.params, database: "ANALYTICS", schema: "ARCHWAY", warehouse: "LOAD_WH", role: "ARCHWAY_ERASER", timeout: 60, parameters: { MULTI_STATEMENT_COUNT: "1" },
      });
      const [post1, , post2] = twin.requests;
      assert.deepEqual(post1!.json, statement(first));
      assert.deepEqual(post2!.json, statement(second));
      const bindings = (r: TwinRequest) => r.json!.bindings as Record<string, { type: string; value: string }>;
      assert.deepEqual(Object.keys(bindings(post1!)), ["1", "2", "3"]);
      assert.deepEqual(Object.keys(bindings(post2!)), ["1", "2"]);
      assert.equal(bindings(post1!)["1"]!.value, WS);
      assert.equal((JSON.parse(bindings(post1!)["3"]!.value) as string[]).length, 1000);
      assert.equal((JSON.parse(bindings(post2!)["2"]!.value) as string[]).length, 50);

      assertChunked(receipt, {
        receipt: snowflakeErasureSql("ANALYTICS", "ARCHWAY", "EVENTS", WS, KEYS, NOW, ids).receipt,
        chunkReceipts: [first.receipt, second.receipt],
        verify: (r) => verifyErasureReceipt(r as WarehouseErasureReceipt),
        secrets: [PAT, ...KEYS, ids[0]!, ids[1049]!],
      });
      assert.equal(receipt!.receipt.event_id_hashes!.length, 1050);
      assert.deepEqual(receipt!.statementIds, [handle(1), handle(2)]);
      assert.equal(receipt!.statementId, handle(1));
      assert.equal(receipt!.jobIds, undefined);
      assert.equal(receipt!.rowsDeleted, 7);
    } finally {
      await twin.close();
    }
  });

  it("Databricks: 1,100 event ids run as two statements, PENDING then SUCCEEDED over real HTTP, under one verified receipt", async () => {
    const PAT = "dapi_loopback_0123456789abcdef";
    const rows: Record<string, string> = { "01ef-loop-0001": "8", "01ef-loop-0002": "2" };
    let posts = 0;
    const twin = await digitalTwin((r) => {
      if (r.method === "POST" && r.path === "/api/2.0/sql/statements") return { status: 200, body: { statement_id: `01ef-loop-000${++posts}`, status: { state: "PENDING" } } };
      const poll = /^\/api\/2\.0\/sql\/statements\/(01ef-loop-\d{4})$/.exec(r.path);
      if (r.method === "GET" && poll) return { status: 200, body: { statement_id: poll[1], status: { state: "SUCCEEDED" }, result: { data_array: [[rows[poll[1]!]]] } } };
      return notFound;
    });
    try {
      const ids = loopEventIds(1100);
      let receipt: WarehouseErasureExecutionReceipt | undefined;
      await erase(createDatabricksErasureSink({ destinationId: "dest_dbx", workspaceId: WS, config: DBX_CONFIG, credentials: { personal_access_token: PAT }, fetch: twin.fetch, ...timing().runtime, onReceipt: (r) => { receipt = r; } }), { eventIds: ids });

      assert.deepEqual(twin.requests.map((r) => `${r.method} ${r.path}`), [
        "POST /api/2.0/sql/statements", "GET /api/2.0/sql/statements/01ef-loop-0001", "POST /api/2.0/sql/statements", "GET /api/2.0/sql/statements/01ef-loop-0002",
      ]);
      assert.deepEqual(twin.upstreams, Array(4).fill(new URL(DBX_HOST).host));
      for (const r of twin.requests) assert.equal(r.headers.authorization, `Bearer ${PAT}`);
      const table = { catalog: "main", schema: "archway", table: "events" };
      const first = databricksErasureSql(table, WS, KEYS, NOW, ids.slice(0, 1000));
      const second = databricksErasureSql(table, WS, [], NOW, ids.slice(1000));
      const statement = (e: typeof first) => ({
        statement: e.sql, warehouse_id: "1234567890abcdef", catalog: "main", schema: "archway", parameters: e.parameters, wait_timeout: "30s", on_wait_timeout: "CONTINUE",
      });
      const [post1, , post2] = twin.requests;
      assert.deepEqual(post1!.json, statement(first));
      assert.deepEqual(post2!.json, statement(second));
      const parameters = (r: TwinRequest) => r.json!.parameters as { name: string; value: string }[];
      assert.deepEqual(parameters(post1!).map((p) => p.name), ["workspace_id", "person_key_hashes", "event_ids"]);
      assert.deepEqual(parameters(post2!).map((p) => p.name), ["workspace_id", "event_ids"]);
      assert.equal((JSON.parse(parameters(post1!).find((p) => p.name === "event_ids")!.value) as string[]).length, 1000);
      assert.equal((JSON.parse(parameters(post2!).find((p) => p.name === "event_ids")!.value) as string[]).length, 100);

      assertChunked(receipt, {
        receipt: databricksErasureSql(table, WS, KEYS, NOW, ids).receipt,
        chunkReceipts: [first.receipt, second.receipt],
        verify: (r) => verifyDatabricksErasureReceipt(r as DatabricksErasureReceipt),
        secrets: [PAT, ...KEYS, ids[0]!, ids[1099]!],
      });
      assert.equal(receipt!.receipt.event_id_hashes!.length, 1100);
      assert.deepEqual(receipt!.statementIds, ["01ef-loop-0001", "01ef-loop-0002"]);
      assert.equal(receipt!.statementId, "01ef-loop-0001");
      assert.equal(receipt!.rowsDeleted, 10);
    } finally {
      await twin.close();
    }
  });
});
