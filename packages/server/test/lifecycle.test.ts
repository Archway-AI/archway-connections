// Data lifecycle (retention, erasure) and alerts.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { MemoryNotifier, SlackWebhookNotifier, evaluateAlerts } from "../src/alerts.ts";
import { deliveries, deliveryLog, destinationRuntime, destinations, erasureReceipts, events } from "../src/db/schema.ts";
import { runWithSystemScope, withWorkspaceScope } from "../src/db/client.ts";
import { inTransaction, type ErasureSink } from "../src/deps.ts";
import { erasePerson, pruneOnce } from "../src/lifecycle.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace, fixtureCredentials } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
let clock: Date | undefined;
const adapters = { fake_marketing: fakeAdapter("fake_marketing", "marketing") };

before(async () => {
  t = await createTestApp({ adapters, now: () => clock ?? new Date(), credentials: fixtureCredentials({ CONNECTIONS_FAKE_MARKETING_TOKEN: "tok_marketing_secret_123" }) });
  w = await seedWorkspace(t, { scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads" }] });
});
after(async () => { await t.drop(); });
beforeEach(async () => {
  await t.db.execute(sql`truncate delivery_log, deliveries, events, erasure_receipts, alert_state, privacy_erasure_tombstones, privacy_erasure_pending_sinks restart identity cascade`);
  await t.db.execute(sql`delete from destination_runtime`);
  await t.db.update(destinations).set({ enabled: true });
  t.deps.erasureSinks = undefined; t.deps.notifier = undefined;
  clock = undefined; t.vendor.requests.length = 0; t.vendor.received.clear();
});

const post = async (id: string, extra: Record<string, unknown> = {}) => { const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: id, ...extra }) }); assert.equal(r.status, 202, r.text); };
const count = async (table: "events" | "deliveries" | "delivery_log") => Number((await t.db.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.raw(table)}`)).rows[0]!.n);
const DAY = 86_400_000;

describe("retention", () => {
  for (const lockDestination of [true, false]) {
    it(`skips an expired dead delivery being requeued under a ${lockDestination ? "destination" : "row"} lock`, async () => {
      await post("race_pending_01");
      await post("race_expired_01");
      await t.db.update(deliveries).set({ status: "dead", updatedAt: new Date(Date.now() - 31 * DAY) });
      await withWorkspaceScope(t.runtimeDb, w.workspaceId, async replay => {
        if (lockDestination) await replay.execute(sql`select id from destinations where id = ${w.dests.ads!} for share`);
        await replay.execute(sql`update deliveries set status = 'pending', updated_at = now() where event_id = 'race_pending_01'`);
        // A separate maintenance connection must skip the busy destination, or just the busy row if its destination is free.
        await runWithSystemScope(() => inTransaction(t.deps, async maintenance => {
          await maintenance.db.execute(sql`set local lock_timeout = '1s'`);
          assert.equal((await pruneOnce(maintenance)).deliveries, lockDestination ? 0 : 1);
        }));
      });
      assert.equal((await pruneOnce(t.deps)).deliveries, lockDestination ? 1 : 0);
      assert.deepEqual(await t.db.select({ eventId: deliveries.eventId, status: deliveries.status }).from(deliveries),
        [{ eventId: "race_pending_01", status: "pending" }]);
    });
  }

  it("prunes by age in batches, keeps what is still being delivered, and never deletes an event that has a delivery", async () => {
    for (const id of ["old_done_0001", "old_pending_01", "new_done_0001", "old_orphan_01"]) await post(id);
    await runWorkerOnce(t.deps);
    const ago = (days: number) => new Date(Date.now() - days * DAY);
    await t.db.update(events).set({ receivedAt: ago(200) }).where(sql`event_id in ('old_done_0001', 'old_pending_01', 'old_orphan_01')`);
    await t.db.update(deliveries).set({ updatedAt: ago(100) }).where(sql`event_id in ('old_done_0001', 'old_orphan_01')`);
    await t.db.update(deliveries).set({ status: "pending", deliveredAt: null, updatedAt: ago(100) }).where(sql`event_id = 'old_pending_01'`);
    await t.db.delete(deliveries).where(sql`event_id = 'old_orphan_01'`); // an old event with no delivery at all
    await t.db.update(deliveryLog).set({ createdAt: ago(100) }).where(sql`event_id <> 'new_done_0001'`);
    const r = await pruneOnce(t.deps, { eventsDays: 90, deliveriesDays: 30, logDays: 30 }, { batch: 1 });
    assert.deepEqual(r, { log: 3, deliveries: 1, events: 2 });
    const left = (await t.db.select({ id: events.eventId }).from(events)).map((e) => e.id).sort();
    assert.deepEqual(left, ["new_done_0001", "old_pending_01"], "the pending delivery keeps its old event");
    assert.equal(await count("deliveries"), 2);
    assert.equal(await count("delivery_log"), 1);
  });
});

describe("erasure", () => {
  const person = { email: "Erase.Me@Example.com" };
  const seedTwo = async () => {
    await post("erase_target_01", { traits: person, identity: { instance_id: "cid_x" } });
    await post("erase_target_02", { identity: { instance_id: "cid_x" } }); // same browser, no email on this event
    await post("erase_other_001", { traits: { email: "keep@example.com" }, identity: { instance_id: "cid_y" } });
  };

  it("deletes the person's events and deliveries (including unfinished ones), keeps everyone else, and writes a receipt with no raw identifier", async () => {
    await seedTwo();
    await runWorkerOnce(t.deps, { limit: 1 }); // one delivered, two still queued
    const r = await erasePerson(t.deps, w.workspaceId, { email: "erase.me@example.com", instance_id: "cid_x" }, "ticket-77");
    assert.equal(r.events_deleted, 2);
    assert.equal(r.status, "completed");
    assert.deepEqual((await t.db.select({ id: events.eventId }).from(events)).map((e) => e.id), ["erase_other_001"]);
    assert.equal(await count("deliveries"), 1);
    const [rec] = await t.db.select().from(erasureReceipts);
    const dump = JSON.stringify(rec);
    for (const raw of ["erase.me", "Erase.Me", "cid_x", "@example.com"]) assert.ok(!dump.includes(raw), `${raw} is in the receipt`);
    assert.equal(rec!.reference, "ticket-77");
    assert.equal(rec!.keyHashes.length, 2);
    assert.ok(rec!.keyHashes.every((h) => /^[a-f0-9]{64}$/.test(h)));
    await runWorkerOnce(t.deps);
    assert.ok(!t.vendor.received.has("erase_target_01") || t.vendor.received.get("erase_target_01") === 1, "no send after the erasure");
    assert.equal(t.vendor.received.get("erase_target_02") ?? 0, 0);
  });

  it("a row that a worker is sending when the erasure runs: the late finish writes nothing, and the receipt says it was in flight", async () => {
    await post("erase_inflight_1", { traits: person });
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const slow = { ...t.deps, fetch: (async (...a: Parameters<typeof fetch>) => { await gate; return t.vendor.fetch(...a); }) as typeof fetch };
    const sending = runWorkerOnce(slow);
    await new Promise((res) => setTimeout(res, 150));
    const r = await erasePerson(t.deps, w.workspaceId, person);
    assert.equal(r.in_flight_cancelled, 1);
    release();
    const result = await sending;
    assert.equal(result.delivered, 0, "the late finish found no row");
    assert.equal(await count("deliveries"), 0);
    assert.equal(await count("delivery_log"), 0);
  });

  it("asks every sink with the person's keys; a failing sink makes the receipt partial and a repeat finishes it", async () => {
    await seedTwo();
    const seen: string[][] = [];
    let fail = true;
    const sink: ErasureSink = { name: "clickhouse", async erase(i) { seen.push(i.personKeys); if (fail) throw new Error("clickhouse unreachable"); } };
    t.deps.erasureSinks = [sink];
    const first = await erasePerson(t.deps, w.workspaceId, person);
    assert.equal(first.status, "partial");
    assert.equal(first.sinks.clickhouse!.ok, false);
    assert.equal(first.events_deleted, 1);
    fail = false;
    const again = await erasePerson(t.deps, w.workspaceId, person);
    assert.equal(again.status, "completed");
    assert.equal(again.events_deleted, 0, "Postgres had nothing left; only the sink ran again");
    assert.ok(seen[0]!.some((k) => k.startsWith("em:")) && !seen[0]!.join(" ").includes("example.com"));
  });

  it("keeps an absent sink pending until it confirms the original event scope", async () => {
    await seedTwo();
    const attempts: Parameters<ErasureSink["erase"]>[0][] = [];
    const sink: ErasureSink = { name: "archive", async erase(input) {
      attempts.push(input);
      if (attempts.length === 1) throw new Error("unreachable");
    } };
    const erase = (...sinks: ErasureSink[]) => erasePerson({ ...t.deps, erasureSinks: sinks }, w.workspaceId, person);
    assert.equal((await erase(sink)).status, "partial");
    assert.equal((await erase()).status, "partial");
    const other = await erase({ name: "other", async erase() {} });
    assert.equal(other.status, "partial");
    assert.deepEqual(other.sinks.archive, { ok: false, error: "erasure_sink_not_configured" });
    const result = await erase(sink);
    assert.equal(result.status, "completed");
    assert.equal(result.events_deleted, 0);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0]!.eventIds.length, 1);
    assert.deepEqual(attempts[1], attempts[0]);
    assert.equal((await t.pool.query("select * from privacy_erasure_pending_sinks")).rowCount, 0);
  });

  it("is an admin endpoint: refuses an empty subject, erases, and lists receipts without identifiers", async () => {
    await seedTwo();
    assert.equal((await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, { admin: true, body: {} })).status, 400);
    assert.equal((await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, { body: { email: "x@y.com" } })).status, 401);
    const r = await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, { admin: true, body: { email: "erase.me@example.com", reference: "REQ-1" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.events_deleted, 1);
    const list = await t.call("GET", `/admin/v1/workspaces/${w.slug}/erasures`, { admin: true });
    assert.equal(list.json.length, 1);
    assert.ok(!list.text.includes("erase.me"));
  });

  it("email-only erasure preserves unrelated co-occurring browser instance keys while erasing legacy padded aliases of the requested subject", async () => {
    await post("shared_browser_1", { traits: { email: "alice@example.com" }, identity: { instance_id: "cid_shared" } });
    await post("shared_browser_2", { traits: { email: "bob@example.com" }, identity: { instance_id: "cid_shared" } });
    await t.db.execute(sql`
      INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at, updated_at)
      VALUES
        (${w.workspaceId}::uuid, 'iid:cid_shared', 'denied', now(), now()),
        (${w.workspaceId}::uuid, 'iid: cid_legacy_1 ', 'denied', now(), now())
    `);
    await post("legacy_padded_1", { identity: { instance_id: "cid_legacy_1" } });
    await t.db.execute(sql`
      UPDATE events SET person_keys = ARRAY['iid: cid_legacy_1 ']::text[]
      WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = 'legacy_padded_1'
    `);

    // Email-only erasure of Alice must NOT erase Bob's event or the shared browser's withdrawal.
    const r1 = await erasePerson(t.deps, w.workspaceId, { email: "alice@example.com" });
    assert.equal(r1.events_deleted, 1);
    const remainingIds = (await t.db.select({ id: events.eventId }).from(events)).map((e) => e.id).sort();
    assert.deepEqual(remainingIds, ["legacy_padded_1", "shared_browser_2"]);
    const sharedW = await t.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM consent_withdrawals WHERE workspace_id = ${w.workspaceId}::uuid AND person_key = 'iid:cid_shared'
    `);
    assert.equal(sharedW.rows[0]!.n, 1, "unrelated co-occurring browser withdrawal must remain intact");

    // Erasing by trimmed instance_id must delete historical whitespace-padded event and consent withdrawal.
    const r2 = await erasePerson(t.deps, w.workspaceId, { instance_id: "cid_legacy_1" });
    assert.equal(r2.events_deleted, 1);
    const legacyW = await t.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM consent_withdrawals WHERE workspace_id = ${w.workspaceId}::uuid AND person_key = 'iid: cid_legacy_1 '
    `);
    assert.equal(legacyW.rows[0]!.n, 0, "legacy padded consent withdrawal must be deleted");
  });
});

describe("alerts", () => {
  const prepare = async () => {
    const d = w.dests.ads!;
    await t.db.insert(destinationRuntime).values({ destinationId: d, breakerState: "open", openUntil: new Date(Date.now() + 60_000) });
    for (let i = 0; i < 3; i++) await post(`alert_event_0${i}`);
    await t.db.update(deliveries).set({ status: "dead" }).where(sql`event_id = 'alert_event_00'`);
    await t.db.update(deliveries).set({ nextAttemptAt: new Date(Date.now() - 20 * 60_000) }).where(sql`status = 'pending'`);
  };

  it("fires for an open breaker, dead letters and lag, once per cooldown, and again after it", async () => {
    const n = new MemoryNotifier();
    t.deps.notifier = n;
    await prepare();
    const cfg = { lagSeconds: 300, deadLetters: 1, cooldownMs: 60_000 };
    const first = await evaluateAlerts(t.deps, cfg);
    assert.deepEqual(first.map((a) => a.kind).sort(), ["breaker_open", "dead_letters", "lag"]);
    assert.equal((await evaluateAlerts(t.deps, cfg)).length, 0, "in cooldown");
    clock = new Date(Date.now() + 61_000);
    assert.equal((await evaluateAlerts(t.deps, cfg)).length, 3, "after the cooldown it repeats");
    assert.ok(n.alerts.every((a) => a.message.includes("ads") && !/@|shopper/.test(a.message)));
  });

  it("two evaluators at once send each alert once", async () => {
    const n = new MemoryNotifier();
    t.deps.notifier = n;
    await prepare();
    await Promise.all([evaluateAlerts(t.deps), evaluateAlerts(t.deps), evaluateAlerts(t.deps)]);
    assert.equal(n.alerts.length, 3);
  });

  it("a notifier that fails releases the claim so the next evaluation retries", async () => {
    let calls = 0;
    t.deps.notifier = { async notify() { if (++calls <= 3) throw new Error("slack down"); } };
    await prepare();
    assert.equal((await evaluateAlerts(t.deps)).length, 0);
    assert.equal((await evaluateAlerts(t.deps)).length, 3);
  });

  it("the Slack notifier posts one text message to the webhook and fails on a non-2xx answer", async () => {
    const posts: { url: string; body: string }[] = [];
    let status = 200;
    const fake = (async (url: string, init: RequestInit) => { posts.push({ url, body: String(init.body) }); return new Response("ok", { status }); }) as unknown as typeof fetch;
    const slack = new SlackWebhookNotifier("https://hooks.slack.test/services/T/B/secret", fake);
    const alert = { kind: "lag" as const, destinationId: "d", destination: "ads", type: "meta", message: "delivery lag 20 min for ads (meta)", value: 1200, at: new Date() };
    await slack.notify(alert);
    assert.equal(JSON.parse(posts[0]!.body).text, "[connections] delivery lag 20 min for ads (meta)");
    status = 500;
    await assert.rejects(() => slack.notify(alert), /slack webhook answered 500/);
  });
});
