// The long-running worker: leases that renew, graceful shutdown, per-destination concurrency, 429 pauses, the circuit breaker, per-person order, atomic fan-out, metrics and health.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { deliveries, destinationRuntime, destinations, events } from "../src/db/schema.ts";
import { renderMetrics, Metrics } from "../src/metrics.ts";
import { startOpsServer } from "../src/ops-server.ts";
import { newWorkerState, runWorkerOnce, workerLoop } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace, fixtureCredentials } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
let clock: Date | undefined;
const metrics = new Metrics();

const adapters = {
  slow: fakeAdapter("slow", "marketing", { maxBatchSize: 1, requestsPerSecond: 1000 }),
  good: fakeAdapter("good", "marketing", { maxBatchSize: 10, requestsPerSecond: 1000 }),
  bad: fakeAdapter("bad", "marketing", { maxBatchSize: 1, requestsPerSecond: 1000 }),
  ordered: { ...fakeAdapter("ordered", "marketing", { maxBatchSize: 1, requestsPerSecond: 1000 }), ordering: "person" as const },
  boom: (() => { const a = fakeAdapter("boom", "marketing"); return { ...a, map: (e: Parameters<typeof a.map>[0], c: Parameters<typeof a.map>[1]) => { if (e.event_id.startsWith("boom_")) throw new Error("mapper bug"); return a.map(e, c); } }; })(),
};

before(async () => {
  t = await createTestApp({
    adapters, now: () => clock ?? new Date(),
    credentials: fixtureCredentials({ CONNECTIONS_SLOW_TOKEN: "t1", CONNECTIONS_GOOD_TOKEN: "t2", CONNECTIONS_BAD_TOKEN: "t3", CONNECTIONS_ORDERED_TOKEN: "t4", CONNECTIONS_BOOM_TOKEN: "t5" }),
  });
  t.deps.metrics = metrics;
  w = await seedWorkspace(t, { scope: "marketing", destinations: ["slow", "good", "bad", "ordered", "boom"].map((type) => ({ type, name: type })) });
});
after(async () => { await t.drop(); });
beforeEach(async () => {
  t.vendor.requests.length = 0; t.vendor.received.clear();
  t.vendor.respond = () => ({ status: 200 });
  t.deps.fetch = t.vendor.fetch;
  await t.db.execute(sql`truncate delivery_log, deliveries, events restart identity cascade`);
  await t.db.execute(sql`delete from rate_buckets`);
  await t.db.execute(sql`delete from destination_runtime`);
  await only();
  clock = undefined;
});

/** Enables only the named destinations. */
const only = async (...names: string[]) => {
  for (const [name, id] of Object.entries(w.dests)) await t.db.update(destinations).set({ enabled: names.includes(name), maxConcurrency: null }).where(eq(destinations.id, id));
};
const post = async (id: string, extra: Record<string, unknown> = {}) => {
  const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: id, ...extra }) });
  assert.equal(r.status, 202, r.text);
};
const rowsOf = (dest: string) => t.db.select().from(deliveries).where(eq(deliveries.destinationId, w.dests[dest]!));
const runtimeOf = async (dest: string) => (await t.db.select().from(destinationRuntime).where(eq(destinationRuntime.destinationId, w.dests[dest]!)))[0];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const urlType = (req: { url: string }) => new URL(req.url).pathname.slice(1);

describe("leases", () => {
  it("renews a lease while a send is slow, so no other worker takes the row and the vendor sees it once", async () => {
    await only("slow");
    await post("lease_renew_001");
    const slowFetch = (async (...a: Parameters<typeof fetch>) => { await sleep(1500); return t.vendor.fetch(...a); }) as typeof fetch;
    const a = runWorkerOnce({ ...t.deps, fetch: slowFetch }, { leaseMs: 450 });
    await sleep(900); // two lease lengths in: without renewal the row would be reclaimable
    const during = await rowsOf("slow");
    assert.equal(during[0]!.status, "in_flight");
    assert.equal((await runWorkerOnce(t.deps, { leaseMs: 450 })).claimed, 0, "a live, renewed lease is not stolen");
    const r = await a;
    assert.equal(r.delivered, 1);
    assert.equal(t.vendor.received.get("lease_renew_001"), 1);
    assert.ok(metrics.value("connections_lease_renewals_total", { destination_id: w.dests.slow!, destination: "slow", type: "slow" }) >= 1);
  });

  it("a worker that is killed (never renews, never finishes) loses the row after the lease; another delivers it", async () => {
    await only("slow");
    await post("lease_dead_0001");
    // Simulate the kill: claim by hand with a short lease and abandon it.
    await t.db.execute(sql`update deliveries set status = 'in_flight', attempts = 1, lease_token = gen_random_uuid(), locked_until = now() + interval '300 milliseconds', next_attempt_at = now() + interval '300 milliseconds'`);
    assert.equal((await runWorkerOnce(t.deps)).claimed, 0);
    await sleep(400);
    assert.equal((await runWorkerOnce(t.deps)).delivered, 1);
    assert.equal(t.vendor.received.get("lease_dead_0001"), 1);
  });
});

describe("graceful shutdown", () => {
  it("lets a send in flight finish, hands back rows it had claimed but not started, and returns", async () => {
    await only("slow"); // batch 1, 4 concurrent
    for (let i = 0; i < 8; i++) await post(`grace_${String(i).padStart(5, "0")}`);
    let entered = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const gatedFetch = (async (...a: Parameters<typeof fetch>) => { entered++; await gate; return t.vendor.fetch(...a); }) as typeof fetch;
    const abort = new AbortController();
    const loop = workerLoop({ ...t.deps, fetch: gatedFetch }, { signal: abort.signal, pollMs: 20, defaultConcurrency: 2 });
    while (entered < 2) await sleep(10);
    abort.abort();
    await sleep(100);
    release();
    await loop;
    const rows = await rowsOf("slow");
    assert.equal(rows.filter((r) => r.status === "delivered").length, 2, "the two sends in flight finished");
    assert.ok(rows.filter((r) => r.status === "pending").every((r) => r.attempts === 0 && r.leaseToken === null), "the rest were never sent and hold no lease");
    assert.equal(rows.filter((r) => r.status === "in_flight").length, 0);
    assert.equal(t.vendor.requests.length, 2);
  });
});

describe("per-destination concurrency", () => {
  it("never has more requests in flight than max_concurrency, across several workers", async () => {
    await only("slow");
    await t.db.update(destinations).set({ maxConcurrency: 2 }).where(eq(destinations.id, w.dests.slow!));
    for (let i = 0; i < 12; i++) await post(`conc_${String(i).padStart(5, "0")}`);
    let live = 0;
    let peak = 0;
    const trackedFetch = (async (...a: Parameters<typeof fetch>) => { live++; peak = Math.max(peak, live); await sleep(60); try { return await t.vendor.fetch(...a); } finally { live--; } }) as typeof fetch;
    const dep = { ...t.deps, fetch: trackedFetch };
    for (let round = 0; round < 6; round++) await Promise.all([runWorkerOnce(dep), runWorkerOnce(dep), runWorkerOnce(dep)]);
    assert.equal((await rowsOf("slow")).filter((r) => r.status === "delivered").length, 12);
    assert.ok(peak <= 2, `peak in flight ${peak}`);
    assert.ok(peak === 2, "and the cap is used");
    for (const id of [...t.vendor.received.keys()]) assert.equal(t.vendor.received.get(id), 1);
  });

  it("holds max_concurrency and delivers each row once across concurrent SKIP LOCKED workers after ANALYZE deliveries", async () => {
    await only("slow");
    await t.db.update(destinations).set({ maxConcurrency: 2 }).where(eq(destinations.id, w.dests.slow!));
    const ids = Array.from({ length: 10 }, (_, i) => `conca_${String(i).padStart(5, "0")}`);
    for (const id of ids) await post(id);
    await t.db.execute(sql`analyze deliveries`);
    let live = 0;
    let peak = 0;
    const trackedFetch = (async (...a: Parameters<typeof fetch>) => { live++; peak = Math.max(peak, live); await sleep(40); try { return await t.vendor.fetch(...a); } finally { live--; } }) as typeof fetch;
    const dep = { ...t.deps, fetch: trackedFetch };
    for (let round = 0; round < 6; round++) await Promise.all([runWorkerOnce(dep), runWorkerOnce(dep), runWorkerOnce(dep)]);
    assert.ok(peak <= 2, `peak in flight ${peak}`);
    for (const id of ids) assert.equal(t.vendor.received.get(id), 1, `${id} delivered strictly once`);
    const rows = await rowsOf("slow");
    assert.equal(rows.length, 10);
    assert.ok(rows.every((r) => r.status === "delivered"));
  });
});

describe("destination type with no adapter", () => {
  it("claims and drops every due row with a reason after ANALYZE deliveries", async () => {
    await only("good");
    for (let i = 0; i < 5; i++) await post(`noad_${String(i).padStart(5, "0")}`);
    await only();
    const [gone] = await t.db.insert(destinations)
      .values({ workspaceId: w.workspaceId, type: "removed_vendor", name: "removed-vendor", config: {}, enabled: true }).returning();
    assert.ok(gone);
    try {
      const stored = await t.db.select().from(events).where(eq(events.workspaceId, w.workspaceId));
      assert.equal(stored.length, 5);
      await t.db.insert(deliveries).values(stored.map((e) => ({
        workspaceId: w.workspaceId, eventRowId: e.id, eventId: e.eventId, destinationId: gone.id, trust: e.trust, status: "pending" as const, nextAttemptAt: new Date(Date.now() - 1000),
      })));
      await t.db.execute(sql`analyze deliveries`);
      const r = await runWorkerOnce(t.deps);
      assert.equal(r.claimed, 5);
      assert.equal(r.dropped, 5);
      const rows = await t.db.select().from(deliveries).where(eq(deliveries.destinationId, gone.id));
      assert.equal(rows.length, 5);
      for (const row of rows) {
        assert.equal(row.status, "dropped");
        assert.equal(row.lastError, "no adapter for destination type removed_vendor");
      }
      assert.equal(t.vendor.requests.length, 0);
    } finally {
      await t.db.update(destinations).set({ enabled: false }).where(eq(destinations.id, gone.id));
    }
  });
});

describe("429", () => {
  it("pauses the whole destination until Retry-After for every worker, and does not use up attempts", async () => {
    await only("good");
    for (let i = 0; i < 4; i++) await post(`rl_${String(i).padStart(5, "0")}`);
    t.vendor.respond = () => ({ status: 429, headers: { "retry-after": "1" } });
    const first = await runWorkerOnce(t.deps);
    assert.equal(first.retried, 4);
    assert.equal(t.vendor.requests.length, 1, "one batch, one 429");
    const rt = await runtimeOf("good");
    assert.ok(rt!.pausedUntil && rt!.pausedUntil.getTime() > Date.now());
    assert.equal(rt!.consecutiveFailures, 0, "a 429 is not a failure");
    assert.equal(metrics.value("connections_http_429_total", { destination_id: w.dests.good!, destination: "good", type: "good" }), 1);
    const requestsBefore = t.vendor.requests.length;
    t.vendor.respond = () => ({ status: 200 });
    assert.equal((await Promise.all([runWorkerOnce(t.deps), runWorkerOnce(t.deps)])).reduce((n, r) => n + r.claimed, 0), 0, "paused: nothing claimed by any worker");
    assert.equal(t.vendor.requests.length, requestsBefore);
    for (const row of await rowsOf("good")) assert.equal(row.attempts, 0);
    await sleep(1700);
    assert.equal((await runWorkerOnce(t.deps)).delivered, 4);
  });
});

describe("circuit breaker", () => {
  const breaker = { threshold: 3, openMs: 400, capMs: 2000, probeMs: 5000 };

  it("opens after repeated 5xx on one destination without slowing the others, probes with one row, and closes on success", async () => {
    await only("bad", "good");
    for (let i = 0; i < 12; i++) await post(`brk_${String(i).padStart(5, "0")}`);
    t.vendor.respond = (req) => (urlType(req) === "bad" ? { status: 503 } : { status: 200 });
    // bad has batch size 1, so each failed request is one row. Three failures open the breaker.
    const first = await runWorkerOnce(t.deps, { breaker });
    assert.equal(first.delivered, 12, "the healthy destination delivered everything in the same pass");
    const rt = await runtimeOf("bad");
    assert.equal(rt!.breakerState, "open");
    const badRequests = t.vendor.requests.filter((r) => urlType(r) === "bad").length;
    assert.ok(badRequests >= 3 && badRequests <= 4, `bad got ${badRequests} requests before the breaker held`);
    assert.equal((await rowsOf("bad")).filter((r) => r.status === "delivered").length, 0);
    assert.equal(metrics.value("connections_breaker_opened_total", { destination_id: w.dests.bad!, destination: "bad", type: "bad" }), 1);

    // While open, nothing is claimed for bad; good still works.
    const again = await runWorkerOnce(t.deps, { breaker });
    assert.equal(again.claimed, 0);
    assert.equal(t.vendor.requests.filter((r) => urlType(r) === "bad").length, badRequests);

    // Open time over: ONE probe request for ONE row. Still failing: re-opens for twice as long.
    await sleep(450);
    clock = new Date(Date.now() + 40 * 60_000); // past the rows' own backoff
    const probe = await runWorkerOnce(t.deps, { breaker });
    assert.equal(probe.claimed, 1, "a probe is one row");
    assert.equal((await runtimeOf("bad"))!.breakerState, "open");
    assert.equal((await runtimeOf("bad"))!.openCount, 2);

    // The vendor recovers: after the longer open time, the probe succeeds and the breaker closes. The backlog then flows.
    t.vendor.respond = () => ({ status: 200 });
    await sleep(850);
    clock = new Date(Date.now() + 80 * 60_000);
    assert.equal((await runWorkerOnce(t.deps, { breaker })).claimed, 1);
    assert.equal((await runtimeOf("bad"))!.breakerState, "closed");
    clock = new Date(Date.now() + 160 * 60_000);
    for (let i = 0; i < 4; i++) await runWorkerOnce(t.deps, { breaker });
    assert.equal((await rowsOf("bad")).filter((r) => r.status === "delivered").length, 12);
  });

  it("a 4xx or a 401 is the vendor answering, so it does not count toward the breaker", async () => {
    await only("bad");
    for (let i = 0; i < 6; i++) await post(`brk4_${String(i).padStart(5, "0")}`);
    t.vendor.respond = () => ({ status: 400 });
    await runWorkerOnce(t.deps, { breaker });
    await runWorkerOnce(t.deps, { breaker });
    assert.equal((await runtimeOf("bad"))?.breakerState ?? "closed", "closed");
    assert.equal((await rowsOf("bad")).filter((r) => r.status === "dropped").length, 6);
  });

  it("honors half-open probe and claim limits after ANALYZE deliveries populates small-table stats", async () => {
    await only("bad", "good");
    for (let i = 0; i < 12; i++) await post(`brka_${String(i).padStart(5, "0")}`);
    t.vendor.respond = (req) => (urlType(req) === "bad" ? { status: 503 } : { status: 200 });
    const first = await runWorkerOnce(t.deps, { breaker });
    assert.equal(first.delivered, 12);
    assert.equal((await runtimeOf("bad"))!.breakerState, "open");

    // Force PG18 planner stats on a small deliveries table so an unmaterialized IN (SELECT ... LIMIT n FOR UPDATE SKIP LOCKED)
    // would degrade to a Nested Loop Semi Join and re-run LockRows per outer tuple, claiming far more than LIMIT.
    await t.db.execute(sql`analyze deliveries`);

    t.vendor.respond = () => ({ status: 200 });
    clock = new Date(Date.now() + 40 * 60_000);
    const probe = await runWorkerOnce(t.deps, { breaker });
    assert.equal(probe.claimed, 1, "half-open probe claims strictly one row after ANALYZE");
    assert.equal(probe.delivered, 1);
    assert.equal((await runtimeOf("bad"))!.breakerState, "closed");

    const capped = await runWorkerOnce(t.deps, { breaker, limit: 2 });
    assert.equal(capped.claimed, 2, "explicit claim limit holds after ANALYZE");
    assert.equal(capped.delivered, 2);
  });
});

describe("per-person order", () => {
  const sendFor = async (person: string, n: number, base = 0) => {
    for (let i = 0; i < n; i++) await post(`ord_${person}_${String(base + i).padStart(3, "0")}`, { traits: { email: `${person}@example.com` } });
  };
  /** Item ids in the order the vendor first accepted them (failed requests do not count). */
  const receivedOrder = () => [...t.vendor.received.keys()].filter((id) => id.startsWith("ord_"));

  it("sends a person's events one at a time, oldest first, even when the first one fails and retries; other people are not held back", async () => {
    await only("ordered");
    clock = new Date("2026-12-06T12:00:00Z");
    // arrival order: a0 b0 a1 b1 a2 b2
    for (let i = 0; i < 3; i++) { await sendFor("a", 1, i); await sendFor("b", 1, i); }
    const keys = (await rowsOf("ordered")).map((r) => r.orderingKey);
    assert.ok(keys.every((k) => k?.startsWith("em:")), "keyed by the email hash, never the email");
    assert.equal(new Set(keys).size, 2);
    t.vendor.respond = (_req, items) => (items.some((i) => i.id === "ord_a_000") ? { status: 503 } : { status: 200 });
    for (let i = 0; i < 4; i++) await runWorkerOnce(t.deps);
    const sofar = receivedOrder();
    assert.deepEqual(sofar.filter((id) => id.startsWith("ord_b")), ["ord_b_000", "ord_b_001", "ord_b_002"], "b flows in order");
    assert.ok(!sofar.some((id) => id.startsWith("ord_a")), "a's later events wait for a's first");
    t.vendor.respond = () => ({ status: 200 });
    clock = new Date(clock.getTime() + 61_000);
    for (let i = 0; i < 4; i++) await runWorkerOnce(t.deps);
    assert.deepEqual(receivedOrder().filter((id) => id.startsWith("ord_a")), ["ord_a_000", "ord_a_001", "ord_a_002"]);
  });

  it("a person's rows are never in flight together, even with several workers claiming at once", async () => {
    await only("ordered");
    await sendFor("c", 6);
    await sendFor("d", 6);
    let bad = 0;
    const live2 = new Map<string, number>();
    const checking = (async (...a: Parameters<typeof fetch>) => {
      const items = (JSON.parse(String((a[1] as RequestInit).body)) as { items: { id: string }[] }).items;
      for (const it of items) { const p = it.id.split("_")[1]!; live2.set(p, (live2.get(p) ?? 0) + 1); if (live2.get(p)! > 1) bad++; }
      await sleep(30);
      try { return await t.vendor.fetch(...a); } finally { for (const it of items) live2.set(it.id.split("_")[1]!, live2.get(it.id.split("_")[1]!)! - 1); }
    }) as typeof fetch;
    const dep = { ...t.deps, fetch: checking };
    for (let i = 0; i < 8; i++) await Promise.all([runWorkerOnce(dep), runWorkerOnce(dep), runWorkerOnce(dep)]);
    assert.equal(bad, 0);
    assert.equal((await rowsOf("ordered")).filter((r) => r.status === "delivered").length, 12);
    for (const p of ["c", "d"]) assert.deepEqual(receivedOrder().filter((id) => id.startsWith(`ord_${p}`)), Array.from({ length: 6 }, (_, i) => `ord_${p}_${String(i).padStart(3, "0")}`));
  });

  it("keeps one row per person in flight and each person's order after ANALYZE deliveries", async () => {
    await only("ordered");
    await sendFor("x", 4);
    await sendFor("y", 4);
    await t.db.execute(sql`analyze deliveries`);
    const pass1 = await runWorkerOnce(t.deps, { limit: 1 });
    assert.equal(pass1.claimed, 1);
    assert.ok(["ord_x_000", "ord_y_000"].includes(receivedOrder()[0]!), `first send ${receivedOrder()[0]}`);
    const pass2 = await runWorkerOnce(t.deps);
    assert.equal(pass2.claimed, 2, "one head per person, never two rows of one person");
    for (let i = 0; i < 8; i++) await runWorkerOnce(t.deps);
    assert.equal((await rowsOf("ordered")).filter((r) => r.status === "delivered").length, 8);
    for (const p of ["x", "y"]) assert.deepEqual(receivedOrder().filter((id) => id.startsWith(`ord_${p}`)), ["000", "001", "002", "003"].map((n) => `ord_${p}_${n}`));
  });
});

describe("atomic fan-out", () => {
  it("an event whose routing fails is not stored at all, so the producer's retry gets the full fan-out", async () => {
    await only("good", "boom");
    const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: "boom_event_0001" }) }).catch((e: Error) => ({ status: 500, text: e.message, json: undefined }));
    assert.notEqual(r.status, 202);
    assert.equal((await t.db.select().from(events)).length, 0, "no event row without its deliveries");
    assert.equal((await t.db.select().from(deliveries)).length, 0);
    // The same event id with a mapper that works: accepted, and every destination has its row.
    await only("good");
    await post("boom_event_0001");
    assert.equal((await t.db.select().from(deliveries)).length, 1);
  });
});

describe("metrics and health", () => {
  it("renders queue depth, oldest pending age, dead letters, breaker state, attempts, latency and 429s in Prometheus text", async () => {
    await only("good");
    await post("metric_000001");
    const text = await renderMetrics(t.deps.db, metrics, new Date(Date.now() + 5000));
    for (const name of ["connections_queue_depth", "connections_queue_oldest_pending_age_seconds", "connections_queue_lag_seconds", "connections_dead_letters", "connections_breaker_state", "connections_delivery_attempts_total", "connections_send_duration_seconds_bucket", "connections_http_429_total", "connections_requests_total"]) assert.ok(text.includes(name), `${name} missing`);
    assert.match(text, /connections_queue_depth\{[^}]*destination="good"[^}]*status="pending"[^}]*\} 1/);
    const age = Number(/connections_queue_oldest_pending_age_seconds\{[^}]*destination="good"[^}]*\} ([\d.]+)/.exec(text)![1]);
    assert.ok(age >= 4, `oldest pending age ${age}`);
  });

  it("serves /healthz, /readyz and /metrics on its own port", async () => {
    const state = newWorkerState();
    state.lastCycleAt = new Date();
    const server = await startOpsServer(t.deps, state, metrics, { port: 0 });
    const port = (server.address() as { port: number }).port;
    try {
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
      const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
      assert.equal(ready.status, 200);
      const m = await fetch(`http://127.0.0.1:${port}/metrics`);
      assert.match(m.headers.get("content-type") ?? "", /text\/plain/);
      assert.ok((await m.text()).includes("connections_queue_depth"));
      state.stopping = true;
      assert.equal((await fetch(`http://127.0.0.1:${port}/readyz`)).status, 503, "a stopping worker is not ready");
      state.stopping = false;
      state.lastCycleAt = new Date(Date.now() - 10 * 60_000);
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 503, "a loop that stopped cycling is not healthy");
      assert.equal((await t.call("GET", "/metrics")).status, 401);
      assert.equal((await t.call("GET", "/metrics", { admin: true })).status, 200);
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  });
});
