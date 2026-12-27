import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, before, describe, it } from "node:test";
import { AudienceCompileError, DEFAULT_COMMERCE_SCHEMA_GRAPH, evaluateEventEntryExit, evaluateFrequencyCap } from "@archwayai/connections-cdp";
import type { ActiveRunInput, AudienceIR, CompileAudienceOptions, EventTriggerPolicyInput, FrequencyCapPolicyInput, PriorSendInput, WarehouseAudienceTables, WarehouseParameter } from "@archwayai/connections-cdp";
import pg from "pg";
import { BigQueryWarehouseDriver, DatabricksWarehouseDriver, SnowflakeWarehouseDriver } from "../src/warehouses/drivers.ts";
import type { ExternalWarehouseRuntime } from "../src/warehouses/drivers.ts";
import { RedshiftWarehouseDriver } from "../src/warehouses/redshift.ts";

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";
const WORKSPACE = "11111111-1111-4111-a111-111111111111";
const OTHER_WORKSPACE = "22222222-2222-4222-a222-222222222222";
const NOW = "2026-06-01T00:00:00Z";
const graph = DEFAULT_COMMERCE_SCHEMA_GRAPH;
const tables: WarehouseAudienceTables = {
  audienceMembershipsTable: "audience_memberships", consentLedgerTable: "consent_ledger", consentWithdrawalsTable: "consent_withdrawals",
};
const audience = (root: AudienceIR["root"]): AudienceIR => ({ version: "audience-ir/1", workspaceId: WORKSPACE, parentModel: "person", root });
const country = (code: string) => audience({ kind: "property", property: "country", op: "eq", value: code });
const emailConsent = audience({ kind: "consent", channel: "email", status: "subscribed" });
/** JS twin of every dialect's bucket: unsigned 32-bit big-endian SHA-256 prefix of `salt:id`, mod 10,000. */
const bucket = (salt: string, id: string) => Number.parseInt(createHash("sha256").update(`${salt}:${id}`).digest("hex").slice(0, 8), 16) % 10_000;

// ---------------------------------------------------------------------------------------------------------------
// One loopback server plays BigQuery, Snowflake, Databricks and the Redshift Data API.

type RequestRecord = { path: string; method: string; headers: IncomingMessage["headers"]; body: string };
const requests: RequestRecord[] = [];
let origin = "";
let handlerFailure: unknown;
const profileRows = { bigquery: 0, snowflake: 0, databricks: 0, redshift: 0 };

function reply(request: RequestRecord): unknown {
  const url = new URL(request.path, origin);
  if (url.pathname === "/token") return { access_token: "access-token" };
  if (url.pathname === "/bigquery/v2/projects/example-project/queries") {
    profileRows.bigquery++;
    return { jobComplete: true, totalRows: "1", schema: { fields: [{ name: "profile_id", type: "STRING" }] }, rows: [{ f: [{ v: "prof-1" }] }] };
  }
  if (url.pathname === "/api/v2/statements") {
    profileRows.snowflake++;
    return { resultSetMetaData: { numRows: 1, partitionInfo: [{ rowCount: 1 }], rowType: [{ name: "profile_id", type: "TEXT" }] }, data: [["prof-1"]] };
  }
  if (url.pathname === "/api/2.0/sql/statements") {
    profileRows.databricks++;
    return {
      status: { state: "SUCCEEDED" },
      manifest: { total_row_count: 1, total_chunk_count: 1, schema: { columns: [{ name: "profile_id", type_name: "STRING" }] } },
      result: { data_array: [["prof-1"]] },
    };
  }
  switch (request.headers["x-amz-target"]) {
    case "RedshiftData.ExecuteStatement": profileRows.redshift++; return { Id: "c016234e-5c6c-4bc5-bb16-2c5b8ff61814" };
    case "RedshiftData.DescribeStatement": return { Status: "FINISHED", HasResultSet: true };
    case "RedshiftData.GetStatementResult":
      return { ColumnMetadata: [{ name: "profile_id", typeName: "varchar" }], TotalNumRows: 1, Records: [[{ stringValue: "prof-1" }]] };
    default: throw new Error(`unexpected request ${request.method} ${request.path}`);
  }
}

const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  const record = { path: request.url!, method: request.method!, headers: request.headers, body };
  requests.push(record);
  try {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply(record)));
  } catch (error) {
    handlerFailure = error;
    response.writeHead(500).end();
  }
});

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const configs = {
  bigquery: {
    projectId: "example-project", dataset: "customer_views", location: "US", clientEmail: "reader@example-project.iam.gserviceaccount.com",
    privateKey, privateKeyId: "test-signing-key", maximumBytesBilled: 2048, timeoutMs: 7000,
  },
  snowflake: {
    account: "example-reader", database: "ANALYTICS", schema: "CUSTOMER_VIEWS", warehouse: "READ_WH",
    auth: { kind: "key_pair" as const, user: "reader", privateKey }, timeoutMs: 7000,
  },
  databricks: {
    host: "https://dbc-a1b2c3d4-1234.cloud.databricks.com", warehouseId: "0123456789abcdef", catalog: "analytics", schema: "customer_views",
    token: "synthetic-token", timeoutMs: 7000,
  },
  redshift: {
    region: "us-east-1", workgroupName: "analytics-wg", database: "dev", schema: "public", accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", timeoutMs: 5000,
  },
};
const runtime = (withTables: boolean): ExternalWarehouseRuntime => ({
  loopbackOrigin: origin, now: () => new Date(NOW), ...(withTables ? { tables } : {}),
});
const drivers = (withTables: boolean) => [
  new BigQueryWarehouseDriver(configs.bigquery, runtime(withTables)),
  new SnowflakeWarehouseDriver(configs.snowflake, runtime(withTables)),
  new DatabricksWarehouseDriver(configs.databricks, runtime(withTables)),
  new RedshiftWarehouseDriver(configs.redshift, runtime(withTables)),
];

const allOptions: CompileAudienceOptions = {
  nowIso: NOW, excludeAudienceIds: ["aud_vip"], reconcileConsentWithdrawals: true, holdout: { pct: 10, salt: "s1", arm: "treatment" },
};
const both = audience({ kind: "group", op: "and", children: [
  { kind: "property", property: "country", op: "eq", value: "US" }, { kind: "consent", channel: "email", status: "subscribed" },
] });

describe("Warehouse drivers compile holdouts, exclusions and consent reconciliation", () => {
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = `http://127.0.0.1:${address.port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.equal(handlerFailure, undefined);
  });

  it("fails closed in every driver when exclusion or consent tables are not bound, while holdouts need no table", () => {
    for (const driver of drivers(false)) {
      assert.throws(() => driver.compileAudience(country("US"), graph, { excludeAudienceIds: ["aud_vip"] }),
        (error: unknown) => error instanceof AudienceCompileError && /audienceMembershipsTable/.test(error.message), driver.kind);
      assert.throws(() => driver.compileAudience(country("US"), graph, { reconcileConsentWithdrawals: true }),
        (error: unknown) => error instanceof AudienceCompileError && /consentWithdrawalsTable/.test(error.message), driver.kind);
      assert.throws(() => driver.compileAudience(emailConsent, graph, { nowIso: NOW }),
        (error: unknown) => error instanceof AudienceCompileError && /not supported/.test(error.message), driver.kind);
      const held = driver.compileAudience(country("US"), graph, { holdout: { pct: 25, salt: "s1", arm: "holdout" } });
      assert.match(held.sql, /SHA2(56)?\(/, driver.kind);
    }
  });

  it("sends the compiled SQL and every parameter in exact provider order once tables are bound", async () => {
    requests.length = 0;
    const named: [string, WarehouseParameter["type"], string | number][] = [
      ["p1", "string", WORKSPACE], ["p2", "string", "US"], ["p3", "string", NOW], ["p4", "string", "email"], ["p5", "string", "subscribed"],
      ["p6", "string", "aud_vip"], ["p7", "string", NOW], ["p8", "string", "s1"], ["p9", "integer", 1000],
    ];
    const positional = [WORKSPACE, "email", NOW, WORKSPACE, NOW, WORKSPACE, "subscribed", WORKSPACE, NOW, WORKSPACE, NOW, WORKSPACE, "US", "aud_vip", "s1", 1000];
    for (const driver of drivers(true)) {
      const compiled = driver.compileAudience(both, graph, allOptions);
      assert.deepEqual(await driver.query(compiled, { maxRows: 5 }), [{ profile_id: "prof-1" }], driver.kind);
    }
    assert.deepEqual(profileRows, { bigquery: 1, snowflake: 1, databricks: 1, redshift: 1 });
    const sent = (match: (request: RequestRecord) => boolean) => JSON.parse(requests.find(match)!.body);

    const bigquery = sent((request) => request.path.startsWith("/bigquery/"));
    assert.match(bigquery.query, /NOT EXISTS \(SELECT 1 FROM `example-project\.customer_views\.audience_memberships` r6 WHERE/);
    assert.match(bigquery.query, /MOD\(CAST\(CONCAT\('0x', SUBSTR\(TO_HEX\(SHA256\(CONCAT\(@p8, ':', CAST\(p\.`profile_id` AS STRING\)\)\)\), 1, 8\)\) AS INT64\), 10000\) >= @p9/);
    assert.deepEqual(bigquery.queryParameters, named.map(([name, type, value]) => ({
      name, parameterType: { type: type === "integer" ? "INT64" : "STRING" }, parameterValue: { value: String(value) },
    })));

    const snowflake = sent((request) => request.path === "/api/v2/statements");
    assert.equal(snowflake.statement.split("?").length - 1, positional.length);
    assert.match(snowflake.statement, /"ANALYTICS"\."CUSTOMER_VIEWS"\."consent_withdrawals"/);
    assert.deepEqual(snowflake.bindings, Object.fromEntries(positional.map((value, index) =>
      [String(index + 1), { type: typeof value === "number" ? "FIXED" : "TEXT", value: String(value) }])));

    const databricks = sent((request) => request.path === "/api/2.0/sql/statements");
    assert.match(databricks.statement, /MOD\(CAST\(CONV\(SUBSTR\(SHA2\(CONCAT\(:p8, ':', CAST\(p\.`profile_id` AS STRING\)\), 256\), 1, 8\), 16, 10\) AS BIGINT\), 10000\) >= :p9/);
    assert.deepEqual(databricks.parameters, named.map(([name, type, value]) => ({ name, type: type === "integer" ? "BIGINT" : "STRING", value: String(value) })));

    const redshift = sent((request) => request.headers["x-amz-target"] === "RedshiftData.ExecuteStatement");
    assert.match(redshift.Sql, /FROM "dev"\."public"\."cdp_profiles" p/);
    assert.match(redshift.Sql, /MOD\(STRTOL\(SUBSTRING\(SHA2\(CONCAT\(:p8, CONCAT\(':', CAST\(p\."profile_id" AS VARCHAR\)\)\), 256\), 1, 8\), 16\), 10000\) >= :p9/);
    assert.doesNotMatch(redshift.Sql, /\?/);
    assert.deepEqual(redshift.Parameters, named.map(([name, , value]) => ({ name, value: String(value) })));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The Redshift dialect runs on PostgreSQL 18 with two shims (SHA2, STRTOL), so the anti-joins, the consent ranking and
// the holdout bucket are checked against real rows, not only against SQL text.

describe("Redshift-dialect audiences on PostgreSQL 18", () => {
  let admin: pg.Client;
  let warehouse: pg.Client;
  let database = "";
  let driver: RedshiftWarehouseDriver;
  const HOLDOUT_PROFILES = 2000;

  const members = async (ir: AudienceIR, options: CompileAudienceOptions, binding: WarehouseAudienceTables = tables) => {
    const local = new RedshiftWarehouseDriver({ ...configs.redshift, database, schema: "w2b" }, { tables: binding });
    const compiled = local.compileAudience(ir, graph, { nowIso: NOW, ...options });
    // The Data API sends typed strings; PostgreSQL needs the type on each marker instead.
    const cast = { string: "text", integer: "bigint", number: "float8", boolean: "boolean" } as const;
    const sql = compiled.sql.replace(/:p(\d+)\b/g, (_marker, index: string) => `$${index}::${cast[compiled.parameters[Number(index) - 1]!.type]}`);
    const { rows } = await warehouse.query<{ profile_id: string }>(sql, compiled.parameters.map(({ value }) => value));
    return rows.map((row) => row.profile_id).sort();
  };

  before(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    database = `w2b_audience_${randomBytes(5).toString("hex")}`;
    await admin.query(`CREATE DATABASE ${database}`);
    warehouse = new pg.Client({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${database}`) });
    await warehouse.connect();
    driver = new RedshiftWarehouseDriver({ ...configs.redshift, database, schema: "w2b" }, { tables });
    await warehouse.query(`
      CREATE FUNCTION sha2(text, integer) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT encode(sha256(convert_to($1, 'UTF8')), 'hex') $$;
      CREATE FUNCTION strtol(text, integer) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT ('x' || lpad($1, 16, '0'))::bit(64)::bigint $$;
      CREATE SCHEMA w2b;
      CREATE TABLE w2b.cdp_profiles (workspace_id text, profile_id text, country text);
      CREATE TABLE w2b.audience_memberships (workspace_id text, audience_id text, profile_id text, status text);
      CREATE TABLE w2b.consent_ledger (workspace_id text, profile_id text, channel text, purpose text, status text, source text, effective_at timestamptz);
      CREATE TABLE w2b.consent_withdrawals (workspace_id text, profile_id text, scope text, effective_at timestamptz);
    `);
    const W = WORKSPACE;
    const O = OTHER_WORKSPACE;
    await warehouse.query(`INSERT INTO w2b.cdp_profiles SELECT '${W}', 'p0' || g, 'US' FROM generate_series(1, 8) g`);
    await warehouse.query(`INSERT INTO w2b.cdp_profiles VALUES ('${O}', 'p01', 'US')`);
    await warehouse.query(`INSERT INTO w2b.cdp_profiles SELECT '${W}', 'h' || lpad(g::text, 4, '0'), 'CA' FROM generate_series(1, ${HOLDOUT_PROFILES}) g`);
    await warehouse.query(`INSERT INTO w2b.audience_memberships VALUES
      ('${W}', 'aud_vip', 'p01', 'member'), ('${W}', 'aud_vip', 'p02', 'exited'), ('${O}', 'aud_vip', 'p03', 'member'),
      ('${W}', 'aud_vip', 'p04', 'rebuilding'), ('${W}', 'aud_other', 'p05', 'member')`);
    await warehouse.query(`INSERT INTO w2b.consent_ledger VALUES
      ('${W}', 'p01', 'email', 'marketing', 'subscribed', 'shopify', '2026-05-01Z'),
      ('${W}', 'p02', 'email', 'marketing', 'subscribed', 'v1_consent', '2026-05-01Z'),
      ('${W}', 'p03', 'email', 'marketing', 'subscribed', 'v1_consent', '2026-05-20Z'),
      ('${W}', 'p04', 'email', 'marketing', 'subscribed', 'shopify', '2026-05-01Z'),
      ('${W}', 'p04', 'email', 'marketing', 'unsubscribed', 'shopify', '2026-05-15Z'),
      ('${W}', 'p05', 'email', 'marketing', 'subscribed', 'shopify', '2026-05-01Z'),
      ('${W}', 'p05', 'email', 'marketing', 'unsubscribed', 'shopify', '2026-06-15Z'),
      ('${O}', 'p06', 'email', 'marketing', 'subscribed', 'shopify', '2026-05-01Z'),
      ('${W}', 'p07', 'email', 'marketing', 'subscribed', 'shopify', '2026-05-01Z'),
      ('${W}', 'p07', 'email', 'marketing', 'unsubscribed', 'v1_consent', '2026-05-20Z')`);
    await warehouse.query(`INSERT INTO w2b.consent_withdrawals VALUES
      ('${W}', 'p01', 'denied', '2026-05-10Z'), ('${W}', 'p02', 'denied', '2026-05-10Z'), ('${W}', 'p03', 'denied', '2026-05-10Z'),
      ('${W}', 'p06', 'denied', '2026-07-01Z'), ('${O}', 'p04', 'denied', '2026-05-10Z'), ('${W}', 'p08', 'analytics', '2026-05-12Z')`);
  });

  after(async () => {
    await warehouse?.end();
    if (database) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin?.end();
  });

  it("excludes only this workspace's members of the excluded audience, widening to staged rows while rebuilding", async () => {
    assert.deepEqual(await members(country("US"), {}), ["p01", "p02", "p03", "p04", "p05", "p06", "p07", "p08"]);
    assert.deepEqual(await members(country("US"), { excludeAudienceIds: ["aud_vip"] }), ["p02", "p03", "p04", "p05", "p06", "p07", "p08"]);
    assert.deepEqual(await members(country("US"), { excludeAudienceIds: ["AUD_VIP"], audienceMemberships: "rebuilding" }),
      ["p02", "p03", "p05", "p06", "p07", "p08"]);
    assert.deepEqual(await members(country("US"), { excludeAudienceIds: ["aud_vip", "aud_other"] }), ["p02", "p03", "p04", "p06", "p07", "p08"]);
  });

  it("evaluates consent from the latest ledger row and lets a cookie withdrawal end only a cookie grant", async () => {
    // p01 explicit grant stands through a withdrawal; p02 cookie grant is withdrawn; p03 cookie grant is newer than its withdrawal;
    // p04 unsubscribed later; p05 unsubscribes only after now; p06 consented in another workspace; p07 cookie non-grant is ignored.
    assert.deepEqual(await members(emailConsent, {}), ["p01", "p03", "p05", "p07"]);
    assert.deepEqual(await members(audience({ kind: "consent", channel: "email", status: "unsubscribed" }), {}), ["p04"]);
  });

  it("reconciles withdrawals: a full withdrawal up to now excludes a profile unless a later grant supersedes it", async () => {
    assert.deepEqual(await members(country("US"), { reconcileConsentWithdrawals: true }), ["p03", "p04", "p05", "p06", "p07", "p08"]);
    assert.deepEqual(await members(country("US"), { reconcileConsentWithdrawals: true }, { consentWithdrawalsTable: "consent_withdrawals" }),
      ["p04", "p05", "p06", "p07", "p08"], "without the ledger no grant can supersede a withdrawal");
  });

  it("splits profiles into disjoint holdout and treatment arms that match the JavaScript bucket exactly", async () => {
    const salt = "spring-2026";
    const ids = Array.from({ length: HOLDOUT_PROFILES }, (_, index) => `h${String(index + 1).padStart(4, "0")}`);
    const held = await members(country("CA"), { holdout: { pct: 25, salt, arm: "holdout" } });
    const treated = await members(country("CA"), { holdout: { pct: 25, salt, arm: "treatment" } });
    assert.deepEqual(held, ids.filter((id) => bucket(salt, id) < 2500).sort());
    assert.deepEqual(treated, ids.filter((id) => bucket(salt, id) >= 2500).sort());
    assert.ok(held.length > 400 && held.length < 600, `about a quarter held out, got ${held.length}`);
    assert.deepEqual(await members(country("CA"), { holdout: { pct: 0, salt, arm: "holdout" } }), []);
    assert.equal((await members(country("CA"), { holdout: { pct: 100, salt, arm: "holdout" } })).length, HOLDOUT_PROFILES);
    assert.equal(driver.compileAudience(country("CA"), graph, { holdout: { pct: 25, salt, arm: "holdout" } }).dialect, "redshift");
  });

  it("combines exclusions, consent, reconciliation and a holdout in one query", async () => {
    const eligible = await members(both, { excludeAudienceIds: ["aud_vip"], reconcileConsentWithdrawals: true });
    assert.deepEqual(eligible, ["p03", "p05", "p07"]);
    const treated = await members(both, { ...allOptions, holdout: { pct: 50, salt: "s1", arm: "treatment" } });
    assert.deepEqual(treated, eligible.filter((id) => bucket("s1", id) >= 5000));
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("Cross-channel frequency caps gate event-triggered journeys", () => {
  const capPolicy: FrequencyCapPolicyInput = {
    workspaceId: WORKSPACE,
    rules: [
      { id: "sms-daily", scope: "sms", maxSends: 1, windowSec: 86_400 },
      { id: "weekly", scope: "all_channels", maxSends: 3, windowSec: 7 * 86_400, allowTransactionalOverride: true },
    ],
    quietHours: { startHour: 21, endHour: 9, timezone: "Europe/Berlin" },
  };
  const trigger: EventTriggerPolicyInput = {
    workspaceId: WORKSPACE, journeyId: "browse-abandon",
    entry: { eventName: "product_viewed", maxConcurrentRuns: 1, reentryCooldownSec: 86_400, frequencyCap: { policy: capPolicy, channel: "sms" } },
    exits: [{ id: "bought", eventName: "order_completed", matchCorrelationKey: "product_id" }],
  };
  const event = (eventId: string, name: string, occurredAt: string, product: string) =>
    ({ eventId, profileId: "prof-1", name, occurredAt, properties: { product_id: product } });

  it("enters, refuses capped or quiet-hour entries, exits on the correlated purchase, then re-enters after the cooldown", () => {
    // 10:00 in Berlin (UTC+1 in January).
    const entered = evaluateEventEntryExit(trigger, [], event("v1", "product_viewed", "2026-01-15T09:00:00Z", "sku-1"));
    assert.equal(entered.entry.entered, true);
    const runs: readonly ActiveRunInput[] = entered.activeRuns;

    const sent: PriorSendInput[] = [{ channel: "sms", sentAt: "2026-01-15T09:05:00Z" }];
    assert.deepEqual(evaluateFrequencyCap(capPolicy, sent, { channel: "sms", at: "2026-01-15T12:00:00Z" }),
      { allowed: false, reason: "channel_cap", retryAfterSec: 75_901, matchedRuleId: "sms-daily" });
    assert.deepEqual(evaluateFrequencyCap(capPolicy, sent, { channel: "sms", at: "2026-01-15T12:00:00Z", transactional: true }),
      { allowed: false, reason: "channel_cap", retryAfterSec: 75_901, matchedRuleId: "sms-daily" }, "sms-daily allows no override");
    assert.deepEqual(evaluateFrequencyCap(capPolicy, sent, { channel: "email", at: "2026-01-15T21:30:00Z" }),
      { allowed: false, reason: "quiet_hours", retryAfterSec: 37_800 }, "22:30 Berlin waits until 09:00");

    const purchase = evaluateEventEntryExit(trigger, runs, event("o1", "order_completed", "2026-01-15T13:00:00Z", "sku-1"));
    assert.deepEqual(purchase.exits, [{ action: "exit", runId: "browse-abandon:v1", ruleId: "bought" }]);
    assert.deepEqual(purchase.activeRuns, []);

    const tooSoon = evaluateEventEntryExit(trigger, purchase.activeRuns, event("v2", "product_viewed", "2026-01-15T14:00:00Z", "sku-2"),
      { lastEnteredAt: "2026-01-15T09:00:00Z", priorSends: sent });
    assert.deepEqual(tooSoon.entry, { entered: false, reason: "reentry_cooldown", retryAfterSec: 68_400 });
    const capped = evaluateEventEntryExit(trigger, [], event("v3", "product_viewed", "2026-01-16T09:00:00Z", "sku-2"),
      { lastEnteredAt: "2026-01-15T09:00:00Z", priorSends: sent });
    assert.equal(!capped.entry.entered && capped.entry.reason, "frequency_cap");
    const later = evaluateEventEntryExit(trigger, [], event("v4", "product_viewed", "2026-01-16T09:06:00Z", "sku-2"),
      { lastEnteredAt: "2026-01-15T09:00:00Z", priorSends: sent });
    assert.equal(later.entry.entered, true);
  });
});
