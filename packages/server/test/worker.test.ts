import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { and, eq, sql } from "drizzle-orm";
import { deliveries, deliveryLog, destinations } from "../src/db/schema.ts";
import { BACKOFF_BASE_MS, backoffMs, drain, runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
let clock = new Date("2026-12-06T12:00:00Z");
const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };
const adapters = { fake_marketing: fakeAdapter("fake_marketing", "marketing", { maxBatchSize: 10, requestsPerSecond: 1000 }), solo: fakeAdapter("solo", "marketing", { maxBatchSize: 1, requestsPerSecond: 2 }) };

before(async () => {
  t = await createTestApp({ adapters, now: () => clock, credentials: new EnvCredentialSource({ CONNECTIONS_FAKE_MARKETING_TOKEN: "tok_marketing_secret_123", CONNECTIONS_SOLO_TOKEN: "tok_solo_secret_789" }) });
  w = await seedWorkspace(t, { scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads" }, { type: "solo", name: "limited" }] });
});
after(async () => { await t.drop(); });
beforeEach(async () => {
  t.vendor.requests.length = 0; t.vendor.received.clear();
  t.vendor.respond = () => ({ status: 200 });
  await t.deps.db.execute(sql`truncate delivery_log, deliveries, events restart identity cascade`);
  await t.deps.db.update(destinations).set({ enabled: true, needsReauthAt: null, retryWindowHours: 24, pausedReason: null, pausedAt: null });
  await t.deps.db.execute(sql`delete from rate_buckets`);
  await t.deps.db.execute(sql`delete from destination_runtime`);
  clock = new Date("2026-12-06T12:00:00Z");
});

const send = async (n: number, prefix = "evt", dest?: string) => {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: `${prefix}_${String(i).padStart(5, "0")}`, traits: { email: "shopper@example.com", phone: "+15551234567" } }) });
    assert.equal(r.json.results[0].status, "accepted", r.text);
    ids.push(String(r.json.results[0].event_id));
  }
  if (dest) await t.deps.db.update(destinations).set({ enabled: true }).where(eq(destinations.id, w.dests[dest]!));
  return ids;
};
const deliveriesOf = (dest: string) => t.deps.db.select().from(deliveries).where(eq(deliveries.destinationId, w.dests[dest]!));
const adsOnly = async () => { await t.deps.db.update(destinations).set({ enabled: false }).where(eq(destinations.id, w.dests.limited!)); };

describe("delivery under concurrency", () => {
  it("six workers draining 240 events deliver each exactly once (counted at the vendor), in batches of up to 10", async () => {
    await adsOnly();
    const ids = await send(240);
    await Promise.all(Array.from({ length: 6 }, async () => { for (;;) { const r = await runWorkerOnce(t.deps, { limit: 25 }); if (r.claimed === 0) return; } }));
    assert.equal(t.vendor.received.size, 240);
    for (const id of ids) assert.equal(t.vendor.received.get(id), 1, `${id} reached the vendor once`);
    const rows = await deliveriesOf("ads");
    assert.ok(rows.every((r) => r.status === "delivered" && r.attempts === 1));
    assert.ok(t.vendor.requests.length >= 24 && t.vendor.requests.length < 240, `batched: ${t.vendor.requests.length} requests`);
    assert.ok(t.vendor.requests.every((r) => JSON.parse(r.body).items.length <= 10));
  });

  it("the same event posted 25 times at once makes one delivery", async () => {
    await adsOnly();
    const e = evt({ event_id: "same_event_0001" });
    await Promise.all(Array.from({ length: 25 }, () => t.call("POST", "/v1/track", { key: w.writeKey, body: e })));
    assert.equal((await deliveriesOf("ads")).length, 1);
    await drain(t.deps);
    assert.equal(t.vendor.received.get("same_event_0001"), 1);
  });

  it("a disabled destination is not worked and keeps its queue", async () => {
    await send(3);
    await t.deps.db.update(destinations).set({ enabled: false });
    assert.equal((await runWorkerOnce(t.deps)).claimed, 0);
    await t.deps.db.update(destinations).set({ enabled: true });
    assert.ok((await drain(t.deps)).delivered >= 3);
  });
});

describe("retries, backoff, dead letter", () => {
  it("backoff doubles from 30 s to a one hour cap, with jitter between half and all of it", () => {
    assert.equal(backoffMs(1, () => 1), BACKOFF_BASE_MS);
    assert.equal(backoffMs(2, () => 1), 2 * BACKOFF_BASE_MS);
    assert.equal(backoffMs(1, () => 0), BACKOFF_BASE_MS / 2);
    assert.equal(backoffMs(20, () => 1), 3_600_000);
  });

  it("a 503 is retried later, not at once; the next attempt delivers; the log shows both", async () => {
    await adsOnly();
    await send(1, "retry");
    t.vendor.respond = () => ({ status: 503, body: { error: "unavailable" } });
    const r1 = await runWorkerOnce(t.deps);
    assert.equal(r1.retried, 1);
    const [d1] = await deliveriesOf("ads");
    assert.equal(d1!.status, "pending");
    assert.equal(d1!.attempts, 1);
    const waited = d1!.nextAttemptAt.getTime() - clock.getTime();
    assert.ok(waited >= BACKOFF_BASE_MS / 2 && waited <= BACKOFF_BASE_MS, `waits ${waited} ms`);
    advance(1000);
    assert.equal((await runWorkerOnce(t.deps)).claimed, 0, "not due yet");
    advance(60_000);
    t.vendor.respond = () => ({ status: 200 });
    assert.equal((await runWorkerOnce(t.deps)).delivered, 1);
    const log = await t.deps.db.select().from(deliveryLog).orderBy(deliveryLog.id);
    assert.deepEqual(log.map((l) => [l.attempt, l.outcome, l.responseStatus]), [[1, "retry", 503], [2, "delivered", 200]]);
    assert.equal(t.vendor.received.get("retry_00000"), 1);
  });

  it("Retry-After longer than the backoff wins", async () => {
    await adsOnly();
    await send(1, "ra");
    t.vendor.respond = () => ({ status: 429, headers: { "retry-after": "600" } });
    await runWorkerOnce(t.deps);
    const [d] = await deliveriesOf("ads");
    assert.ok(d!.nextAttemptAt.getTime() - clock.getTime() >= 600_000);
  });

  it("past the retry window the delivery goes to the dead letter with its last error, and no more requests are made", async () => {
    await adsOnly();
    await send(1, "dead");
    t.vendor.respond = () => ({ status: 500 });
    await runWorkerOnce(t.deps);
    advance(25 * 3_600_000);
    const r = await runWorkerOnce(t.deps);
    assert.equal(r.dead, 1);
    const [d] = await deliveriesOf("ads");
    assert.equal(d!.status, "dead");
    assert.match(d!.lastError!, /HTTP 500/);
    const before = t.vendor.requests.length;
    advance(48 * 3_600_000);
    assert.equal((await runWorkerOnce(t.deps)).claimed, 0);
    assert.equal(t.vendor.requests.length, before);
  });

  it("the attempt cap also dead-letters", async () => {
    await adsOnly();
    await send(1, "cap");
    t.vendor.respond = () => ({ status: 500 });
    for (let i = 0; i < 3; i++) { await runWorkerOnce(t.deps, { maxAttempts: 3 }); advance(2 * 3_600_000); }
    const [d] = await deliveriesOf("ads");
    assert.equal(d!.status, "dead");
    assert.equal(d!.attempts, 3);
  });

  it("a permanent 4xx on a single item is dropped, not retried", async () => {
    await adsOnly();
    await send(1, "drop");
    t.vendor.respond = () => ({ status: 400, body: { error: "bad" } });
    assert.equal((await runWorkerOnce(t.deps)).dropped, 1);
    assert.equal((await deliveriesOf("ads"))[0]!.status, "dropped");
  });

  it("a 401 parks the delivery without using up attempts, flags the destination, and a later success clears the flag", async () => {
    await adsOnly();
    await send(1, "auth");
    t.vendor.respond = () => ({ status: 401 });
    assert.equal((await runWorkerOnce(t.deps)).reauth, 1);
    const [d] = await deliveriesOf("ads");
    assert.equal(d!.status, "pending");
    assert.equal(d!.attempts, 0);
    assert.ok(d!.nextAttemptAt.getTime() - clock.getTime() >= 15 * 60_000 - 1);
    const [dest] = await t.deps.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    assert.ok(dest!.needsReauthAt);
    advance(16 * 60_000);
    t.vendor.respond = () => ({ status: 200 });
    assert.equal((await runWorkerOnce(t.deps)).delivered, 1);
    const [after] = await t.deps.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    assert.equal(after!.needsReauthAt, null);
  });

  it("missing credentials pause the destination without calling the vendor, and the row waits untouched (see review-credentials.test.ts)", async () => {
    await adsOnly();
    await send(1, "nocred");
    const saved = t.deps.credentials;
    t.deps.credentials = new EnvCredentialSource({});
    try {
      const r = await runWorkerOnce(t.deps);
      assert.equal(r.deferred, 1);
      assert.equal(r.reauth, 0);
      assert.equal(t.vendor.requests.length, 0);
      const [dest] = await t.deps.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
      assert.match(dest!.pausedReason!, /missing credentials: token/);
      const [row] = await t.deps.db.select().from(deliveries);
      assert.equal(row!.status, "pending");
      assert.equal(row!.attempts, 0);
    } finally { t.deps.credentials = saved; }
  });

  it("a whole batch rejected with a permanent 4xx is resent item by item: the bad one is dropped, its neighbours are delivered", async () => {
    await adsOnly();
    const ids = await send(5, "iso");
    t.vendor.respond = (_req, items) => (items.some((i) => i.id === "iso_00002") ? { status: 400, body: { error: "one bad event" } } : { status: 200 });
    const r = await runWorkerOnce(t.deps);
    assert.equal(r.isolated, 5);
    const r2 = await runWorkerOnce(t.deps);
    assert.equal(r2.delivered, 4);
    assert.equal(r2.dropped, 1);
    for (const id of ids) assert.equal(t.vendor.received.get(id) ?? 0, id === "iso_00002" ? 0 : 1);
    const rows = await deliveriesOf("ads");
    assert.equal(rows.find((x) => x.eventId === "iso_00002")!.status, "dropped");
    assert.ok(rows.filter((x) => x.status === "delivered").every((x) => x.attempts === 1), "the failed batch did not cost the good items an attempt");
  });
});

describe("leases, crashes and rate limits", () => {
  it("a worker that dies mid-send loses its lease; another delivers; the first worker's late finish writes nothing", async () => {
    await adsOnly();
    await send(1, "lease");
    // Worker A's send hangs until released. Worker B runs after A's lease has expired.
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const started = new Promise<void>((r) => { entered = r; });
    const slow = { ...t.deps, fetch: (async (...a: Parameters<typeof fetch>) => { entered(); await gate; return t.vendor.fetch(...a); }) as typeof fetch };
    const a = runWorkerOnce(slow);
    await started;
    assert.equal((await deliveriesOf("ads"))[0]!.status, "in_flight");
    assert.equal((await runWorkerOnce(t.deps)).claimed, 0, "a live lease is not stolen");
    advance(6 * 60_000);
    const b = await runWorkerOnce(t.deps);
    assert.equal(b.delivered, 1);
    release();
    await a;
    const [d] = await deliveriesOf("ads");
    assert.equal(d!.status, "delivered");
    assert.equal(d!.attempts, 2, "the dead claim counted as an attempt");
    const log = await t.deps.db.select().from(deliveryLog).where(and(eq(deliveryLog.deliveryId, d!.id)));
    assert.equal(log.length, 1, "only the lease holder logged");
  });

  it("the per-destination rate limit holds across workers: a burst of 10 on a 2 per second destination sends 2 requests, and the rest stays queued uncounted", async () => {
    await t.deps.db.update(destinations).set({ enabled: false }).where(eq(destinations.id, w.dests.ads!));
    await t.deps.db.update(destinations).set({ enabled: true }).where(eq(destinations.id, w.dests.limited!));
    await send(10, "rate");
    const results = await Promise.all([runWorkerOnce(t.deps, { limit: 5 }), runWorkerOnce(t.deps, { limit: 5 })]);
    assert.equal(results.reduce((n, r) => n + r.delivered, 0), 2);
    assert.equal(t.vendor.requests.length, 2);
    const rows = await deliveriesOf("limited");
    assert.equal(rows.filter((r) => r.status === "delivered").length, 2);
    assert.ok(rows.filter((r) => r.status === "pending").every((r) => r.attempts === 0 && r.leaseToken === null), "rows handed back or never claimed cost no attempt and hold no lease");
    await new Promise((r) => setTimeout(r, 1100));
    advance(5000);
    assert.ok((await runWorkerOnce(t.deps)).delivered >= 1);
  });
});

describe("replay", () => {
  it("replays dead and blocked deliveries of a time range; delivered ones only in mode all", async () => {
    await adsOnly();
    t.vendor.respond = () => ({ status: 400 });
    await send(2, "rp");
    await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: "rp_blocked_01", consent: { scope: "analytics" } }) });
    await runWorkerOnce(t.deps); // single-item batches: both dropped. (2 items: batch resent singly)
    await runWorkerOnce(t.deps);
    assert.deepEqual((await deliveriesOf("ads")).map((d) => d.status).sort(), ["blocked_consent", "dropped", "dropped"]);
    t.vendor.respond = () => ({ status: 200 });
    const res = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads}/replay`, { admin: true, body: { from: "2026-12-06T00:00:00Z", to: "2026-12-07T00:00:00Z" } });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual([res.json.requeued, res.json.blocked_consent], [2, 1]);
    assert.equal((await drain(t.deps)).delivered, 2);
    assert.equal(t.vendor.received.get("rp_00000"), 1);
    const res2 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads}/replay`, { admin: true, body: { from: "2026-12-06T00:00:00Z", to: "2026-12-07T00:00:00Z", mode: "all" } });
    assert.equal(res2.json.requeued, 2);
    await drain(t.deps);
    assert.equal(t.vendor.received.get("rp_00000"), 2, "mode all deliberately sends again");
  });

  it("a destination added later receives the earlier events by replay, but only those in the range", async () => {
    await adsOnly();
    await send(3, "early");
    await drain(t.deps);
    const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations`, { admin: true, body: { type: "fake_marketing", name: "late", enabled: true } });
    assert.equal(created.status, 201);
    const range = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${created.json.id}/replay`, { admin: true, body: { from: "2026-12-06T00:00:00Z", to: "2026-12-06T23:00:00Z" } });
    assert.equal(range.json.requeued, 3);
    const none = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${created.json.id}/replay`, { admin: true, body: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" } });
    assert.equal(none.json.examined, 0);
  });
});

describe("logs hold no secrets and no raw personal data", () => {
  it("a vendor that echoes the request body in its error does not put the email, phone or token in any stored column", async () => {
    await adsOnly();
    await send(2, "leak");
    t.vendor.respond = (req) => ({ status: 500, body: { error: "upstream failure", echo: req.body, url: req.url } });
    await runWorkerOnce(t.deps);
    assert.ok(t.vendor.requests[0]!.body.includes("shopper@example.com"), "the vendor request itself carries the raw email, as Klaviyo's would");
    const dump = JSON.stringify([await t.deps.db.select().from(deliveryLog), await t.deps.db.select().from(deliveries)]);
    for (const secret of ["shopper@example.com", "+15551234567", "tok_marketing_secret_123"]) assert.ok(!dump.includes(secret), `${secret} leaked into the log`);
    assert.ok(dump.includes("[redacted]") || dump.includes("REDACTED"));
  });
});
