import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import { createOfflineWebClient, createStaticConsentAdapter } from "./index.ts";
import type { ConnectionsWebOptions, WireEvent } from "./index.ts";

function fixture(t: TestContext) {
  const records = new Map<string, string>();
  const storage = {
    getItem: (k: string) => records.get(k) ?? null,
    setItem: (k: string, v: string) => { records.set(k, v); },
    removeItem: (k: string) => { records.delete(k); },
  };
  const navigator = { globalPrivacyControl: false };
  const window = { location: { href: "https://shop.example/", hostname: "shop.example", protocol: "https:" }, localStorage: storage, navigator };
  let clock = Date.parse("2026-12-01T00:00:00Z");
  const sent: WireEvent[] = [];
  const open = async (currentUserId: string | null = null, options: Partial<ConnectionsWebOptions> = {}) => {
    const client = await createOfflineWebClient({
      window, currentUserId, writeKey: "wk_not_for_storage", endpoint: "/collect", flushIntervalMs: 60_000, maxRetries: 0,
      now: () => new Date(clock),
      fetch: async (_url, opts) => {
        const { batch } = JSON.parse(String(opts?.body));
        for (const event of batch) assert.ok(parseEvent(event).ok);
        sent.push(...batch);
        return new Response("", { status: 202 });
      },
      ...options,
    });
    t.after(() => client.destroy());
    return client;
  };
  return { open, records, sent, storage, navigator, advance(ms: number) { clock += ms; } };
}

const grants = { consent: createStaticConsentAdapter("analytics") };

test("restores only granted events in FIFO order including anonymous events before login and retires acknowledged entries", async t => {
  const { open, records, sent } = fixture(t);
  const first = await open();
  first.track("unresolved");
  assert.equal(records.size, 0);
  first.destroy();
  const offline = await open(null, { ...grants, fetch: async () => { throw new Error("offline"); } });
  const ids = [offline.track("anonymous"), offline.identify("buyer"), offline.track("signed_in")];
  await offline.flush();
  assert.equal(offline.stats().queued, 3);
  assert.doesNotMatch(JSON.stringify([...records]), /wk_not_for_storage|unresolved/);
  offline.destroy();
  const resumed = await open("buyer");
  const next = resumed.track("new_page");
  await resumed.flush();
  assert.equal(sent.length, 0);
  resumed.setConsent("analytics");
  resumed.setConsent("analytics");
  await resumed.flush();
  assert.deepEqual(sent.map(e => e.event_id), [...ids, next]);
  assert.deepEqual(sent.map(e => e.identity.user_id), [undefined, "buyer", "buyer", "buyer"]);
  resumed.destroy();
  const done = await open("buyer", grants);
  await done.flush();
  assert.equal(sent.length, 4);
});

test("a different collector, key or batch path cannot open a saved login or queue", async t => {
  const { open, sent } = fixture(t);
  const first = await open(null, grants);
  const id = first.identify("private");
  first.destroy();
  for (const option of [{ endpoint: "/other" }, { writeKey: "different" }, { batchPath: "/other" }]) {
    const next = await open(null, { ...grants, ...option });
    assert.notEqual(next.getAnonymousId(), first.getAnonymousId());
    await next.flush();
    next.destroy();
  }
  assert.equal(sent.length, 0);
  await (await open("private", grants)).flush();
  assert.deepEqual(sent.map(e => e.event_id), [id]);
});

test("logout, user replacement, denial and lower consent cannot revive a prior marketing batch", async t => {
  for (const reason of ["logout", "replacement", "reset", "denial", "downgrade", "gpc"]) {
    const { open, records, sent, navigator } = fixture(t);
    const first = await open();
    first.setConsent("marketing");
    first.identify("prior", { email: "old@example.test" });
    first.track("private_cart");
    first.destroy();
    const current = await open(reason === "replacement" ? "next" : reason === "logout" ? null : "prior");
    if (reason === "reset") current.reset();
    if (reason === "denial") current.setConsent("denied");
    if (reason === "gpc") navigator.globalPrivacyControl = true;
    current.setConsent(reason === "downgrade" ? "analytics" : "marketing");
    navigator.globalPrivacyControl = false;
    current.setConsent("marketing");
    await current.flush();
    assert.equal(sent.length, 0, reason);
    assert.doesNotMatch(JSON.stringify([...records]), /old@example|private_cart/);
  }
});

test("retains unacknowledged in-flight work, ignores a stale completion, and never repeats a permanent rejection", async t => {
  const { open, sent } = fixture(t);
  const waiting = Promise.withResolvers<Response>();
  const first = await open(null, { ...grants, fetch: () => waiting.promise });
  const id = first.track("in_flight");
  const flushing = first.flush();
  const second = first.track("next");
  first.destroy();
  const recovered = await open(null, grants);
  const third = recovered.track("recent");
  waiting.resolve(new Response("", { status: 202 }));
  await flushing;
  recovered.destroy();
  const restart = await open(null, grants);
  await restart.flush();
  assert.deepEqual(sent.map(e => e.event_id), [id, second, third]);
  restart.destroy();
  const refused = await open(null, { ...grants, fetch: async () => new Response("", { status: 400 }) });
  refused.track("refused");
  await refused.flush();
  refused.destroy();
  await (await open(null, grants)).flush();
  assert.equal(sent.length, 3);
});

test("bounds count and age without extending lifetime on restore", async t => {
  const { open, sent, advance } = fixture(t);
  const c = await open(null, { ...grants, maxQueueSize: 2 });
  c.track("overflow");
  c.track("expired");
  advance(12 * 3600_000);
  const kept = c.track("kept");
  c.destroy();
  const mid = await open(null, grants);
  assert.equal(mid.stats().queued, 2);
  mid.destroy();
  advance(13 * 3600_000);
  await (await open(null, grants)).flush();
  assert.deepEqual(sent.map(e => e.event_id), [kept]);
});

test("rejects incompatible or malformed snapshots and keeps delivering in memory when storage is unavailable", async t => {
  const { open, records, storage, sent } = fixture(t);
  for (const raw of ["{", '{"version":999}', '{"version":1,"entries":[{}]}']) {
    const first = await open(null, grants);
    first.track("stale");
    first.destroy();
    const key = [...records].find(([, value]) => value.includes("stale"))![0];
    records.set(key, raw);
    const next = await open(null, grants);
    assert.equal(next.stats().queued, 0);
    next.destroy();
  }
  storage.setItem = () => { throw new Error("storage denied"); };
  const client = await open(null, grants);
  const id = client.track("live");
  await client.flush();
  assert.deepEqual(sent.map(e => e.event_id), [id]);
});

test("traits stay in memory and oversized events cannot displace unrelated restart records", async t => {
  const { open, records, sent } = fixture(t);
  const c = await open(null, grants);
  c.identify("owner", { email: "never-save@example.test" });
  const id = c.track("kept");
  assert.doesNotMatch(JSON.stringify([...records]), /never-save@example/);
  c.track("large", { blob: "x".repeat(300_000) });
  c.destroy();
  await (await open("owner", grants)).flush();
  assert.deepEqual(sent.map(e => e.event_id), [id]);
});

test("a new grant after a failed in-flight request cannot revive the prior owner's data", async t => {
  const { open, sent } = fixture(t);
  const pending = Promise.withResolvers<Response>();
  const c = await open("old", { ...grants, fetch: () => pending.promise });
  c.track("old_customer");
  const work = c.flush();
  const next = c.identify("new");
  pending.resolve(new Response("", { status: 503 }));
  await work;
  c.destroy();
  await (await open("new", grants)).flush();
  assert.deepEqual(sent.map(e => e.event_id), [next]);
});

test("an immediate withdrawal during an automatic flush leaves no pending journal", async t => {
  const { open, records } = fixture(t);
  const c = await open(null, { ...grants, maxBatchSize: 1, fetch: async () => {
    c.setConsent("denied");
    return new Response("", { status: 503 });
  } });
  c.track("withdrawal");
  await c.flush();
  assert.equal(records.size, 0);
});

test("consent changes during retry backoff prevent the old payload reaching a new session", async t => {
  const { open, sent } = fixture(t);
  const attempts: string[] = [];
  const client = await open(null, {
    ...grants, maxRetries: 1, retryBaseMs: 1,
    fetch: async (_url, init) => {
      attempts.push(JSON.parse(String(init?.body)).batch[0].event_name);
      queueMicrotask(() => {
        client.setConsent("unknown");
        client.setConsent("analytics");
      });
      return new Response("", { status: 503 });
    },
  });
  client.track("stale");
  await client.flush();
  client.destroy();
  await (await open(null, grants)).flush();
  assert.deepEqual(attempts, ["stale"]);
  assert.deepEqual(sent, []);
});

test("a reset or consent change while restoring a batch aborts its remaining events", async t => {
  for (const reason of ["reset", "downgrade", "regrant"]) {
    const { open } = fixture(t);
    const original = await open("a");
    original.setConsent("marketing");
    const first = original.track("first");
    original.track("second");
    original.track("third");
    original.destroy();
    const attempts: WireEvent[] = [];
    const client = await open("a", {
      maxBatchSize: 1,
      fetch: async (_url, init) => {
        attempts.push(...JSON.parse(String(init?.body)).batch);
        if (attempts.length === 1) {
          if (reason === "reset") {
            client.reset();
            client.identify("b");
          } else if (reason === "downgrade") client.setConsent("analytics");
          else {
            client.setConsent("unknown");
            client.setConsent("marketing");
          }
        }
        return new Response("", { status: 202 });
      },
    });
    client.setConsent("marketing");
    await client.flush();
    assert.deepEqual(attempts.filter(e => e.identity.user_id === "a").map(e => e.event_id), [first], reason);
    assert.equal(attempts.filter(e => e.identity.user_id === "b").length, Number(reason === "reset"));
  }
});

test("a memory-only login updates ownership without persisting traits or losing anonymous history", async t => {
  const { open, records, sent } = fixture(t);
  const client = await open(null, grants);
  const earlier = client.track("anonymous");
  client.identify("alice", { email: "test@example.test" });
  client.destroy();
  assert.doesNotMatch(JSON.stringify([...records]), /test@example/);
  await (await open("alice", grants)).flush();
  assert.deepEqual(sent.map(e => [e.event_id, e.identity.user_id]), [[earlier, undefined]]);
});

test("overflow from a memory-only event retires dropped rows during enqueue and failed requeue", async t => {
  for (const inFlight of [false, true]) {
    const { open, sent } = fixture(t);
    const response = Promise.withResolvers<Response>();
    const settings = { ...grants, maxQueueSize: 1 };
    const client = await open("alice", inFlight ? { ...settings, fetch: () => response.promise } : settings);
    client.track("older");
    const flushing = inFlight ? client.flush() : undefined;
    client.identify("alice", { email: "a@example.test" });
    response.resolve(new Response("", { status: 503 }));
    await (flushing ?? client.flush());
    assert.equal(client.stats().droppedOverflow, 1);
    client.destroy();
    await (await open("alice", grants)).flush();
    assert.deepEqual(sent.map(e => e.type), inFlight ? [] : ["identify"]);
  }
});

test("Global Privacy Control enabled after capture stops marketing requests on flush and retry", async t => {
  for (const retry of [false, true]) {
    const { open, navigator, sent } = fixture(t);
    const attempts: string[] = [];
    const client = await open(null, {
      maxRetries: 1, retryBaseMs: 1,
      fetch: async (_url, init) => {
        attempts.push(JSON.parse(String(init?.body)).batch[0].consent.scope);
        navigator.globalPrivacyControl = true;
        return new Response("", { status: 503 });
      },
    });
    client.setConsent("marketing");
    client.track("before_gpc");
    navigator.globalPrivacyControl = !retry;
    await client.flush();
    assert.deepEqual(attempts, retry ? ["marketing"] : []);
    client.destroy();
    navigator.globalPrivacyControl = false;
    await (await open(null, { consent: createStaticConsentAdapter("marketing") })).flush();
    assert.deepEqual(sent, []);
  }
});

test("withdrawal overwrites both identity and journal when removeItem is blocked", async t => {
  const { open, records, sent, storage } = fixture(t);
  const first = await open("alice", grants);
  const previous = first.getAnonymousId();
  first.track("withdrawn");
  storage.removeItem = () => { throw new Error("remove unavailable"); };
  first.setConsent("denied");
  first.destroy();
  assert.doesNotMatch(JSON.stringify([...records]), /withdrawn|alice/);
  const restarted = await open("alice", grants);
  await restarted.flush();
  assert.notEqual(restarted.getAnonymousId(), previous);
  assert.deepEqual(sent, []);
});

test("evicting a queued event does not retire an earlier in-flight request", async t => {
  const { open, sent } = fixture(t);
  const response = Promise.withResolvers<Response>();
  const client = await open("alice", { ...grants, maxQueueSize: 2, fetch: () => response.promise });
  const first = client.track("in_flight");
  const sending = client.flush();
  client.track("overflow");
  client.identify("alice", { email: "a@example.test" });
  client.identify("alice", { email: "b@example.test" });
  assert.equal(client.stats().droppedOverflow, 1);
  client.destroy();
  await (await open("alice", grants)).flush();
  response.resolve(new Response("", { status: 202 }));
  await sending;
  assert.deepEqual(sent.map(e => e.event_id), [first]);
});

test("a returning anonymous visitor can log in before or after fresh consent without losing the previous page", async t => {
  for (const beforeConsent of [true, false]) {
    const { open, records, sent } = fixture(t);
    const first = await open();
    first.setConsent("marketing");
    const track = first.track("first_session");
    first.destroy();
    const second = await open();
    if (!beforeConsent) second.setConsent("marketing");
    const login = second.identify("u", { email: "demo@example.test" });
    if (beforeConsent) {
      await second.flush();
      assert.deepEqual(sent, []);
      second.setConsent("marketing");
    }
    assert.doesNotMatch(JSON.stringify([...records]), /demo@example/);
    await second.flush();
    assert.deepEqual(sent.map(e => [e.event_id, e.identity.user_id]), [[track, undefined], [login, "u"]]);
    assert.ok(sent.every(e => e.identity.instance_id === first.getAnonymousId()));
  }
});

test("reset or replacement before fresh consent invalidates the anonymous opening session", async t => {
  for (const replace of [true, false]) {
    const { open, sent } = fixture(t);
    const first = await open(null, grants);
    first.track("first_session");
    first.destroy();
    const second = await open();
    second.identify("u");
    if (!replace) second.reset();
    const login = second.identify("new");
    second.setConsent("analytics");
    await second.flush();
    assert.deepEqual(sent.map(e => e.event_id), [login]);
    assert.notEqual(second.getAnonymousId(), first.getAnonymousId());
  }
});
