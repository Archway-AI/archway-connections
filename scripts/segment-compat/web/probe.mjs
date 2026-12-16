import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { createApp } from "../../../packages/server/src/app.ts";
import { events } from "../../../packages/server/src/db/schema.ts";
import { createTestApp, seedWorkspace } from "../../../packages/server/test/helpers.ts";

const host = "127.0.0.1";
const database = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
assert.ok(database?.hostname === host && !database.search, "use a disposable PostgreSQL cluster on 127.0.0.1");
const fixture = process.env.SEGMENT_FIXTURE_DIR;
assert.ok(fixture, "set SEGMENT_FIXTURE_DIR to the test SDK installation directory");
const tools = createRequire(resolve(fixture, "package.json"));
const { getRequestListener } = createRequire(new URL("../../../packages/server/package.json", import.meta.url))("@hono/node-server");

async function listen(t, listener) {
  const server = createServer(listener).listen(0, host);
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  return "http://" + host + ":" + server.address().port;
}

test("published Segment SDKs collect directly through Archway", { timeout: 60_000 }, async t => {
  const db = await createTestApp();
  t.after(() => db.drop());
  const { rows: [version] } = await db.db.$client.query("show server_version");
  assert.match(version.server_version, /^18\./);
  const versions = ["@segment/analytics-node", "@segment/analytics-next", "playwright-core", "esbuild"].map(pkg =>
    pkg + "@" + tools(resolve(fixture, "node_modules", pkg, "package.json")).version);
  t.diagnostic(["Postgres " + version.server_version, process.version, ...versions].join(", "));
  const workspace = await seedWorkspace(db);
  const { outputFiles } = await tools("esbuild").build({
    entryPoints: [resolve(import.meta.dirname, "browser.mjs")], bundle: true, write: false,
    globalName: "fixture", nodePaths: [resolve(fixture, "node_modules")],
  });
  const website = await listen(t, (request, response) => {
    if (request.url === "/analytics.js") {
      response.setHeader("Content-Type", "text/javascript");
      response.end(outputFiles[0].contents);
    } else {
      response.setHeader("Content-Type", "text/html");
      response.end('<html><title>Catalog</title><script src="/analytics.js"></script></html>');
    }
  });
  const app = createApp({ ...db.deps, collectorOrigins: [website] });
  const requests = [];
  const collector = await listen(t, getRequestListener(async request => {
    const path = new URL(request.url).pathname.replace(/\/projects\/[^/]+/, "/projects/:key");
    const response = await app.fetch(request);
    const retry = request.headers.get("x-retry-count");
    const decisions = request.method === "POST" && response.status === 202
      ? (await response.clone().json()).results.map(result => result.status) : [];
    const interrupt = path === "/v1/t" && decisions[0] === "accepted" && retry === null;
    const status = interrupt ? 503 : response.status;
    requests.push({ path, method: request.method, status, retry, decisions });
    return interrupt ? new Response(null, { status, headers: response.headers }) : response;
  }));

  await t.test("Analytics Node sends six event types in a batch and safely repeats a message ID", async () => {
    const { Analytics } = tools("@segment/analytics-node");
    const blocked = [];
    const analytics = new Analytics({
      host: collector, writeKey: workspace.writeKey, maxRetries: 0,
      httpClient: (url, options) => {
        if (url !== collector + "/v1/batch") {
          blocked.push("unexpected request");
          throw new Error("Expected the local batch endpoint");
        }
        return fetch(url, { ...options, redirect: "error" });
      },
    });
    const common = { userId: "member", context: { consent: { categoryPreferences: { Analytics: true } } } };
    analytics.identify({ ...common, traits: { firstName: "Local" } });
    analytics.group({ ...common, groupId: "account" });
    analytics.alias({ ...common, previousId: "temporary-reader" });
    analytics.page({ ...common, name: "Homepage" });
    analytics.screen({ ...common, name: "App" });
    const order = {
      ...common, messageId: "node-compat-order", event: "Order Completed",
      properties: { currency: "USD", revenue: 19.95, orderId: "order-1" },
    };
    analytics.track(order);
    analytics.track(order);
    await analytics.closeAndFlush({ timeout: 10000 });
    assert.deepEqual(blocked, []);
    assert.deepEqual(requests, [{
      path: "/v1/batch", method: "POST", status: 202, retry: null, decisions: [...Array(6).fill("accepted"), "duplicate"],
    }]);
    const rows = await db.db.select().from(events);
    assert.deepEqual(rows.map(row => row.eventName).sort(), ["alias", "group", "identify", "page_view", "purchase", "screen_view"]);
    for (const row of rows) {
      assert.equal(row.sourceId, workspace.httpSourceId);
      assert.equal(row.payload.source, "server");
      assert.equal(row.payload.identity.user_id, "member");
      assert.equal(row.consentScope, "analytics");
    }
    const payload = name => rows.find(row => row.eventName === name).payload;
    assert.equal(payload("identify").traits.first_name, "Local");
    assert.equal(payload("group").properties.group_id, "account");
    assert.equal(payload("alias").properties.previous_id, "temporary-reader");
    assert.equal(payload("purchase").event_id, order.messageId);
    assert.equal(payload("purchase").segment_event, order.event);
    assert.equal(payload("purchase").properties.value_minor, 1995);
    t.diagnostic("Seven Node calls, six rows, one duplicate, one order worth 1995 minor units");
  });

  const chromium = tools("playwright-core").chromium;
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    proxy: { server: "http://127.0.0.1:1", bypass: "127.0.0.1" },
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  t.diagnostic("Chromium " + browser.version());
  for (const inline of [true, false]) {
    await t.test(inline ? "Analytics.js with bundled settings" : "Analytics.js with Archway settings", async sub => {
      const pixel = await db.call("POST", "/admin/v1/workspaces/shop/sources", {
        admin: true, body: { kind: "pixel", name: inline ? "inline" : "local", default_consent_scope: "unknown" },
      });
      assert.equal(pixel.status, 201);
      const context = await browser.newContext({ serviceWorkers: "block" });
      sub.after(() => context.close());
      const blocked = [];
      context.on("request", request => {
        const { origin } = new URL(request.url());
        if (origin !== website && origin !== collector) blocked.push("unexpected request");
      });
      const page = await context.newPage();
      await page.goto(website);
      requests.length = 0;
      await Promise.all([
        page.waitForResponse(r => r.url() === collector + "/v1/t" && r.status() === 202, { timeout: 10000 }),
        page.evaluate(options => globalThis.fixture.collect(options), { host: collector, writeKey: pixel.json.write_key, inline }),
      ]);
      await page.close();
      assert.deepEqual(blocked, []);
      assert.ok(requests.some(r => r.method === "OPTIONS" && r.status === 204));
      assert.deepEqual(requests.filter(r => r.method === "GET").map(r => r.path), inline ? [] : ["/v1/projects/:key/settings"]);
      const posts = requests.filter(r => r.method === "POST");
      assert.deepEqual(posts.map(r => r.path).sort(), ["/v1/g", "/v1/i", "/v1/p", "/v1/t", "/v1/t"]);
      const tracking = posts.filter(r => r.path === "/v1/t");
      assert.deepEqual(tracking.map(r => [r.status, r.retry, ...r.decisions]), [[503, null, "accepted"], [202, "1", "duplicate"]]);

      const rows = (await db.db.select().from(events)).filter(row => row.sourceId === pixel.json.id);
      assert.deepEqual(rows.map(row => row.eventName).sort(), ["book_selected", "group", "identify", "page_view"]);
      const payload = name => rows.find(row => row.eventName === name).payload;
      const visitor = payload("page_view").identity.instance_id;
      assert.ok(visitor);
      for (const row of rows) {
        assert.equal(row.payload.source, "web");
        assert.equal(row.consentScope, "analytics");
        assert.equal(row.payload.identity.instance_id, visitor);
      }
      assert.equal(payload("page_view").properties.name, "Books");
      assert.equal(payload("page_view").identity.user_id, null);
      assert.equal(payload("identify").traits.first_name, "Test");
      assert.equal(payload("group").properties.group_id, "library");
      assert.equal(payload("book_selected").identity.user_id, "reader");
      assert.equal(payload("book_selected").integrations.klaviyo, false);
      assert.equal(payload("book_selected").segment_event, "Book Selected");
      assert.equal(payload("book_selected").properties.quantity, 2);
      sub.diagnostic("Four rows, one duplicate after 503, one anonymous ID, opt-out retained, no external requests");
    });
  }
});
