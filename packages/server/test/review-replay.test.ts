// Review 6 Dec 2026, M5: deliveries are pruned after 30 days but events live 90. A replay must not take a pruned delivery for "never sent" and send the event again.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { recordWithdrawal } from "../src/consent-withdrawal.ts";
import { destinations, events } from "../src/db/schema.ts";
import { inTransaction, type Deps } from "../src/deps.ts";
import { applyReviewedProfileConsent } from "../src/ingest.ts";
import { acquireErasureLocks, erasureGuardsForKeys, pruneOnce } from "../src/lifecycle.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
let clock = new Date("2026-10-01T12:00:00Z");
const DAY = 86_400_000;

before(async () => {
  t = await createTestApp({ adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") }, now: () => clock });
  w = await seedWorkspace(t, { scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads" }] });
});
after(async () => { await t.drop(); });
beforeEach(async () => {
  t.vendor.requests.length = 0; t.vendor.received.clear();
  await t.db.execute(sql`truncate delivery_log, deliveries, events restart identity cascade`);
  await t.db.execute(sql`delete from rate_buckets`);
  await t.db.execute(sql`delete from destination_runtime`);
  await t.db.update(destinations).set({ deliveriesPrunedThrough: null, createdAt: new Date("2026-01-01T00:00:00Z") });
  clock = new Date("2026-10-01T12:00:00Z");
});
const post = async (id: string, occurredAt: string, identity?: { instance_id: string } | { user_id: string }) => {
  const body = evt({ event_id: id, occurred_at: occurredAt, ...(identity && { identity }) });
  const r = await t.call("POST", "/v1/track", { key: w.writeKey, body });
  assert.equal(r.status, 202, r.text);
};
const replay = (mode?: "failed" | "all") => t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads!}/replay`, { admin: true, body: { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z", ...(mode ? { mode } : {}) } });

describe("replay while another transaction changes a delivery", () => {
  async function waitForReplay(tx: Pick<Deps["db"], "execute">, request?: ReturnType<typeof replay>) {
    let finished = false;
    const markFinished = () => { finished = true; };
    void request?.then(markFinished, markFinished);
    const deadline = Date.now() + 5000;
    do {
      const blocked = await tx.execute(sql`select 1 from pg_locks where not granted
        and pg_backend_pid() = any(pg_blocking_pids(pid)) limit 1`);
      if (blocked.rowCount || finished) return;
    } while (Date.now() < deadline);
    assert.fail("Replay did not reach the blocking transaction");
  }

  for (const status of ["delivered", "maybe_delivered", "in_flight", "pending"]) {
    for (const change of ["update", "insert"]) {
      it(`preserves a concurrent ${status} ${change} and counts only the remaining failure`, async () => {
        await post("replay_race_0001", clock.toISOString());
        await post("replay_race_0002", clock.toISOString());
        await t.pool.query("update deliveries set status = 'dead'");
        if (change === "insert") {
          await t.pool.query("delete from deliveries where event_id = 'replay_race_0001'");
        }
        let request!: ReturnType<typeof replay>;
        await t.db.transaction(async tx => {
          if (change === "insert") {
            // The delivery does not exist in replay's SELECT FOR UPDATE snapshot.
            await tx.execute(sql`insert into deliveries (workspace_id, destination_id, event_row_id, event_id, trust, status, attempts)
              select workspace_id, ${w.dests.ads}::uuid, id, event_id, trust, ${status}, 3
              from events where event_id = 'replay_race_0001'`);
          } else {
            await tx.execute(sql`update deliveries set status = ${status}, attempts = 3 where event_id = 'replay_race_0001'`);
          }
          request = replay(status === "pending" || status === "in_flight" ? "all" : "failed");
          await waitForReplay(tx);
        });
        const r = await request;
        assert.equal(r.status, 200, r.text);
        const { rows } = await t.pool.query("select status, attempts from deliveries order by event_id");
        assert.deepEqual({ rows, receipt: r.json }, {
          rows: [{ status, attempts: 3 }, { status: "pending", attempts: 0 }],
          receipt: { examined: 2, requeued: 1, left_alone: 1, blocked_consent: 0, skipped: 0, filtered: 0, past_retention: 0 },
        });
      });
    }
  }

  it("counts a failure protected by higher trust as left alone", async () => {
    await post("replay_trust_0001", clock.toISOString());
    await t.pool.query("update deliveries set status = 'dead', trust = trust + 1, attempts = 3");
    const r = await replay("failed");
    assert.equal(r.status, 200, r.text);
    const { rows } = await t.pool.query("select status, attempts from deliveries");
    assert.deepEqual(rows, [{ status: "dead", attempts: 3 }]);
    assert.deepEqual(r.json, { examined: 1, requeued: 0, left_alone: 1, blocked_consent: 0, skipped: 0, filtered: 0, past_retention: 0 });
  });

  it("defers both copies of a shared delivery key while the higher-trust event is busy", async () => {
    await post("replay_shared", clock.toISOString());
    await post("replay_other", clock.toISOString());
    await t.pool.query("delete from deliveries where event_id = 'replay_shared'");
    await t.pool.query("update deliveries set status = 'dead', attempts = 2");
    // Give the server copy the earlier row ID so it normally claims the shared key first.
    await t.pool.query(`insert into events (id, workspace_id, source_id, event_id, event_name, type,
        occurred_at, received_at, trust, consent_scope, payload, person_keys)
      select '00000000-0000-7000-8000-000000000001', workspace_id, $1, event_id, event_name, type,
        occurred_at, received_at, 2, consent_scope, payload || '{"source":"server"}', person_keys
      from events where event_id = 'replay_shared' and trust = 1`, [w.engineSourceId]);
    const first = await t.db.transaction(async tx => {
      const held = await tx.execute(sql`select id from events where event_id = 'replay_shared' and trust = 2 for update`);
      assert.equal(held.rowCount, 1);
      return replay("failed");
    });
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.json, { examined: 3, requeued: 1, left_alone: 2, blocked_consent: 0, skipped: 0, filtered: 0, past_retention: 0 });
    assert.deepEqual((await t.pool.query("select event_id, status, attempts from deliveries")).rows,
      [{ event_id: "replay_other", status: "pending", attempts: 0 }]);
    assert.equal((await replay("failed")).json.requeued, 1);
    assert.deepEqual((await t.pool.query("select status, trust from deliveries where event_id = 'replay_shared'")).rows,
      [{ status: "pending", trust: 2 }]);
  });

  it("retains evidence of a started send until deliberate replay actually queues it", async () => {
    await post("replay_started", clock.toISOString());
    await post("replay_withdrawn", "2026-10-01T11:00:00Z", { instance_id: "started-withdrawn" });
    await t.pool.query("update deliveries set status = 'blocked_consent', send_started_at = $1, attempts = 2", [clock]);
    const dests = await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    await inTransaction({ ...t.deps, db: t.db }, tx =>
      recordWithdrawal(tx, w.workspaceId, ["iid:started-withdrawn"], "denied", clock, dests));
    const state = async () => (await t.pool.query(
      "select event_id, status, attempts, send_started_at from deliveries order by event_id")).rows;
    const started = { status: "blocked_consent", attempts: 2, send_started_at: clock };
    const withdrawn = { event_id: "replay_withdrawn", ...started };
    const failed = await replay("failed");
    assert.equal(failed.status, 200, failed.text);
    assert.deepEqual([failed.json.requeued, failed.json.left_alone], [0, 2]);
    assert.deepEqual(await state(), [{ event_id: "replay_started", ...started }, withdrawn]);
    const all = await replay("all");
    assert.equal(all.status, 200, all.text);
    assert.deepEqual([all.json.requeued, all.json.blocked_consent, all.json.left_alone], [1, 1, 0]);
    assert.deepEqual(await state(), [{ event_id: "replay_started", status: "pending", attempts: 0, send_started_at: null }, withdrawn]);
  });

  it("does not turn a delivered or uncertain receipt into a retryable failure when consent blocks a resend", async () => {
    for (const id of ["already_delivered", "maybe_delivered"]) {
      await post(id, "2026-10-01T11:00:00Z", { instance_id: "prior-send" });
    }
    await t.pool.query(`update deliveries set attempts = 1, send_started_at = $1,
      status = case when event_id = 'already_delivered' then 'delivered' else 'maybe_delivered' end`, [clock]);
    const dests = await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    await inTransaction({ ...t.deps, db: t.db }, tx =>
      recordWithdrawal(tx, w.workspaceId, ["iid:prior-send"], "denied", clock, dests));
    const receipts = async () => (await t.pool.query(
      "select event_id, status, attempts, send_started_at from deliveries order by event_id")).rows;
    const original = await receipts();
    assert.deepEqual(original.map(row => row.status), ["delivered", "maybe_delivered"]);
    for (const mode of ["all", "failed"] as const) {
      const result = await replay(mode);
      assert.equal(result.status, 200, result.text);
      assert.deepEqual(
        [result.json.requeued, result.json.blocked_consent, result.json.left_alone],
        mode === "all" ? [0, 2, 0] : [0, 0, 2],
      );
      assert.deepEqual(await receipts(), original);
    }
  });

  async function assertBlockedReplay(r: Awaited<ReturnType<typeof replay>>) {
    assert.equal(r.status, 200, r.text);
    const { rows } = await t.pool.query("select status from deliveries");
    assert.deepEqual({ rows, receipt: r.json }, {
      rows: [{ status: "blocked_consent" }],
      receipt: { examined: 1, requeued: 0, left_alone: 0, blocked_consent: 1, skipped: 0, filtered: 0, past_retention: 0 },
    });
    await runWorkerOnce(t.deps);
    assert.equal(t.vendor.requests.length, 0);
  }

  it("rechecks consent after a withdrawal releases the delivery lock", async () => {
    const id = "replay_withdraw_0001";
    await post(id, "2026-10-01T11:00:00Z", { instance_id: "replay-withdraw" });
    const [row] = await t.db.select().from(events).where(eq(events.eventId, id));
    const dests = await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    let request!: ReturnType<typeof replay>;
    await inTransaction({ ...t.deps, db: t.db }, async tx => {
      assert.equal(await recordWithdrawal(tx, w.workspaceId, row!.personKeys, "denied", clock, dests), 1);
      request = replay("failed");
      await waitForReplay(tx.db);
    });
    await assertBlockedReplay(await request);
  });

  it("blocks replay of a dead delivery while a reviewed profile denial commits", async () => {
    const userId = "replay-withdraw-user";
    await post("replay_withdraw_0002", "2026-10-01T11:00:00Z", { user_id: userId });
    const dead = await t.pool.query("update deliveries set status = 'dead' where status = 'pending'");
    assert.equal(dead.rowCount, 1);
    const dests = await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    let request!: ReturnType<typeof replay>;
    await inTransaction({ ...t.deps, db: t.db }, async tx => {
      const denial = { userId, scope: "denied" } as const;
      assert.deepEqual(await applyReviewedProfileConsent(tx, w.workspaceId, dests, clock, [denial]), [denial]);
      // A dead delivery stays unlocked. If replay races ahead, inspect its receipt instead of timing out.
      request = replay("failed");
      await waitForReplay(tx.db, request);
    });
    await assertBlockedReplay(await request);
  });

  it("rechecks the event when enrichment adds a withdrawn user during replay", async () => {
    const id = "replay_enriched_0001";
    await post(id, "2026-10-01T11:00:00Z", { instance_id: "guest-browser-004" });
    const [row] = await t.db.select().from(events).where(eq(events.eventId, id));
    assert.deepEqual(row?.personKeys, ["iid:guest-browser-004"]);
    const dests = await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    await t.pool.query("update deliveries set status = 'dead'");
    let request!: ReturnType<typeof replay>;
    await inTransaction({ ...t.deps, db: t.db }, async tx => {
      const personKeys = [...row!.personKeys, "uid:withdrawn-user"];
      await acquireErasureLocks(tx.db, erasureGuardsForKeys(w.workspaceId, personKeys).lockKeys);
      await tx.db.update(events).set({ personKeys }).where(eq(events.eventId, id));
      assert.equal(await recordWithdrawal(tx, w.workspaceId, ["uid:withdrawn-user"], "denied", clock, dests), 0);
      request = replay("failed");
      await waitForReplay(tx.db, request);
    });
    await assertBlockedReplay(await request);
  });

  it("rechecks a second event that changes for the first time during a page retry", async () => {
    await post("replay_version_a", clock.toISOString(), { instance_id: "version-a" });
    await post("replay_version_b", "2026-10-01T11:00:00Z", { instance_id: "version-b" });
    await t.pool.query("update deliveries set status = 'dead'");
    const dests = await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    let request!: ReturnType<typeof replay>;
    await inTransaction({ ...t.deps, db: t.db }, async second => {
      await second.db.execute(sql`select id from deliveries where event_id = 'replay_version_b' for update`);
      // The first attempt waits for the person lock before checking event versions.
      await inTransaction({ ...t.deps, db: t.db }, async first => {
        await acquireErasureLocks(first.db, erasureGuardsForKeys(w.workspaceId, ["iid:version-a"]).lockKeys);
        request = replay("failed");
        await waitForReplay(first.db);
        await first.db.execute(sql`update events set person_keys = array_append(person_keys, 'uid:linked-a')
          where event_id = 'replay_version_a'`);
      });
      // Only the retry reaches the delivery lock. Link B to a withdrawal before it continues.
      await waitForReplay(second.db);
      await second.db.execute(sql`update events set person_keys = array_append(person_keys, 'uid:linked-b')
        where event_id = 'replay_version_b'`);
      await recordWithdrawal(second, w.workspaceId, ["uid:linked-b"], "denied", clock, dests);
    });
    const result = await request;
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(result.json, { examined: 2, requeued: 1, left_alone: 0, blocked_consent: 1, skipped: 0, filtered: 0, past_retention: 0 });
    assert.deepEqual((await t.pool.query("select status from deliveries order by event_id")).rows,
      [{ status: "pending" }, { status: "blocked_consent" }]);
  });

  it("lets late enrichment lock the event while replay waits for its delivery", async () => {
    const id = "replay_enriched_0002";
    await post(id, "2026-10-01T11:00:00Z", { instance_id: "guest-browser-005" });
    const dests = await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    await t.pool.query("update deliveries set status = 'dead'");
    let request: ReturnType<typeof replay> | undefined;
    try {
      await inTransaction({ ...t.deps, db: t.db }, async tx => {
        await tx.db.execute(sql`select id from deliveries where event_id = ${id} for update`);
        request = replay("failed");
        await waitForReplay(tx.db);
        await tx.db.execute(sql`select id from events where event_id = ${id} for update nowait`);
        await tx.db.update(events).set({ personKeys: ["iid:guest-browser-005", "uid:late-user"] }).where(eq(events.eventId, id));
        assert.equal(await recordWithdrawal(tx, w.workspaceId, ["uid:late-user"], "denied", clock, dests), 0);
      });
    } finally {
      await request;
    }
    await assertBlockedReplay(await request!);
  });

  it("leaves a busy event alone without losing a different failure on the same page", async () => {
    await post("replay_busy_0001", clock.toISOString());
    await post("replay_busy_0002", clock.toISOString());
    await t.pool.query("update deliveries set status = 'dead', attempts = 2");
    await inTransaction({ ...t.deps, db: t.db }, async tx => {
      await tx.db.execute(sql`select id from events where event_id = 'replay_busy_0001' for no key update`);
      const r = await replay("failed");
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.json, { examined: 2, requeued: 1, left_alone: 1, blocked_consent: 0, skipped: 0, filtered: 0, past_retention: 0 });
    });
    const { rows } = await t.pool.query("select status, attempts from deliveries order by event_id");
    assert.deepEqual(rows, [{ status: "dead", attempts: 2 }, { status: "pending", attempts: 0 }]);
  });

  it("requeues an unrelated failure after two different lock conflicts on the second page", async () => {
    await post("replay_missing", clock.toISOString());
    await post("replay_busy", clock.toISOString());
    await post("replay_free", clock.toISOString());
    await t.pool.query("delete from deliveries where event_id = 'replay_missing'");
    await t.pool.query("update deliveries set status = 'dead', attempts = 3");
    // These IDs sort ahead of the three ingested UUIDv7 rows and fill the first page.
    await t.pool.query(`insert into events (id, workspace_id, source_id, event_id, event_name, type,
        occurred_at, received_at, trust, consent_scope, payload, person_keys)
      select ('00000000-0000-7000-8000-' || lpad(n::text, 12, '0'))::uuid,
        workspace_id, source_id, 'prior_event_' || n, event_name, type, occurred_at, received_at, trust, consent_scope,
        payload || jsonb_build_object('event_id', 'prior_event_' || n), person_keys
      from events cross join generate_series(1, 500) n where event_id = 'replay_free'`);
    const state = async () => (await t.pool.query(`select
      case when starts_with(event_id, 'prior_') then 'prior' else event_id end as name,
      status, attempts, count(*)::int as n from deliveries group by 1, 2, 3 order by 1`)).rows;
    const receipt = { examined: 503, blocked_consent: 0, skipped: 0, filtered: 0, past_retention: 0 };
    const first = await t.db.transaction(async tx => {
      // Only the missing delivery needs key share. The second lock conflicts at the final share check.
      await tx.execute(sql`select id from events where event_id = 'replay_missing' for update`);
      await tx.execute(sql`select id from events where event_id = 'replay_busy' for no key update`);
      return replay("failed");
    });
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.json, { ...receipt, requeued: 501, left_alone: 2 });
    const prior = { name: "prior", status: "pending", attempts: 0, n: 500 };
    const free = { name: "replay_free", status: "pending", attempts: 0, n: 1 };
    assert.deepEqual(await state(), [prior, { name: "replay_busy", status: "dead", attempts: 3, n: 1 }, free]);

    const second = await replay("failed");
    assert.equal(second.status, 200, second.text);
    assert.deepEqual(second.json, { ...receipt, requeued: 2, left_alone: 501 });
    assert.deepEqual(await state(), [prior, { ...free, name: "replay_busy" }, free, { ...free, name: "replay_missing" }]);
  });

  it("does not wait for an event locked by enrichment when creating the first delivery", async () => {
    await post("replay_new_0001", clock.toISOString());
    await t.pool.query("delete from deliveries");
    let request!: ReturnType<typeof replay>;
    await inTransaction({ ...t.deps, db: t.db }, async tx => {
      await tx.db.execute(sql`select id from events where event_id = 'replay_new_0001' for update`);
      request = replay("failed");
      await waitForReplay(tx.db, request);
    });
    const result = await request;
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.left_alone, 1);
    assert.equal((await t.pool.query("select id from deliveries")).rowCount, 0);
    assert.equal((await replay("failed")).json.requeued, 1);
  });
});

describe("M5: replay after the delivery rows were pruned", () => {
  it("does not send again an event whose delivery was delivered and then pruned", async () => {
    await post("m5_old_000001", "2026-10-01T11:00:00Z");
    await runWorkerOnce(t.deps);
    assert.equal(t.vendor.received.get("m5_old_000001"), 1);
    clock = new Date(clock.getTime() + 31 * DAY);
    const pruned = await pruneOnce(t.deps);
    assert.equal(pruned.deliveries, 1);
    t.vendor.requests.length = 0;
    const r = await replay("failed");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.requeued, 0);
    assert.equal(r.json.past_retention, 1);
    await runWorkerOnce(t.deps);
    assert.equal(t.vendor.requests.length, 0, "nothing reaches the vendor");
    assert.equal(t.vendor.received.get("m5_old_000001"), 1);
  });
  it("mode all is a deliberate resend and still works past the retention", async () => {
    await post("m5_old_000002", "2026-10-01T11:00:00Z");
    await runWorkerOnce(t.deps);
    clock = new Date(clock.getTime() + 31 * DAY);
    await pruneOnce(t.deps);
    const r = await replay("all");
    assert.equal(r.json.requeued, 1);
    await runWorkerOnce(t.deps);
    assert.equal(t.vendor.received.get("m5_old_000002"), 2);
  });
  it("an event from before the destination existed is still replayable (a backfill for a new destination)", async () => {
    await post("m5_early_00001", "2026-10-01T11:00:00Z");
    await t.db.execute(sql`delete from deliveries`);
    await t.db.update(destinations).set({ createdAt: new Date("2026-10-15T00:00:00Z"), deliveriesPrunedThrough: new Date("2026-11-20T00:00:00Z") });
    const r = await replay("failed");
    assert.equal(r.json.requeued, 1);
    assert.equal(r.json.past_retention, 0);
  });
  it("keeps a genuine first backfill open even when the destination was created 100 microseconds later", async () => {
    await post("m5_precise_0001", clock.toISOString());
    await t.db.execute(sql`delete from deliveries`);
    await t.db.execute(sql`update destinations set created_at = ${clock}::timestamptz + interval '100 microseconds',
      deliveries_pruned_through = ${clock}::timestamptz + interval '1 day'`);
    assert.equal((await replay("failed")).json.requeued, 1);
  });
  it("protects a normal delivery when the application clock is 100ms behind the database", async () => {
    await t.db.update(destinations).set({ createdAt: new Date(clock.getTime() + 100) });
    await post("m5_skew_000001", clock.toISOString());
    await runWorkerOnce(t.deps);
    clock = new Date(clock.getTime() + 31 * DAY);
    assert.equal((await pruneOnce(t.deps)).deliveries, 1);
    assert.equal((await replay("failed")).json.past_retention, 1);
    await runWorkerOnce(t.deps);
    assert.equal(t.vendor.received.get("m5_skew_000001"), 1);
  });
  it("retains a pruned key for a second source that reused it after the cutoff", async () => {
    const id = "m5_reused_0001";
    await post(id, clock.toISOString());
    await runWorkerOnce(t.deps);
    clock = new Date(clock.getTime() + 31 * DAY);
    const source = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, { admin: true, body: { kind: "http", name: "second", default_consent_scope: "marketing" } });
    assert.equal(source.status, 201, source.text);
    const r = await t.call("POST", "/v1/track", { key: source.json.write_key, body: evt({ event_id: id, occurred_at: clock.toISOString() }) });
    assert.equal(r.status, 202, r.text);
    assert.equal((await pruneOnce(t.deps)).deliveries, 1);
    assert.equal((await replay("failed")).json.past_retention, 2);
    await runWorkerOnce(t.deps);
    assert.equal(t.vendor.received.get(id), 1);
  });
  it("events newer than the pruned horizon with no delivery are replayed as before", async () => {
    await post("m5_new_000001", "2026-10-01T11:00:00Z");
    await t.db.execute(sql`delete from deliveries`);
    await t.db.update(destinations).set({ deliveriesPrunedThrough: new Date("2026-09-01T00:00:00Z") });
    assert.equal((await replay("failed")).json.requeued, 1);
  });
  it("prune records the horizon only for destinations whose rows it deleted", async () => {
    await post("m5_old_000003", "2026-10-01T11:00:00Z");
    await runWorkerOnce(t.deps);
    assert.equal((await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!)))[0]!.deliveriesPrunedThrough, null);
    clock = new Date(clock.getTime() + 31 * DAY);
    await pruneOnce(t.deps);
    const [d] = await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    assert.ok(d!.deliveriesPrunedThrough);
    assert.equal(d!.deliveriesPrunedThrough!.getTime(), clock.getTime() - 30 * DAY);
  });
});

it("remembers a first backfill across pruning, per destination and shared delivery key", async () => {
  const workspace = await seedWorkspace(t, { slug: "backfill", scope: "marketing" });
  const base = `/admin/v1/workspaces/${workspace.slug}`;
  const source = await t.call("POST", `${base}/sources`, { admin: true, body: { kind: "http", name: "other", default_consent_scope: "marketing" } });
  assert.equal(source.status, 201, source.text);
  const eventId = "m5_backfill_000001";
  const since = new Date(Date.now() - DAY);
  clock = since;
  // Two sources share one delivery key. Reusing the ID in another workspace must leave that workspace untouched.
  const control = await seedWorkspace(t, { slug: "control", scope: "marketing" });
  for (const key of [workspace.writeKey, source.json.write_key, control.writeKey]) {
    const r = await t.call("POST", "/v1/track", { key, body: evt({ event_id: eventId, occurred_at: since.toISOString() }) });
    assert.equal(r.status, 202, r.text);
  }
  clock = new Date();
  const createDestination = async (name: string) => {
    const r = await t.call("POST", `${base}/destinations`, { admin: true, body: { name, type: "fake_marketing", enabled: true, config: {} } });
    assert.equal(r.status, 201, r.text);
    return r.json.id as string;
  };
  const backfill = async (id: string, mode: "failed" | "all") => {
    const r = await t.call("POST", `${base}/destinations/${id}/replay`, { admin: true, body: { mode, from: since.toISOString(), to: clock.toISOString() } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.examined, 2);
    await runWorkerOnce(t.deps);
    return r.json;
  };
  const first = await createDestination("first");
  const second = await createDestination("second");
  for (const id of [first, second]) assert.equal((await backfill(id, "failed")).requeued, 1);
  assert.equal(t.vendor.received.get(eventId), 2);
  clock = new Date(clock.getTime() + 31 * DAY);
  assert.equal((await pruneOnce(t.deps)).deliveries, 2);
  for (const id of [first, second]) {
    const result = await backfill(id, "failed");
    assert.equal(result.requeued, 0);
    assert.equal(result.past_retention, 2);
  }
  assert.equal(t.vendor.received.get(eventId), 2);
  const inspected = await t.call("GET", `${base}/events`, { admin: true });
  assert.equal(inspected.status, 200, inspected.text);
  assert.equal(inspected.json.length, 2);
  assert.ok(!inspected.text.includes(first) && !inspected.text.includes(second));
  assert.equal((await backfill(await createDestination("third"), "failed")).requeued, 1);
  assert.equal((await backfill(first, "all")).requeued, 1);
  assert.equal(t.vendor.received.get(eventId), 4);
  clock = new Date(clock.getTime() + 31 * DAY);
  assert.equal((await pruneOnce(t.deps, undefined, { batch: 1 })).deliveries, 2);
  const evidence = await t.db.execute(sql`select workspace_id, cardinality(pruned_delivery_destinations) as n from events order by n`);
  assert.deepEqual(evidence.rows, [
    { workspace_id: workspace.workspaceId, n: 3 },
    { workspace_id: workspace.workspaceId, n: 3 },
    { workspace_id: control.workspaceId, n: null },
  ]);
  clock = new Date(clock.getTime() + 31 * DAY);
  assert.equal((await pruneOnce(t.deps)).events, 3);
});
