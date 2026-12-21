import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { createTestApp, SECRET_KEY, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";
import { retlSyncs } from "../src/db/schema.ts";
import { sealWarehouseConnection } from "../src/warehouses/connections.ts";
import { seal } from "../src/secrets.ts";

const config = {
  host: "https://dbc-a1b2c3d4-1234.cloud.databricks.com", warehouseId: "0123456789abcdef",
  catalog: "analytics", schema: "customer_views", token: "integration-fixture-token",
};
const providerId = "11111111-1111-4111-a111-111111111111";
let providerFailed = false;
const vendor: { header: string | undefined; body: Record<string, unknown> }[] = [];
const server = createServer(async (request, response) => {
  let raw = "";
  for await (const chunk of request) raw += String(chunk);
  const body = JSON.parse(raw);
  vendor.push({ header: request.headers.authorization, body });
  const audience = String(body.statement).includes("SELECT DISTINCT");
  const record = providerFailed ? { status: { state: "FAILED", error: { message: `first.last@example.com ${config.token}` } } } : {
    statement_id: "integration-fixture", status: { state: "SUCCEEDED" },
    manifest: {
      total_row_count: 1, total_chunk_count: 1,
      schema: { columns: [{ name: audience ? "profile_id" : "id", type_name: "STRING" }] },
    },
    result: { data_array: [[providerId]] },
  };
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(record));
});
let origin: string;

describe("Warehouse rETL and Mode 3 with PG18 and real loopback HTTP", () => {
  let core: TestApp;
  let cdp: TestApp;
  let coreWorkspace: Awaited<ReturnType<typeof seedWorkspace>>;
  let cdpWorkspace: Awaited<ReturnType<typeof seedWorkspace>>;
  const env: Record<string, string> = {};
  let replica: string;
  let audience: string;
  const credentialKey = (id: string, ref: string) => `CONNECTIONS_WS_${id.replaceAll("-", "_").toUpperCase()}_${ref}_RETL_DATABRICKS_SEALED_CREDENTIALS`;

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = "http://127.0.0.1:" + address.port;
    const testFetch: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.origin, origin);
      return fetch(input, init);
    };
    const opts = { credentials: new EnvCredentialSource(env), fetch: testFetch };
    core = await createTestApp(opts);
    cdp = await createTestApp({ ...opts, cdpEnabled: true });
    core.deps.warehouseLoopbackOrigin = origin;
    cdp.deps.warehouseLoopbackOrigin = origin;
    coreWorkspace = await seedWorkspace(core, { slug: "core-warehouse" });
    cdpWorkspace = await seedWorkspace(cdp, { slug: "audience-warehouse" });
    replica = credentialKey(coreWorkspace.workspaceId, "REPLICA");
    audience = credentialKey(cdpWorkspace.workspaceId, "AUDIENCE");
    env[replica] = sealWarehouseConnection({ workspaceId: coreWorkspace.workspaceId, kind: "databricks", ref: "replica", config }, SECRET_KEY);
    env[audience] = sealWarehouseConnection({ workspaceId: cdpWorkspace.workspaceId, kind: "databricks", ref: "audience", config }, SECRET_KEY);
  });

  after(async () => {
    await Promise.all([core?.drop(), cdp?.drop()]);
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  it("runs and updates a warehouse rETL sync through the CDP-disabled admin path with zero CDP tables", async () => {
    const base = "/admin/v1/workspaces/core-warehouse/retl/syncs";
    const auth = { admin: true };
    const created = await core.call("POST", base, { ...auth, body: {
      name: "warehouse-sync", driver: "databricks", connection_ref: "replica",
      query_sql: "SELECT id FROM customers", primary_key_column: "id", default_consent_scope: "analytics",
    } });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.driver, "databricks");
    assert.equal(created.text.includes(config.token), false);
    assert.equal(created.text.includes(env[replica]!), false);

    const update = await core.call("PATCH", `${base}/${created.json.id}`, { ...auth, body: { query_sql: "SELECT id FROM customers -- comment" } });
    assert.equal(update.status, 400, update.text);
    const first = await core.call("POST", `${base}/${created.json.id}/run`, auth);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.added, 1);
    assert.equal(first.json.events_accepted, 1);
    const second = await core.call("POST", `${base}/${created.json.id}/run`, auth);
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.unchanged, 1);
    const tables = await core.db.execute(sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND left(tablename, 4) = 'cdp_'`);
    assert.deepEqual(tables.rows, []);

    providerFailed = true;
    try {
      const result = await core.call("POST", `${base}/${created.json.id}/run`, auth);
      assert.ok(result.status >= 400, result.text);
      assert.doesNotMatch(result.text, /first\.last@example\.com|integration-fixture-token/);
      const [row] = await core.db.select().from(retlSyncs).where(eq(retlSyncs.id, created.json.id));
      assert.equal(row?.lastRunStatus, "error");
      assert.doesNotMatch(row?.lastRunError ?? "", /first\.last@example\.com|integration-fixture-token/);
    } finally {
      providerFailed = false;
    }
  });

  it("runs a Mode 3 preview from the stored graph with typed bindings and returns only the count", async () => {
    const endpoint = "/admin/v1/workspaces/audience-warehouse/cdp/audiences/warehouse-preview";
    const predicate = "US' OR TRUE --";
    const body = {
      driver: "databricks", connection_ref: "audience", max_rows: 5,
      ir: { version: "audience-ir/1", workspaceId: coreWorkspace.workspaceId, root: { kind: "property", property: "country", op: "eq", value: predicate } },
    };
    const dataGraph = {
      parentModel: "person",
      models: { person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: {
          profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "internal", allowed_uses: ["segmentation", "warehouse_export"] },
          country: { name: "country", valueType: "string", sensitivity: "public", allowed_uses: ["segmentation", "warehouse_export"] },
          private_hint: { name: "private_hint", valueType: "string", sensitivity: "secret", allowed_uses: ["segmentation", "warehouse_export"] },
        },
      } },
    };
    const saved = await cdp.call("PUT", "/admin/v1/workspaces/audience-warehouse/cdp/data-graph", { admin: true, body: { graph: dataGraph } });
    assert.equal(saved.status, 200, saved.text);
    const preview = await cdp.call("POST", endpoint, { admin: true, body });
    assert.equal(preview.status, 200, preview.text);
    assert.deepEqual(preview.json, { matched: 1 });
    assert.doesNotMatch(preview.text, new RegExp(providerId));
    const request = vendor.at(-1)!;
    assert.equal(request.header, `Bearer ${config.token}`);
    assert.equal(String(request.body.statement).includes(predicate), false);
    assert.deepEqual(request.body.parameters, [
      { name: "p1", type: "STRING", value: cdpWorkspace.workspaceId },
      { name: "p2", type: "STRING", value: predicate },
    ]);

    const seen = vendor.length;
    const blocked = await cdp.call("POST", endpoint, { admin: true, body: {
      ...body, ir: { ...body.ir, root: { kind: "property", property: "private_hint", op: "exists" } },
    } });
    assert.equal(blocked.status, 400, blocked.text);
    assert.equal(blocked.json.error, "compile_refused");
    const other = await seedWorkspace(cdp, { slug: "other-warehouse" });
    const forbidden = await cdp.call("POST", endpoint.replace("audience-warehouse", other.slug), { admin: true, body });
    assert.equal(forbidden.status, 424, forbidden.text);
    assert.doesNotMatch(forbidden.text, /integration-fixture-token/);
    const disabled = await core.call("POST", endpoint.replace("audience-warehouse", "core-warehouse"), { admin: true, body });
    assert.equal(disabled.status, 404, disabled.text);
    assert.equal(vendor.length, seen);
  });

  it("refuses an envelope replay with a different ref or without authenticated context", async () => {
    const endpoint = "/admin/v1/workspaces/audience-warehouse/cdp/audiences/warehouse-preview";
    const body = {
      driver: "databricks", connection_ref: "replay", ir: { version: "audience-ir/1", workspaceId: cdpWorkspace.workspaceId,
        root: { kind: "property", property: "country", op: "exists" } },
    };
    const key = credentialKey(cdpWorkspace.workspaceId, "REPLAY");
    const seen = vendor.length;
    for (const invalid of [env[audience]!, seal(JSON.stringify(config), SECRET_KEY), JSON.stringify(config)]) {
      env[key] = invalid;
      const result = await cdp.call("POST", endpoint, { admin: true, body });
      assert.equal(result.status, 424, result.text);
      assert.doesNotMatch(result.text, /integration-fixture-token/);
    }
    assert.equal(vendor.length, seen);
  });
});
