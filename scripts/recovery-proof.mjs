import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import test from "node:test";
import { httpError, request } from "@archwayai/connections-sdk";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "../packages/server/test/helpers.ts";
import { setup as setupWarehouse } from "../packages/server/test/retl-studio-fixture.ts";
import { runDueRetlSyncs } from "../packages/server/src/retl/scheduler.ts";
import { runWorkerOnce } from "../packages/server/src/worker.ts";

const admin = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
assert.ok(admin?.hostname === "127.0.0.1" && !admin.password && !admin.search && admin.pathname === "/postgres" && !process.env.TEST_DB_PREFIX,
  "Use a disposable local PostgreSQL test cluster with no password");
const command = promisify(execFile);

// The target gets its own migrations and fresh runtime credentials.
async function copyData(origin, target, records = ["events", "deliveries", "delivery_log"]) {
  const tables = ["workspaces", "sources", "destinations", ...records];
  const { stdout } = await command("pg_dump", [
    "--data-only", "--format=custom", "--no-password", "--no-owner", "--no-acl", ...tables.map(t => "--table=public." + t), origin.url,
  ], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 });
  const restore = command("pg_restore", ["--dbname", target.url, "--exit-on-error", "--single-transaction", "--no-password"]);
  restore.child.stdin.end(stdout);
  await restore;
  for (const table of tables) {
    const counts = await Promise.all([origin, target].map(async t =>
      (await t.pool.query("SELECT count(*)::int AS n FROM public." + table)).rows[0].n));
    assert.equal(counts[0], counts[1], table);
  }
}

test("restore one writer and retry only the throttled and corrected records", async t => {
  const start = Date.parse("2026-12-06T12:00:00Z");
  let now = start;
  let repaired = false;
  const batches = [];
  const received = new Map();
  const corrected = ["restore_00001", "restore_00002"];
  const throttled = "restore_00003";
  const uncertain = "restore_unknown";
  let active = "primary";
  async function open(region) {
    const adapter = fakeAdapter("fake_marketing", "marketing", { maxBatchSize: 100, requestsPerSecond: 100 }, {
      idempotent: item => item.eventId !== uncertain,
    });
    adapter.send = async (items, ctx) => {
      assert.equal(active, region);
      assert.ok(ctx.credentials.token === region);
      batches.push(items.map(i => i.eventId));
      return { http: [], outcomes: items.map(({ eventId }) => {
        if (eventId === throttled && now === start) return { ok: false, error: { status: 429, message: "limited", retryAfterMs: 1000 } };
        if (corrected.includes(eventId) && !repaired) return { ok: false, error: { status: 400, message: "invalid" } };
        received.set(eventId, (received.get(eventId) ?? 0) + 1);
        if (eventId === uncertain) return { ok: false, error: { network: true, ambiguous: true, message: "reply lost" } };
        return { ok: true };
      }) };
    };
    const app = await createTestApp({ now: () => new Date(now), adapters: { fake_marketing: adapter },
      credentials: { get: async () => ({ token: region }) } });
    t.after(() => app.drop());
    return app;
  }
  const origin = await open("primary");
  const w = await seedWorkspace(origin, { scope: "marketing", destinations: [{ name: "marketing", type: "fake_marketing" }] });
  const post = async ids => {
    const result = await origin.call("POST", "/v1/batch", { key: w.writeKey,
      body: { batch: ids.map(event_id => evt({ event_id, occurred_at: new Date(now).toISOString() })) } });
    assert.equal(result.status, 202);
  };
  await post([uncertain]);
  assert.equal((await runWorkerOnce(origin.deps)).maybe_delivered, 1);
  await post(Array.from({ length: 100 }, (_, i) => "restore_" + String(i + 1).padStart(5, "0")));
  const first = await runWorkerOnce(origin.deps, { limit: 100 });
  assert.deepEqual([first.delivered, first.dropped + first.dead, first.retried], [97, 2, 1]);
  assert.equal(batches[1].length, 100);
  t.diagnostic("One ambiguous receipt isolated. Next batch delivered 97, rejected two and deferred one.");
  active = "offline";
  const replica = await open("restored");
  await copyData(origin, replica);
  now += 60_000;
  active = "restored";
  const retry = await runWorkerOnce(replica.deps);
  assert.equal(retry.delivered, 1);
  assert.deepEqual(batches.at(-1), [throttled]);
  repaired = true;
  const replay = await replica.call("POST", "/admin/v1/workspaces/shop/destinations/" + w.dests.marketing + "/replay", {
    admin: true, body: { from: "2026-12-06T00:00:00Z", to: "2026-12-07T00:00:00Z", mode: "failed" },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.requeued, 2);
  assert.equal((await runWorkerOnce(replica.deps)).delivered, 2);
  assert.deepEqual(batches.at(-1).sort(), corrected);
  assert.equal((await runWorkerOnce(replica.deps)).claimed, 0);
  assert.equal(received.size, 101);
  assert.ok([...received.values()].every(n => n === 1));
  assert.equal(batches.length, 4);
  t.diagnostic("Restored six PostgreSQL tables. Switched test credentials. One automatic retry, two corrected replays, 101 distinct synthetic receipts with no doubles.");
});

test("restore a lost HTTP acknowledgement and settle only the verified unkeyed receipt", async t => {
  let now = Date.parse("2026-12-06T12:00:00Z");
  const attempts = [];
  const effects = [];
  const receiver = createServer(async (req, res) => {
    const account = req.url.slice(1);
    if (req.method === "GET") {
      const receipts = effects.filter(e => e.account === account && e.visibleAt <= now);
      return res.end(JSON.stringify(receipts.map(({ receipt, action }) => ({ receipt, action }))));
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const key = req.headers["idempotency-key"];
    const action = JSON.parse(body);
    attempts.push({ account, key, action });
    const prior = key && effects.find(e => e.account === account && e.key === key);
    if (prior) return res.end(JSON.stringify({ receipt: prior.receipt }));
    // Every unkeyed POST commits a new effect. Lose the acknowledgement before sending any headers.
    effects.push({ account, key, action, receipt: "receipt-" + effects.length, visibleAt: now + 120_000 });
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  t.after(() => {
    receiver.close();
    receiver.closeAllConnections();
  });
  const url = account => `http://127.0.0.1:${receiver.address().port}/${account}`;
  const readback = async account => {
    const res = await fetch(url(account), { redirect: "error", signal: AbortSignal.timeout(2000) });
    assert.equal(res.status, 200);
    return res.json();
  };
  const keyed = "metric_keyed";
  const unkeyed = "increment_unkeyed";
  async function open() {
    const adapter = fakeAdapter("fake_marketing", "marketing", { maxBatchSize: 1, requestsPerSecond: 100 }, {
      idempotent: item => item.eventId === keyed,
    });
    adapter.send = async ([item], ctx) => {
      const metric = item.eventId === keyed;
      const result = await request({
        fetch: ctx.fetch, method: "POST", url: url(ctx.credentials.token),
        headers: metric ? { "Idempotency-Key": item.eventId } : {},
        json: metric ? "metric" : "increment", summary: {}, timeoutMs: 500,
      });
      const outcome = result.status === 200 ? { ok: true } : { ok: false, error: result.error ?? httpError(result) };
      return { http: [result.record], outcomes: [outcome] };
    };
    const app = await createTestApp({
      now: () => new Date(now), adapters: { fake_marketing: adapter }, fetch,
      credentials: { get: async ({ workspaceId }) => ({ token: workspaceId }) },
    });
    t.after(() => app.drop());
    return app;
  }
  const origin = await open();
  async function send(slug, ids) {
    const w = await seedWorkspace(origin, { slug, scope: "marketing", destinations: [{ name: "marketing", type: "fake_marketing" }] });
    const result = await origin.call("POST", "/v1/batch", { key: w.writeKey, body: { batch: ids.map(event_id => evt({ event_id })) } });
    assert.equal(result.status, 202);
    return w;
  }
  const shop = await send("shop", [unkeyed, keyed]);
  const other = await send("other", [unkeyed]);
  const first = await runWorkerOnce(origin.deps);
  assert.deepEqual([first.maybe_delivered, first.retried, first.delivered], [2, 1, 0]);
  assert.equal(effects.length, 3);
  assert.equal(attempts.length, 3);
  const replica = await open();
  await copyData(origin, replica);
  const deliveries = async () => (await replica.pool.query(
    "SELECT id, workspace_id, event_id, status, attempts FROM deliveries ORDER BY id",
  )).rows;
  const restored = await deliveries();
  const uncertain = restored.find(d => d.workspace_id === shop.workspaceId && d.event_id === unkeyed);
  const foreign = restored.find(d => d.workspace_id === other.workspaceId);
  const pending = restored.find(d => d.workspace_id === shop.workspaceId && d.event_id === keyed);
  assert.equal(restored.length, 3);
  for (const row of [uncertain, foreign, pending]) {
    assert.equal(row.attempts, 1);
    assert.equal(row.status, row === pending ? "pending" : "maybe_delivered");
  }
  const history = async () => (await replica.pool.query(
    "SELECT delivery_id, attempt, outcome, error FROM delivery_log ORDER BY id",
  )).rows;
  const lost = await history();
  assert.equal(lost.length, 3);
  for (const delivery of restored) {
    const row = lost.find(entry => entry.delivery_id === delivery.id);
    assert.match(row.error, /TimeoutError/);
    assert.equal(row.attempt, 1);
    assert.equal(row.outcome, delivery === pending ? "retry" : "maybe_delivered");
  }
  now += 60_000;
  assert.deepEqual(await readback(shop.workspaceId), []);
  const retry = await runWorkerOnce(replica.deps);
  assert.deepEqual([retry.claimed, retry.delivered], [1, 1]);
  const path = (workspace, destination) => `/admin/v1/workspaces/${workspace}/destinations/${destination}`;
  const destination = path(shop.workspaceId, shop.dests.marketing);
  const replay = await replica.call("POST", destination + "/replay", {
    admin: true, body: { from: "2026-12-06T00:00:00Z", to: "2026-12-07T00:00:00Z", mode: "failed" },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.requeued, 0);
  assert.equal((await runWorkerOnce(replica.deps)).claimed, 0);
  assert.deepEqual((await deliveries()).filter(d => d.event_id === unkeyed), restored.filter(d => d.event_id === unkeyed));
  t.diagnostic("Three loopback POSTs committed before SDK timeouts. Restored two uncertain writes. Only the keyed metric retried while receipt lookup was empty.");

  now += 60_000;
  const receipts = await readback(shop.workspaceId);
  assert.deepEqual(receipts.map(r => r.action).sort(), ["increment", "metric"]);
  const verified = receipts.find(r => r.action === "increment");
  assert.equal(verified.receipt, effects.find(e => e.account === shop.workspaceId && e.action === "increment").receipt);
  const reason = "Verified " + verified.receipt;
  const settle = dest => replica.call("POST", dest + "/settle-ambiguous", {
    admin: true, body: { resolution: "delivered", delivery_ids: [uncertain.id], reason },
  });
  assert.equal((await settle(path(other.workspaceId, shop.dests.marketing))).status, 404);
  const wrongTenant = await settle(path(other.workspaceId, other.dests.marketing));
  assert.equal(wrongTenant.status, 200);
  assert.equal(wrongTenant.json.settled, 0);
  assert.equal(wrongTenant.json.remaining_maybe_delivered, 1);
  for (const count of [1, 0]) {
    const result = await settle(destination);
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { destination_id: shop.dests.marketing, resolution: "delivered", settled: count, remaining_maybe_delivered: 0 });
  }
  assert.equal((await runWorkerOnce(replica.deps)).claimed, 0);
  const final = await deliveries();
  assert.equal(final.length, 3);
  assert.deepEqual(final.find(d => d.id === pending.id), { ...pending, status: "delivered", attempts: 2 });
  assert.deepEqual(final.find(d => d.id === uncertain.id), { ...uncertain, status: "delivered" });
  assert.deepEqual(final.find(d => d.id === foreign.id), foreign);
  assert.deepEqual(await history(), [
    ...lost,
    { delivery_id: pending.id, attempt: 2, outcome: "delivered", error: null },
    { delivery_id: uncertain.id, attempt: 1, outcome: "delivered", error: reason },
  ]);
  const metric = { account: shop.workspaceId, key: keyed, action: "metric" };
  assert.deepEqual(attempts.filter(a => a.action === "metric"), [metric, metric]);
  for (const account of [shop.workspaceId, other.workspaceId]) {
    assert.deepEqual(attempts.filter(a => a.account === account && a.action === "increment"), [{ account, key: undefined, action: "increment" }]);
  }
  assert.equal(attempts.length, 4);
  assert.equal(effects.length, 3);
  t.diagnostic("Four attempts, three effects. Delayed readback verified one unkeyed receipt. Settlement logged once. The other workspace retained its uncertain delivery.");
});

test("restore an acknowledged custom reset, execute once and retain the request order", async t => {
  const { t: origin, id, call, server, now } = await setupWarehouse(t);
  await origin.pool.query("update retl_syncs set schedule_minutes = null where id = $1", [id]);
  const status = instance => call("author", "/triggers?sync_id=" + id, undefined, instance);
  const { revision } = (await status()).json;
  const reset = { sync_id: id, mode: "reset_cdc", revision, request_id: randomUUID(), confirm: true };
  const original = await call("author", "/triggers", reset);
  assert.equal(original.status, 202);
  const replica = await createTestApp({ adapters: origin.deps.adapters, now: () => now });
  t.after(() => replica.drop());
  assert.notEqual(replica.url, origin.url);
  await copyData(origin, replica, ["retl_syncs", "retl_sync_state", "retl_sync_runs", "retl_sync_triggers"]);
  const standby = server(false, replica.deps);
  assert.deepEqual((await status(standby)).json, original.json);
  const replay = () => call("author", "/triggers", reset, standby);
  assert.equal((await replay()).status, 200);
  let queries = 0;
  const poll = () => runDueRetlSyncs(replica.deps, {
    driver: { async query() {
      queries++;
      return [{ id: "private_customer", email: "synthetic@example.test", scope: "marketing" }];
    } },
  });
  const polls = await Promise.all([poll(), poll()]);
  assert.equal(polls.reduce((sum, p) => sum + p.executed, 0), 1);
  assert.equal(queries, 1);
  const complete = (await status(standby)).json;
  assert.equal(complete.request.status, "completed");
  assert.deepEqual((await replay()).json, complete);
  assert.equal((await poll()).checked, 0);
  const next = { ...reset, request_id: randomUUID(), mode: "incremental" };
  assert.equal((await call("author", "/triggers", next, standby)).status, 202);
  assert.equal((await status(standby)).json.request.id, next.request_id);
  const delta = await poll();
  assert.equal(delta.results[0].unchanged, 1);
  assert.equal(queries, 2);
  assert.equal((await replica.pool.query("select 1 from deliveries")).rowCount, 0);
  const order = await replica.pool.query("select request_id from retl_sync_triggers order by position");
  assert.deepEqual(order.rows.map(row => row.request_id), [reset.request_id, next.request_id]);
  t.diagnostic("Restored the queue, replayed before and after execution, then accepted a new request. Two reads, no deliveries.");
});

test("restore a deleted warehouse sync's receipt without restarting work or losing its disabled route", async t => {
  const { t: origin, id, call, sync, server, base, now } = await setupWarehouse(t);
  const paused = await call("author", "/klaviyo", { action: "pause", id, revision: (await sync()).klaviyo_test_revision });
  assert.equal(paused.status, 200);
  const path = "/syncs/" + id + "/retirement";
  const review = await call("author", path);
  assert.equal(review.status, 200);
  const { revision, impact } = review.json;
  const confirm = (app, actor) => app.request(base + path, {
    method: "DELETE", headers: { authorization: "Bearer " + actor, "content-type": "application/json" },
    body: JSON.stringify({ revision, confirm: true }),
  });
  const sent = await confirm(server(), "author");
  assert.equal(sent.status, 200);
  await sent.body.cancel();
  const replica = await createTestApp({ adapters: origin.deps.adapters, now: () => now });
  t.after(() => replica.drop());
  assert.notEqual(replica.url, origin.url);
  await copyData(origin, replica, ["retl_syncs", "retl_sync_state", "retl_sync_retirements"]);
  const standby = server(false, replica.deps);
  assert.equal((await call("author", path, undefined, standby)).status, 404);
  assert.equal((await confirm(standby, "reviewer")).status, 409);
  const replay = await confirm(standby, "author");
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { deleted: true, sync_id: id, revision, impact });
  assert.equal((await runDueRetlSyncs(replica.deps)).checked, 0);
  const bindings = await replica.pool.query(`
    select d.enabled, s.disabled_at is not null as disabled
    from retl_sync_retirements r join sources s on r.source_id = s.id
    join destinations d on d.id = r.destination_id where r.sync_id = $1
  `, [id]);
  assert.deepEqual(bindings.rows, [{ enabled: false, disabled: true }]);
  assert.equal((await replica.pool.query("select count(*)::int n from retl_sync_state")).rows[0].n, 0);
  t.diagnostic("A fresh database returned the original receipt only to its operator. No checkpoint, scheduled work or active route.");
});
