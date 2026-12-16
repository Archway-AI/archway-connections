import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
  ConnectionsClient, ConnectionsError, LIBRARY_NAME, LIBRARY_VERSION,
  MAX_SAFE_MINOR_UNITS, MemoryStorage, currencyExponent, toMajor, toMinor,
} from "../src/index.ts";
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
  assert.deepEqual(events.at(-2).context.device, { platform: "ios", id: events[1].context.device.id, app_version: "2", push_token: "push-token", push_permission: "granted" });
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

test("authenticates only to the collector when resolving a public Links URL", async (t) => {
  let publicHits = 0;
  const linksHost = await receiver(t, (_req, res) => {
    publicHits++;
    res.writeHead(403);
    res.end();
  });
  const requests: { path?: string; auth?: string; body: string }[] = [];
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    requests.push({ path: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"link_id":"fixture","app_route":"/product/123","target_url":"https://shop.example/item"}');
  });
  const client = new ConnectionsClient({
    host, linksHost, writeKey: "app-source-key", platform: "android", autoFlush: false,
    customerToken: () => "unused-shopper-token",
  });
  await client.setConsent({ scope: "denied" });
  assert.equal((await client.resolveUniversalLink(`${linksHost}/l/abc_123`)).route, "/product/123");
  assert.equal((await client.resolveDeferredLink("opaque-token")).route, "/product/123");
  assert.equal(publicHits, 0);
  assert.equal(requests.length, 2);
  assert.ok(requests.every((r) => r.auth === "Bearer app-source-key"));
  assert.equal(requests[0]!.path, "/v1/links/resolve?code=abc_123");
  assert.equal(requests[1]!.path, "/v1/links/deferred/resolve");
  assert.deepEqual(JSON.parse(requests[1]!.body), {
    mechanism: "play_install_referrer", deferred_token: "opaque-token", consent_scope: "denied",
  });
  await assert.rejects(client.resolveUniversalLink("https://other.example/l/abc1"), { code: "invalid_link" });
  await assert.rejects(client.resolveUniversalLink(`${linksHost}/l/invalid%2Bcode`), { code: "invalid_link" });
  await client.dispose();
});

test("supports a portable crypto adapter", async (t) => {
  const host = await receiver(t, (_req, res) => res.end());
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
  assert.equal((await draining).accepted, 0);
  assert.equal((await parallelFlush).accepted, 0);
  await Promise.all([oldConsent, changed, newConsent]);
  await client.dispose();

  const reopened = new ConnectionsClient(options);
  assert.deepEqual(await reopened.getConsent(), { scope: "denied" });
  assert.equal((await reopened.flush()).accepted, 2);
  assert.equal(bodies.length, 2);
  assert.deepEqual(JSON.parse(bodies[1]!).events.map(({ event_name, consent }: { event_name: string; consent: { scope: string } }) =>
    [event_name, consent.scope]), [["consent_changed", "denied"], ["captured_after_downgrade", "denied"]]);
});

test("a persisted downgrade interrupts an in-flight batch before sending the next old batch", async (t) => {
  const delivered: { event_name: string; consent: { scope: string } }[] = [];
  let firstArrived!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((resolve) => { firstArrived = resolve; });
  const responseMayComplete = new Promise<void>((resolve) => { release = resolve; });
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { events } = JSON.parse(body);
    delivered.push(...events);
    if (delivered.length === 1) {
      firstArrived();
      await responseMayComplete;
    }
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: events.map(() => ({ status: "accepted" })) }));
  });
  const storage = new MemoryStorage();
  const options = { host, writeKey: "app-source-key", platform: "ios", storage, autoFlush: false, batchSize: 1 } as const;
  const client = new ConnectionsClient(options);
  await client.setConsent({ scope: "marketing" });
  await client.track("must_remain_unsent");
  const draining = client.flush();
  await arrived;
  const changed = client.setConsent({ scope: "denied" });
  const savedBeforeResponse = await Promise.race([changed.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 800))]);
  release();
  await Promise.all([draining, changed]);
  await client.dispose();

  const restarted = new ConnectionsClient(options);
  assert.deepEqual(await restarted.getConsent(), { scope: "denied" });
  await restarted.flush();
  assert.equal(savedBeforeResponse, true);
  assert.deepEqual(delivered.map(({ event_name, consent }) => [event_name, consent.scope]), [
    ["consent_changed", "marketing"], ["consent_changed", "denied"],
  ]);
});

test("a downgrade stops an old-consent Retry-After wait", async (t) => {
  const batches: string[][] = [];
  let awaitingRetry!: () => void;
  const firstResponseRead = new Promise<void>((resolve) => { awaitingRetry = resolve; });
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { events } = JSON.parse(body);
    batches.push(events.map(({ consent }: { consent: { scope: string } }) => consent.scope));
    res.writeHead(batches.length === 1 ? 503 : 202, { "content-type": "application/json", "retry-after": "2" });
    res.end(JSON.stringify({ results: events.map(() => ({ status: "accepted" })) }));
  });
  const client = new ConnectionsClient({
    host, writeKey: "app-source-key", platform: "ios", autoFlush: false,
    fetch: async (...args) => {
      const response = await fetch(...args);
      if (response.status === 503) awaitingRetry();
      return response;
    },
  });
  await client.setConsent({ scope: "marketing" });
  await client.track("never_retry_old_consent");
  const draining = client.flush();
  await firstResponseRead;
  await new Promise((resolve) => setTimeout(resolve, 10));
  const started = Date.now();
  await client.setConsent({ scope: "denied" });
  await draining;
  await client.flush();
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(batches, [["marketing", "marketing"], ["denied"]]);
});

test("a full restored queue still drains with lifecycle and navigation wired", async (t) => {
  const names: string[] = [];
  let delivered!: () => void;
  const lifecycleDelivered = new Promise<void>((resolve) => { delivered = resolve; });
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { events } = JSON.parse(body);
    names.push(...events.map(({ event_name }: { event_name: string }) => event_name));
    if (names.includes("application_opened")) delivered();
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: events.map(() => ({ status: "accepted" })) }));
  });
  const storage = new MemoryStorage();
  const options = { host, writeKey: "app-source-key", platform: "ios", storage, maxQueueSize: 1 } as const;
  const first = new ConnectionsClient({ ...options, autoFlush: false });
  await first.track("restored_at_capacity");
  await first.dispose();
  let onScreen: ((name: string) => void) | undefined;
  const reopened = new ConnectionsClient({
    ...options, flushIntervalMs: 5,
    navigation: { subscribe(handler) { onScreen = handler; return { remove() { onScreen = undefined; } }; } },
  });
  await reopened.start();
  assert.equal(typeof onScreen, "function");
  await Promise.race([
    lifecycleDelivered,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("startup lifecycle did not drain")), 1500)),
  ]);
  await reopened.flush();
  onScreen?.("Settings");
  await reopened.getConsent(); // Wait for the navigation capture before asking for a drain.
  await reopened.flush();
  assert.deepEqual(names, ["restored_at_capacity", "application_installed", "application_opened", "screen_view"]);
  await reopened.dispose();
});

test("matches supplied receipt IDs as a multiset and leaves a mismatched batch queued", async (t) => {
  const sent: string[] = [];
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    sent.push(body);
    const { events } = JSON.parse(body);
    const first = events[0].event_id;
    const second = events[1].event_id;
    const results = [
      { event_id: second, status: "accepted" },
      { event_id: sent.length === 1 ? second : first, status: "dropped_guardrail" },
    ];
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ results }));
  });
  const storage = new MemoryStorage();
  const client = new ConnectionsClient({ host, writeKey: "app-source-key", platform: "ios", storage, autoFlush: false });
  await client.track("before_guardrail", {}, "guardrail");
  await client.track("kept_by_guardrail", {}, "kept");
  await assert.rejects(client.flush(), { code: "invalid_response" });
  await client.dispose();
  const reopened = new ConnectionsClient({ host, writeKey: "app-source-key", platform: "ios", storage, autoFlush: false });
  assert.deepEqual(await reopened.flush(), { accepted: 1, duplicated: 0, dropped: 1, rejected: 0, quarantined: 0 });
  assert.equal(sent[0], sent[1]);
});

test("rejects partial receipt IDs, explicit null IDs, and accepted HTTP 400 receipts", async (t) => {
  let attempt = 0;
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { events } = JSON.parse(body);
    attempt++;
    const id = (index: number) => events[index].event_id;
    const results = [
      { event_id: attempt === 2 ? null : id(0), status: attempt === 4 ? "rejected" : "accepted" },
      { event_id: attempt === 1 ? undefined : attempt === 2 ? null : id(1), status: attempt === 4 ? "rejected" : "accepted" },
    ];
    res.writeHead(attempt >= 3 ? 400 : 202, { "content-type": "application/json" });
    res.end(JSON.stringify({ results }));
  });
  const client = new ConnectionsClient({ host, writeKey: "app-source-key", platform: "ios", autoFlush: false });
  await client.track("first_event");
  await client.track("second_event");
  await assert.rejects(client.flush(), { code: "invalid_response" });
  await assert.rejects(client.flush(), { code: "invalid_response" });
  await assert.rejects(client.flush(), { code: "invalid_response", status: 400 });
  assert.equal((await client.flush()).rejected, 2);
  assert.equal(attempt, 4);
});

test("removing a granted consent purpose discards events queued under that grant", async (t) => {
  const names: string[] = [];
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { events } = JSON.parse(body);
    names.push(...events.map(({ event_name }: { event_name: string }) => event_name));
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: events.map(() => ({ status: "accepted" })) }));
  });
  const client = new ConnectionsClient({ host, writeKey: "app-source-key", platform: "ios", autoFlush: false });
  await client.setConsent({ scope: "marketing", ad_storage: "granted", ad_user_data: "granted" });
  await client.track("captured_under_old_purposes");
  await client.setConsent({ scope: "marketing", ad_storage: "granted" });
  assert.equal((await client.flush()).accepted, 1);
  assert.deepEqual(names, ["consent_changed"]);
});

async function captureLifecycle(t: TestContext) {
  const events: {
    event_name: string;
    consent: { scope: string };
    identity: { instance_id: string; user_id?: string };
    context: { device: { id: string } };
  }[] = [];
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const batch = JSON.parse(body).events;
    events.push(...batch);
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: batch.map(() => ({ status: "accepted" })) }));
  });
  const options = { host, writeKey: "app-source-key", platform: "ios", autoFlush: false, storage: new MemoryStorage() } as const;
  return { options, events };
}

test("deferred startup events are discarded on denial even if a grant follows immediately", async (t) => {
  const { options, events } = await captureLifecycle(t);
  const client = new ConnectionsClient({ ...options, maxQueueSize: 2 });
  await client.setConsent({ scope: "marketing" });
  await client.track("before_start");
  await client.start();
  await client.setConsent({ scope: "denied" });
  await client.setConsent({ scope: "analytics" });
  await client.flush();
  assert.deepEqual(events.map((e) => [e.event_name, e.consent.scope]), [
    ["consent_changed", "denied"], ["consent_changed", "analytics"],
  ]);
  await client.dispose();
  const restarted = new ConnectionsClient(options);
  await restarted.start();
  await restarted.flush();
  assert.deepEqual(events.slice(2).map((e) => e.event_name), ["application_opened"]);
  await restarted.dispose();
});

test("deferred startup retains the identity in effect before sign-out", async (t) => {
  const { options, events } = await captureLifecycle(t);
  const client = new ConnectionsClient({ ...options, maxQueueSize: 1 });
  await client.identify("original");
  await client.start();
  await client.resetIdentity();
  await client.flush();
  assert.deepEqual(events.map((e) => [e.event_name, e.identity.user_id]), [
    ["identify", "original"], ["application_installed", "original"], ["application_opened", "original"],
  ]);
  assert.ok(events.every((event) => event.identity.instance_id === events[0]!.identity.instance_id));
  await client.dispose();
});

test("sign-out rotates the anonymous instance ID without changing queued identities or installation ID", async (t) => {
  const { options, events } = await captureLifecycle(t);
  const storage = options.storage;
  const client = new ConnectionsClient({ ...options, storage });
  await client.identify("account-a");
  await client.track("before_sign_out");
  await client.resetIdentity();
  await client.track("after_sign_out");
  await client.flush();

  const identify = events.find((event) => event.event_name === "identify")!;
  const before = events.find((event) => event.event_name === "before_sign_out")!;
  const after = events.find((event) => event.event_name === "after_sign_out")!;
  assert.equal(before.identity.user_id, "account-a");
  assert.equal(before.identity.instance_id, identify.identity.instance_id);
  assert.equal(after.identity.user_id, undefined);
  assert.notEqual(after.identity.instance_id, identify.identity.instance_id);
  assert.equal(after.context.device.id, before.context.device.id);

  await client.dispose();
  const restarted = new ConnectionsClient({ ...options, storage });
  await restarted.track("after_restart");
  await restarted.flush();
  const afterRestart = events.find((event) => event.event_name === "after_restart")!;
  assert.equal(afterRestart.identity.instance_id, after.identity.instance_id);
  assert.equal(afterRestart.context.device.id, before.context.device.id);
  await restarted.dispose();
});

test("migrates an older persisted installation identity before a later sign-out", async (t) => {
  const { options, events } = await captureLifecycle(t);
  const storage = options.storage;
  const namespace = createHash("sha256").update("app-source-key").digest("hex");
  const key = `archway-connections/v1/${new URL(options.host).origin}/${options.platform}/${namespace}`;
  await storage.save(key, JSON.stringify({
    version: 1, queue: [], installationId: "legacy-installation", installed: true, consent: { scope: "unknown" },
  }));

  const client = new ConnectionsClient({ ...options, storage });
  await client.track("migrated_identity");
  await client.flush();
  const beforeSignOut = events.find((event) => event.event_name === "migrated_identity")!;
  assert.equal(beforeSignOut.identity.instance_id, "legacy-installation");
  assert.equal(beforeSignOut.context.device.id, "legacy-installation");

  await client.resetIdentity();
  await client.track("migrated_sign_out");
  await client.flush();
  const afterSignOut = events.find((event) => event.event_name === "migrated_sign_out")!;
  assert.notEqual(afterSignOut.identity.instance_id, "legacy-installation");
  assert.equal(afterSignOut.context.device.id, "legacy-installation");
  await client.dispose();
});

test("deferred startup keeps the consent from capture time after a grant", async (t) => {
  const { options, events } = await captureLifecycle(t);
  const first = new ConnectionsClient({ ...options, appVersion: "1".repeat(1500) });
  await first.start();
  await first.flush();
  await first.dispose();
  events.length = 0;
  const client = new ConnectionsClient({ ...options, appVersion: "2", maxQueueBytes: 2600 });
  await client.track("before_start", { padding: "x".repeat(900) });
  await client.start();
  await client.setConsent({ scope: "marketing" });
  await client.flush();
  const update = events.find((event) => event.event_name === "application_updated");
  assert.equal(update?.consent.scope, "unknown");
  await client.dispose();
});

test("a first consent grant while flushing preserves the acknowledgment of the original batch", async (t) => {
  const { options, events } = await captureLifecycle(t);
  let grant = true;
  const client: ConnectionsClient = new ConnectionsClient({
    ...options,
    fetch: async (...args) => {
      const response = await fetch(...args);
      if (grant) {
        grant = false;
        await client.setConsent({ scope: "analytics" });
      }
      return response;
    },
  });
  await client.track("before_grant");
  assert.equal((await client.flush()).accepted, 2);
  assert.deepEqual(events.map((e) => e.event_name), ["before_grant", "consent_changed"]);
  await client.dispose();
});

test("ISO-4217 money helpers convert exact minor units without floating-point drift", () => {
  assert.equal(currencyExponent("usd"), 2);
  assert.equal(currencyExponent("JPY"), 0);
  assert.equal(currencyExponent("kwd"), 3);

  assert.equal(toMinor("12.34", "USD"), 1234);
  assert.equal(toMinor("12.345", "USD"), 1235);
  assert.equal(toMinor("-12.345", "USD"), -1235);
  assert.equal(toMinor("-0.00", "USD"), 0);
  assert.equal(toMinor("000000000000000012.34", "USD"), 1234);
  assert.equal(toMinor(1e-9, "USD"), 0);
  assert.equal(toMinor(1000, "JPY"), 1000);
  assert.equal(toMinor("1.2345", "KWD"), 1235);
  assert.equal(toMinor(9007199254740991n, "JPY"), MAX_SAFE_MINOR_UNITS);
  assert.equal(toMinor(9007199254740992n, "JPY"), null);
  assert.equal(toMinor(10n ** 5000n, "USD"), null);
  assert.equal(toMinor("9".repeat(500), "USD"), null);
  assert.equal(toMinor(Number.NaN, "USD"), null);
  assert.equal(toMinor("bad", "USD"), null);

  assert.equal(toMajor(1234, "USD"), "12.34");
  assert.equal(toMajor(-505, "USD"), "-5.05");
  assert.equal(toMajor(1000, "JPY"), "1000");
  assert.equal(toMajor(1235, "KWD"), "1.235");
});

test("trackOrder, group, alias, library metadata, openUniversalLink, and cdp_identity_stitch", async (t) => {
  const requests: { path?: string; body: string }[] = [];
  const host = await receiver(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    requests.push({ path: req.url, body });
    if (req.url?.startsWith("/v1/links/resolve")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        link_id: "lnk_1",
        code: "vip20",
        app_route: "/offers/vip20",
        target_url: "https://shop.example/offers/vip20",
        campaign_id: "cmp_vip",
        utm_params: { utm_source: "push" },
      }));
      return;
    }
    if (req.url === "/v1/links/deferred/resolve") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        link_id: "lnk_2",
        app_route: "/welcome",
        target_url: "https://shop.example/welcome",
        mechanism: "cdp_identity_stitch",
      }));
      return;
    }
    const { events } = JSON.parse(body);
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({
      results: events.map((e: { event_id: string }) => ({ event_id: e.event_id, status: "accepted" })),
    }));
  });

  const client = new ConnectionsClient({
    host,
    linksHost: "https://go.example",
    writeKey: "app-source-key",
    platform: "ios",
    environment: "preview",
    build: "sha-rn123",
    customerToken: () => "signed_customer_token_0001",
    autoFlush: false,
  });
  await client.setConsent({ scope: "marketing", ad_storage: "granted", ad_user_data: "granted" });
  const orderEventId = await client.trackOrder({
    orderId: "ord_rn_1001",
    currency: "usd",
    total: "49.95",
    coupon: "VIP10",
    shippingMinor: 500,
    taxMinor: 400,
    items: [{ item_id: "sku_1", quantity: 2, price_minor: 2498 }],
  });
  assert.equal(orderEventId, "purchase_ord_rn_1001");
  await client.group("org_rn_1", { seats: 5 });
  await client.alias("anon_rn_prev");
  const opened = await client.openUniversalLink("https://go.example/l/vip20");
  assert.equal(opened.route, "/offers/vip20");
  const stitched = await client.resolveDeferredLinkWithIdentity({ mechanism: "cdp_identity_stitch" });
  assert.equal(stitched.route, "/welcome");

  const flushRes = await client.flush();
  assert.equal(flushRes.accepted, 5);

  const stitchReq = requests.find((r) => r.path === "/v1/links/deferred/resolve")!;
  const stitchBody = JSON.parse(stitchReq.body);
  assert.equal(stitchBody.mechanism, "cdp_identity_stitch");
  assert.equal(stitchBody.customer_token, "signed_customer_token_0001");
  assert.equal(stitchBody.consent_scope, "marketing");
  assert.equal(typeof stitchBody.instance_id, "string");

  const batchReq = requests.find((r) => r.path === "/v1/batch")!;
  const batchEvents = JSON.parse(batchReq.body).events;
  assert.equal(batchEvents[1].event_id, "purchase_ord_rn_1001");
  assert.equal(batchEvents[1].event_name, "purchase");
  assert.equal(batchEvents[1].build, "sha-rn123");
  assert.deepEqual(batchEvents[1].context.library, { name: LIBRARY_NAME, version: LIBRARY_VERSION });
  assert.equal(batchEvents[1].properties.value_minor, 4995);
  assert.equal(batchEvents[2].type, "group");
  assert.equal(batchEvents[2].properties.group_id, "org_rn_1");
  assert.equal(batchEvents[3].type, "alias");
  assert.equal(batchEvents[3].properties.previous_id, "anon_rn_prev");
  assert.equal(batchEvents[4].event_name, "deep_link_opened");
  assert.equal(batchEvents[4].properties.campaign_id, "cmp_vip");

  await assert.rejects(client.trackOrder({ orderId: "ord_bad", currency: "USD", total: "-5.00" }), { code: "invalid_event" });
  await assert.rejects(client.trackOrder({ orderId: "ord_big", currency: "JPY", valueMinor: MAX_SAFE_MINOR_UNITS + 1 }), { code: "invalid_event" });
  await assert.rejects(client.trackOrder({ orderId: "ord_item", currency: "USD", valueMinor: 100, items: [{ item_id: "   ", quantity: 1 }] }), { code: "invalid_event" });
  await assert.rejects(client.trackOrder({ orderId: "ord_qty", currency: "USD", valueMinor: 100, items: [{ item_id: "sku_1", quantity: 0 }] }), { code: "invalid_event" });
  await assert.rejects(client.trackOrder({ orderId: "ord_neg", currency: "USD", valueMinor: 100, items: [{ item_id: "sku_1", price_minor: -1 }] }), { code: "invalid_event" });
  assert.throws(() => new ConnectionsClient({ host, writeKey: "k", platform: "ios", build: "b".repeat(129) }), { code: "invalid_config" });
  await client.dispose();
});
