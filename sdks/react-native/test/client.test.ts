import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { ConnectionsClient, ConnectionsError, MemoryStorage } from "../src/index.ts";
import type { Subscription } from "../src/index.ts";

async function receiver(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

test("restarts with a frozen offline queue, tracks lifecycle and tokens, and batches canonical events", async (t) => {
  const requests: { body: string; auth: string | undefined }[] = [];
  const host = await receiver(t, async (req, res) => {
    assert.equal(req.url, "/v1/batch");
    let body = "";
    for await (const part of req) body += part;
    requests.push({ body, auth: req.headers.authorization });
    const { events } = JSON.parse(body);
    res.writeHead(requests.length === 1 ? 503 : 202, { "retry-after": "0", "content-type": "application/json" });
    res.end(JSON.stringify({ results: events.map(() => ({ status: "accepted" })) }));
  });
  const storage = new MemoryStorage();
  const options = { host, writeKey: "app-source-key", platform: "ios", storage, appVersion: "1", batchSize: 8, autoFlush: false, retryBaseMs: 0 } as const;
  const first = new ConnectionsClient(options);
  await first.setConsent({ scope: "analytics" });
  const properties = { unchanged: true };
  const key = "démo🔑";
  const stableId = await first.track("offline_event", properties, key);
  properties.unchanged = false;
  assert.equal(stableId, createHash("sha256").update(key).digest("hex"));
  assert.notEqual(await first.track("same_event"), await first.track("same_event"));
  await first.start();
  await first.dispose();

  let onAppState: ((state: string) => void) | undefined;
  let onScreen: ((name: string) => void) | undefined;
  const second = new ConnectionsClient({
    ...options, appVersion: "2",
    appState: { currentState: "active", addEventListener(_type, handler): Subscription {
      onAppState = handler; return { remove() { onAppState = undefined; } };
    } },
    navigation: { subscribe(handler): Subscription {
      onScreen = handler; return { remove() { onScreen = undefined; } };
    } },
  });
  await second.start();
  onAppState?.("background");
  onAppState?.("active");
  onAppState?.("active");
  onScreen?.("Settings");
  await second.identify("profile-1", { first_name: "Fixture" });
  await second.registerPushToken("push-token", "granted");
  await second.unregisterPushToken("push-token");

  const result = await second.flush();
  assert.deepEqual(result, { accepted: 13, duplicated: 0, rejected: 0, dropped: 0, quarantined: 0 });
  assert.deepEqual(requests[0], requests[1]);
  assert.ok(requests.every(({ auth }) => auth === "Bearer app-source-key"));
  const events = requests.slice(1).flatMap(({ body }) => JSON.parse(body).events);
  assert.deepEqual(events.map((event) => event.event_name), [
    "consent_changed", "offline_event", "same_event", "same_event", "application_installed", "application_opened",
    "application_updated", "application_opened", "application_opened", "screen_view", "identify", "device_token_registered", "device_token_unregistered",
  ]);
  assert.equal(events[1].properties.unchanged, true);
  assert.ok(events.every((event) => event.protocol_version === "archway.event.v1" && event.source === "ios"));
  assert.ok(events.every((event) => event.consent.scope === "analytics"));
  assert.ok(events.some((event) => event.event_name === "screen_view" && event.properties.name === "Settings"));
  assert.deepEqual(events.at(-2).context.device, { platform: "ios", id: events[1].identity.instance_id, app_version: "2", push_token: "push-token", push_permission: "granted" });
  assert.equal(events.at(-1).context.device.push_token, "push-token");
  await second.dispose();
  assert.equal(onAppState, undefined);
  assert.equal(onScreen, undefined);

  const third = new ConnectionsClient(options);
  assert.equal((await third.flush()).accepted, 0);
});

test("queue survives transient exhaustion, admits bounded events, and avoids retrying 401s", async (t) => {
  const bodies: string[] = [];
  let status = 429;
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    bodies.push(body);
    res.writeHead(status, { "retry-after": "0", "content-type": "application/json" });
    res.end(status === 202 ? '{"results":[{"status":"duplicate"}]}' : "echo of private app-source-key");
  });
  const storage = new MemoryStorage();
  const client = new ConnectionsClient({
    host, writeKey: "app-source-key", platform: "android", storage, maxQueueSize: 1, autoFlush: false, maxRetries: 1, retryBaseMs: 0,
  });
  await client.track("survives_failure");
  await assert.rejects(client.track("queue_full"), { code: "queue_full" });
  await assert.rejects(client.flush(), { status: 429 });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  status = 401;
  await assert.rejects(client.flush(), (error: unknown) => error instanceof ConnectionsError && error.status === 401 && !error.message.includes("app-source-key"));
  assert.equal(bodies.length, 3);
  status = 202;
  assert.equal((await client.flush()).duplicated, 1);
  assert.equal(bodies[0], bodies[3]);
});

test("resolves Links on the configured host without collector credentials", async (t) => {
  const host = await receiver(t, async (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    if (req.method === "GET") {
      assert.equal(req.url, "/v1/links/resolve?code=abc%2B123");
    } else {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/links/resolve-deferred");
      let body = "";
      for await (const part of req) body += part;
      assert.deepEqual(JSON.parse(body), { token: "opaque+token" });
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"route":"/product/123"}');
  });
  const client = new ConnectionsClient({ host, linksHost: host, writeKey: "app-source-key", platform: "android" });
  assert.deepEqual(await client.resolveUniversalLink(`${host}/l/abc%2B123`), { route: "/product/123" });
  assert.deepEqual(await client.resolveDeferredLink("opaque+token"), { route: "/product/123" });
  await assert.rejects(client.resolveUniversalLink("https://other.example/l/abc"), { code: "invalid_link" });

  const expected = createHash("sha256").update("portable").digest("hex");
  const portable = new ConnectionsClient({
    host, writeKey: "app-source-key", platform: "ios", autoFlush: false,
    crypto: { randomUUID, async sha256(input) { return createHash("sha256").update(input).digest("hex"); } },
  });
  assert.equal(await portable.track("portable", {}, "portable"), expected);
});

test("stops when Retry-After exceeds budget and accounts for guardrail drops", async (t) => {
  let count = 0;
  const host = await receiver(t, (_req, res) => {
    count++;
    if (count === 1) {
      const future = new Date(Date.now() + 10_000).toUTCString();
      res.writeHead(503, { "retry-after": future });
      res.end();
    } else {
      res.writeHead(202, { "content-type": "application/json" });
      res.end('{"results":[{"status":"dropped_guardrail"}]}');
    }
  });
  const client = new ConnectionsClient({
    host, writeKey: "app-source-key", platform: "ios", autoFlush: false, maxRetries: 2, retryMaxMs: 20,
  });
  await client.track("queue_stays_pending");
  await assert.rejects(client.flush(), { status: 503 });
  assert.equal(count, 1);
  assert.equal((await client.flush()).dropped, 1);
});

test("rejects redirects without sending source or customer credentials to another origin", async (t) => {
  let escaped = 0;
  const other = await receiver(t, (_req, res) => { escaped++; res.end(); });
  const host = await receiver(t, (_req, res) => {
    res.writeHead(307, { location: `${other}/unexpected` });
    res.end();
  });
  const client = new ConnectionsClient({
    host, writeKey: "app-source-key", platform: "android", customerToken: () => "signed-token", autoFlush: false,
  });
  await client.track("queued_at_configured_host");
  await assert.rejects(client.flush(), { code: "redirect_refused" });
  await assert.rejects(client.fetchInbox(), { code: "redirect_refused" });
  assert.equal(escaped, 0);
  assert.throws(() => new ConnectionsClient({ host: "http://example.test", writeKey: "app-source-key", platform: "ios" }), { code: "invalid_config" });
});

test("serializes flush and consent changes without losing or leaking newly queued records", async (t) => {
  const bodies: string[] = [];
  let firstArrived!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => { firstArrived = resolve; });
  const responseMayComplete = new Promise<void>((resolve) => { release = resolve; });
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    bodies.push(body);
    if (bodies.length === 1) {
      firstArrived();
      await responseMayComplete;
    }
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: JSON.parse(body).events.map(() => ({ status: "accepted" })) }));
  });
  const storage = new MemoryStorage();
  const options = { host, writeKey: "app-source-key", platform: "ios", storage, autoFlush: false } as const;
  const client = new ConnectionsClient(options);
  await client.setConsent({ scope: "marketing" });
  await client.track("captured_before_flush");
  const draining = client.flush();
  await arrived;
  const parallelFlush = client.flush();
  const oldConsent = client.track("discarded_at_downgrade");
  const changed = client.setConsent({ scope: "denied" });
  const newConsent = client.track("captured_after_downgrade");
  release();
  assert.equal((await draining).accepted, 2);
  assert.equal((await parallelFlush).accepted, 2);
  await Promise.all([oldConsent, changed, newConsent]);
  await client.dispose();

  const reopened = new ConnectionsClient(options);
  assert.deepEqual(await reopened.getConsent(), { scope: "denied" });
  assert.equal((await reopened.flush()).accepted, 2);
  assert.equal(bodies.length, 2);
  assert.deepEqual(JSON.parse(bodies[1]!).events.map(({ event_name, consent }: { event_name: string; consent: { scope: string } }) =>
    [event_name, consent.scope]), [["consent_changed", "denied"], ["captured_after_downgrade", "denied"]]);
});
