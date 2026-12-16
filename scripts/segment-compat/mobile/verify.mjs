import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { gunzipSync } from "node:zlib";
import { createTestApp, seedWorkspace } from "../../../packages/server/test/helpers.ts";
import { events } from "../../../packages/server/src/db/schema.ts";

const { serve } = createRequire(new URL("../../../packages/server/package.json", import.meta.url))("@hono/node-server");
const [client, artifact, mode = "online"] = process.argv.slice(2);
assert.ok(["online", "outage"].includes(mode));
assert.ok(["swift", "kotlin"].includes(client) && artifact, "Supply swift + executable or kotlin + classpath file");
const database = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
assert.ok(database?.hostname === "127.0.0.1" && !database.search, "use disposable PostgreSQL on 127.0.0.1");
const home = mkdtempSync(join(tmpdir(), "segment-compat-"));
const test = await createTestApp();
const sent = [];
const requests = [];
let server;
try {
  const { rows: [version] } = await test.db.$client.query("show server_version");
  assert.match(version.server_version, /^18\./);
  await seedWorkspace(test);
  const source = await test.call("POST", "/admin/v1/workspaces/shop/sources", {
    admin: true, body: { kind: "pixel", name: client, default_consent_scope: "analytics" },
  });
  assert.equal(source.status, 201);
  const key = source.json.write_key;
  server = serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const settings = path === "/v1/projects/" + key + "/settings";
      const batch = path === "/v1/b";
      const gzip = request.headers.get("content-encoding") === "gzip";
      if (batch) {
        const bytes = Buffer.from(await request.clone().arrayBuffer());
        const body = JSON.parse(gzip ? gunzipSync(bytes) : bytes);
        assert.ok(body.writeKey === key);
        for (const event of body.batch) sent.push({ ...event, sentAt: event.sentAt ?? body.sentAt });
      }
      const response = settings && mode === "outage"
        ? new Response(null, { status: 503 })
        : await test.app.fetch(request);
      if (settings && response.ok) {
        const config = await response.clone().json();
        const integration = config.integrations?.["Segment.io"];
        assert.ok(integration?.apiKey === key && !integration.apiHost);
      }
      requests.push({
        method: request.method, path: settings ? "settings" : batch ? "batch" : "unexpected",
        status: response.status, gzip,
      });
      return response;
    },
  });
  await once(server, "listening");
  const port = String(server.address().port);
  const [file, ...args] = client === "swift" ? [artifact, port] : [
    "java", "-cp", readFileSync(artifact, "utf8").trim(), "KotlinCollectorProbe.java", port,
  ];
  await new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      cwd: import.meta.dirname,
      timeout: 30000,
      env: { PATH: process.env.PATH, HOME: home, CFFIXED_USER_HOME: home },
    }, (error) => {
      if (error) reject(new Error(client + " probe exited " + (error.signal ?? error.code)));
      else resolve();
    });
    child.stdin.end(key + "\n");
  });
  console.log(client, mode, version.server_version, process.version, requests);
  assert.ok(requests.some(r => r.path === "settings"));
  for (const request of requests) {
    assert.deepEqual(request, request.path === "settings"
      ? { method: "GET", path: "settings", status: mode === "outage" ? 503 : 200, gzip: false }
      : { method: "POST", path: "batch", status: 202, gzip: client === "kotlin" });
  }
  const rows = await test.db.select().from(events);
  assert.equal(sent.length, 6);
  assert.equal(rows.length, 6);
  for (const { eventId, payload, sourceId } of rows) {
    const raw = sent.find(e => e.messageId === eventId);
    assert.ok(raw);
    assert.equal(sourceId, source.json.id);
    assert.equal(raw.context.library.name, "analytics-" + client);
    assert.equal(raw.context.library.version, client === "swift" ? "1.10.4" : "1.27.0");
    assert.equal(payload.source, client === "swift" ? "ios" : "android");
    assert.ok(raw.anonymousId);
    assert.equal(payload.identity.instance_id, raw.anonymousId);
    assert.equal(payload.identity.user_id, raw.userId || null);
    assert.equal(payload.occurred_at, raw.timestamp);
    assert.equal(payload.sent_at, raw.sentAt);
    assert.equal(payload.type, raw.type);
    assert.equal(payload.consent.scope, "analytics");
  }
  const byName = Object.fromEntries(rows.map(r => [r.eventName, r.payload]));
  assert.equal(byName.identify.traits.extra.plan, "trial");
  assert.equal(byName.screen_view.properties.name, "Catalog");
  assert.equal(byName.screen_view.identity.user_id, client + "-user");
  assert.equal(byName.button_clicked.properties.saved, true);
  assert.equal(byName.button_clicked.properties.quantity, 2);
  assert.equal(byName.group.properties.group_id, client + "-group");
  assert.equal(byName.group.traits.extra.tier, "gold");
  assert.equal(byName.alias.properties.previous_id, client + "-user");
  assert.equal(byName.logged_out.identity.user_id, null);
  assert.notEqual(byName.logged_out.identity.instance_id, byName.identify.identity.instance_id);
  console.log(client, "PASS settings, identity, screen, typed track, group, alias, reset and six matching PostgreSQL rows");
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await test.drop();
}
