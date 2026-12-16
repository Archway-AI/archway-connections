import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import { createTestApp, seedWorkspace } from "../../../packages/server/test/helpers.ts";
import { ConnectionsClient, MemoryStorage } from "../src/index.ts";

async function collector(t: TestContext, cdpEnabled: boolean) {
  const fixture = await createTestApp({ cdpEnabled });
  t.after(() => fixture.drop());
  const workspace = await seedWorkspace(fixture, { scope: "analytics" });
  const requireServer = createRequire(new URL("../../../packages/server/package.json", import.meta.url));
  const { serve } = requireServer("@hono/node-server");
  const server = serve({ fetch: fixture.app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const host = `http://127.0.0.1:${address.port}`;
  return { fixture, workspace, host };
}

test("collects native events and completes signed Bell Inbox actions over real Connections HTTP", async (t) => {
  const { fixture, workspace, host } = await collector(t, true);
  const profile = randomUUID();
  const tokenRequest = await fixture.call("POST", `/admin/v1/workspaces/${workspace.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: profile } });
  assert.equal(tokenRequest.status, 201);
  let shopperToken = "invalid";
  const client = new ConnectionsClient({
    host, writeKey: workspace.writeKey, platform: "android", workspaceId: workspace.workspaceId,
    customerToken: async () => shopperToken, autoFlush: false,
  });

  await client.setConsent({ scope: "analytics" });
  await client.start();
  assert.equal(await client.track("native_fixture", {}, "fixture-event"), await client.track("native_fixture", {}, "fixture-event"));
  const captured = await client.flush();
  assert.deepEqual(captured, { accepted: 4, duplicated: 1, rejected: 0, dropped: 0, quarantined: 0 });

  await assert.rejects(client.fetchInbox(), { status: 401 });
  shopperToken = tokenRequest.json.token;
  const campaign = await fixture.call("POST", `/admin/v1/workspaces/${workspace.slug}/cdp/in-app/campaigns`, {
    admin: true,
    body: { name: "Welcome", status: "live", trigger_rule: { eventName: "page_view" }, elements: [{ type: "heading", text: "Welcome" }] },
  });
  assert.equal(campaign.status, 201);
  assert.deepEqual((await client.fetchEligibleInApp()).campaigns.map(({ name }) => name), ["Welcome"]);

  const ids = [];
  for (const title of ["First message", "Second message"]) {
    const message = await fixture.call("POST", `/admin/v1/workspaces/${workspace.slug}/cdp/in-app/messages`, {
      admin: true, body: { profile_id: profile, payload: { title }, source_module: "campaigns" },
    });
    assert.equal(message.status, 201);
    ids.push(message.json.message_id as string);
  }
  const page = await client.fetchInbox({ limit: 1 });
  assert.equal(page.items.length, 1);
  assert.ok(page.next_cursor);
  assert.equal((await client.fetchInbox({ limit: 1, cursor: page.next_cursor })).items.length, 1);
  assert.deepEqual(page.metadata, { total_count: 2, unread_count: 2, unseen_count: 2 });
  assert.equal((await client.inboxAction(ids[0]!, "seen")).event?.event_name, "message_impression");
  assert.equal((await client.inboxAction(ids[0]!, "seen")).changed, false);
  assert.equal((await client.inboxAction(ids[0]!, "read")).event?.event_name, "message_opened");
  assert.equal((await client.inboxAction(ids[0]!, "interacted")).event?.event_name, "message_clicked");
  assert.equal((await client.inboxAction(ids[0]!, "archive")).event?.event_name, "message_dismissed");
  assert.deepEqual(await client.markAllRead(), { updated: 1 });
  assert.deepEqual((await client.fetchInbox()).metadata, { total_count: 1, unread_count: 0, unseen_count: 0 });
  await client.dispose();
});

test("sign-out leaves queued events on the original CDP profile and creates a separate anonymous profile", async (t) => {
  const { fixture, workspace, host } = await collector(t, true);
  const client = new ConnectionsClient({
    host, writeKey: workspace.writeKey, platform: "ios", autoFlush: false,
  });
  t.after(() => client.dispose());
  await client.setConsent({ scope: "analytics" });
  await client.identify("account_a");
  await client.track("before_logout");
  await client.resetIdentity();
  await client.track("after_logout");
  assert.equal((await client.flush()).accepted, 4);

  const pool = fixture.db.$client;
  const { rows } = await pool.query(`
    SELECT e.event_name, i.profile_id
    FROM events e JOIN cdp_identities i ON i.workspace_id = e.workspace_id
      AND i.id_type = 'instance_id' AND i.id_value_norm = e.payload->'identity'->>'instance_id'
    WHERE e.workspace_id = $1 AND e.event_name IN ('identify', 'before_logout', 'after_logout')
  `, [workspace.workspaceId]);
  const profiles = new Map(rows.map((row) => [row.event_name, row.profile_id]));
  assert.equal(profiles.size, 3);
  assert.equal(profiles.get("before_logout"), profiles.get("identify"));
  assert.notEqual(profiles.get("after_logout"), profiles.get("identify"));
});

test("resolves short links and one-time mobile handoffs through the authenticated collector", async (t) => {
  const { fixture, workspace, host } = await collector(t, false);
  const path = `/admin/v1/workspaces/${workspace.slug}/links`;
  const created = await fixture.call("POST", path, { admin: true, body: {
    code: "sale_42", target_url: "https://shop.example/products/42", app_route: "/products/42",
  } });
  assert.equal(created.status, 201);
  const sameHost = new ConnectionsClient({ host, writeKey: workspace.writeKey, platform: "ios", autoFlush: false });
  t.after(() => sameHost.dispose());
  assert.equal((await sameHost.resolveUniversalLink(`${host}/l/sale_42`)).route, "/products/42");
  const fallback = await fixture.call("POST", path, { admin: true, body: {
    code: "web_42", target_url: "https://shop.example/products/42",
  } });
  assert.equal(fallback.status, 201);
  for (const [platform, mechanism] of [
    ["android", "play_install_referrer"], ["ios", "ios_paste_control"], ["ios", "app_clip"],
  ] as const) {
    const linksHost = "https://links.example";
    const client = new ConnectionsClient({
      host, writeKey: workspace.writeKey, platform, linksHost, autoFlush: false,
      customerToken: () => { throw new Error("Links must not request a shopper token"); },
      fetch: (url, init) => {
        assert.equal(new URL(String(url)).origin, host);
        return fetch(url, init);
      },
    });
    t.after(() => client.dispose());
    const direct = await client.resolveUniversalLink(`${linksHost}/l/sale_42?campaign=ignored`);
    assert.equal(direct.link_id, created.json.id);
    assert.equal(direct.route, "/products/42");
    assert.equal((await client.resolveUniversalLink(`${linksHost}/l/web_42`)).route, fallback.json.target_url);
    const minted = await fixture.call("POST", `${path}/${created.json.id}/deferred-intents`, {
      admin: true, body: { mechanism },
    });
    assert.equal(minted.status, 201);
    const token = minted.json.deferred_token as string;
    const resolve = () => mechanism === "app_clip" ? client.resolveDeferredLink(token, "app_clip")
      : client.resolveDeferredLink(platform === "ios" ? "archway_dl:" + token : token);
    const result = await resolve();
    assert.equal(result.link_id, created.json.id);
    assert.equal(result.mechanism, mechanism);
    assert.equal(result.route, "/products/42");
    await assert.rejects(resolve(), { status: 404 });
  }
});

test("a failed consent downgrade blocks deferred resolution without consuming the token", async (t) => {
  const { fixture, workspace, host } = await collector(t, false);
  const path = `/admin/v1/workspaces/${workspace.slug}/links`;
  const created = await fixture.call("POST", path, { admin: true, body: {
    code: "private_42", target_url: "https://shop.example/item", app_route: "/item",
  } });
  assert.equal(created.status, 201);
  const handoff = await fixture.call("POST", `${path}/${created.json.id}/deferred-intents`, {
    admin: true, body: { mechanism: "play_install_referrer" },
  });
  assert.equal(handoff.status, 201);
  const token = handoff.json.deferred_token as string;
  const storage = new MemoryStorage();
  const scopes: string[] = [];
  let failSave = false;
  const client = new ConnectionsClient({
    host, writeKey: workspace.writeKey, platform: "android", autoFlush: false,
    storage: {
      load: (key) => storage.load(key),
      async save(key, snapshot) {
        if (failSave) throw new Error("storage unavailable");
        await storage.save(key, snapshot);
      },
    },
    fetch: (url, init) => {
      scopes.push(JSON.parse(String(init?.body)).consent_scope);
      return fetch(url, init);
    },
  });
  t.after(() => client.dispose());
  await client.setConsent({ scope: "analytics" });
  failSave = true;
  await assert.rejects(client.setConsent({ scope: "denied" }), { code: "storage_error" });
  await assert.rejects(client.resolveDeferredLink(token), { code: "storage_error" });
  assert.deepEqual(scopes, []);
  failSave = false;
  await client.setConsent({ scope: "denied" });
  assert.equal((await client.resolveDeferredLink(token)).route, "/item");
  assert.deepEqual(scopes, ["denied"]);
});

test("delivers deduplicated trackOrder, group, alias, and openUniversalLink attribution to live Connections", async (t) => {
  const { fixture, workspace, host } = await collector(t, true);
  const linkRes = await fixture.call("POST", `/admin/v1/workspaces/${workspace.slug}/links`, {
    admin: true,
    body: {
      code: "rn_promo_1",
      target_url: "https://shop.example/promo",
      app_route: "/promo/spring",
      campaign_id: "cmp_spring",
      utm_params: { utm_source: "mobile_push" },
    },
  });
  assert.equal(linkRes.status, 201);

  const client = new ConnectionsClient({
    host,
    writeKey: workspace.writeKey,
    platform: "ios",
    build: "sha-live-rn",
    autoFlush: false,
  });
  t.after(() => client.dispose());

  await client.setConsent({ scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted" });
  const eid1 = await client.trackOrder({ orderId: "ord_rn_live_1", currency: "usd", total: "39.95" });
  const eid2 = await client.trackOrder({ orderId: "ord_rn_live_1", currency: "usd", total: "39.95" });
  assert.equal(eid1, "purchase_ord_rn_live_1");
  assert.equal(eid1, eid2);
  await client.group("org_rn_live", { plan: "pro" });
  await client.alias("anon_rn_live_prev");
  const opened = await client.openUniversalLink(`${host}/l/rn_promo_1`);
  assert.equal(opened.route, "/promo/spring");
  assert.equal(opened.campaign_id, "cmp_spring");

  const flushed = await client.flush();
  assert.deepEqual(flushed, { accepted: 5, duplicated: 1, rejected: 0, dropped: 0, quarantined: 0 });
});
