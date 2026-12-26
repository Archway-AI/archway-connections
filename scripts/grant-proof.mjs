// The app and both Google endpoints run in process. Only disposable PostgreSQL uses a socket.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { describeConnectorSelection, withDataManagerSelection } from "../packages/server/src/connector-selection.ts";
import { REAUTH_PARK_MS, runWorkerOnce } from "../packages/server/src/worker.ts";
import { createTestApp, evt, seedWorkspace } from "../packages/server/test/helpers.ts";

const admin = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
assert.ok(admin?.hostname === "127.0.0.1" && admin.pathname === "/postgres" && !admin.search && !process.env.TEST_DB_PREFIX,
  "Use a disposable local PostgreSQL test cluster");

test("Google Ads selection survives refresh and stops on changed or revoked authority", async t => {
  const type = "google_ads_data_manager";
  const ref = "dm-grant";
  const config = { customerId: "1234567890", loginCustomerId: "1111111111", conversionActions: { page_view: "987654321" } };
  const selection = describeConnectorSelection(type, config);
  assert.equal(selection.kind, "native");
  const resource = "customers/1234567890/conversionActions/987654321";
  assert.deepEqual(selection.actions, [resource]);
  assert.equal(describeConnectorSelection("segment", { targets: ["Klaviyo (Actions)"] }).kind, "bridge");

  const original = { client_id: randomUUID(), client_secret: randomUUID(), refresh_token: randomUUID() };
  let credentials = original;
  let clock = Date.now();
  let grant;
  let reads = 0;
  const apiReplies = [];
  const calls = [];
  const tokens = [];
  const effects = [];
  const checked = withDataManagerSelection({
    adapters: ADAPTERS,
    credentials: { get: async () => assert.fail("unexpected fallback") },
  }, async () => {
    const issued = credentials;
    return { credentials: issued, async readGrant() { reads++; return credentials === issued ? grant : null; } };
  });

  async function google(input, init) {
    calls.push(String(input));
    assert.equal(init.method, "POST");
    if (String(input) === "https://www.googleapis.com/oauth2/v3/token") {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get("grant_type"), "refresh_token");
      for (const [key, value] of Object.entries(credentials)) assert.ok(form.get(key) === value);
      const token = randomUUID();
      tokens.push(token);
      return Response.json({ access_token: token, expires_in: 120 });
    }
    assert.equal(String(input), "https://datamanager.googleapis.com/v1/events:ingest");
    assert.ok(tokens.length && new Headers(init.headers).get("authorization") === "Bearer " + tokens.at(-1));
    const body = JSON.parse(init.body);
    assert.ok(!body.validateOnly);
    assert.deepEqual(body.destinations, [{
      operatingAccount: { accountType: "GOOGLE_ADS", accountId: config.customerId },
      loginAccount: { accountType: "GOOGLE_ADS", accountId: config.loginCustomerId },
      productDestinationId: config.conversionActions.page_view,
    }]);
    for (const event of body.events) effects.push([event.transactionId, tokens.length]);
    // Even a misbehaving endpoint that echoes an access token as metadata cannot put it in the log.
    return Response.json({ requestId: "local-" + effects.length, fieldWarnings: [{ field: "sample", reason: tokens.at(-1) }] });
  }

  const app = await createTestApp({ ...checked, fetch: google, now: () => new Date(clock) });
  t.after(() => app.drop());
  const w = await seedWorkspace(app, { slug: "grants", scope: "marketing", destinations: [{ type, name: "dm", credentialRef: ref, config }] });
  const approved = {
    type, kind: "native", active: true, workspaceId: w.workspaceId, destinationId: w.dests.dm, ref,
    customerId: config.customerId, loginCustomerId: config.loginCustomerId,
    scopes: ["https://www.googleapis.com/auth/datamanager"],
    actions: [{ resourceName: resource, status: "ENABLED", type: "UPLOAD_CLICKS" }],
  };
  async function run() {
    // The worker's rate limiter uses PostgreSQL time, independently of the injected token clock.
    await app.pool.query("update rate_buckets set updated_at = clock_timestamp() - interval '1 second' where destination_id = $1", [w.dests.dm]);
    return runWorkerOnce(app.deps);
  }
  async function deliver(id, outcome) {
    const reply = await app.call("POST", "/v1/track", { key: w.writeKey, body: evt({
      event_id: id, occurred_at: new Date(clock).toISOString(), context: { click_ids: { gclid: "synthetic_click" } },
    }) });
    apiReplies.push(reply.text);
    assert.ok(reply.status >= 200 && reply.status < 300);
    const result = await run();
    assert.equal(result.claimed, 1);
    assert.equal(result[outcome], 1, JSON.stringify(result));
  }

  grant = approved;
  await deliver("event_initial", "delivered");
  clock += 10_000;
  await deliver("event_cached", "delivered");
  clock += 51_000; // 120s lifetime, refresh 60s early
  await deliver("event_rotated", "delivered");
  credentials = { ...original, refresh_token: randomUUID() };
  await deliver("event_replaced", "delivered");
  assert.deepEqual(effects, [["event_initial", 1], ["event_cached", 1], ["event_rotated", 2], ["event_replaced", 3]]);
  assert.equal(new Set(tokens).size, 3);
  assert.equal(calls.length, 7);
  grant = { ...approved, customerId: "9999999999" };
  await deliver("event_account", "reauth");
  grant = { ...approved, actions: [{ ...approved.actions[0], resourceName: resource + "0" }] };
  await deliver("event_object", "reauth");
  grant = null;
  await deliver("event_revoked", "reauth");
  clock += 121_000;
  await deliver("event_revoked_after_expiry", "reauth");
  clock += REAUTH_PARK_MS + 1;
  const retry = await run();
  assert.equal(retry.reauth, 4);
  assert.equal(reads, 9);
  assert.equal(calls.length, 7);
  assert.equal(effects.length, 4);

  for (const path of ["/admin/v1/workspaces/grants/log?limit=500", "/v1/config/export?workspace=grants"]) {
    const reply = await app.call("GET", path, { admin: true });
    assert.equal(reply.status, 200);
    assert.ok(reply.text.includes(path.includes("/log") ? "event_initial" : config.customerId));
    apiReplies.push(reply.text);
  }
  const logs = (await app.pool.query("select * from delivery_log order by id")).rows;
  assert.deepEqual(logs.map(row => row.outcome), [...Array(4).fill("delivered"), ...Array(8).fill("reauth")]);
  assert.ok(logs.slice(4).every(row => !row.http?.length));
  const saved = (await app.pool.query("select * from destinations")).rows;
  const queue = (await app.pool.query("select * from deliveries")).rows;
  assert.equal(queue.filter(row => row.status === "pending" && row.attempts === 0).length, 4);
  const serialized = JSON.stringify([apiReplies, logs, saved, queue, selection]);
  for (const value of [...Object.values(credentials), original.refresh_token, ...tokens]) assert.ok(!serialized.includes(value), "synthetic credential escaped");
  t.diagnostic("9 grant checks, 3 token issues, 4 accepted synthetic conversions, 4 parked and rechecked without a request. Replies, log and config passed the credential check.");
});
