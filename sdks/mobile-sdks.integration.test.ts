import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { promisify } from "node:util";
import { createTestApp, seedWorkspace } from "../packages/server/test/helpers.ts";
import { ConnectionsClient } from "./react-native/src/index.ts";

const execFileAsync = promisify(execFile);

test("React Native and Swift iOS mobile SDKs deliver deduplicated orders, consent, alias, and universal links against live Connections", async (t) => {
  const fixture = await createTestApp({ cdpEnabled: true });
  t.after(() => fixture.drop());
  const workspace = await seedWorkspace(fixture, { scope: "marketing" });
  const linkRes = await fixture.call("POST", `/admin/v1/workspaces/${workspace.slug}/links`, {
    admin: true,
    body: {
      code: "mob_live_1",
      target_url: "https://shop.example/offers/live",
      app_route: "/offers/live",
      campaign_id: "cmp_mobile_live",
      utm_params: { utm_source: "mobile_sdk" },
    },
  });
  assert.equal(linkRes.status, 201);

  const requireServer = createRequire(new URL("../packages/server/package.json", import.meta.url));
  const { serve } = requireServer("@hono/node-server");
  const server = serve({ fetch: fixture.app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const host = `http://127.0.0.1:${address.port}`;

  const rnClient = new ConnectionsClient({
    host,
    writeKey: workspace.writeKey,
    platform: "android",
    build: "sha-live-rn",
    autoFlush: false,
  });
  t.after(() => rnClient.dispose());
  await rnClient.setConsent({ scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted" });
  const rnOrder1 = await rnClient.trackOrder({ orderId: "ord_rn_live_mobile_1", currency: "usd", total: "19.95" });
  const rnOrder2 = await rnClient.trackOrder({ orderId: "ord_rn_live_mobile_1", currency: "usd", total: "19.95" });
  assert.equal(rnOrder1, "purchase_ord_rn_live_mobile_1");
  assert.equal(rnOrder1, rnOrder2);
  await rnClient.alias("anon_rn_live_mobile_prev");
  const rnOpened = await rnClient.openUniversalLink(`${host}/l/mob_live_1`);
  assert.equal(rnOpened.route, "/offers/live");
  const rnFlush = await rnClient.flush();
  assert.deepEqual(rnFlush, { accepted: 4, duplicated: 1, rejected: 0, dropped: 0, quarantined: 0 });

  const xcodeDevDir = "/Applications/Xcode.app/Contents/Developer";
  const sharedEnv = {
    ...process.env,
    CONNECTIONS_SDK_TEST_HOST: host,
    CONNECTIONS_SDK_TEST_WRITE_KEY: workspace.writeKey,
    CONNECTIONS_SDK_TEST_LINK_CODE: "mob_live_1",
    ...(process.platform === "darwin" && !process.env.DEVELOPER_DIR && existsSync(xcodeDevDir)
      ? { DEVELOPER_DIR: xcodeDevDir }
      : {}),
  };

  const swiftOut = await execFileAsync(
    "swift",
    ["test", "--filter", "testRealConnectionsLoopbackWhenConfigured"],
    { cwd: new URL("../sdks/ios/", import.meta.url), env: sharedEnv },
  );
  assert.match(swiftOut.stdout + swiftOut.stderr, /Executed 1 test, with 0 failures|Test Case '.*testRealConnectionsLoopbackWhenConfigured' passed/);

  const { rows } = await fixture.db.$client.query<{ event_id: string; event_name: string; source: string }>(
    `SELECT event_id, event_name, payload->>'source' AS source FROM events WHERE workspace_id = $1 ORDER BY event_name`,
    [workspace.workspaceId],
  );
  assert.equal(rows.filter((r) => r.event_id === "purchase_ord_ios_live_1" && r.event_name === "purchase").length, 1);
  assert.equal(rows.filter((r) => r.event_id === "purchase_ord_rn_live_mobile_1" && r.event_name === "purchase").length, 1);
  assert.ok(rows.some((r) => r.source === "ios" && r.event_name === "consent_updated"));
  assert.ok(rows.some((r) => r.source === "android" && r.event_name === "consent_updated"));
  assert.ok(rows.some((r) => r.source === "ios" && r.event_name === "deep_link_opened"));
  assert.ok(rows.some((r) => r.source === "android" && r.event_name === "deep_link_opened"));
  assert.ok(rows.some((r) => r.source === "ios" && r.event_name === "alias"));
  assert.ok(rows.some((r) => r.source === "android" && r.event_name === "alias"));
});
