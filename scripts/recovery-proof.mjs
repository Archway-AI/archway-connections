import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "../packages/server/test/helpers.ts";
import { runWorkerOnce } from "../packages/server/src/worker.ts";

const admin = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
assert.ok(admin?.hostname === "127.0.0.1" && !admin.password && !admin.search && admin.pathname === "/postgres" && !process.env.TEST_DB_PREFIX,
  "Use a disposable local PostgreSQL test cluster with no password");
const command = promisify(execFile);

// Restore only the delivery plane. The target gets its own migrations and fresh runtime credentials.
async function copyData(origin, target) {
  const tables = ["workspaces", "sources", "destinations", "events", "deliveries", "delivery_log"];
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
