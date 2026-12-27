import assert from "node:assert/strict";
import { createServer } from "node:http";
import { it, type TestContext } from "node:test";
import { klaviyoAdapter } from "@archwayai/connections-destinations";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { drain } from "../src/worker.ts";
import { createTestApp, createTestDb, evt, purchaseEvt, seedWorkspace } from "./helpers.ts";

const profileId = "01JQ9WK8YTT3BACVZK3M4XS3BX";
const listPath = "/api/lists/Fix123/relationships/profiles";
const jsonApi = "application/vnd.api+json";

async function setup(ctx: TestContext) {
  const calls: { method: string; path: string; revision?: string | string[]; mediaType?: string; accept?: string; body: unknown }[] = [];
  const receiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({
      method: req.method!, path: req.url!, revision: req.headers.revision,
      mediaType: req.headers["content-type"], accept: req.headers.accept, body: JSON.parse(body),
    });
    if (req.url === "/api/profile-import") {
      res.writeHead(200, { "content-type": jsonApi }).end(JSON.stringify({ data: { type: "profile", id: profileId } }));
    } else res.writeHead(req.url === "/api/events" ? 202 : 204).end();
  });
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
  ctx.after(() => { receiver.closeAllConnections(); receiver.close(); });
  const addr = receiver.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:" + addr.port;
  const env: Record<string, string> = {};
  const t = await createTestApp({
    cdpEnabled: true, adapters: { klaviyo: klaviyoAdapter }, credentials: new EnvCredentialSource(env),
    fetch: async (input, init) => {
      const target = new URL(String(input));
      assert.equal(target.origin, "https://a.klaviyo.com");
      return fetch(origin + target.pathname + target.search, { ...init, redirect: "error" });
    },
  });
  ctx.after(() => t.drop());
  t.deps.cohortLoopbackOrigin = origin;
  const w = await seedWorkspace(t, {
    scope: "marketing", destinations: [{ type: "klaviyo", name: "Loopback", credentialRef: "test" }],
  });
  const prefix = "CONNECTIONS_WS_" + w.workspaceId.toUpperCase().replaceAll("-", "_");
  env[prefix + "_TEST_KLAVIYO_PRIVATE_API_KEY"] = "fixture-only";
  const admin = (path: string, body: object, method = "POST") =>
    t.call(method, `/admin/v1/workspaces/${w.slug}${path}`, { admin: true, body });
  return { t, w, env, prefix, admin, calls };
}

it("adds and removes a Klaviyo list relationship without changing email marketing consent", async ctx => {
  const { t, w, admin, calls } = await setup(ctx);
  const consent = { channel: "email", purpose: "marketing", status: "subscribed" };
  // Use the fixture graph’s approved text column for a synthetic Klaviyo profile ID.
  const profile = await admin("/cdp/profiles", {
    email: "member@example.test", attributes: { country: "US", tier: profileId }, consent: [consent],
  });
  assert.equal(profile.status, 201);
  const ledger = async () => (await t.pool.query(
    "SELECT channel, purpose, status FROM cdp_consent_ledger WHERE workspace_id = $1 AND profile_id = $2 ORDER BY effective_at",
    [w.workspaceId, profile.json.profile_id],
  )).rows;
  assert.deepEqual(await ledger(), [consent]);
  const audience = await admin("/cdp/audiences", {
    name: "US", ir: {
      version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
      root: { kind: "property", property: "country", op: "eq", value: "US" },
    },
  });
  assert.equal(audience.status, 201);
  const sync = await admin("/cdp/audience-syncs", {
    audience_id: audience.json.audience_id, name: "Klaviyo", destination_type: "klaviyo_list",
    config: { external_id_field: "tier", list_id: "Fix123" }, credentials: { token: "fixture-only" },
  });
  assert.equal(sync.status, 201, sync.text);
  const run = async () => {
    assert.equal((await admin("/cdp/materialize", { emit_cohort_events: false })).status, 200);
    return admin(`/cdp/audience-syncs/${sync.json.sync_id}/run`, {});
  };
  assert.equal((await run()).json.delivered, 1);
  assert.deepEqual(await ledger(), [consent]);
  const path = "/cdp/profiles/" + profile.json.profile_id;
  const move = (country: string) => admin(path, { ops: [{ op: "set", key: "country", value: country }] }, "PATCH");
  assert.equal((await move("CA")).status, 200);
  assert.equal((await run()).json.delivered, 1);
  assert.equal((await run()).json.delivered, 0);
  assert.deepEqual(await ledger(), [consent]);
  const withdrawal = { ...consent, status: "unsubscribed" };
  assert.equal((await admin(path + "/consent", withdrawal)).status, 201);
  assert.equal((await move("US")).status, 200);
  assert.equal((await run()).json.delivered, 0);
  assert.deepEqual(await ledger(), [consent, withdrawal]);
  assert.deepEqual(calls, ["POST", "DELETE"].map(method => ({
    method, path: listPath, revision: "2026-10-15", mediaType: jsonApi, accept: jsonApi,
    body: { data: [{ type: "profile", id: profileId }] },
  })));
});

it("routes website and warehouse updates only to profile-import and a purchase only to Placed Order", async ctx => {
  const { t, w, env, prefix, admin, calls } = await setup(ctx);
  const wh = await createTestDb();
  ctx.after(() => wh.drop());
  env[prefix + "_WH_RETL_POSTGRES_URL"] = wh.runtimeUrl;
  const identity = { user_id: "customer-1", instance_id: "browser-1" };
  const email = "member@example.test";
  const send = async (event: object) => {
    const result = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [event] } });
    assert.equal(result.json.accepted, 1, result.text);
    await drain(t.deps);
  };
  await send(evt({ type: "identify", event_name: "identify", identity, traits: { email, first_name: "Web" } }));
  await wh.runtimePool.query("CREATE TABLE profiles (id text PRIMARY KEY, email text, name text, scope text)");
  await wh.runtimePool.query("INSERT INTO profiles VALUES ($1,$2,'First','marketing')", [identity.user_id, email]);
  const sync = await admin("/retl/syncs", {
    name: "Profiles", enabled: true, driver: "postgres", connection_ref: "wh",
    query_sql: "SELECT id, email, name, scope FROM profiles", primary_key_column: "id",
    event_name: "identify", event_type: "identify", sync_mode: "upsert",
    column_mapping: { user_id: "id", email: "email", first_name: "name", consent_scope: "scope" },
  });
  assert.equal(sync.status, 201, sync.text);
  const run = async () => {
    const result = await admin(`/retl/syncs/${sync.json.id}/run`, {});
    assert.equal(result.json.events_accepted, 1, result.text);
    await drain(t.deps);
  };
  await run();
  await wh.runtimePool.query("UPDATE profiles SET name = 'Updated'");
  await run();
  const headers = { method: "POST", revision: "2026-10-15", mediaType: jsonApi, accept: jsonApi };
  assert.deepEqual(calls, ["Web", "First", "Updated"].map(first_name => ({
    ...headers, path: "/api/profile-import", body: { data: {
      type: "profile", attributes: { external_id: identity.user_id, email, first_name },
    } },
  })));
  const order = purchaseEvt("12345", { identity, traits: { email } });
  await send(order);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3], {
    ...headers, path: "/api/events", body: { data: { type: "event", attributes: {
      unique_id: order.event_id, time: order.occurred_at, value: 25, value_currency: "USD",
      properties: { OrderId: "12345" },
      metric: { data: { type: "metric", attributes: { name: "Placed Order" } } },
      profile: { data: { type: "profile", attributes: { external_id: identity.user_id, email } } },
    } } },
  });
});
