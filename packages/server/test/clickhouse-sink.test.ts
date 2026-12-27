// The ClickHouse sinks against a real ClickHouse (TEST_CLICKHOUSE_URL, default the compose port) and real Postgres. Skipped, with the reason, when ClickHouse is not reachable.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { clickhouseAdapter, chQuery, chRows } from "@archwayai/connections-destinations";
import { createTestClickHouse, SKIP_MESSAGE } from "@archwayai/connections-destinations/clickhouse/testing";
import { personKeysOf } from "@archwayai/connections-spec";
import { backfillEvents } from "../src/sinks/backfill.ts";
import { clickHouseErasureSink } from "../src/config.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { clickHouseWatermark, eraseFromClickHouse, eraseWorkspaceFromClickHouse, exportDeliveryLog } from "../src/sinks/clickhouse-log.ts";
import { deliveries, deliveryLog } from "../src/db/schema.ts";
import { drain } from "../src/worker.ts";
import { createTestApp, seedWorkspace, fixtureCredentials } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const ch = await createTestClickHouse();
// Its own database: delivery_log ids restart at 1 in every Postgres test database, so two suites must not share one ClickHouse delivery_log.
const ch2 = await createTestClickHouse();
const EMAIL = "sarah.mason@example.com";
const PHONE = "+15005550006";

describe("clickhouse sinks", { skip: ch ? false : SKIP_MESSAGE }, () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  const target = ch!.target;
  const count = async (sql: string) => Number((await chRows(target, sql))[0]![0]);
  const track = async (events: Record<string, unknown>[], key = w.writeKey) => {
    const r = await t.call("POST", "/v1/batch", { key, body: { events } });
    assert.equal(r.status, 202, r.text);
  };
  const e = (id: string, scope: string, over: Record<string, unknown> = {}) => ({
    event_id: id, event_name: "page_view", occurred_at: "2026-12-02T10:00:00Z", identity: { instance_id: "cid_main", user_id: "cust_main" },
    traits: { email: EMAIL, phone: PHONE, first_name: "Sarah" }, context: { ip: "203.0.113.9", page_url: "https://shop.example.com/" }, consent: { scope }, ...over,
  });

  before(async () => {
    t = await createTestApp();
    w = await seedWorkspace(t);
  });
  after(async () => {
    await t.drop();
    await ch!.drop();
  });

  describe("backfill", () => {
    before(async () => {
      // A December withdrawal also blocks that person's November history. Keep a separate eligible control.
      const withdrawn = { identity: { instance_id: "cid_withdrawn", user_id: "cust_withdrawn" }, traits: {} };
      await track([
        e("evt_bf_marketing", "marketing", { integrations: { All: false, ClickHouse: true } }),
        e("evt_bf_all_off", "marketing", { integrations: { All: false } }),
        e("evt_bf_ch_off", "marketing", { integrations: { ClickHouse: false } }),
        e("evt_bf_analytics", "analytics"), e("evt_bf_unknown", "unknown", withdrawn),
        e("evt_bf_denied", "denied", withdrawn),
        e("evt_bf_nov_withdrawn", "analytics", { ...withdrawn, occurred_at: "2026-11-10T10:00:00Z" }),
        e("evt_bf_nov", "analytics", { occurred_at: "2026-11-10T10:00:00Z" }),
      ]);
    });
    const finalIds = async () => (await chRows(target, "SELECT event_id FROM events FINAL ORDER BY event_id")).map((r) => r[0]);

    it("honors consent and Segment destination opt-outs while omitting raw personal data", async () => {
      const r = await backfillEvents(t.db, target, { workspaceId: w.workspaceId });
      assert.equal(r.read, 8);
      assert.equal(r.skippedConsent, 3);
      assert.equal(r.sent, 3);
      assert.equal(r.skippedIntegration, 2);
      assert.deepEqual(await finalIds(), ["evt_bf_analytics", "evt_bf_marketing", "evt_bf_nov"]);
      const stored = await chQuery(target, "SELECT * FROM events FORMAT TSVRaw");
      for (const v of [EMAIL, PHONE, "Sarah", "203.0.113.9"]) assert.ok(!stored.includes(v), `${v} reached ClickHouse`);
      assert.equal(await count("SELECT count() FROM events WHERE event_id IN ('evt_bf_unknown', 'evt_bf_denied', 'evt_bf_nov_withdrawn')"), 0);
      assert.equal(await count(`SELECT count() FROM events WHERE workspace_id = '${w.workspaceId}' AND has(person_keys, 'uid:cust_main') AND consent_scope IN ('analytics', 'marketing')`), 3);
    });

    it("running it again, with the same batch size or another, gives the same rows after merge, and the identical batch is dropped before it", async () => {
      const before = await count("SELECT count() FROM events");
      await backfillEvents(t.db, target, { workspaceId: w.workspaceId });
      assert.equal(await count("SELECT count() FROM events"), before, "an identical batch is deduplicated by its token");
      const finalBefore = await count("SELECT count() FROM events FINAL");
      await backfillEvents(t.db, target, { workspaceId: w.workspaceId, batchSize: 1 });
      await backfillEvents(t.db, target, { workspaceId: w.workspaceId, batchSize: 2 });
      assert.equal(await count("SELECT count() FROM events FINAL"), finalBefore);
      assert.equal(finalBefore, 3);
      await chQuery(target, "OPTIMIZE TABLE events FINAL");
      assert.equal(await count("SELECT count() FROM events"), 3, "after a merge there is one physical row per event");
    });

    it("--from and --to select by occurred_at", async () => {
      const r = await backfillEvents(t.db, target, { workspaceId: w.workspaceId, from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-12-01T00:00:00Z") });
      assert.deepEqual([r.read, r.skippedConsent, r.sent], [2, 1, 1]);
    });

    it("another workspace's events are not read", async () => {
      const r = await backfillEvents(t.db, target, { workspaceId: randomUUID() });
      assert.equal(r.read, 0);
    });

    it("a failed insert stops the run with a message that says to re-run, and leaves nothing half written", async () => {
      await assert.rejects(backfillEvents(t.db, target, { workspaceId: w.workspaceId, table: "no_such_table" }), /re-run to continue: HTTP 404/);
    });
  });

  describe("delivery log export", () => {
    const old = new Date(Date.now() - 3_600_000);
    const row = (eventId: string, createdAt = old) => ({ workspaceId: w.workspaceId, destinationId: randomUUID(), deliveryId: randomUUID(), eventId, attempt: 1, outcome: "delivered" as const, http: [{ method: "POST", status: 200 }], responseStatus: 200, durationMs: 12, createdAt });

    it("copies from the watermark in batches, resumes after an interrupted run, and a re-run changes nothing", async () => {
      assert.equal(await clickHouseWatermark(target), 0);
      const inserted = await t.db.insert(deliveryLog).values(["a", "b", "c", "d", "e"].map((x) => row(`evt_log_${x}`))).returning({ id: deliveryLog.id });
      const ids = inserted.map((r) => r.id).sort((a, b) => a - b);
      // An interrupted run: one batch of two lands, then the process dies.
      const first = await exportDeliveryLog(t.db, target, { batchSize: 2, maxBatches: 1 });
      assert.deepEqual([first.exported, first.lastId], [2, ids[1]]);
      assert.equal(await clickHouseWatermark(target), ids[1], "the watermark is read back from ClickHouse");
      // The next run resumes after id 2 and finishes.
      const second = await exportDeliveryLog(t.db, target, { batchSize: 2 });
      assert.deepEqual([second.fromId, second.exported, second.lastId], [ids[1], 3, ids[4]]);
      assert.equal(await count("SELECT count() FROM delivery_log FINAL"), 5);
      // Nothing new: nothing sent.
      const third = await exportDeliveryLog(t.db, target, {});
      assert.equal(third.exported, 0);
      // Re-copying everything is idempotent.
      await exportDeliveryLog(t.db, target, { fromId: 0, batchSize: 3 });
      assert.equal(await count("SELECT count() FROM delivery_log FINAL"), 5);
      await chQuery(target, "OPTIMIZE TABLE delivery_log FINAL");
      assert.equal(await count("SELECT count() FROM delivery_log"), 5);
      const copied = (await chRows(target, "SELECT event_id, outcome, response_status, duration_ms, http FROM delivery_log WHERE event_id = 'evt_log_a'"))[0]!;
      assert.deepEqual(copied, ["evt_log_a", "delivered", "200", "12", '[{"method":"POST","status":200}]']);
    });

    it("stops at a row that has not settled instead of skipping past it", async () => {
      const [late] = await t.db.insert(deliveryLog).values(row("evt_log_late", new Date())).returning({ id: deliveryLog.id });
      await t.db.insert(deliveryLog).values(row("evt_log_after"));
      const r = await exportDeliveryLog(t.db, target, {});
      assert.equal(r.exported, 0, "the old row after the unsettled one waits for it");
      const later = await exportDeliveryLog(t.db, target, { settleMs: 0 });
      assert.equal(later.exported, 2);
      assert.equal(later.fromId < late!.id, true);
    });
  });

  describe("erasure", () => {
    const personA = { email: "erase.me@example.com", user_id: "o'brien\\x", instance_id: "cid_erase" };
    it("deletes one person's events and their delivery log rows, and the rows are gone when it returns", async () => {
      await track([
        e("evt_er_a1", "analytics", { traits: { email: personA.email }, identity: { user_id: personA.user_id, instance_id: personA.instance_id } }),
        e("evt_er_a2", "marketing", { traits: {}, identity: { instance_id: personA.instance_id } }),
        e("evt_er_b1", "analytics", { traits: { email: "keep.me@example.com" }, identity: { user_id: "cust_keep", instance_id: "cid_keep" } }),
        e("evt_er_noid", "analytics", { traits: {}, identity: {} }),
      ]);
      await backfillEvents(t.db, target, { workspaceId: w.workspaceId });
      const mk = (eventId: string) => ({ workspaceId: w.workspaceId, destinationId: randomUUID(), deliveryId: randomUUID(), eventId, attempt: 1, outcome: "delivered" as const, createdAt: new Date(Date.now() - 3_600_000) });
      await t.db.insert(deliveryLog).values(["evt_er_a1", "evt_er_a2", "evt_er_b1", "evt_er_noid"].map(mk));
      await exportDeliveryLog(t.db, target, {});
      assert.equal(await count("SELECT count() FROM events WHERE event_id LIKE 'evt_er_%'"), 4);

      const receipt = await eraseFromClickHouse(target, { workspaceId: w.workspaceId, personKeys: personKeysOf({ email: personA.email, user_id: personA.user_id, instance_id: personA.instance_id }) });
      assert.equal(receipt.events, 2);
      assert.equal(receipt.deliveryLogRows, 2);
      assert.equal(receipt.purged, true);
      assert.equal(await count("SELECT count() FROM events WHERE event_id IN ('evt_er_a1', 'evt_er_a2')"), 0);
      assert.equal(await count("SELECT count() FROM delivery_log WHERE event_id IN ('evt_er_a1', 'evt_er_a2')"), 0);
      // Gone from the disk too, not only hidden from queries.
      assert.equal(await count("SELECT count() FROM events WHERE event_id IN ('evt_er_a1', 'evt_er_a2') SETTINGS apply_deleted_mask = 0"), 0);
      assert.equal(await count("SELECT count() FROM events WHERE event_id IN ('evt_er_b1', 'evt_er_noid')"), 2);
      assert.equal(await count("SELECT count() FROM delivery_log WHERE event_id IN ('evt_er_b1', 'evt_er_noid')"), 2);
    });

    it("an event with no person key is removed by the event ids the caller passes, and a repeat is harmless", async () => {
      const again = await eraseFromClickHouse(target, { workspaceId: w.workspaceId, personKeys: [], eventIds: ["evt_er_noid"] });
      assert.equal(again.events, 1);
      assert.equal(await count("SELECT count() FROM events WHERE event_id = 'evt_er_noid'"), 0);
      assert.equal(await count("SELECT count() FROM delivery_log WHERE event_id = 'evt_er_noid'"), 0);
      const repeat = await eraseFromClickHouse(target, { workspaceId: w.workspaceId, personKeys: [], eventIds: ["evt_er_noid"] });
      assert.equal(repeat.deliveryLogRows, 0);
    });

    it("resolves legacy whitespace-padded iid:/uid: keys in ClickHouse even when retried with only canonical trimmed keys", async () => {
      await chQuery(
        target,
        `INSERT INTO events (workspace_id, event_id, event_name, type, occurred_at, received_at, source, environment, trust, consent_scope, person_keys, version)
         VALUES ('${w.workspaceId}', 'evt_er_ch_legacy_pad', 'page_view', 'page', now64(3), now64(3), 'web', 'production', 1, 'analytics', ['iid: cid_ch_pad_1 '], 1)`,
      );
      assert.equal(await count("SELECT count() FROM events WHERE event_id = 'evt_er_ch_legacy_pad'"), 1);
      const r = await eraseFromClickHouse(target, { workspaceId: w.workspaceId, personKeys: ["iid:cid_ch_pad_1"] });
      assert.equal(r.events, 1);
      assert.equal(await count("SELECT count() FROM events WHERE event_id = 'evt_er_ch_legacy_pad'"), 0);
    });

    it("an erasure through the service wiring passes the deleted event ids, so a ClickHouse row the person keys miss is still erased", async () => {
      await track([e("evt_er_wire", "analytics", { traits: { email: "wire.me@example.com" }, identity: { instance_id: "cid_wire" } })]);
      await backfillEvents(t.db, target, { workspaceId: w.workspaceId });
      // The ClickHouse copy loses its person keys (a copy made by an older export, or by a rule the keys do not follow).
      await chQuery(target, "ALTER TABLE events UPDATE person_keys = [] WHERE event_id = 'evt_er_wire'", { settings: { mutations_sync: 2 } });
      assert.equal(await count("SELECT count() FROM events WHERE event_id = 'evt_er_wire'"), 1);
      const env = { DATABASE_URL: "postgres://unused", CLICKHOUSE_URL: target.url, CLICKHOUSE_USER: target.user, CLICKHOUSE_PASSWORD: target.password, CLICKHOUSE_DATABASE: target.database };
      t.deps.erasureSinks = [clickHouseErasureSink(env)];
      try {
        const r = await erasePerson(t.deps, w.workspaceId, { email: "wire.me@example.com" });
        assert.equal(r.status, "completed", JSON.stringify(r.sinks));
      } finally { t.deps.erasureSinks = undefined; }
      assert.equal(await count("SELECT count() FROM events WHERE event_id = 'evt_er_wire'"), 0);
    });

    it("without purge the rows are hidden from queries at once but still on disk until a merge (so the default purge is what makes erasure physical)", async () => {
      await track([e("evt_er_p1", "analytics", { identity: { instance_id: "cid_purge" } })]);
      await backfillEvents(t.db, target, { workspaceId: w.workspaceId });
      const r = await eraseFromClickHouse(target, { workspaceId: w.workspaceId, personKeys: ["iid:cid_purge"], purge: false });
      assert.equal(r.purged, false);
      assert.equal(await count("SELECT count() FROM events WHERE event_id = 'evt_er_p1'"), 0);
      assert.equal(await count("SELECT count() FROM events WHERE event_id = 'evt_er_p1' SETTINGS apply_deleted_mask = 0"), 1);
      await chQuery(target, "ALTER TABLE events APPLY DELETED MASK", { settings: { mutations_sync: 2 } });
      assert.equal(await count("SELECT count() FROM events WHERE event_id = 'evt_er_p1' SETTINGS apply_deleted_mask = 0"), 0);
    });

    it("erases every purchase and refund of an order by its number, and a whole workspace", async () => {
      const workspaceId = randomUUID();
      const other = randomUUID();
      const insert = (ws: string, id: string) => chQuery(target,
        `INSERT INTO events (workspace_id, event_id, event_name, type, occurred_at, received_at, source, environment, trust, consent_scope, person_keys, version)
         VALUES ('${ws}', '${id}', 'purchase', 'track', now64(3), now64(3), 'server', 'production', 2, 'unknown', [], 1)`);
      for (const id of ["purchase_111", "refund_111_9", "purchase_1110", "refund_222_111", "checkout_111"]) await insert(workspaceId, id);
      await insert(other, "purchase_111");
      const left = async (ws: string) => (await chRows(target, `SELECT event_id FROM events WHERE workspace_id = '${ws}' ORDER BY event_id`)).map((r) => r[0]);
      await eraseFromClickHouse(target, { workspaceId, personKeys: [], orderIds: ["111"] });
      assert.deepEqual(await left(workspaceId), ["checkout_111", "purchase_1110", "refund_222_111"]);
      assert.deepEqual(await left(other), ["purchase_111"]);
      await eraseWorkspaceFromClickHouse(target, workspaceId);
      assert.deepEqual(await left(workspaceId), []);
      assert.deepEqual(await left(other), ["purchase_111"]);
    });

    it("never touches another workspace, and refuses a workspace id that is not a UUID", async () => {
      await eraseFromClickHouse(target, { workspaceId: randomUUID(), personKeys: ["iid:cid_keep"] });
      assert.equal(await count("SELECT count() FROM events FINAL WHERE event_id = 'evt_er_b1'"), 1);
      await assert.rejects(eraseFromClickHouse(target, { workspaceId: "x' OR 1=1 --", personKeys: ["iid:a"] }), /workspace id/);
    });

    it("a key with a quote or backslash is escaped, and a long key list is split into batches", async () => {
      const keys = Array.from({ length: 1200 }, (_, i) => `uid:nobody'${i}\\`);
      const r = await eraseFromClickHouse(target, { workspaceId: w.workspaceId, personKeys: keys });
      assert.equal(r.events, 0);
      assert.equal(await count("SELECT count() FROM events FINAL WHERE event_id = 'evt_er_b1'"), 1);
    });
  });

  describe("the clickhouse destination through the router and the worker", () => {
    const target2 = ch2!.target;
    let t2: TestApp;
    let w2: Awaited<ReturnType<typeof seedWorkspace>>;
    before(async () => {
      const credentials = fixtureCredentials({ CONNECTIONS_CLICKHOUSE_USER: target.user, CONNECTIONS_CLICKHOUSE_PASSWORD: target.password });
      t2 = await createTestApp({ adapters: { clickhouse: clickhouseAdapter }, credentials, fetch: globalThis.fetch });
      w2 = await seedWorkspace(t2, { slug: "viaworker", destinations: [{ type: "clickhouse", name: "analytics-copy", config: { url: target2.url, database: ch2!.database } }] });
    });
    after(async () => { await t2.drop(); await ch2!.drop(); });

    it("an analytics and a marketing event are delivered and stored; an unknown one is blocked by the router and never reaches ClickHouse; the delivery log then exports", async () => {
      const r = await t2.call("POST", "/v1/batch", { key: w2.writeKey, body: { events: [e("evt_rw_analytics", "analytics"), e("evt_rw_marketing", "marketing"), e("evt_rw_unknown", "unknown")] } });
      assert.equal(r.status, 202, r.text);
      const result = await drain(t2.deps);
      assert.equal(result.delivered, 2);
      const status = Object.fromEntries((await t2.db.select().from(deliveries)).map((d) => [d.eventId, d.status]));
      assert.deepEqual(status, { evt_rw_analytics: "delivered", evt_rw_marketing: "delivered", evt_rw_unknown: "blocked_consent" });
      assert.deepEqual((await chRows(target2, `SELECT event_id FROM events FINAL WHERE workspace_id = '${w2.workspaceId}' ORDER BY event_id`)).map((x) => x[0]), ["evt_rw_analytics", "evt_rw_marketing"]);
      const stored = await chQuery(target2, `SELECT * FROM events WHERE workspace_id = '${w2.workspaceId}' FORMAT TSVRaw`);
      for (const v of [EMAIL, PHONE, "Sarah", "203.0.113.9"]) assert.ok(!stored.includes(v), `${v} reached ClickHouse`);
      const logged = await exportDeliveryLog(t2.db, target2, { settleMs: 0 });
      assert.ok(logged.exported >= 3);
      assert.equal(Number((await chRows(target2, `SELECT count() FROM delivery_log FINAL WHERE workspace_id = '${w2.workspaceId}' AND outcome = 'delivered'`))[0]![0]), 2);
      // A second pass has nothing to send and the copy does not grow.
      assert.equal((await drain(t2.deps)).delivered, 0);
    });
  });
});
