import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, before, describe, it } from "node:test";
import { AudienceCompileError } from "@archwayai/connections-cdp";
import type { SchemaGraph, WarehouseQuery } from "@archwayai/connections-cdp";
import { Hono } from "hono";
import pg from "pg";
import type { Deps } from "../src/deps.ts";
import { ObjectActionError, runKlaviyoEmailChange, runObjectActions } from "../src/retl/object-actions.ts";
import type { ObjectActionRuntime } from "../src/retl/object-actions.ts";
import { WarehouseSafeError } from "../src/warehouses/common.ts";
import {
  IN_WAREHOUSE_DIALECTS, managed, pagedDeltasSql, planInWarehouseDiff, postgresInWarehouseExecutor, runInWarehouseDiff,
} from "../src/warehouses/in-warehouse-diff.ts";
import type { InWarehouseDelta, InWarehouseDiffSpec, InWarehouseExecutor } from "../src/warehouses/in-warehouse-diff.ts";
import { RedshiftWarehouseDriver, redshiftConfigSchema, sealRedshiftConnection, signAwsRequest } from "../src/warehouses/redshift.ts";
import { mountWarehouseScaleRoutes } from "../src/warehouses/scale-routes.ts";
import {
  compileAudienceMembers, holdoutBucket, memberPageQuery, planWarehouseMaterialization, previewWarehouseMaterialization,
  runWarehouseMaterialization,
} from "../src/warehouses/warehouse-materialize.ts";
import type { CohortDeltaBatch } from "../src/warehouses/warehouse-materialize.ts";
import { createTestDb, SECRET_KEY } from "./helpers.ts";

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";
const WORKSPACE = "11111111-1111-4111-a111-111111111111";

// One loopback HTTP server plays Redshift's Data API and the CRM vendors. Each test installs its own handler.
type RequestRecord = { path: string; method: string; headers: IncomingMessage["headers"]; body: string };
type Reply = { status?: number; body?: unknown };
const requests: RequestRecord[] = [];
let respond: (request: RequestRecord) => Reply = () => ({ status: 500 });
let origin = "";
let handlerFailure: unknown;
const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  const record = { path: request.url!, method: request.method!, headers: request.headers, body };
  requests.push(record);
  try {
    const reply = respond(record);
    const status = reply.status ?? 200;
    if (status === 204 || reply.body === undefined) response.writeHead(status).end();
    else response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
  } catch (error) {
    handlerFailure = error;
    response.writeHead(500).end();
  }
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
});
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.equal(handlerFailure, undefined);
});

const redshiftConfig = {
  region: "us-east-1", workgroupName: "analytics-wg", database: "dev", schema: "public",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  sessionToken: "FQoGZXIvYXdzEJr0000SESSION0TOKEN", timeoutMs: 5000,
};
const now = () => new Date("2026-12-01T10:00:00Z");
const redshiftRuntime = () => ({ loopbackOrigin: origin, now });
const STATEMENT_ID = "c016234e-5c6c-4bc5-bb16-2c5b8ff61814";
const target = (request: RequestRecord) => String(request.headers["x-amz-target"] ?? "");

describe("Redshift Data API driver", () => {
  it("signs with AWS SigV4 exactly as the published get-vanilla test vector", () => {
    const headers = signAwsRequest({
      method: "GET", host: "example.amazonaws.com", path: "/", headers: {}, body: "", region: "us-east-1", service: "service",
      accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", now: new Date("2015-08-30T12:36:00Z"),
    });
    assert.equal(headers["x-amz-date"], "20150830T123600Z");
    assert.equal(headers.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, " +
      "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });

  it("accepts only a strict config: region pattern, cluster+dbUser or workgroup, timeout at most 30s", () => {
    assert.equal(redshiftConfigSchema.safeParse(redshiftConfig).success, true);
    const { workgroupName: _workgroup, ...base } = redshiftConfig;
    assert.equal(redshiftConfigSchema.safeParse({ ...base, clusterIdentifier: "prod-cluster", dbUser: "reader" }).success, true);
    for (const bad of [
      { ...redshiftConfig, region: "us-east-1.evil.example" },
      { ...redshiftConfig, region: "us-gov-west-1" },
      { ...redshiftConfig, clusterIdentifier: "prod-cluster", dbUser: "reader" },
      { ...base, clusterIdentifier: "prod-cluster" },
      { ...base },
      { ...redshiftConfig, timeoutMs: 60_000 },
      { ...redshiftConfig, endpoint: "https://attacker.example" },
      { ...redshiftConfig, secretAccessKey: "short" },
    ]) {
      assert.equal(redshiftConfigSchema.safeParse(bad).success, false, JSON.stringify(bad));
      assert.throws(() => new RedshiftWarehouseDriver(bad as never), WarehouseSafeError);
    }
  });

  it("runs a read-only query through ExecuteStatement, DescribeStatement and paginated GetStatementResult", async () => {
    requests.length = 0;
    let described = 0;
    respond = (request) => {
      const body = JSON.parse(request.body);
      switch (target(request)) {
        case "RedshiftData.ExecuteStatement":
          assert.match(body.Sql, /^SELECT \* FROM \(\nSELECT profile_id, score, ok, note FROM public\.scores WHERE country = :country\n\) AS _archway_warehouse LIMIT 4$/);
          assert.deepEqual(body.Parameters, [{ name: "country", value: "US" }]);
          assert.equal(body.WorkgroupName, "analytics-wg");
          assert.equal(body.Database, "dev");
          assert.equal(body.ClusterIdentifier, undefined);
          return { body: { Id: STATEMENT_ID } };
        case "RedshiftData.DescribeStatement":
          assert.equal(body.Id, STATEMENT_ID);
          return { body: { Id: STATEMENT_ID, Status: described++ === 0 ? "SUBMITTED" : "FINISHED", HasResultSet: true } };
        case "RedshiftData.GetStatementResult": {
          const columns = [{ name: "profile_id", typeName: "varchar" }, { name: "score", typeName: "int8" }, { name: "ok", typeName: "bool" }, { name: "note", typeName: "varchar" }];
          if (!body.NextToken) {
            return { body: { ColumnMetadata: columns, TotalNumRows: 3, NextToken: "page-2",
              Records: [[{ stringValue: "p1" }, { longValue: 12 }, { booleanValue: true }, { isNull: true }], [{ stringValue: "p2" }, { longValue: 7 }, { booleanValue: false }, { stringValue: "vip" }]] } };
          }
          assert.equal(body.NextToken, "page-2");
          return { body: { ColumnMetadata: columns, TotalNumRows: 3, Records: [[{ stringValue: "p3" }, { longValue: 1 }, { booleanValue: true }, { isNull: true }]] } };
        }
        default:
          throw new Error(`unexpected target ${target(request)}`);
      }
    };
    const driver = new RedshiftWarehouseDriver(redshiftConfig, redshiftRuntime());
    const rows = await driver.query({
      sql: "SELECT profile_id, score, ok, note FROM public.scores WHERE country = :country",
      parameters: [{ name: "country", type: "string", value: "US" }],
    }, { maxRows: 3 });
    assert.deepEqual(rows, [
      { profile_id: "p1", score: 12, ok: true, note: null },
      { profile_id: "p2", score: 7, ok: false, note: "vip" },
      { profile_id: "p3", score: 1, ok: true, note: null },
    ]);
    assert.deepEqual(requests.map(target), [
      "RedshiftData.ExecuteStatement", "RedshiftData.DescribeStatement", "RedshiftData.DescribeStatement",
      "RedshiftData.GetStatementResult", "RedshiftData.GetStatementResult",
    ]);
    const first = requests[0]!;
    assert.equal(first.method, "POST");
    assert.equal(first.path, "/");
    assert.equal(first.headers["content-type"], "application/x-amz-json-1.1");
    assert.equal(first.headers["x-amz-security-token"], redshiftConfig.sessionToken);
    assert.equal(first.headers["x-amz-date"], "20261201T100000Z");
    assert.match(String(first.headers.authorization),
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261201\/us-east-1\/redshift-data\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/);
    // The signature covers the regional AWS host and the exact body, not the loopback address.
    const expected = signAwsRequest({
      method: "POST", host: "redshift-data.us-east-1.amazonaws.com", path: "/", body: first.body, region: "us-east-1", service: "redshift-data",
      accessKeyId: redshiftConfig.accessKeyId, secretAccessKey: redshiftConfig.secretAccessKey, sessionToken: redshiftConfig.sessionToken,
      headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": "RedshiftData.ExecuteStatement" }, now: now(),
    });
    assert.equal(first.headers.authorization, expected.authorization);
  });

  it("refuses mutations, multiple statements, comments and forbidden functions before any request", async () => {
    requests.length = 0;
    const driver = new RedshiftWarehouseDriver(redshiftConfig, redshiftRuntime());
    for (const sql of [
      "DELETE FROM public.scores", "SELECT 1; DROP TABLE public.scores", "SELECT 1 -- note", "SELECT 1 /* x */",
      "SELECT pg_sleep(10)", "UPDATE public.scores SET score = 0", "SELECT * INTO new_table FROM public.scores",
    ]) {
      await assert.rejects(driver.query({ sql }, { maxRows: 10 }), WarehouseSafeError, sql);
    }
    assert.equal(requests.length, 0);
  });

  it("reports failed statements and oversized results as safe errors", async () => {
    const driver = new RedshiftWarehouseDriver(redshiftConfig, redshiftRuntime());
    respond = (request) => target(request) === "RedshiftData.ExecuteStatement"
      ? { body: { Id: STATEMENT_ID } }
      : { body: { Id: STATEMENT_ID, Status: "FAILED", Error: "relation scores contains 'secret'" } };
    await assert.rejects(driver.query({ sql: "SELECT 1 AS x" }, { maxRows: 5 }), (error: unknown) =>
      error instanceof WarehouseSafeError && error.code === "upstream" && !error.message.includes("secret"));
    respond = (request) => {
      if (target(request) === "RedshiftData.ExecuteStatement") return { body: { Id: STATEMENT_ID } };
      if (target(request) === "RedshiftData.DescribeStatement") return { body: { Status: "FINISHED", HasResultSet: true } };
      return { body: { ColumnMetadata: [{ name: "x", typeName: "int4" }], TotalNumRows: 9, Records: [] } };
    };
    await assert.rejects(driver.query({ sql: "SELECT 1 AS x" }, { maxRows: 5 }), (error: unknown) => error instanceof WarehouseSafeError && error.code === "limit");
    respond = () => ({ status: 403, body: { __type: "AccessDeniedException" } });
    await assert.rejects(driver.query({ sql: "SELECT 1 AS x" }, { maxRows: 5 }), /HTTP 403/);
  });

  it("runs managed statements in one Data API session so BEGIN and COMMIT span calls", async () => {
    requests.length = 0;
    const sql: string[] = [];
    let executes = 0;
    respond = (request) => {
      const body = JSON.parse(request.body);
      if (target(request) === "RedshiftData.ExecuteStatement") {
        sql.push(body.Sql);
        if (executes++ === 0) {
          assert.equal(body.SessionKeepAliveSeconds, 300);
          assert.equal(body.WorkgroupName, "analytics-wg");
        } else {
          assert.equal(body.SessionId, "session-1");
          assert.equal(body.WorkgroupName, undefined);
          assert.equal(body.Database, undefined);
        }
        return { body: { Id: STATEMENT_ID, SessionId: "session-1" } };
      }
      if (target(request) === "RedshiftData.DescribeStatement") return { body: { Status: "FINISHED", HasResultSet: false } };
      throw new Error("no result set expected");
    };
    const executor = new RedshiftWarehouseDriver(redshiftConfig, redshiftRuntime()).executor();
    await executor.atomic(async () => {
      await executor.run(managed("CREATE TABLE IF NOT EXISTS \"public\".\"archway_retl_state\" (sync_id VARCHAR(512))"));
    }, { rollback: false });
    assert.deepEqual(sql, ["BEGIN", "CREATE TABLE IF NOT EXISTS \"public\".\"archway_retl_state\" (sync_id VARCHAR(512))", "COMMIT"]);
    sql.length = 0;
    await assert.rejects(executor.atomic(async () => { throw new Error("batch failed"); }, { rollback: false }), /batch failed/);
    assert.deepEqual(sql, ["BEGIN", "ROLLBACK"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// A real PostgreSQL 18 database plays the customer's warehouse.

let warehouse: pg.Client;
let admin: pg.Client;
let warehouseName = "";
const ROWS = 60_500;
const PAGE = 5_000;

async function count(sql: string): Promise<number> {
  const { rows } = await warehouse.query<{ n: string }>(sql);
  return Number(rows[0]!.n);
}
const stateChecksum = async () => (await warehouse.query<{ sum: string | null }>(
  "SELECT md5(string_agg(primary_key_hash || row_hash || last_consent_scope, ',' ORDER BY primary_key_hash)) AS sum FROM archway.archway_retl_state",
)).rows[0]!.sum;

describe("In-warehouse hash diff on PostgreSQL 18", () => {
  const spec: InWarehouseDiffSpec = {
    syncId: "sync_accounts", dialect: "postgres", stateNamespace: ["archway"],
    modelSql: "SELECT id, email, plan, score, consent FROM customer_wh.accounts",
    primaryKeyColumn: "id", hashColumns: ["email", "plan", "score"], consentColumn: "consent", defaultConsentScope: "unknown", syncMode: "diff",
  };
  let executor: InWarehouseExecutor;

  before(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    warehouseName = `retl_scale_${randomBytes(5).toString("hex")}`;
    await admin.query(`CREATE DATABASE ${warehouseName}`);
    warehouse = new pg.Client({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${warehouseName}`) });
    await warehouse.connect();
    await warehouse.query("CREATE SCHEMA customer_wh");
    await warehouse.query("CREATE SCHEMA archway");
    await warehouse.query("CREATE TABLE customer_wh.accounts (id bigint PRIMARY KEY, email text, plan text, score int, consent text)");
    await warehouse.query(`INSERT INTO customer_wh.accounts
      SELECT g, 'user' || g || '@example.com', CASE WHEN g % 3 = 0 THEN 'pro' ELSE 'free' END, g % 100,
             CASE WHEN g % 10 = 0 THEN 'denied' ELSE 'marketing' END
      FROM generate_series(1, ${ROWS}) g`);
    executor = postgresInWarehouseExecutor(warehouse);
  });

  it("dry-runs 60,500 additions in 13 pages of 5,000 and leaves nothing behind", async () => {
    const sizes: number[] = [];
    const summary = await runInWarehouseDiff(executor, planInWarehouseDiff(spec), {
      dryRun: true, pageSize: PAGE, onBatch: async ({ deltas, dryRun }) => { assert.equal(dryRun, true); sizes.push(deltas.length); },
    });
    assert.deepEqual(summary, { dry_run: true, rows_scanned: ROWS, added: ROWS, updated: 0, removed: 0, unchanged: 0, batches: 13 });
    assert.deepEqual(sizes, [...Array(12).fill(PAGE), 500]);
    assert.equal(await count("SELECT count(*) AS n FROM pg_tables WHERE schemaname = 'archway'"), 0);
  });

  it("streams every row once, commits hash-only state, and keeps raw PII out of the state table", async () => {
    const deltas: InWarehouseDelta[] = [];
    const summary = await runInWarehouseDiff(executor, planInWarehouseDiff(spec), {
      pageSize: PAGE, onBatch: async (batch) => { deltas.push(...batch.deltas); },
    });
    assert.deepEqual(summary, { dry_run: false, rows_scanned: ROWS, added: ROWS, updated: 0, removed: 0, unchanged: 0, batches: 13 });
    assert.equal(deltas.length, ROWS);
    assert.equal(new Set(deltas.map((d) => d.primaryKeyHash)).size, ROWS);
    assert.ok(deltas.every((d) => d.change === "added"));
    const tenth = deltas.find((d) => d.change === "added" && d.row.id === "10");
    assert.ok(tenth && tenth.change === "added");
    assert.deepEqual(tenth.row, { id: "10", email: "user10@example.com", plan: "free", score: 10, consent: "denied" });
    assert.equal(tenth.consentScope, "denied");

    assert.equal(await count("SELECT count(*) AS n FROM archway.archway_retl_state"), ROWS);
    assert.equal(await count("SELECT count(*) AS n FROM archway.archway_retl_stage"), 0);
    const columns = await warehouse.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'archway' AND table_name = 'archway_retl_state' ORDER BY ordinal_position");
    assert.deepEqual(columns.rows.map((r) => r.column_name), ["sync_id", "primary_key_hash", "row_hash", "last_consent_scope", "updated_at"]);
    assert.equal(await count(`SELECT count(*) AS n FROM archway.archway_retl_state
      WHERE primary_key_hash !~ '^[0-9a-f]{64}$' OR row_hash !~ '^[0-9a-f]{64}$' OR last_consent_scope NOT IN ('marketing', 'denied')`), 0);
    assert.equal(await count("SELECT count(*) AS n FROM archway.archway_retl_state s WHERE s::text LIKE '%example.com%'"), 0);
  });

  it("a second pass over unchanged data emits zero changes", async () => {
    let calls = 0;
    const summary = await runInWarehouseDiff(executor, planInWarehouseDiff(spec), { pageSize: PAGE, onBatch: async () => { calls++; } });
    assert.deepEqual(summary, { dry_run: false, rows_scanned: ROWS, added: 0, updated: 0, removed: 0, unchanged: ROWS, batches: 0 });
    assert.equal(calls, 0);
  });

  it("classifies updates, consent changes, removals and inserts; the dry run changes no state", async () => {
    await warehouse.query("UPDATE customer_wh.accounts SET plan = 'enterprise' WHERE id <= 1200");
    await warehouse.query("UPDATE customer_wh.accounts SET consent = 'analytics' WHERE id BETWEEN 2001 AND 2049");
    await warehouse.query(`DELETE FROM customer_wh.accounts WHERE id > ${ROWS - 300}`);
    await warehouse.query(`INSERT INTO customer_wh.accounts SELECT g, 'new' || g || '@example.com', 'free', 1, 'marketing'
      FROM generate_series(${ROWS + 1}, ${ROWS + 450}) g`);
    const expected = { rows_scanned: ROWS + 150, added: 450, updated: 1249, removed: 300, unchanged: ROWS - 300 - 1249 };
    const before = await stateChecksum();
    const preview = await runInWarehouseDiff(executor, planInWarehouseDiff(spec), { dryRun: true, pageSize: PAGE });
    assert.deepEqual(preview, { dry_run: true, ...expected, batches: 1 });
    assert.equal(await stateChecksum(), before);

    const deltas: InWarehouseDelta[] = [];
    const summary = await runInWarehouseDiff(executor, planInWarehouseDiff(spec), { pageSize: 500, onBatch: async (b) => { deltas.push(...b.deltas); } });
    assert.deepEqual(summary, { dry_run: false, ...expected, batches: 4 });
    const removed = deltas.filter((d) => d.change === "removed");
    assert.equal(removed.length, 300);
    assert.ok(removed.every((d) => !("row" in d)), "removed rows carry hashes only");
    const consent = deltas.find((d) => d.change === "updated" && d.row.id === "2001");
    assert.ok(consent && consent.change === "updated" && consent.consentScope === "analytics");
    assert.notEqual(await stateChecksum(), before);
    assert.equal((await runInWarehouseDiff(executor, planInWarehouseDiff(spec), { pageSize: PAGE })).unchanged, ROWS + 150);
  });

  it("rolls back state when a batch fails, so the retry streams the same changes", async () => {
    await warehouse.query("UPDATE customer_wh.accounts SET score = score + 1000 WHERE id <= 10");
    const before = await stateChecksum();
    await assert.rejects(runInWarehouseDiff(executor, planInWarehouseDiff(spec), {
      pageSize: PAGE, onBatch: async () => { throw new Error("outbox unavailable"); },
    }), /outbox unavailable/);
    assert.equal(await stateChecksum(), before);
    const retry = await runInWarehouseDiff(executor, planInWarehouseDiff(spec), { pageSize: PAGE });
    assert.equal(retry.updated, 10);
  });

  it("insert_only ignores updates and upsert ignores removals", async () => {
    const small = { ...spec, modelSql: "SELECT id, email, plan, score, consent FROM customer_wh.accounts WHERE id <= 100" };
    const insertOnly = planInWarehouseDiff({ ...small, syncId: "sync_insert_only", syncMode: "insert_only" });
    const upsert = planInWarehouseDiff({ ...small, syncId: "sync_upsert", syncMode: "upsert" });
    assert.equal((await runInWarehouseDiff(executor, insertOnly)).added, 100);
    assert.equal((await runInWarehouseDiff(executor, upsert)).added, 100);
    await warehouse.query("UPDATE customer_wh.accounts SET plan = 'team' WHERE id <= 100");
    assert.deepEqual(await runInWarehouseDiff(executor, insertOnly),
      { dry_run: false, rows_scanned: 100, added: 0, updated: 0, removed: 0, unchanged: 100, batches: 0 });
    const narrowed = planInWarehouseDiff({ ...small, syncId: "sync_upsert", syncMode: "upsert", modelSql: small.modelSql.replace("100", "40") });
    assert.deepEqual(await runInWarehouseDiff(executor, narrowed),
      { dry_run: false, rows_scanned: 40, added: 0, updated: 40, removed: 0, unchanged: 0, batches: 1 });
  });

  it("refuses duplicate and missing primary keys", async () => {
    const duplicate = planInWarehouseDiff({ ...spec, syncId: "sync_dupes", modelSql: "SELECT 1 AS id, 'a' AS email, 'x' AS plan, 1 AS score, 'marketing' AS consent UNION ALL SELECT 1, 'b', 'x', 1, 'marketing'" });
    await assert.rejects(runInWarehouseDiff(executor, duplicate), /duplicate primary key/);
    const missing = planInWarehouseDiff({ ...spec, syncId: "sync_nulls", modelSql: "SELECT NULL::bigint AS id, 'a' AS email, 'x' AS plan, 1 AS score, 'marketing' AS consent" });
    await assert.rejects(runInWarehouseDiff(executor, missing), /without a primary key/);
    assert.equal(await count("SELECT count(*) AS n FROM archway.archway_retl_state WHERE sync_id IN ('sync_dupes', 'sync_nulls')"), 0);
  });
});

describe("In-warehouse diff SQL for every dialect", () => {
  const namespaces = {
    postgres: ["archway"], redshift: ["archway"], clickhouse: ["archway"], bigquery: ["example-project", "archway"],
    snowflake: ["ANALYTICS", "ARCHWAY"], databricks: ["main", "archway"],
  } as const;
  const plans = Object.fromEntries(IN_WAREHOUSE_DIALECTS.map((dialect) => [dialect, planInWarehouseDiff({
    syncId: "4f7c2a3e-0000-4000-8000-000000000001", dialect, stateNamespace: namespaces[dialect],
    modelSql: "SELECT id, email, plan FROM crm.accounts", primaryKeyColumn: "id", hashColumns: ["plan", "email"],
    defaultConsentScope: "analytics", syncMode: "diff",
  })]));

  it("emits each warehouse's hash, quoting, DDL and commit form", () => {
    const expectations: Record<string, readonly (string | RegExp)[]> = {
      postgres: ['"archway"."archway_retl_state"', "encode(sha256(convert_to(", "ON CONFLICT (sync_id, primary_key_hash)", "NOT EXISTS (SELECT 1 FROM"],
      redshift: ["SHA2(", " || CHR(31) || ", "DISTKEY (primary_key_hash) SORTKEY (sync_id, primary_key_hash)", /MERGE INTO .* WHEN MATCHED THEN UPDATE/],
      snowflake: ['"ANALYTICS"."ARCHWAY"."archway_retl_state"', "SHA2(CONCAT_WS(CHR(31)", "TIMESTAMP_TZ", /WHEN MATCHED AND \(t\.row_hash <> s\.row_hash/],
      bigquery: ["`example-project`.`archway`.`archway_retl_state`", "TO_HEX(SHA256(ARRAY_TO_STRING(", "CLUSTER BY sync_id, primary_key_hash", "MERGE INTO"],
      databricks: ["`main`.`archway`.`archway_retl_state`", "sha2(concat_ws(char(31)", "USING DELTA CLUSTER BY", "MERGE INTO"],
      clickhouse: ["`archway`.`archway_retl_state`", "lower(hex(SHA256(arrayStringConcat(", "ENGINE = MergeTree ORDER BY (sync_id, primary_key_hash)", "(t.primary_key_hash IS NULL OR t.primary_key_hash = '')"],
    };
    for (const dialect of IN_WAREHOUSE_DIALECTS) {
      const plan = plans[dialect]!;
      const all = [plan.createStateTableSql, plan.stageSnapshotSql, plan.diffCountsSql, plan.diffDeltasSql, ...plan.commitStateSql].join("\n");
      for (const fragment of expectations[dialect]!) {
        if (typeof fragment === "string") assert.ok(all.includes(fragment), `${dialect}: ${fragment}`);
        else assert.match(all, fragment, dialect);
      }
      const stateColumns = /\((.*)\)/.exec(plan.createStateTableSql)![1]!;
      for (const name of ["sync_id", "primary_key_hash", "row_hash", "last_consent_scope", "updated_at"]) assert.ok(stateColumns.includes(name));
      assert.doesNotMatch(plan.createStateTableSql, /email|plan\b/, `${dialect}: state holds no model column`);
      assert.deepEqual(plan.selectColumns, ["id", "email", "plan"]);
      assert.match(pagedDeltasSql(plan, "a".repeat(64), 5000), /WHERE archway_pk_hash > 'a{64}' ORDER BY archway_pk_hash LIMIT 5000$/);
    }
    assert.match(plans.clickhouse!.commitStateSql[0]!, /^DELETE FROM `archway`\.`archway_retl_state`/);
    assert.match(plans.clickhouse!.commitStateSql[1]!, /^INSERT INTO `archway`\.`archway_retl_state`/);
  });

  it("refuses unsafe models, identifiers, namespaces, ids and cursors", () => {
    const base: InWarehouseDiffSpec = {
      syncId: "sync", dialect: "snowflake", stateNamespace: ["DB", "S"], modelSql: "SELECT id FROM t",
      primaryKeyColumn: "id", hashColumns: [], defaultConsentScope: "unknown", syncMode: "upsert",
    };
    for (const dialect of IN_WAREHOUSE_DIALECTS) {
      for (const modelSql of ["DELETE FROM t", "SELECT 1; DROP TABLE t", "INSERT INTO t VALUES (1)", "SELECT pg_read_file('x')"]) {
        assert.throws(() => planInWarehouseDiff({ ...base, dialect, stateNamespace: ["s"], modelSql }), WarehouseSafeError, `${dialect}: ${modelSql}`);
      }
    }
    assert.throws(() => planInWarehouseDiff({ ...base, modelSql: "SELECT id FROM t -- x" }), WarehouseSafeError);
    assert.throws(() => planInWarehouseDiff({ ...base, primaryKeyColumn: 'id" ; DROP TABLE t; --' }), WarehouseSafeError);
    assert.throws(() => planInWarehouseDiff({ ...base, hashColumns: ["a b"] }), WarehouseSafeError);
    assert.throws(() => planInWarehouseDiff({ ...base, stateNamespace: ["DB", "S", "X"] }), WarehouseSafeError);
    assert.throws(() => planInWarehouseDiff({ ...base, stateNamespace: ["bad-name"] }), WarehouseSafeError);
    assert.throws(() => planInWarehouseDiff({ ...base, syncId: "x' OR '1'='1" }), WarehouseSafeError);
    assert.throws(() => planInWarehouseDiff({ ...base, defaultConsentScope: "everything" as never }), WarehouseSafeError);
    const plan = planInWarehouseDiff(base);
    assert.throws(() => pagedDeltasSql(plan, "' OR 1=1", 10), WarehouseSafeError);
    assert.throws(() => pagedDeltasSql(plan, "", 50_001), WarehouseSafeError);
  });
});

// ---------------------------------------------------------------------------------------------------------------

const profileGraph: SchemaGraph = {
  parentModel: "customers",
  models: {
    customers: {
      name: "customers", kind: "parent", tableName: "profiles", primaryKey: "profile_id",
      columns: {
        profile_id: { name: "profile_id", valueType: "string", privacy: "approved" },
        country: { name: "country", valueType: "string", privacy: "approved" },
        tier: { name: "tier", valueType: "string", privacy: "approved" },
        ltv_minor: { name: "ltv_minor", valueType: "integer", privacy: "approved" },
        first_name: { name: "first_name", valueType: "string", privacy: "sync_blocked" },
      },
    },
  },
};
const goldUs = {
  version: "audience-ir/1", workspaceId: WORKSPACE, parentModel: "customers",
  root: { kind: "group", op: "and", children: [
    { kind: "property", property: "tier", op: "eq", value: "gold" },
    { kind: "property", property: "country", op: "eq", value: "US" },
  ] },
};
const holdout = { bps: 1000, salt: "spring_holdout" };
const pid = (n: number) => `p${String(n).padStart(5, "0")}`;

describe("Mode 3 warehouse audience materialization on PostgreSQL 18", () => {
  let executor: InWarehouseExecutor;
  let members: ReturnType<typeof compileAudienceMembers>;
  const expected = new Set<string>();

  before(async () => {
    executor = postgresInWarehouseExecutor(warehouse);
    await warehouse.query(`CREATE TABLE customer_wh.profiles (workspace_id text, profile_id text, country text, tier text, ltv_minor int, first_name text)`);
    await warehouse.query(`INSERT INTO customer_wh.profiles
      SELECT '${WORKSPACE}', 'p' || lpad(g::text, 5, '0'), CASE WHEN g % 2 = 0 THEN 'US' ELSE 'CA' END,
             CASE WHEN g % 4 = 0 THEN 'gold' ELSE 'silver' END, g, 'Name' || g FROM generate_series(1, 4000) g`);
    // Another tenant's gold US rows in the same table never match.
    await warehouse.query(`INSERT INTO customer_wh.profiles
      SELECT '22222222-2222-4222-a222-222222222222', 'q' || g, 'US', 'gold', g, 'Other' FROM generate_series(1, 100) g`);
    for (let n = 4; n <= 4000; n += 4) expected.add(pid(n));
    members = compileAudienceMembers("postgres", goldUs, profileGraph, { namespace: [warehouseName, "customer_wh"] });
  });

  const planFor = (bps = holdout.bps) =>
    planWarehouseMaterialization({ audienceId: "aud_gold_us", members, holdout: { ...holdout, bps }, stateNamespace: ["archway"] });
  const heldOf = (ids: Iterable<string>, bps = holdout.bps) => new Set([...ids].filter((id) => holdoutBucket(holdout.salt, id) < bps));

  it("computes the holdout bucket in SQL exactly like the JavaScript twin", async () => {
    const query = memberPageQuery(members, holdout, "", 2000);
    const rows = await executor.rows(managed(query.sql), query.parameters, 2000);
    assert.equal(rows.length, expected.size);
    for (const row of rows) {
      assert.ok(expected.has(String(row.profile_id)));
      assert.equal(Number(row.holdout_bucket), holdoutBucket(holdout.salt, String(row.profile_id)));
    }
    const held = heldOf(expected);
    assert.ok(held.size > 50 && held.size < 150, `about 10% held out, got ${held.size}`);
    assert.notDeepEqual(heldOf(expected), new Set([...expected].filter((id) => holdoutBucket("other_salt", id) < holdout.bps)));
  });

  it("previews members and holdouts page by page with a resumable cursor", async () => {
    const query = (q: WarehouseQuery, maxRows: number) => executor.rows(managed(q.sql), q.parameters ?? [], maxRows);
    const held = heldOf(expected).size;
    const full = await previewWarehouseMaterialization(query, members, holdout, { pageSize: 250, maxPages: 10 });
    assert.deepEqual(full, { members: 1000, held_out: held, eligible: 1000 - held, pages: 5, complete: true, next_cursor: null });
    const first = await previewWarehouseMaterialization(query, members, holdout, { pageSize: 300, maxPages: 2 });
    assert.equal(first.complete, false);
    assert.equal(first.next_cursor, pid(2400));
    const rest = await previewWarehouseMaterialization(query, members, holdout, { pageSize: 300, maxPages: 10, cursor: first.next_cursor! });
    assert.equal(first.members + rest.members, 1000);
    assert.equal(first.held_out + rest.held_out, held);
  });

  it("dry run streams deltas but leaves no state", async () => {
    const result = await runWarehouseMaterialization(executor, planFor(), { runKey: "dry", dryRun: true, pageSize: 400 });
    assert.equal(result.entered + result.newly_held_out, 1000);
    assert.equal(await count("SELECT count(*) AS n FROM pg_tables WHERE tablename = 'archway_audience_state'"), 0);
  });

  it("enters active members, reports holdouts, and emits ready cohort delta batches", async () => {
    const batches: CohortDeltaBatch[] = [];
    const result = await runWarehouseMaterialization(executor, planFor(), { runKey: "run-1", pageSize: 300, onBatch: async (b) => { batches.push(b); } });
    const held = heldOf(expected);
    assert.deepEqual(result, { dry_run: false, members: 1000, held_out: held.size, entered: 1000 - held.size, exited: 0, newly_held_out: held.size, batches: 4 });
    const entered = batches.flatMap((b) => b.entered.map((m) => m.profileId));
    assert.deepEqual(new Set(entered), new Set([...expected].filter((id) => !held.has(id))));
    assert.deepEqual(new Set(batches.flatMap((b) => b.heldOut)), held);
    assert.equal(batches.flatMap((b) => b.exited).length, 0);
    const keys = batches.flatMap((b) => b.entered.map((m) => m.idempotencyKey));
    assert.ok(keys.every((key) => /^[0-9a-f]{64}$/.test(key)));
    assert.equal(new Set(keys).size, keys.length);
    assert.deepEqual(batches.map((b) => b.nextCursor === null), [false, false, false, true]);
    assert.equal(await count("SELECT count(*) AS n FROM archway.archway_audience_state WHERE audience_id = 'aud_gold_us'"), 1000);
  });

  it("re-runs idempotently, then emits exits, entries and holdout releases as membership changes", async () => {
    assert.deepEqual(await runWarehouseMaterialization(executor, planFor(), { runKey: "run-2" }),
      { dry_run: false, members: 1000, held_out: heldOf(expected).size, entered: 0, exited: 0, newly_held_out: 0, batches: 0 });

    const leaving = [...expected].slice(0, 50);
    await warehouse.query("UPDATE customer_wh.profiles SET tier = 'silver' WHERE profile_id = ANY($1)", [leaving]);
    const joining = Array.from({ length: 20 }, (_, i) => pid(5001 + i));
    for (const id of joining) {
      await warehouse.query("INSERT INTO customer_wh.profiles VALUES ($1, $2, 'US', 'gold', 1, 'New')", [WORKSPACE, id]);
    }
    const batches: CohortDeltaBatch[] = [];
    const result = await runWarehouseMaterialization(executor, planFor(), { runKey: "run-3", onBatch: async (b) => { batches.push(b); } });
    const leftActive = leaving.filter((id) => !heldOf([id]).size);
    const joinedHeld = heldOf(joining);
    assert.deepEqual(new Set(batches.flatMap((b) => b.exited.map((m) => m.profileId))), new Set(leftActive));
    assert.deepEqual(new Set(batches.flatMap((b) => b.entered.map((m) => m.profileId))), new Set(joining.filter((id) => !joinedHeld.has(id))));
    assert.deepEqual(new Set(batches.flatMap((b) => b.heldOut)), joinedHeld);
    assert.equal(result.members, 970);

    // Removing the holdout moves every held-out member into the cohort.
    const current = [...expected].filter((id) => !leaving.includes(id)).concat(joining);
    const released = await runWarehouseMaterialization(executor, planFor(0), { runKey: "run-4" });
    assert.equal(released.entered, heldOf(current).size);
    assert.equal(released.held_out, 0);
    assert.equal((await runWarehouseMaterialization(executor, planFor(0), { runKey: "run-5" })).batches, 0);
  });

  it("refuses audiences that touch sync-blocked or unregistered columns (segmentation + warehouse_export, fail-closed)", () => {
    const filtered = (property: string) => ({ ...goldUs, root: { kind: "property", property, op: "eq", value: "Ada" } });
    assert.throws(() => compileAudienceMembers("postgres", filtered("first_name"), profileGraph, { namespace: [warehouseName, "customer_wh"] }), AudienceCompileError);
    assert.throws(() => compileAudienceMembers("redshift", filtered("email"), profileGraph, { namespace: ["dev", "public"] }), AudienceCompileError);
    const blockedKey: SchemaGraph = { ...profileGraph, models: { customers: { ...profileGraph.models.customers!, columns: {
      ...profileGraph.models.customers!.columns, profile_id: { name: "profile_id", valueType: "string", privacy: "sync_blocked" },
    } } } };
    assert.throws(() => compileAudienceMembers("bigquery", goldUs, blockedKey, { namespace: ["example-project", "views"] }), AudienceCompileError);
  });

  it("compiles holdout pages and stateful plans for BigQuery, Snowflake, Databricks and Redshift", () => {
    const cases = {
      bigquery: { namespace: ["example-project", "views"], bucket: "MOD(CAST(CONCAT('0x', SUBSTR(TO_HEX(MD5(", cursor: "@archway_cursor", marker: /@p1/ },
      snowflake: { namespace: ["ANALYTICS", "VIEWS"], bucket: "MOD(TO_NUMBER(SUBSTR(MD5(", cursor: "> ?", marker: /"workspace_id" = \?/ },
      databricks: { namespace: ["main", "views"], bucket: "pmod(CAST(conv(substr(md5(", cursor: ":archway_cursor", marker: /:p1/ },
      redshift: { namespace: ["dev", "public"], bucket: "MOD(STRTOL(SUBSTRING(MD5(", cursor: ":archway_cursor", marker: /:p1\b/ },
    } as const;
    for (const [dialect, c] of Object.entries(cases) as [keyof typeof cases, typeof cases[keyof typeof cases]][]) {
      const compiled = compileAudienceMembers(dialect, goldUs, profileGraph, { namespace: c.namespace as unknown as [string, string] });
      const page = memberPageQuery(compiled, holdout, "p00100", 1000);
      assert.ok(page.sql.includes(c.bucket), dialect);
      assert.ok(page.sql.includes(c.cursor), dialect);
      assert.match(page.sql, c.marker);
      assert.deepEqual(page.parameters!.at(-1), { name: "archway_cursor", type: "string", value: "p00100" });
      assert.equal(page.parameters!.length, compiled.parameters.length + 1);
      const plan = planWarehouseMaterialization({ audienceId: "aud_1", members: compiled, holdout, stateNamespace: c.namespace });
      assert.ok(plan.stageMembersSql.includes(c.bucket));
      assert.match(plan.deltaSql, /FULL OUTER JOIN/);
      assert.match(plan.commitStateSql[0]!, /^MERGE INTO/);
      assert.doesNotMatch(plan.createStateTableSql, /email|first_name/);
    }
    assert.doesNotMatch(compileAudienceMembers("redshift", goldUs, profileGraph, { namespace: ["dev", "public"] }).sql, /\?/);
    assert.throws(() => planWarehouseMaterialization({ audienceId: "a", members, holdout: { bps: 10_001, salt: "s" }, stateNamespace: ["archway"] }), WarehouseSafeError);
    assert.throws(() => planWarehouseMaterialization({ audienceId: "a", members, holdout: { bps: 10, salt: "x' OR 1=1" }, stateNamespace: ["archway"] }), WarehouseSafeError);
  });

  after(async () => {
    await warehouse.end();
    await admin.query(`DROP DATABASE ${warehouseName} WITH (FORCE)`);
    await admin.end();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// CRM and ESP object actions against a stateful loopback vendor.

const crmGraph: SchemaGraph = {
  parentModel: "crm_contacts",
  models: {
    crm_contacts: {
      name: "crm_contacts", kind: "parent", tableName: "crm_contacts", primaryKey: "contact_id",
      columns: {
        contact_id: { name: "contact_id", valueType: "string", privacy: "approved" },
        email: { name: "email", valueType: "string", privacy: "sync_only" },
        company_domain: { name: "company_domain", valueType: "string", privacy: "approved" },
        plan: { name: "plan", valueType: "string", privacy: "approved" },
        deal_amount: { name: "deal_amount", valueType: "number", privacy: "approved" },
        external_id: { name: "external_id", valueType: "string", privacy: "approved" },
        first_name: { name: "first_name", valueType: "string", privacy: "sync_blocked" },
        notes: { name: "notes", valueType: "string", privacy: "redacted" },
        ssn: { name: "ssn", valueType: "string", privacy: "blocked" },
      },
    },
  },
};
const people = [
  { contact_id: "c1", email: "ada@example.com", company_domain: "example.com", plan: "pro", deal_amount: 1200, external_id: "EXT-1", consent: "marketing", is_deleted: false, first_name: "Ada" },
  { contact_id: "c2", email: "bo@example.com", company_domain: "new.io", plan: "free", deal_amount: 80, external_id: "EXT-2", consent: "analytics", is_deleted: false, first_name: "Bo" },
  { contact_id: "c3", email: "cy@example.com", company_domain: "cy.dev", plan: "team", deal_amount: 400, external_id: "EXT-3", consent: "denied", is_deleted: false, first_name: "Cy" },
];

type Stored = { id: string; properties: Record<string, unknown> };
const vendor = {
  hubspot: new Map<string, Map<string, Stored>>(),
  salesforce: new Map<string, Map<string, Stored>>(),
  klaviyo: new Map<string, Stored>(),
  next: 100,
  fail: undefined as number | undefined,
  reset() {
    this.hubspot = new Map(); this.salesforce = new Map(); this.klaviyo = new Map(); this.fail = undefined;
  },
};
const store = (family: Map<string, Map<string, Stored>>, object: string) => {
  if (!family.has(object)) family.set(object, new Map());
  return family.get(object)!;
};

function vendorReply(request: RequestRecord): Reply {
  if (vendor.fail) return { status: vendor.fail, body: { message: "injected" } };
  const url = new URL(request.path, "http://vendor");
  const body = request.body ? JSON.parse(request.body) : undefined;
  let m = /^\/crm\/v3\/objects\/(contacts|companies|deals)\/batch\/(upsert|read|create|update|archive)$/.exec(url.pathname);
  if (m) {
    const objects = store(vendor.hubspot, m[1]!);
    const find = (key: string, value: string) => [...objects.values()].find((o) => String(o.properties[key]).toLowerCase() === value.toLowerCase());
    switch (m[2]) {
      case "upsert": return { body: { status: "COMPLETE", results: body.inputs.map((input: { id: string; idProperty: string; properties: Record<string, unknown> }) => {
        const existing = find(input.idProperty, input.id) ?? { id: String(vendor.next++), properties: {} };
        existing.properties = { ...existing.properties, ...input.properties };
        objects.set(existing.id, existing);
        return existing;
      }) } };
      case "read": return { status: 207, body: { results: body.inputs.flatMap((input: { id: string }) => {
        const found = find(body.idProperty, input.id);
        return found ? [found] : [];
      }), errors: [] } };
      case "create": return { status: 201, body: { results: body.inputs.map((input: { properties: Record<string, unknown> }) => {
        const created = { id: String(vendor.next++), properties: input.properties };
        objects.set(created.id, created);
        return created;
      }) } };
      case "update": for (const input of body.inputs) objects.get(input.id)!.properties = { ...objects.get(input.id)!.properties, ...input.properties };
        return { body: { results: [] } };
      default: for (const input of body.inputs) objects.delete(input.id);
        return { status: 204 };
    }
  }
  m = /^\/services\/data\/v62\.0\/(?:composite\/sobjects(?:\/(Contact|Account)\/([A-Za-z_]+))?|query)$/.exec(url.pathname);
  if (m) {
    if (url.pathname.endsWith("/query")) {
      const soql = url.searchParams.get("q")!;
      const parsed = /^SELECT Id, (\w+) FROM (Contact|Account) WHERE \1 IN \((.*)\)$/.exec(soql)!;
      const values = [...parsed[3]!.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((v) => v[1]!.replace(/\\(.)/g, "$1"));
      const records = [...store(vendor.salesforce, parsed[2]!).values()].filter((r) => values.includes(String(r.properties[parsed[1]!])));
      return { body: { done: true, records: records.map((r) => ({ Id: r.id, [parsed[1]!]: r.properties[parsed[1]!] })) } };
    }
    if (m[1]) {
      const objects = store(vendor.salesforce, m[1]);
      return { body: body.records.map((record: Record<string, unknown>) => {
        const { attributes: _attributes, ...fields } = record;
        const existing = [...objects.values()].find((o) => o.properties[m![2]!] === record[m![2]!]);
        const target = existing ?? { id: `003${String(vendor.next++).padStart(12, "0")}`, properties: {} };
        target.properties = { ...target.properties, ...fields };
        objects.set(target.id, target);
        return { id: target.id, success: true, created: !existing, errors: [] };
      }) };
    }
    if (request.method === "DELETE") {
      const ids = url.searchParams.get("ids")!.split(",");
      for (const objects of vendor.salesforce.values()) for (const id of ids) objects.delete(id);
      return { body: ids.map((id) => ({ id, success: true, errors: [] })) };
    }
    return { body: body.records.map((record: Record<string, unknown> & { attributes: { type: string }; id?: string }) => {
      const objects = store(vendor.salesforce, record.attributes.type);
      const { attributes: _attributes, id, ...fields } = record;
      const target = id ? objects.get(id)! : { id: `001${String(vendor.next++).padStart(12, "0")}`, properties: {} };
      target.properties = { ...target.properties, ...fields };
      objects.set(target.id, target);
      return { id: target.id, success: true, errors: [] };
    }) };
  }
  const profiles = vendor.klaviyo;
  const byEmail = (email: unknown) => [...profiles.values()].find((p) => p.properties.email === email);
  if (url.pathname === "/api/profile-import/") {
    const profile = byEmail(body.data.attributes.email) ?? { id: `01K${vendor.next++}`, properties: {} };
    profile.properties = { ...profile.properties, ...body.data.attributes };
    profiles.set(profile.id, profile);
    return { status: 200, body: { data: { type: "profile", id: profile.id } } };
  }
  if (url.pathname === "/api/profiles/" && request.method === "POST") {
    if (byEmail(body.data.attributes.email)) return { status: 409, body: { errors: [{ code: "duplicate_profile" }] } };
    const profile = { id: `01K${vendor.next++}`, properties: body.data.attributes };
    profiles.set(profile.id, profile);
    return { status: 201, body: { data: { type: "profile", id: profile.id } } };
  }
  if (url.pathname === "/api/profiles/" && request.method === "GET") {
    const email = /^equals\(email,"(.*)"\)$/.exec(url.searchParams.get("filter")!)![1];
    const found = byEmail(email);
    return { body: { data: found ? [{ type: "profile", id: found.id }] : [] } };
  }
  m = /^\/api\/profiles\/([A-Za-z0-9]+)\/$/.exec(url.pathname);
  if (m && request.method === "PATCH") {
    profiles.get(m[1]!)!.properties = { ...profiles.get(m[1]!)!.properties, ...body.data.attributes };
    return { body: { data: { type: "profile", id: m[1] } } };
  }
  if (url.pathname === "/api/data-privacy-deletion-jobs/") {
    const found = byEmail(body.data.attributes.profile.data.attributes.email);
    if (found) profiles.delete(found.id);
    return { status: 202 };
  }
  throw new Error(`unexpected vendor request ${request.method} ${request.path}`);
}

describe("Klaviyo email changes across accounts", () => {
  const input = {
    graph: crmGraph,
    spec: {
      model: "crm_contacts", target: "klaviyo_profile", sync_mode: "update_only",
      match_key: { source_column: "external_id", target_field: "external_id" },
      field_mappings: [{ source_column: "email", target_field: "email" }], consent: { column: "consent" },
    },
    row: { external_id: "stable-source-id", email: "new+vip@example.test", consent: "marketing" },
  };
  function account() {
    const owner = { id: "01SAME", external_id: input.row.external_id, email: "old@example.test" };
    const profiles = [owner];
    const accountInfo = { type: "account", id: randomUUID().replaceAll("-", ""), attributes: { test_account: true } };
    const writes: unknown[] = [];
    let reads = 0;
    const runtime: ObjectActionRuntime = {
      credentials: { token: "synthetic-key" },
      fetch: async (url, init) => {
        const target = new URL(String(url));
        if (init?.method === "GET") {
          reads++;
          if (target.pathname === "/api/accounts") return Response.json({ data: [accountInfo] });
          const filter = target.searchParams.get("filter");
          const parsed = /^equals\((external_id|email),"([^"]+)"\)$/.exec(filter ?? "");
          if (!parsed || target.pathname !== "/api/profiles/") return new Response(null, { status: 400 });
          const matches = profiles.filter(p => (parsed[1] === "email" ? p.email : p.external_id) === parsed[2]);
          return Response.json({ data: matches.map(({ id, ...attributes }) => ({ type: "profile", id, attributes })) });
        }
        const body = JSON.parse(String(init?.body));
        writes.push({ method: init?.method, path: target.pathname, body });
        owner.email = body.data.attributes.email;
        return Response.json({ data: { type: "profile", id: owner.id } });
      },
    };
    return { binding: { destinationId: randomUUID(), accountId: accountInfo.id, runtime }, accountInfo, profiles, owner, writes, reads: () => reads };
  }

  it("reviews independently and PATCHes only the reviewed profile, preserving an email owned by someone else", async () => {
    const conflict = account();
    const other = { id: "01OTHER", external_id: "another-id", email: input.row.email };
    conflict.profiles.push(other);
    const eligible = account();
    const destinations = [conflict.binding, eligible.binding];
    const offline = await runObjectActions({ ...input, rows: [input.row], runtime: eligible.binding.runtime, dryRun: true });
    assert.equal(offline.totals.planned, 1);
    assert.equal(eligible.reads(), 0);
    const preview = await runKlaviyoEmailChange({ ...input, destinations });
    assert.deepEqual(preview.map(r => [r.destination_id, r.status, r.reason]), [
      [conflict.binding.destinationId, "blocked", "email_owned_by_another_profile"],
      [eligible.binding.destinationId, "planned", undefined],
    ]);
    assert.equal(preview[0]!.review_digest, undefined);
    assert.match(preview[1]!.review_digest!, /^[a-f0-9]{64}$/);
    assert.equal(conflict.writes.length + eligible.writes.length, 0);
    const requests = destinations.map((binding, index) => ({ ...binding, reviewDigest: preview[index]!.review_digest }));
    const apply = () => runKlaviyoEmailChange({ ...input, destinations: requests, dryRun: false });
    const result = await apply();
    assert.deepEqual(result.map(r => [r.status, r.reason]), [["blocked", "review_required"], ["ok", undefined]]);
    assert.equal(conflict.writes.length, 0);
    assert.equal(conflict.owner.email, "old@example.test");
    assert.equal(other.email, input.row.email);
    assert.equal(eligible.owner.email, input.row.email);
    assert.equal((await apply())[1]!.reason, "unchanged");
    assert.deepEqual(eligible.writes, [{ method: "PATCH", path: "/api/profiles/01SAME/",
      body: { data: { type: "profile", id: "01SAME", attributes: { email: input.row.email } } } }]);
    assert.doesNotMatch(JSON.stringify([preview, result]), /example\.test|stable-source-id|synthetic-key|01SAME|01OTHER/);
  });

  it("blocks changed bindings, stale profiles, reassigned email and lost consent after review", async () => {
    const a = account();
    const [plan] = await runKlaviyoEmailChange({ ...input, destinations: [a.binding] });
    const apply = async (binding = a.binding, row = input.row) => {
      const [outcome] = await runKlaviyoEmailChange({
        ...input, row, destinations: [{ ...binding, reviewDigest: plan!.review_digest }], dryRun: false,
      });
      return outcome!.reason;
    };
    const reads = a.reads();
    assert.equal(await apply(a.binding, { ...input.row, consent: "denied" }), "consent");
    assert.equal(a.reads(), reads);
    assert.equal(await apply({ ...a.binding, destinationId: randomUUID() }), "stale_review");
    assert.equal(await apply(a.binding, { ...input.row, email: "other@example.test" }), "stale_review");
    a.owner.id = "01MOVED";
    assert.equal(await apply(), "stale_review");
    a.owner.id = "01SAME";
    a.owner.email = "another@example.test";
    assert.equal(await apply(), "stale_review");
    a.profiles.push({ id: "01OTHER", external_id: "another", email: input.row.email });
    assert.equal(await apply(), "email_owned_by_another_profile");
    a.profiles[1]!.external_id = input.row.external_id;
    assert.equal(await apply(), "ambiguous_match");
    a.profiles.length = 0;
    assert.equal(await apply(), "not_found");
    assert.equal(a.writes.length, 0);
  });

  it("withholds success if an acknowledged change cannot be read back on the same profile", async () => {
    const accountA = account();
    const transport = accountA.binding.runtime.fetch!;
    accountA.binding.runtime = {
      ...accountA.binding.runtime,
      fetch: async (url, init) => init?.method === "PATCH"
        ? Response.json({ data: { type: "profile", id: accountA.owner.id } }) : transport(url, init),
    };
    const [plan] = await runKlaviyoEmailChange({ ...input, destinations: [accountA.binding] });
    const [outcome] = await runKlaviyoEmailChange({
      ...input, dryRun: false, destinations: [{ ...accountA.binding, reviewDigest: plan!.review_digest }],
    });
    assert.equal(outcome!.status, "blocked");
    assert.equal(outcome!.reason, "unconfirmed_update");
  });

  it("distinguishes lost acknowledgements and failed verification from pre-write failures per account", async () => {
    const cases = ["lost", "malformed", "failed", "throttled", "expired", "clear"] as const;
    const accounts = cases.map(() => account());
    const destinations = accounts.map(a => a.binding);
    const preview = await runKlaviyoEmailChange({ ...input, destinations });
    for (const [index, mode] of cases.entries()) {
      const { binding, writes } = accounts[index]!;
      const transport = binding.runtime.fetch!;
      binding.runtime = { ...binding.runtime, fetch: async (url, init) => {
        if (init?.method === "GET" && writes.length && (mode === "throttled" || mode === "expired")) {
          return new Response(null, { status: mode === "throttled" ? 429 : 401 });
        }
        const response = await transport(url, init);
        if (init?.method === "PATCH") {
          if (mode === "lost") throw new Error("connection lost after update");
          if (mode === "malformed") return new Response("{");
          if (mode === "failed") return new Response(null, { status: 503 });
        }
        return response;
      } };
    }
    const apply = () => runKlaviyoEmailChange({
      ...input, dryRun: false,
      destinations: destinations.map((binding, i) => ({ ...binding, reviewDigest: preview[i]!.review_digest })),
    });
    const result = await apply();
    assert.deepEqual(result.map(r => [r.status, r.reason]), cases.map(mode =>
      mode === "clear" ? ["ok", undefined] : ["blocked", "unconfirmed_update"]));
    assert.ok(accounts.every(a => a.owner.email === input.row.email));
    await apply();
    assert.ok(accounts.every(a => a.writes.length === 1));
  });

  it("checks each test account before row disclosure and isolates a credential failure and a PATCH conflict", async () => {
    const swapped = account();
    const failing = account();
    const race = account();
    const clear = account();
    const destinations = [swapped, failing, race, clear].map(a => a.binding);
    const preview = await runKlaviyoEmailChange({ ...input, destinations });
    const before = swapped.reads();
    swapped.accountInfo.id = "DifferentAccount";
    failing.binding.runtime = { ...failing.binding.runtime, fetch: async () => new Response(null, { status: 401 }) };
    const raceTransport = race.binding.runtime.fetch!;
    race.binding.runtime = {
      ...race.binding.runtime,
      fetch: async (url, init) => init?.method === "PATCH"
        ? new Response(null, { status: 409 }) : raceTransport(url, init),
    };
    const result = await runKlaviyoEmailChange({
      ...input, dryRun: false,
      destinations: destinations.map((binding, index) => ({ ...binding, reviewDigest: preview[index]!.review_digest })),
    });
    assert.deepEqual(result.map(r => [r.status, r.reason]), [
      ["blocked", "account_mismatch"], ["reauth", "http_401"], ["rejected", "http_409"], ["ok", undefined],
    ]);
    assert.equal(swapped.reads(), before + 1);
    assert.deepEqual([swapped, failing, race, clear].map(a => a.writes.length), [0, 0, 0, 1]);
    swapped.accountInfo.id = swapped.binding.accountId;
    swapped.accountInfo.attributes.test_account = false;
    const [blocked] = await runKlaviyoEmailChange({ ...input, destinations: [swapped.binding] });
    assert.equal(blocked!.reason, "account_mismatch");
    assert.equal(swapped.reads(), before + 2);
    assert.doesNotMatch(JSON.stringify(result), /DifferentAccount|example\.test|synthetic-key/);
  });
});

describe("CRM direct object actions", () => {
  const runtime = (extra: Partial<ObjectActionRuntime> = {}): ObjectActionRuntime => ({
    credentials: { token: "vendor-token-123", instance_url: "https://acme.my.salesforce.com" }, loopbackOrigin: origin, ...extra,
  });
  const run = (spec: Record<string, unknown>, rows: Record<string, unknown>[] = people, dryRun = false) =>
    runObjectActions({ spec: { model: "crm_contacts", ...spec }, graph: crmGraph, rows, runtime: runtime(), dryRun });
  const sent = () => requests.map((r) => `${r.method} ${new URL(r.path, "http://x").pathname}`);

  before(() => { respond = vendorReply; });

  it("hubspot_contact: upserts by email and blocks the denied row before dispatch", async () => {
    vendor.reset();
    requests.length = 0;
    const report = await run({
      target: "hubspot_contact", sync_mode: "upsert", match_key: { source_column: "email", target_field: "email" },
      field_mappings: [{ source_column: "plan", target_field: "plan_tier" }], consent: { column: "consent" },
    });
    assert.deepEqual(report.outcomes.map((o) => o.status), ["ok", "ok", "blocked"]);
    assert.equal(report.outcomes[2]!.reason, "consent");
    assert.deepEqual(report.outcomes[0]!.fields, ["email", "plan_tier"]);
    assert.deepEqual(sent(), ["POST /crm/v3/objects/contacts/batch/upsert"]);
    assert.equal(requests[0]!.headers.authorization, "Bearer vendor-token-123");
    assert.doesNotMatch(requests[0]!.body, /cy@example\.com|first_name|Ada/);
    assert.deepEqual([...store(vendor.hubspot, "contacts").values()].map((c) => c.properties), [
      { email: "ada@example.com", plan_tier: "pro" }, { email: "bo@example.com", plan_tier: "free" },
    ]);
    assert.doesNotMatch(JSON.stringify(report), /@example\.com/);
  });

  it("hubspot_company: insert_only creates new companies and skips existing ones", async () => {
    vendor.reset();
    store(vendor.hubspot, "companies").set("7", { id: "7", properties: { domain: "example.com" } });
    requests.length = 0;
    const report = await run({
      target: "hubspot_company", sync_mode: "insert_only", match_key: { source_column: "company_domain", target_field: "domain" },
      field_mappings: [{ source_column: "plan", target_field: "plan_tier" }], consent: { default_scope: "analytics" },
    });
    assert.deepEqual(report.outcomes.map((o) => [o.status, o.reason]), [["skipped", "exists"], ["ok", undefined], ["ok", undefined]]);
    assert.deepEqual(sent(), ["POST /crm/v3/objects/companies/batch/read", "POST /crm/v3/objects/companies/batch/create"]);
    assert.equal(store(vendor.hubspot, "companies").size, 3);
  });

  it("hubspot_deal: mirror_delete archives flagged rows (even without consent) and upserts the rest", async () => {
    vendor.reset();
    store(vendor.hubspot, "deals").set("9", { id: "9", properties: { deal_external_id: "EXT-3", amount: 1 } });
    requests.length = 0;
    const rows = [people[0]!, { ...people[2]!, is_deleted: true }];
    const report = await run({
      target: "hubspot_deal", sync_mode: "mirror_delete", match_key: { source_column: "external_id", target_field: "deal_external_id" },
      field_mappings: [{ source_column: "deal_amount", target_field: "amount" }], consent: { column: "consent" },
      delete_behavior: { flag_column: "is_deleted", mode: "archive" },
    }, rows);
    assert.deepEqual(report.outcomes.map((o) => [o.op, o.status]), [["upsert", "ok"], ["delete", "ok"]]);
    assert.deepEqual(sent(), ["POST /crm/v3/objects/deals/batch/read", "POST /crm/v3/objects/deals/batch/archive", "POST /crm/v3/objects/deals/batch/upsert"]);
    assert.deepEqual([...store(vendor.hubspot, "deals").values()].map((d) => d.properties), [{ deal_external_id: "EXT-1", amount: 1200 }]);
  });

  it("salesforce_contact: upserts by external id through sObject Collections", async () => {
    vendor.reset();
    requests.length = 0;
    const report = await run({
      target: "salesforce_contact", sync_mode: "upsert", match_key: { source_column: "external_id", target_field: "External_Id__c" },
      field_mappings: [{ source_column: "email", target_field: "Email" }], consent: { column: "consent" },
    });
    assert.deepEqual(report.outcomes.map((o) => o.status), ["ok", "ok", "blocked"]);
    assert.deepEqual(sent(), ["PATCH /services/data/v62.0/composite/sobjects/Contact/External_Id__c"]);
    const body = JSON.parse(requests[0]!.body);
    assert.equal(body.allOrNone, false);
    assert.deepEqual(body.records[0], { attributes: { type: "Contact" }, External_Id__c: "EXT-1", Email: "ada@example.com" });
  });

  it("salesforce_account: update_only updates matches, skips misses and escapes SOQL literals", async () => {
    vendor.reset();
    store(vendor.salesforce, "Account").set("001000000000001", { id: "001000000000001", properties: { External_Id__c: "EXT-1" } });
    requests.length = 0;
    const rows = [people[0]!, { ...people[1]!, external_id: "O'Brien\\x" }];
    const report = await run({
      target: "salesforce_account", sync_mode: "update_only", match_key: { source_column: "external_id", target_field: "External_Id__c" },
      field_mappings: [{ source_column: "plan", target_field: "Plan__c" }], consent: { default_scope: "analytics" },
    }, rows);
    assert.deepEqual(report.outcomes.map((o) => [o.status, o.reason]), [["ok", undefined], ["skipped", "not_found"]]);
    assert.deepEqual(sent(), ["GET /services/data/v62.0/query", "PATCH /services/data/v62.0/composite/sobjects"]);
    assert.ok(new URL(requests[0]!.path, "http://x").searchParams.get("q")!.includes("'O\\'Brien\\\\x'"));
    assert.equal(store(vendor.salesforce, "Account").get("001000000000001")!.properties.Plan__c, "pro");
  });

  it("klaviyo_profile: needs marketing consent; insert_only treats 409 as existing; update_only patches by lookup", async () => {
    vendor.reset();
    requests.length = 0;
    const spec = {
      target: "klaviyo_profile", match_key: { source_column: "email", target_field: "email" },
      field_mappings: [{ source_column: "plan", target_field: "properties.plan" }], consent: { column: "consent" },
    };
    const upsert = await run({ ...spec, sync_mode: "upsert" });
    assert.deepEqual(upsert.outcomes.map((o) => [o.status, o.reason]), [["ok", undefined], ["blocked", "consent"], ["blocked", "consent"]]);
    assert.equal(requests[0]!.headers.authorization, "Klaviyo-API-Key vendor-token-123");
    assert.equal(requests[0]!.headers.revision, "2026-10-15");
    assert.deepEqual(JSON.parse(requests[0]!.body), { data: { type: "profile", attributes: { email: "ada@example.com", properties: { plan: "pro" } } } });
    const insert = await run({ ...spec, sync_mode: "insert_only" }, [people[0]!]);
    assert.deepEqual(insert.outcomes.map((o) => [o.status, o.reason]), [["skipped", "exists"]]);
    const update = await run({ ...spec, sync_mode: "update_only" }, [{ ...people[0]!, plan: "enterprise" }, { ...people[1]!, consent: "marketing" }]);
    assert.deepEqual(update.outcomes.map((o) => [o.status, o.reason]), [["ok", undefined], ["skipped", "not_found"]]);
    assert.deepEqual([...vendor.klaviyo.values()].map((p) => p.properties), [{ email: "ada@example.com", properties: { plan: "enterprise" } }]);
    const removal = await run({ ...spec, sync_mode: "mirror_delete", delete_behavior: { flag_column: "is_deleted", mode: "delete" } },
      [{ ...people[0]!, is_deleted: "true", consent: "denied" }]);
    assert.deepEqual(removal.outcomes.map((o) => [o.op, o.status]), [["delete", "ok"]]);
    assert.equal(vendor.klaviyo.size, 0);
  });

  it("previews a mirror deletion, then reinserts the same key with a new mapping after removal", async () => {
    vendor.reset();
    requests.length = 0;
    const row = people[0]!;
    const spec = {
      target: "klaviyo_profile", sync_mode: "mirror_delete", match_key: { source_column: "email", target_field: "email" },
      field_mappings: [{ source_column: "plan", target_field: "properties.plan" }], consent: { column: "consent" },
      delete_behavior: { flag_column: "is_deleted", mode: "delete" },
    };
    const remapped = { ...spec, field_mappings: [{ source_column: "plan", target_field: "properties.tier" }] };
    const removed = { ...row, consent: "denied", is_deleted: true };
    const preview = async (config: typeof spec, input: Record<string, unknown>) => {
      const before = requests.length;
      const plan = await run(config, [input], true);
      assert.equal(requests.length, before);
      assert.equal(plan.totals.planned, 1);
      return plan.outcomes[0]!;
    };
    const original = await preview(spec, row);
    assert.equal(original.op, "upsert");
    assert.deepEqual(original.fields, ["email", "properties.plan"]);
    await run(spec, [row]);
    const removal = await preview(spec, removed);
    assert.equal(removal.op, "delete");
    assert.deepEqual(removal.fields, []);
    assert.equal(removal.match_hash, original.match_hash);
    assert.equal(vendor.klaviyo.size, 1);
    const submission = await run(spec, [removed]);
    assert.equal(submission.outcomes[0]!.reason, "deletion_requested");
    assert.deepEqual(JSON.parse(requests[1]!.body).data.attributes.profile.data.attributes, { email: row.email });
    assert.equal(vendor.klaviyo.size, 0);
    const inserted = await preview(remapped, row);
    assert.equal(inserted.match_hash, original.match_hash);
    assert.deepEqual(inserted.fields, ["email", "properties.tier"]);
    assert.equal((await run(remapped, [{ ...row, consent: "denied" }])).totals.blocked, 1);
    await run(remapped, [row]);
    assert.deepEqual(sent(), ["POST /api/profile-import/", "POST /api/data-privacy-deletion-jobs/", "POST /api/profile-import/"]);
    assert.deepEqual([...vendor.klaviyo.values()].map((p) => p.properties), [{ email: row.email, properties: { tier: row.plan } }]);
  });

  it("refuses ambiguous mirror flags and unsupported deletions before dispatching any row", async () => {
    requests.length = 0;
    const spec = {
      target: "klaviyo_profile", sync_mode: "mirror_delete", match_key: { source_column: "email", target_field: "email" },
      consent: { column: "consent" }, delete_behavior: { flag_column: "is_deleted", mode: "delete" },
    };
    const invalid = (error: unknown) => error instanceof ObjectActionError && error.code === "invalid_spec";
    for (const dryRun of [true, false]) {
      for (const flag of [undefined, null, "maybe", 2, ["true"]]) {
        await assert.rejects(run(spec, [people[0]!, { ...people[1]!, is_deleted: flag }], dryRun), invalid);
      }
      const opposite = { ...people[0]!, email: people[0]!.email.toUpperCase(), is_deleted: true };
      await assert.rejects(run(spec, [people[0]!, opposite], dryRun), invalid);
      await assert.rejects(run(spec, [opposite, people[0]!], dryRun), invalid);
      for (const override of [
        { sync_mode: "upsert" }, { target: "klaviyo_event" },
        { match_key: { source_column: "external_id", target_field: "external_id" } },
      ]) {
        await assert.rejects(run({ ...spec, ...override }, [{ ...people[0]!, is_deleted: true }], dryRun), invalid);
      }
    }
    assert.equal(requests.length, 0);
  });

  it("never patches the first Klaviyo profile in an ambiguous, paginated or malformed lookup", async () => {
    const match = { type: "profile", id: "01K1234" };
    for (const [body, reason] of [
      [{ data: [match, { ...match, id: "01K5678" }] }, "ambiguous_match"],
      [{ data: [match], links: { next: "next-page" } }, "ambiguous_match"],
      [{ data: [null] }, "unreadable_response"],
      [{ data: [{ ...match, type: "event" }] }, "unreadable_response"],
      [{}, "unreadable_response"],
    ] as const) {
      const methods: string[] = [];
      const report = await runObjectActions({
        graph: crmGraph, rows: [people[0]!],
        spec: { model: "crm_contacts", target: "klaviyo_profile", sync_mode: "update_only",
          match_key: { source_column: "email", target_field: "email" }, consent: { column: "consent" } },
        runtime: runtime({ fetch: async (_url, options) => {
          methods.push(options!.method!);
          return Response.json(body);
        } }),
      });
      assert.deepEqual(methods, ["GET"]);
      assert.equal(report.outcomes[0]!.status, reason === "ambiguous_match" ? "rejected" : "retry");
      assert.equal(report.outcomes[0]!.reason, reason);
    }
  });

  it("dry_run plans every record without one request and never echoes raw values", async () => {
    requests.length = 0;
    const report = await run({
      target: "salesforce_account", sync_mode: "upsert", match_key: { source_column: "external_id", target_field: "External_Id__c" },
      field_mappings: [{ source_column: "plan", target_field: "Plan__c" }, { source_column: "deal_amount", target_field: "Amount__c" }],
      consent: { column: "consent" },
    }, people, true);
    assert.equal(requests.length, 0);
    assert.deepEqual(report.totals, { ok: 0, skipped: 0, planned: 2, blocked: 1, rejected: 0, retry: 0, reauth: 0 });
    assert.deepEqual(report.outcomes[0]!.fields, ["Amount__c", "External_Id__c", "Plan__c"]);
    assert.match(report.outcomes[0]!.match_hash, /^[0-9a-f]{16}$/);
    assert.doesNotMatch(JSON.stringify(report), /EXT-1|pro|1200/);
  });

  it("the privacy firewall refuses sync_blocked, redacted, blocked and unknown columns before anything is planned", async () => {
    requests.length = 0;
    const cases = [["first_name", "sync_blocked"], ["notes", "redacted"], ["ssn", "blocked"], ["favorite_color", "unknown_column"]] as const;
    for (const [source, privacy] of cases) {
      for (const target of ["hubspot_contact", "salesforce_contact", "klaviyo_profile"]) {
        const field = target === "klaviyo_profile" ? "properties.extra" : target === "salesforce_contact" ? "Extra__c" : "extra";
        await assert.rejects(run({
          target, sync_mode: "upsert", match_key: { source_column: "email", target_field: target === "salesforce_contact" ? "Email" : "email" },
          field_mappings: [{ source_column: source, target_field: field }],
        }, people, true), (error: unknown) =>
          error instanceof ObjectActionError && error.code === "privacy_blocked" &&
          error.violations.length === 1 && error.violations[0]!.column === source && error.violations[0]!.privacy === privacy);
      }
    }
    await assert.rejects(run({ target: "hubspot_contact", sync_mode: "upsert", match_key: { source_column: "first_name", target_field: "firstname" } }),
      (error: unknown) => error instanceof ObjectActionError && error.code === "privacy_blocked");
    assert.equal(requests.length, 0);
  });

  it("classifies retryable, reauth and rejected vendor failures; reauth stops the remaining calls", async () => {
    const spec = {
      target: "klaviyo_profile", sync_mode: "upsert", match_key: { source_column: "email", target_field: "email" }, consent: { default_scope: "marketing" },
    };
    for (const [status, expected] of [[503, "retry"], [429, "retry"], [400, "rejected"]] as const) {
      vendor.reset();
      vendor.fail = status;
      const report = await run(spec, [people[0]!]);
      assert.deepEqual(report.outcomes.map((o) => [o.status, o.reason]), [[expected, `http_${status}`]]);
    }
    vendor.reset();
    vendor.fail = 401;
    requests.length = 0;
    const report = await run(spec);
    assert.deepEqual(report.outcomes.map((o) => o.status), ["reauth", "reauth", "reauth"]);
    assert.equal(requests.length, 1, "no calls after the credentials were refused");
    vendor.fail = 500;
    const batch = await run({ ...spec, target: "hubspot_contact" });
    assert.deepEqual(batch.totals.retry, 3);
    vendor.reset();
  });

  it("validates the spec per target", async () => {
    const base = { match_key: { source_column: "email", target_field: "email" }, field_mappings: [] };
    for (const spec of [
      { ...base, target: "hubspot_contact", sync_mode: "mirror_delete" },
      { ...base, target: "hubspot_contact", sync_mode: "mirror_delete", delete_behavior: { flag_column: "is_deleted", mode: "delete" } },
      { ...base, target: "hubspot_contact", sync_mode: "upsert", delete_behavior: { flag_column: "is_deleted", mode: "archive" } },
      { ...base, target: "klaviyo_profile", sync_mode: "upsert", match_key: { source_column: "plan", target_field: "plan" } },
      { ...base, target: "salesforce_contact", sync_mode: "upsert", field_mappings: [{ source_column: "plan", target_field: "bad field" }] },
      { ...base, target: "hubspot_contact", sync_mode: "upsert", field_mappings: [{ source_column: "plan", target_field: "email" }] },
      { ...base, target: "zendesk_ticket", sync_mode: "upsert" },
    ]) {
      await assert.rejects(run(spec, people, true), (error: unknown) => error instanceof ObjectActionError && error.code === "invalid_spec", JSON.stringify(spec));
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("Warehouse scale admin routes", () => {
  const WS = randomUUID();
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let app: Hono;
  let sealed = "";
  const deps = () => ({
    db: db.runtimeDb, cdpEnabled: true, secretKey: SECRET_KEY, fetch, warehouseLoopbackOrigin: origin, now,
    credentials: {
      get: async (request: { workspaceId: string; type: string; ref?: string }) => {
        if (request.workspaceId !== WS || request.type !== "retl_redshift" || request.ref !== "wh_main") throw new Error("missing");
        return { sealed_credentials: sealed };
      },
    },
  }) as unknown as Deps;
  const post = (path: string, body: unknown, target = app) =>
    target.request(`/workspaces/${WS}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  before(async () => {
    db = await createTestDb({ cdpEnabled: true });
    sealed = sealRedshiftConnection({ workspaceId: WS, ref: "wh_main", config: redshiftConfig }, SECRET_KEY);
    app = new Hono();
    mountWarehouseScaleRoutes(app, deps(), async (ref) => (ref === WS ? { id: WS } : undefined));
  });
  after(async () => { await db.drop(); });

  it("plans an in-warehouse diff and refuses unsafe models", async () => {
    const valid = {
      sync_id: "sync_orders", dialect: "snowflake", state_namespace: ["ANALYTICS", "ARCHWAY"], model_sql: "SELECT id, email FROM crm.accounts",
      primary_key_column: "id", hash_columns: ["email"], sync_mode: "diff",
    };
    const response = await post("/retl/in-warehouse-plan", valid);
    assert.equal(response.status, 200);
    const body = await response.json() as { plan: { createStateTableSql: string; dialect: string }; first_page_sql: string };
    assert.equal(body.plan.dialect, "snowflake");
    assert.match(body.plan.createStateTableSql, /"ANALYTICS"\."ARCHWAY"\."archway_retl_state"/);
    assert.match(body.first_page_sql, /LIMIT 5000$/);
    assert.equal((await post("/retl/in-warehouse-plan", { ...valid, model_sql: "DELETE FROM crm.accounts" })).status, 400);
    assert.equal((await post("/retl/in-warehouse-plan", { ...valid, extra: true })).status, 400);
    const missing = await app.request("/workspaces/unknown/retl/in-warehouse-plan", { method: "POST", body: JSON.stringify(valid) });
    assert.equal(missing.status, 404);
  });

  it("previews object actions against the workspace Data Graph and returns 422 on blocked columns", async () => {
    const spec = {
      target: "hubspot_contact", sync_mode: "upsert", model: "customers",
      match_key: { source_column: "profile_id", target_field: "archway_profile_id" },
      field_mappings: [{ source_column: "tier", target_field: "tier" }], consent: { column: "consent" },
    };
    const rows = [{ profile_id: "p1", tier: "gold", consent: "analytics" }, { profile_id: "p2", tier: "gold", consent: "denied" }];
    const ok = await post("/retl/object-actions/preview", { spec, rows });
    assert.equal(ok.status, 200);
    const report = await ok.json() as { totals: Record<string, number> };
    assert.equal(report.totals.planned, 1);
    assert.equal(report.totals.blocked, 1);
    const blocked = await post("/retl/object-actions/preview", { spec: { ...spec, field_mappings: [{ source_column: "first_name", target_field: "firstname" }] }, rows });
    assert.equal(blocked.status, 422);
    assert.deepEqual((await blocked.json() as { violations: { column: string; privacy: string }[] }).violations.map((v) => [v.column, v.privacy]), [["first_name", "sync_blocked"]]);
  });

  it("previews a Mode 3 Redshift materialization page by page with holdouts", async () => {
    const ids = ["prof-a", "prof-b", "prof-c"];
    const statements: { Sql: string; Parameters: { name: string; value: string }[] }[] = [];
    respond = (request) => {
      const body = JSON.parse(request.body);
      if (target(request) === "RedshiftData.ExecuteStatement") {
        statements.push(body);
        return { body: { Id: `00000000-0000-4000-8000-00000000000${statements.length}` } };
      }
      if (target(request) === "RedshiftData.DescribeStatement") return { body: { Status: "FINISHED", HasResultSet: true } };
      const statement = statements[Number(body.Id.at(-1)) - 1]!;
      const cursor = statement.Parameters.find((p) => p.name === "archway_cursor")?.value ?? "";
      const page = ids.filter((id) => id > cursor).slice(0, 2);
      return { body: {
        ColumnMetadata: [{ name: "profile_id", typeName: "varchar" }, { name: "holdout_bucket", typeName: "int8" }], TotalNumRows: page.length,
        Records: page.map((id) => [{ stringValue: id }, { longValue: holdoutBucket("route_salt", id) }]),
      } };
    };
    const bps = 5000;
    const response = await post("/cdp/audiences/warehouse-materialize", {
      connection_ref: "wh_main", driver: "redshift", audience_id: "aud_gold",
      ir: { version: "audience-ir/1", parentModel: "customers", root: { kind: "property", property: "tier", op: "eq", value: "gold" } },
      holdout: { bps, salt: "route_salt" }, page_size: 2, state_namespace: ["archway"],
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json() as Record<string, unknown> & { plan: { stage_members_sql: string } };
    const held = ids.filter((id) => holdoutBucket("route_salt", id) < bps).length;
    assert.deepEqual({ members: body.members, held_out: body.held_out, pages: body.pages, complete: body.complete },
      { members: 3, held_out: held, pages: 2, complete: true });
    assert.match(statements[0]!.Sql, /FROM "dev"\."public"\."cdp_profiles" p WHERE p\."workspace_id" = :p1/);
    assert.match(statements[0]!.Sql, /MOD\(STRTOL\(SUBSTRING\(MD5\('route_salt:'/);
    assert.deepEqual(statements[0]!.Parameters.map((p) => p.name), ["p1", "p2"]);
    assert.deepEqual(statements[1]!.Parameters.map((p) => p.name), ["p1", "p2", "archway_cursor"]);
    for (const stmt of statements) {
      for (const p of stmt.Parameters) assert.ok(p.value.length > 0, `Redshift parameter ${p.name} must be non-empty`);
    }
    assert.equal(statements[0]!.Parameters[0]!.value, WS);
    assert.match(body.plan.stage_members_sql, /INSERT INTO "archway"\."archway_audience_stage"/);

    const denied = await post("/cdp/audiences/warehouse-materialize", {
      connection_ref: "other", driver: "redshift", audience_id: "aud_gold", ir: {}, holdout: { bps: 0, salt: "s" },
    });
    assert.equal(denied.status, 424);
    const blocked = await post("/cdp/audiences/warehouse-materialize", {
      connection_ref: "wh_main", driver: "redshift", audience_id: "aud_gold", holdout: { bps: 0, salt: "s" },
      ir: { version: "audience-ir/1", parentModel: "customers", root: { kind: "property", property: "first_name", op: "eq", value: "Ada" } },
    });
    assert.equal(blocked.status, 400);
    assert.equal((await blocked.json() as { error: string }).error, "compile_refused");
  });

  it("mounts the materialize route only when the CDP is enabled", async () => {
    const plain = new Hono();
    mountWarehouseScaleRoutes(plain, { ...deps(), cdpEnabled: false }, async (ref) => (ref === WS ? { id: WS } : undefined));
    assert.equal((await post("/cdp/audiences/warehouse-materialize", {}, plain)).status, 404);
    assert.equal((await post("/retl/in-warehouse-plan", {}, plain)).status, 400);
  });
});
