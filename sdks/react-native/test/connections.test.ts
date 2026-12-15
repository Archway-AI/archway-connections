import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { createTestApp, seedWorkspace } from "../../../packages/server/test/helpers.ts";
import { ConnectionsClient } from "../src/index.ts";

test("collects native events and completes signed Bell Inbox actions over real Connections HTTP", async (t) => {
  const fixture = await createTestApp({ cdpEnabled: true });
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
  const fixture = await createTestApp({ cdpEnabled: true });
  t.after(() => fixture.drop());
  const workspace = await seedWorkspace(fixture, { scope: "analytics" });
  const requireServer = createRequire(new URL("../../../packages/server/package.json", import.meta.url));
  const { serve } = requireServer("@hono/node-server");
  const server = serve({ fetch: fixture.app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = new ConnectionsClient({
    host: `http://127.0.0.1:${address.port}`, writeKey: workspace.writeKey, platform: "ios", autoFlush: false,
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
