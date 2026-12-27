import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { workerOptionsFromEnv } from "../src/config.ts";
import { Metrics } from "../src/metrics.ts";
import { startOpsServer } from "../src/ops-server.ts";
import { PgWakeupListener } from "../src/pg-wakeup.ts";
import { newWorkerState, workerLoop } from "../src/worker.ts";
import { countPoolSql, createTestApp, evt, fakeAdapter, fixtureCredentials, seedWorkspace, type TestApp } from "./helpers.ts";

let app: TestApp;
let workspace: Awaited<ReturnType<typeof seedWorkspace>>;
const ids = ["wake_event_0001", "wake_event_0002"] as const;

before(async () => {
  app = await createTestApp({
    adapters: { good: fakeAdapter("good", "marketing") },
    credentials: fixtureCredentials({ CONNECTIONS_GOOD_TOKEN: "fixture" }),
  });
  workspace = await seedWorkspace(app, { scope: "marketing", destinations: [{ type: "good", name: "good" }] });
  for (const id of ids) {
    const r = await app.call("POST", "/v1/track", { key: workspace.writeKey, body: evt({ event_id: id }) });
    assert.equal(r.status, 202);
  }
});
after(async () => { await app.drop(); });
beforeEach(async () => {
  await app.pool.query("delete from deliveries");
  app.vendor.received.clear();
});

async function until(check: () => boolean, timeout = 5000) {
  const end = performance.now() + timeout;
  while (!check()) {
    assert.ok(performance.now() < end, "timed out waiting for worker");
    await sleep(2);
  }
}

async function listen(ctx: TestContext) {
  const listener = new PgWakeupListener(app.runtimeUrl);
  ctx.after(() => listener.close());
  await until(() => listener.connected);
  return listener;
}

function startWorker(ctx: TestContext, wakeup: PgWakeupListener) {
  const abort = new AbortController();
  const state = newWorkerState();
  const completions: number[] = [];
  const loop = workerLoop(app.deps, {
    pollMs: 250, maxIdlePollMs: 30_000, wakeup, signal: abort.signal, state,
    onCycle: (_, result) => { if (result.delivered) completions.push(performance.now()); },
  });
  ctx.after(async () => {
    abort.abort();
    await loop;
    assert.equal(state.lastError, null);
  });
  return { state, completions };
}

async function enqueue(id: string, delayMs = 0) {
  const inserted = await app.pool.query(`
    insert into deliveries (workspace_id, destination_id, event_row_id, event_id, status, trust, next_attempt_at)
    select workspace_id, $1, id, event_id, 'pending', trust, now() + $3 * interval '1 millisecond'
    from events where event_id = $2`, [workspace.dests.good, id, delayMs]);
  const committed = performance.now();
  assert.equal(inserted.rowCount, 1);
  return committed;
}

it("delivers a committed insert during a long idle wait", async (ctx) => {
  const listener = await listen(ctx);
  const { state, completions } = startWorker(ctx, listener);
  for (const [i, id] of ids.entries()) {
    const target = state.cycles + 3;
    await until(() => state.cycles >= target);
    // Let the loop settle past pollMs into its long idle wait so NOTIFY wakes immediately.
    await sleep(270);
    const notified = listener.waitForWakeup(1000).then((result) => ({ result, at: performance.now() }));
    const start = performance.now();
    const committed = await enqueue(id);
    const wake = await notified;
    assert.equal(wake.result, "notified");
    await until(() => completions.length === i + 1, 1000);
    const latency = completions[i]! - committed;
    console.log(`Delivery ${i + 1}: INSERT to wake ${(wake.at - start).toFixed(2)} ms, commit to delivery ${latency.toFixed(2)} ms`);
    assert.ok(latency >= 0 && latency < 500);
    assert.equal(listener.notificationsReceived, i + 1);
    assert.equal(app.vendor.received.get(id), 1);
    const result = await app.pool.query("select status from deliveries where event_id = $1", [id]);
    assert.equal(result.rows[0].status, "delivered");
  }
});

it("honors the next attempt deadline without a second notification", async (ctx) => {
  const listener = await listen(ctx);
  const { state, completions } = startWorker(ctx, listener);
  await until(() => state.cycles > 0);
  const start = performance.now();
  await enqueue(ids[0], 600);
  await until(() => completions.length === 1, 1200);
  assert.ok(completions[0]! - start >= 600);
  assert.equal(listener.notificationsReceived, 1);
});

it("aborts individual waits and closes all outstanding waits on shutdown", async (ctx) => {
  const stop = new AbortController();
  const listener = new PgWakeupListener(app.runtimeUrl, stop.signal);
  ctx.after(() => listener.close());
  await until(() => listener.connected);
  const one = new AbortController();
  const pending = listener.waitForWakeup(30_000, one.signal);
  one.abort();
  assert.equal(await pending, "aborted");
  assert.equal(listener.connected, true);
  const all = [listener.waitForWakeup(30_000), listener.waitForWakeup(30_000)];
  stop.abort();
  assert.deepEqual(await Promise.all(all), ["aborted", "aborted"]);
  await listener.close();
  assert.equal(listener.connected, false);
});

it("cuts idle cycles and SQL calls substantially over 2.5 seconds", async (ctx) => {
  const listener = await listen(ctx);
  const queries = countPoolSql(app.runtimePool);
  ctx.after(() => queries.restore());
  async function measure(wakeup?: PgWakeupListener) {
    queries.reset();
    const state = newWorkerState();
    const abort = new AbortController();
    const loop = workerLoop(app.deps, { pollMs: 200, maxIdlePollMs: 10_000, signal: abort.signal, state, wakeup });
    await sleep(2500);
    abort.abort();
    await loop;
    assert.equal(state.lastError, null);
    assert.equal(state.lastWorkAt, null);
    assert.ok(state.cycles > 0 && queries.dataCount > 0);
    return { cycles: state.cycles, sql: queries.count, data: queries.dataCount };
  }
  const fixed = await measure();
  const idle = await measure(listener);
  const saved = 1 - idle.cycles / fixed.cycles;
  console.log(`Idle 2.5s: fixed ${JSON.stringify(fixed)}, LISTEN ${JSON.stringify(idle)}, ${(100 * saved).toFixed(1)}% fewer cycles`);
  assert.ok(saved >= 0.55);
  assert.ok(idle.sql <= fixed.sql * 0.45);
});

it("bounds idle destination and discovery queries under a busy-tenant NOTIFY storm", async (ctx) => {
  const idleWs = await seedWorkspace(app, { slug: "idle-tenant", scope: "marketing", destinations: [{ type: "good", name: "idle_dest" }] });
  ctx.after(async () => {
    await app.pool.query("delete from destinations where id = $1", [idleWs.dests.idle_dest]);
    await app.pool.query("delete from workspaces where id = $1", [idleWs.workspaceId]);
  });
  const listener = await listen(ctx);
  const abort = new AbortController();
  const state = newWorkerState();
  let deliveredCount = 0;
  const loop = workerLoop(app.deps, {
    pollMs: 150, maxIdlePollMs: 10_000, wakeup: listener, signal: abort.signal, state,
    onCycle: (_, r) => { deliveredCount += r.delivered; },
  });
  ctx.after(async () => {
    abort.abort();
    await loop;
    assert.equal(state.lastError, null);
  });
  await until(() => state.activeDestinations >= 2 && state.cycles >= 2);
  const beforeCycles = state.cycles;
  const stormStart = performance.now();
  for (let i = 0; i < 15; i += 1) {
    await app.pool.query(`
      insert into deliveries (workspace_id, destination_id, event_row_id, event_id, status, trust)
      select workspace_id, $1, id, $2, 'pending', trust from events where event_id = $3`,
      [workspace.dests.good, `storm_${i}`, ids[0]],
    );
    await sleep(15);
  }
  await until(() => deliveredCount >= 15, 2_000);
  const elapsedMs = performance.now() - stormStart;
  const idleCyclesUpperBound = Math.ceil(elapsedMs / 150) + 4;
  // Busy destination runs ~15-16 work cycles; idle destination must stay bounded by pollMs (never 15 extra woken idle cycles).
  const totalNewCycles = state.cycles - beforeCycles;
  console.log(`Storm 15 inserts over ${elapsedMs.toFixed(0)} ms: totalNewCycles=${totalNewCycles}, delivered=${deliveredCount}, upperBound=${15 + idleCyclesUpperBound}`);
  assert.ok(totalNewCycles <= 15 + idleCyclesUpperBound + 4, `expected bounded cycles, got ${totalNewCycles}`);
});

it("polls during disconnection and wakes on inserts after reconnect", async (ctx) => {
  const listener = await listen(ctx);
  const { state, completions } = startWorker(ctx, listener);
  await until(() => state.cycles >= 1);
  const killed = await app.pool.query(`
    select pg_terminate_backend(pid) as ok from pg_stat_activity
    where datname = current_database() and application_name = 'archway-connections-wakeup'`);
  assert.deepEqual(killed.rows, [{ ok: true }]);
  await until(() => !listener.connected);
  const cycles = state.cycles;
  await until(() => state.cycles > cycles);
  await enqueue(ids[0]);
  await until(() => completions.length === 1);
  assert.equal(listener.notificationsReceived, 0);
  assert.equal(app.vendor.received.get(ids[0]), 1);
  await until(() => listener.connected && listener.reconnects > 0);
  const reconnectedAt = state.cycles;
  await until(() => state.cycles >= reconnectedAt + 2);
  await sleep(270);
  const committed = await enqueue(ids[1]);
  await until(() => completions.length === 2, 1000);
  assert.ok(completions[1]! - committed < 500);
  assert.equal(listener.notificationsReceived, 1);
  assert.equal(app.vendor.received.get(ids[1]), 1);
});

const batch = `
  insert into deliveries (workspace_id, destination_id, event_row_id, event_id, status, trust)
  select workspace_id, $1, id, 'batch_' || n, 'pending', trust
  from events cross join generate_series(1, 50) as n where event_id = $2`;

it("fires once per statement for 50 deliveries", async (ctx) => {
  const listener = await listen(ctx);
  const trigger = await app.pool.query(`
    select (tgtype & 1) = 0 as statement_level from pg_trigger
    where tgrelid = 'deliveries'::regclass and tgname = 'trg_deliveries_notify_enqueued'`);
  assert.deepEqual(trigger.rows, [{ statement_level: true }]);
  const wake = listener.waitForWakeup(1000);
  const insert = await app.pool.query(batch, [workspace.dests.good, ids[0]]);
  assert.equal(insert.rowCount, 50);
  assert.equal(await wake, "notified");
  assert.equal(await listener.waitForWakeup(50), "timeout");
  assert.equal(listener.notificationsReceived, 1);
});

it("allows connections_runtime to enqueue under FORCE RLS and sends nothing on rollback", async (ctx) => {
  const listener = await listen(ctx);
  const client = await app.pool.connect();
  try {
    await client.query("begin");
    await client.query(readFileSync(new URL("../../../deploy/single-host/setup-app-role.sql", import.meta.url), "utf8"));
    await client.query("set local role connections_runtime");
    const permissions = await client.query(`
      select has_function_privilege('archway_notify_deliveries_enqueued()', 'EXECUTE') as allowed,
             relforcerowsecurity and row_security_active(oid) as enforced
      from pg_class where oid = 'deliveries'::regclass`);
    assert.deepEqual(permissions.rows, [{ allowed: true, enforced: true }]);
    await client.query("select set_config('archway.workspace_id', $1, true)", [workspace.workspaceId]);
    const insert = await client.query(batch, [workspace.dests.good, ids[0]]);
    assert.equal(insert.rowCount, 50);
  } finally {
    await client.query("rollback");
    client.release();
  }
  assert.equal(await listener.waitForWakeup(50), "timeout");
  assert.equal(listener.notificationsReceived, 0);
});

it("bounds the safety poll and keeps readiness healthy during long idle waits", async (ctx) => {
  const env = { DATABASE_URL: app.runtimeUrl, WORKER_POLL_MS: "250" };
  assert.equal(workerOptionsFromEnv({}).maxIdlePollMs, undefined);
  for (const flag of ["0", "false", "FALSE", "off", "no"]) {
    assert.equal(workerOptionsFromEnv({ ...env, WORKER_LISTEN_NOTIFY: flag }).maxIdlePollMs, undefined);
  }
  assert.equal(workerOptionsFromEnv(env).maxIdlePollMs, 10_000);
  assert.equal(workerOptionsFromEnv({ ...env, WORKER_MAX_IDLE_POLL_MS: "1" }).maxIdlePollMs, 250);
  const opts = workerOptionsFromEnv({ ...env, WORKER_MAX_IDLE_POLL_MS: "99999" });
  assert.equal(opts.maxIdlePollMs, 60_000);
  const state = newWorkerState();
  state.lastCycleAt = new Date(Date.now() - 60_000);
  const server = await startOpsServer(app.deps, state, new Metrics(), { port: 0, ...opts });
  ctx.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const ready = () => fetch(`http://127.0.0.1:${address.port}/readyz`);
  assert.equal((await ready()).status, 200);
  state.lastCycleAt = new Date(Date.now() - 180_000);
  assert.equal((await ready()).status, 503);
});
