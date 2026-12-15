import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, before, describe, it } from "node:test";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH } from "@archwayai/connections-cdp";
import type { AudienceIR } from "@archwayai/connections-cdp";
import {
  BigQueryWarehouseDriver, DatabricksWarehouseDriver, SnowflakeWarehouseDriver,
} from "../src/warehouses/drivers.ts";

const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKey = key.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const now = () => new Date("2026-01-01T00:00:00Z");
const bigquery = {
  projectId: "example-project", dataset: "customer_views", location: "US",
  clientEmail: "reader@example-project.iam.gserviceaccount.com", privateKey, privateKeyId: "test-signing-key",
  maximumBytesBilled: 2048, timeoutMs: 7000,
};
const snowflake = {
  account: "example-reader", database: "ANALYTICS", schema: "CUSTOMER_VIEWS", warehouse: "READ_WH",
  auth: { kind: "key_pair" as const, user: "reader", privateKey }, timeoutMs: 7000,
};
const databricks = {
  host: "https://dbc-a1b2c3d4-1234.cloud.databricks.com", warehouseId: "0123456789abcdef",
  catalog: "analytics", schema: "customer_views", token: "synthetic-token", timeoutMs: 7000,
};

type RequestRecord = { path: string; method: string; headers: IncomingMessage["headers"]; body: string };
type Reply = { status?: number; headers?: Record<string, string>; body?: unknown; hang?: boolean };
const requests: RequestRecord[] = [];
let respond: (request: RequestRecord) => Reply;
let origin: string;
let requestFailure: unknown;
const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  const record = { path: request.url!, headers: request.headers, method: request.method!, body };
  requests.push(record);
  try {
    const reply = respond(record);
    if (reply.hang) return;
    response.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
    response.end(JSON.stringify(reply.body ?? {}));
  } catch (error) {
    requestFailure = error;
    response.writeHead(500).end();
  }
});
const testFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  assert.equal(url.origin, origin);
  return fetch(input, init);
};
const settings = () => ({ loopbackOrigin: origin, now, fetch: testFetch });

function jwt(token: string) {
  const [head, body, signature] = token.split(".");
  assert.ok(verify("RSA-SHA256", Buffer.from(head + "." + body), key.publicKey, Buffer.from(signature!, "base64url")));
  return [JSON.parse(Buffer.from(head!, "base64url").toString()), JSON.parse(Buffer.from(body!, "base64url").toString())];
}

describe("Read-only external warehouse HTTP conformance", () => {
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = "http://127.0.0.1:" + address.port;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    assert.equal(requestFailure, undefined);
  });

  it("exchanges a signed service account JWT and pages GoogleSQL query results within fixed budgets", async () => {
    requests.length = 0;
    respond = (request) => {
      const url = new URL(request.path, origin);
      if (url.pathname === "/token") {
        const form = new URLSearchParams(request.body);
        const [header, claims] = jwt(form.get("assertion")!);
        assert.deepEqual(header, { alg: "RS256", typ: "JWT", kid: "test-signing-key" });
        assert.equal(claims.iss, bigquery.clientEmail);
        assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
        assert.equal(claims.scope, "https://www.googleapis.com/auth/bigquery");
        assert.ok(claims.exp > claims.iat && claims.exp - claims.iat <= 3600);
        assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        return { body: { access_token: "access-token" } };
      }
      assert.equal(request.headers.authorization, "Bearer access-token");
      if (request.method === "POST") {
        assert.equal(url.pathname, "/bigquery/v2/projects/example-project/queries");
        const payload = JSON.parse(request.body);
        assert.equal(payload.maximumBytesBilled, "2048");
        assert.equal(payload.timeoutMs, 7000);
        assert.equal(payload.jobTimeoutMs, "7000");
        assert.equal(payload.maxResults, 3);
        assert.equal(payload.useLegacySql, false);
        assert.deepEqual(payload.queryParameters, [{ name: "p1", parameterType: { type: "STRING" }, parameterValue: { value: "test" } }]);
        return { body: { jobComplete: false, jobReference: { projectId: bigquery.projectId, jobId: "fixture-job", location: "US" } } };
      }
      assert.equal(url.pathname, "/bigquery/v2/projects/example-project/queries/fixture-job");
      assert.equal(url.searchParams.get("location"), "US");
      return url.searchParams.has("pageToken")
        ? { body: { jobComplete: true, totalRows: "2", rows: [{ f: [{ v: "b" }, { v: "9007199254740993" }] }] } }
        : { body: { jobComplete: true, totalRows: "2", pageToken: "next+safe/=", schema: { fields: [{ name: "id", type: "STRING" }, { name: "amount", type: "INTEGER" }] }, rows: [{ f: [{ v: "a" }, { v: "12" }] }] } };
    };
    const driver = new BigQueryWarehouseDriver(bigquery, settings());
    const rows = await driver.query({ sql: "SELECT id, amount FROM customers WHERE tier = @p1", parameters: [{ name: "p1", type: "string", value: "test" }] }, { maxRows: 2 });
    assert.deepEqual(rows, [{ id: "a", amount: 12 }, { id: "b", amount: "9007199254740993" }]);
    assert.equal(requests.length, 4);
    assert.equal(new URL(requests[3]!.path, origin).searchParams.get("pageToken"), "next+safe/=");
  });

  it("uses Snowflake key-pair claims, a single-statement request, and reconstructs partition URLs", async () => {
    requests.length = 0;
    respond = (request) => {
      const [header, claims] = jwt(request.headers.authorization!.slice("Bearer ".length));
      assert.equal(header.alg, "RS256");
      assert.equal(request.headers["x-snowflake-authorization-token-type"], "KEYPAIR_JWT");
      const fingerprint = createHash("sha256").update(key.publicKey.export({ type: "spki", format: "der" })).digest("base64");
      assert.equal(claims.sub, "EXAMPLE-READER.READER");
      assert.equal(claims.iss, `EXAMPLE-READER.READER.SHA256:${fingerprint}`);
      if (request.method === "POST") {
        const payload = JSON.parse(request.body);
        assert.equal(request.path, "/api/v2/statements");
        assert.equal(payload.timeout, 7);
        assert.equal(payload.parameters.MULTI_STATEMENT_COUNT, "1");
        assert.deepEqual(payload.bindings, { 1: { type: "TEXT", value: "reader" } });
        return { status: 202, body: { statementHandle: "stmt-test", statementStatusUrl: "https://untrusted.example/status" } };
      }
      if (!request.path.includes("?")) return {
        body: {
          statementHandle: "stmt-test",
          resultSetMetaData: { numRows: 2, partitionInfo: [{ rowCount: 1 }, { rowCount: 1 }], rowType: [{ name: "id", type: "text" }] },
          data: [["one"]],
        },
      };
      assert.equal(request.path, "/api/v2/statements/stmt-test?partition=1");
      return { body: { data: [["two"]] } };
    };
    const driver = new SnowflakeWarehouseDriver(snowflake, settings());
    assert.deepEqual(await driver.query({ sql: "SELECT id FROM customers WHERE tier = ?", parameters: [{ name: "p1", type: "string", value: "reader" }] }, { maxRows: 2 }), [{ id: "one" }, { id: "two" }]);
    assert.equal(requests[1]!.path, "/api/v2/statements/stmt-test");
  });

  it("accepts a Snowflake OAuth bearer and sanitizes provider errors", async () => {
    const secret = "synthetic-snow-token";
    respond = (request) => {
      assert.equal(request.headers.authorization, `Bearer ${secret}`);
      assert.equal(request.headers["x-snowflake-authorization-token-type"], "OAUTH");
      return { status: 422, body: { message: `test@example.test ${secret} SELECT private_field` } };
    };
    const driver = new SnowflakeWarehouseDriver({ ...snowflake, auth: { kind: "oauth", token: secret } }, settings());
    await assert.rejects(driver.query({ sql: "SELECT private_field FROM demo" }, { maxRows: 2 }), { message: "snowflake warehouse request failed (HTTP 422)" });
  });

  it("bounds Databricks waits, rows and bytes, and follows only constructed chunk URLs", async () => {
    requests.length = 0;
    respond = (request) => {
      assert.equal(request.headers.authorization, "Bearer synthetic-token");
      if (request.method === "POST") {
        const payload = JSON.parse(request.body);
        assert.equal(request.path, "/api/2.0/sql/statements");
        assert.equal(payload.warehouse_id, databricks.warehouseId);
        assert.equal(payload.row_limit, 3);
        assert.ok(payload.byte_limit <= 16 * 1024 * 1024);
        assert.equal(payload.wait_timeout, "5s");
        assert.equal(payload.on_wait_timeout, "CANCEL");
        assert.equal(payload.disposition, "INLINE");
        assert.equal(payload.format, "JSON_ARRAY");
        assert.deepEqual(payload.parameters, [{ name: "p1", type: "BIGINT", value: "3" }]);
        return { body: {
          statement_id: "db-statement", status: { state: "SUCCEEDED" },
          manifest: { total_row_count: 2, total_chunk_count: 2, schema: { columns: [{ name: "id", position: 0, type_name: "STRING" }] } },
          result: { data_array: [["first"]], next_chunk_index: 1, next_chunk_internal_link: "http://untrusted.example/chunk" },
        } };
      }
      assert.equal(request.path, "/api/2.0/sql/statements/db-statement/result/chunks/1");
      return { body: { data_array: [["second"]] } };
    };
    const driver = new DatabricksWarehouseDriver(databricks, settings());
    assert.deepEqual(await driver.query({ sql: "SELECT id FROM customers WHERE purchases > :p1", parameters: [{ name: "p1", type: "integer", value: 3 }] }, { maxRows: 2 }), [{ id: "first" }, { id: "second" }]);
    assert.equal(requests.length, 2);
  });

  it("executes compiled Mode 3 audiences with native parameters in all three drivers", async () => {
    const fixture: AudienceIR = {
      version: "audience-ir/1", workspaceId: "11111111-1111-4111-a111-111111111111", parentModel: "customers",
      root: { kind: "property", property: "country", op: "eq", value: "US' OR TRUE --" },
    };
    const rows = [["test-profile"]];
    respond = (request) => {
      if (request.path === "/token") return { body: { access_token: "fixture-token" } };
      const body = JSON.parse(request.body);
      const statement = body.query ?? body.statement;
      assert.match(statement, /SELECT DISTINCT/);
      assert.doesNotMatch(statement, /OR TRUE/);
      if (request.path.startsWith("/bigquery/")) {
        assert.match(statement, /@p1.*@p2/);
        assert.deepEqual(body.queryParameters.map((p: { parameterValue: { value: string } }) => p.parameterValue.value),
          [fixture.workspaceId, "US' OR TRUE --"]);
        return { body: { jobComplete: true, totalRows: "1", schema: { fields: [{ name: "profile_id", type: "STRING" }] }, rows: [{ f: [{ v: "test-profile" }] }] } };
      }
      if (request.path === "/api/v2/statements") {
        assert.match(statement, /\?.*\?/);
        assert.deepEqual(Object.values(body.bindings), [{ type: "TEXT", value: fixture.workspaceId }, { type: "TEXT", value: "US' OR TRUE --" }]);
        return { body: { resultSetMetaData: { numRows: 1, partitionInfo: [{ rowCount: 1 }], rowType: [{ name: "profile_id", type: "TEXT" }] }, data: rows } };
      }
      assert.equal(request.path, "/api/2.0/sql/statements");
      assert.match(statement, /:p1.*:p2/);
      assert.deepEqual(body.parameters, [
        { name: "p1", type: "STRING", value: fixture.workspaceId }, { name: "p2", type: "STRING", value: "US' OR TRUE --" },
      ]);
      return { body: {
        status: { state: "SUCCEEDED" },
        manifest: { total_row_count: 1, total_chunk_count: 1, schema: { columns: [{ name: "profile_id", type_name: "STRING" }] } },
        result: { data_array: rows },
      } };
    };
    const drivers = [
      new BigQueryWarehouseDriver(bigquery, settings()), new SnowflakeWarehouseDriver(snowflake, settings()),
      new DatabricksWarehouseDriver(databricks, settings()),
    ];
    for (const driver of drivers) {
      const compiled = driver.compileAudience(fixture, DEFAULT_COMMERCE_SCHEMA_GRAPH);
      assert.deepEqual(await driver.query(compiled, { maxRows: 2 }), [{ profile_id: "test-profile" }]);
    }
  });

  it("rejects truncated and ambiguous results instead of emitting partial snapshots", async () => {
    const driver = new DatabricksWarehouseDriver(databricks, settings());
    respond = () => ({ body: {
      status: { state: "SUCCEEDED" },
      manifest: { truncated: true, total_row_count: 1, schema: { columns: [{ name: "id", type_name: "STRING" }] } },
      result: { data_array: [["missing rows"]] },
    } });
    await assert.rejects(driver.query({ sql: "SELECT id FROM customers" }, { maxRows: 2 }), /more than the row limit|truncated/);
    respond = () => ({ body: {
      status: { state: "SUCCEEDED" },
      manifest: { total_row_count: 2, total_chunk_count: 1, schema: { columns: [{ name: "id", type_name: "STRING" }] } },
      result: { data_array: [["missing row"]] },
    } });
    await assert.rejects(driver.query({ sql: "SELECT id FROM customers" }, { maxRows: 2 }), /incomplete/);
  });

  it("rejects SQL writes, alternate lexer syntax and malicious URLs before any request", async () => {
    requests.length = 0;
    const drivers = [
      new BigQueryWarehouseDriver(bigquery, settings()), new SnowflakeWarehouseDriver(snowflake, settings()),
      new DatabricksWarehouseDriver(databricks, settings()),
    ];
    for (const driver of drivers) {
      for (const sql of [
        "DELETE FROM customers", "WITH c AS (DELETE FROM customers RETURNING *) SELECT * FROM c",
        "SELECT 1; DROP TABLE customers", "SELECT 1 INTO x", "SELECT 'a\\\\'; DROP TABLE x --'",
        "SELECT 1 # possible lexer divergence", "SELECT 1; -- trailing\rDROP TABLE x",
        "SELECT SYSTEM$CANCEL_QUERY('x')",
      ]) await assert.rejects(driver.query({ sql }, { maxRows: 2 }), /read-only SQL/);
    }
    for (const host of [
      "http://dbc-a1b2c3d4-1234.cloud.databricks.com", "https://127.0.0.1:7777",
      "https://www.databricks.com", "https://dbc-a1b2c3d4-1234.cloud.databricks.com.evil.example",
      "https://example@dbc-a1b2c3d4-1234.cloud.databricks.com", "https://adb-123.4.azuredatabricks.net:8443",
      "https://adb-123.4.azuredatabricks.net/path",
    ]) assert.throws(() => new DatabricksWarehouseDriver({ ...databricks, host }), /invalid databricks warehouse configuration/);
    assert.throws(() => new SnowflakeWarehouseDriver({ ...snowflake, account: "example.snowflakecomputing.com.evil.example" }), /invalid snowflake warehouse configuration/);
    assert.throws(() => new BigQueryWarehouseDriver({ ...bigquery, projectId: "https://evil.example" }), /invalid bigquery warehouse configuration/);
    assert.throws(() => new BigQueryWarehouseDriver(bigquery, { loopbackOrigin: "http://localhost:1234" }), /loopback/);
    assert.equal(requests.length, 0);
  });

  it("refuses redirects and times out within the request budget", async () => {
    requests.length = 0;
    respond = () => ({ status: 302, headers: { location: origin + "/must-not-follow" } });
    const driver = new DatabricksWarehouseDriver(databricks, settings());
    await assert.rejects(driver.query({ sql: "SELECT id FROM customers" }, { maxRows: 2 }), /HTTP 302/);
    assert.equal(requests.length, 1);
    respond = () => ({ hang: true });
    const slow = new BigQueryWarehouseDriver({ ...bigquery, timeoutMs: 60 }, settings());
    await assert.rejects(slow.query({ sql: "SELECT id FROM customers" }, { maxRows: 2 }), /timed out/);
  });
});
