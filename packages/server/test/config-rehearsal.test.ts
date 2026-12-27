import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { createTestApp, createTestDb } from "./helpers.ts";

const base = "/admin/v1/workspaces/shop";

async function setup(ctx: TestContext, legacy: boolean) {
  const env: Record<string, string> = {};
  const t = await createTestApp({ adapters: ADAPTERS, credentials: new EnvCredentialSource(env) });
  ctx.after(() => t.drop());
  const post = (path: string, body: object) => t.call("POST", path, { admin: true, body });
  const create = (slug: string) => post("/admin/v1/workspaces", { slug, name: slug });
  const shop = await create("shop");
  await create("other");

  const read = async () => {
    const saved = await t.call("GET", base + (legacy ? "/config" : "/config/export"), { admin: true });
    assert.equal(saved.status, 200, saved.text);
    return saved.json.config;
  };
  const apply = (workspace: string, config: object, prune = false) => post(
    "/admin/v1/workspaces/" + workspace + "/config/apply",
    legacy ? { config, dry_run: false } : { config, dry_run: false, prune },
  );
  const snapshot = async () => {
    const config = await read();
    const resources = legacy ? config : config.resources;
    const wrap = (changes: object) => legacy ? { schemaVersion: config.schemaVersion, ...changes } :
      { schema: config.schema, schema_version: config.schema_version, resources: changes };
    const diff = await post(base + "/config/diff", { config });
    assert.equal(diff.status, 200, diff.text);
    if (legacy) assert.equal(diff.json.diff.inSync, true);
    else assert.equal(diff.json.has_changes, false);
    const unchanged = await apply("shop", config);
    assert.equal(unchanged.status, 200, unchanged.text);
    const copied = await apply("other", config);
    assert.equal(copied.status, 409, copied.text);
    const other = await t.call("GET", "/admin/v1/workspaces/other/sources", { admin: true });
    assert.deepEqual(other.json, []);
    return { config, resources, wrap };
  };
  return { env, post, read, apply, snapshot, shop };
}

for (const version of ["legacy", "v1"]) {
  const legacy = version === "legacy";
  it(`${version} config preserves test syncs and blocks recreating them as production`, async ctx => {
    const { env, post, read, apply, snapshot, shop } = await setup(ctx, legacy);
    const wh = await createTestDb();
    ctx.after(() => wh.drop());
    const prefix = "CONNECTIONS_WS_" + shop.json.id.toUpperCase().replaceAll("-", "_");
    env[prefix + "_TEST_WAREHOUSE_RETL_POSTGRES_URL"] = wh.runtimeUrl;
    await wh.runtimePool.query("create table profiles (id text, email text, scope text)");
    await wh.runtimePool.query("insert into profiles values ('a1', 'a@example.test', 'marketing')");
    const definition = {
      name: "Test profiles", driver: "postgres", connection_ref: "test_warehouse",
      query_sql: "SELECT id, email, scope FROM profiles", primary_key_column: "id",
      column_mapping: { email: "email", consent_scope: "scope" }, schedule_minutes: 15,
    };
    const preview = await post(base + "/retl/klaviyo", { action: "preview", definition });
    assert.equal(preview.status, 200, preview.text);
    const start = await post(base + "/retl/klaviyo", { action: "start", definition, revision: preview.json.revision });
    assert.equal(start.status, 200, start.text);

    const { config, resources, wrap } = await snapshot();
    const [sync] = resources.retlSyncs;
    const [route] = resources.destinations;
    assert.equal((await apply("other", wrap({ retlSyncs: [sync] }))).status, 409);
    const alias = legacy ? "TEST-WAREHOUSE" : { $secretRef: "env:TEST-WAREHOUSE" };
    assert.equal((await apply("other", wrap({ retlSyncs: [{ ...sync, connectionRef: alias }] }))).status, 409);
    assert.equal((await apply("shop", wrap({ retlSyncs: [{ ...sync, enabled: false }] }))).status, 409);
    assert.equal((await apply("shop", wrap({ destinations: [{ ...route, name: "Clone" }] }))).status, 409);
    if (!legacy) assert.equal((await apply("shop", wrap({ destinations: [], retlSyncs: [] }), true)).status, 409);
    assert.deepEqual(await read(), config);
  });

  it(`${version} config keeps a Website rehearsal isolated from production sources and marketing defaults`, async ctx => {
    const { post, read, apply, snapshot } = await setup(ctx, legacy);
    const pixel = await post(base + "/sources", { kind: "pixel", environment: "test", name: "Storefront" });
    const manifest = {
      schema_version: "1", destination: "Klaviyo",
      subscriptions: ["Identify", "Product Added", "Product Viewed", "Checkout Started", "Order Completed"]
        .map((trigger, i) => ({ trigger, enabled: i < 3 })),
    };
    const migrate = (action: string, revision?: string) => post(base + "/website-migration", {
      action, source_id: pixel.json.id, manifest, revision,
    });
    const review = await migrate("review");
    const saved = await migrate("setup", review.json.revision);
    assert.equal(saved.status, 200, saved.text);
    const { config, resources, wrap } = await snapshot();
    const [source] = resources.sources;
    for (const change of [
      { ...source, defaultConsentScope: "marketing" },
      { ...source, environment: "production" },
      { ...source, environment: "preview" },
      { kind: "http", name: "Another", environment: "production" },
    ]) {
      assert.equal((await apply("shop", wrap({ sources: [change] }))).status, 409);
    }
    const ordinary = wrap({ retlSyncs: [{
      name: "Warehouse", driver: "postgres", enabled: false,
      connectionRef: legacy ? "warehouse" : { $secretRef: "env:warehouse" },
      querySql: "SELECT id, email FROM profiles", primaryKeyColumn: "id", eventType: "identify", eventName: "identify",
      columnMapping: { email: "email" },
    }] });
    assert.equal((await apply("shop", ordinary)).status, 409);
    assert.equal((await apply("other", ordinary)).status, 200);
    assert.deepEqual(await read(), config);
    const unrelated = wrap({ sources: [{ kind: "http", name: "Test", environment: "test" }] });
    assert.equal((await apply("shop", unrelated)).status, 200);
  });
}
