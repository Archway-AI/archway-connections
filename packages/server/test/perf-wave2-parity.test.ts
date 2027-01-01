import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import { and, eq, sql } from "drizzle-orm";
import type pg from "pg";
import { deliveries, deliveryLog, destinationRuntime, destinations, events, sources } from "../src/db/schema.ts";
import { inTransaction } from "../src/deps.ts";
import { applyReviewedProfileConsent, ingestRaw, storeEngineEvent } from "../src/ingest.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { takeTokens } from "../src/ratelimit.ts";
import { decide, PAIRED_BROWSER_PURCHASE_HOLD_REASON, routeEvent, storedEvent } from "../src/router.ts";
import { runDestinationCycle, runWorkerOnce } from "../src/worker.ts";
import { countPoolSql, createTestApp, evt, fakeAdapter, fakeVendor, seedWorkspace, fixtureCredentials, purchaseEvt } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

function sqlText(first: unknown): string {
  return typeof first === "string" ? first : (first as { text?: string } | undefined)?.text ?? "";
}

/** Pauses the next client query matching `needle` after it returns (or before it executes) on a pg.Pool until `release()`. */
function holdClientSql(pool: pg.Pool, needle: string, when: "before" | "after") {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let armed = true;
  const origConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  const patchedClients = new Map<pg.PoolClient, (...args: unknown[]) => unknown>();

  const wrapClient = (client: pg.PoolClient | undefined) => {
    if (!client || patchedClients.has(client)) return;
    const origQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
    patchedClients.set(client, origQuery);
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      if (armed && sqlText(args[0]).includes(needle)) {
        armed = false;
        reached.resolve();
        if (when === "before") {
          return gate.promise.then(() => origQuery(...args));
        }
        const res = origQuery(...args);
        if (res && typeof (res as Promise<unknown>).then === "function") {
          return (res as Promise<unknown>).then((v) => gate.promise.then(() => v));
        }
        return res;
      }
      return origQuery(...args);
    };
  };

  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    if (typeof args[0] === "function") {
      const cb = args[0] as (err: Error | undefined, client: pg.PoolClient | undefined, done: unknown) => void;
      return origConnect((err: Error | undefined, client: pg.PoolClient | undefined, done: unknown) => {
        wrapClient(client);
        cb(err, client, done);
      });
    }
    return (origConnect(...args) as Promise<pg.PoolClient>).then((client) => {
      wrapClient(client);
      return client;
    });
  };

  return {
    reached: reached.promise,
    release: () => gate.resolve(),
    restore() {
      armed = false;
      (pool as unknown as { connect: unknown }).connect = origConnect;
      for (const [client, origQuery] of patchedClients) {
        (client as unknown as { query: unknown }).query = origQuery;
      }
      patchedClients.clear();
    },
  };
}

describe("Connections Wave 2 runtime performance & parity (Live Postgres 18)", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  const clock = new Date("2026-12-19T06:00:00Z");

  before(async () => {
    t = await createTestApp({
      adapters: {
        fake_marketing: fakeAdapter("fake_marketing", "marketing", { maxBatchSize: 10, requestsPerSecond: 1000 }),
        fake_analytics: fakeAdapter("fake_analytics", "analytics", { maxBatchSize: 10, requestsPerSecond: 1000 }),
        solo: {
          ...fakeAdapter("solo", "marketing", { maxBatchSize: 4, requestsPerSecond: 1000 }),
          groupKey: (item: { eventId: string }) => item.eventId,
        },
        webhook: fakeAdapter("webhook", "analytics", { maxBatchSize: 100, requestsPerSecond: 1000 }),
      },
      now: () => clock,
      cdpEnabled: false,
      credentials: fixtureCredentials({
        CONNECTIONS_FAKE_MARKETING_TOKEN: "tok_w2_mkt_secret_123",
        CONNECTIONS_FAKE_ANALYTICS_TOKEN: "tok_w2_ana_secret_456",
        CONNECTIONS_SOLO_TOKEN: "tok_w2_solo_secret_789",
        CONNECTIONS_WEBHOOK_TOKEN: "tok_w2_hook_secret_012",
      }),
    });
    w = await seedWorkspace(t, {
      slug: "perf-wave2",
      shop: "perf-wave2.example.com",
      scope: "marketing",
      destinations: [
        { type: "fake_marketing", name: "ads" },
        { type: "fake_analytics", name: "analytics" },
        { type: "webhook", name: "hook" },
      ],
    });
    // Warm the SourceRateLimiter lease so query ceilings measure steady-state ingest.
    const warm = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: "w2_warmup_0001" }) });
    assert.equal(warm.status, 202, warm.text);
  });

  after(async () => {
    await t.drop();
  });

  it("caps single POST /v1/track to <= 7 SQL statements and 100-event mixed purchase batch to <= 8 SQL statements", async () => {
    const counter = countPoolSql(t.deps.db.$client);
    try {
      counter.reset();
      const singleView = await t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: evt({
          event_id: "w2_single_pv_01",
          traits: { email: "single@example.com" },
          consent: { scope: "marketing" },
        }),
      });
      assert.equal(singleView.status, 202, singleView.text);
      assert.equal(singleView.json.results[0].status, "accepted");
      assert.ok(counter.dataCount <= 5, `single track page_view expected <= 5 SQL data statements, got ${counter.dataCount}`);

      counter.reset();
      const singlePurchase = await t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: evt({
          event_id: "w2_single_purch_01",
          event_name: "purchase",
          traits: { email: "buyer@example.com" },
          consent: { scope: "marketing" },
          properties: { order_id: "ord_single_1", currency: "USD", value_minor: 4999 },
        }),
      });
      assert.equal(singlePurchase.status, 202, singlePurchase.text);
      assert.equal(singlePurchase.json.results[0].status, "accepted");
      assert.ok(counter.dataCount <= 6, `single track browser purchase expected <= 6 SQL data statements, got ${counter.dataCount}`);

      // Paired-shop workspace (seedWorkspace creates an active engine source): browser purchase held on ads/analytics, pending on observational webhook!
      assert.equal(singlePurchase.json.results[0].routed[w.dests.ads!], "skipped");
      assert.equal(singlePurchase.json.results[0].routed[w.dests.analytics!], "skipped");
      assert.equal(singlePurchase.json.results[0].routed[w.dests.hook!], "pending");

      const holdLogs = await t.db.select().from(deliveryLog).where(eq(deliveryLog.eventId, "w2_single_purch_01"));
      assert.equal(holdLogs.length, 2, "skipped paired-shop browser purchase holds must be logged in the atomic write CTE");
      assert.ok(holdLogs.every((l) => l.outcome === "skipped" && l.error === PAIRED_BROWSER_PURCHASE_HOLD_REASON));

      // 100-event batch with 33 browser purchases + 67 non-purchase events + 1 intra-batch duplicate!
      const batchEvents = Array.from({ length: 100 }, (_, i) => {
        if (i === 99) {
          return evt({
            event_id: "w2_batch100_000",
            event_name: "purchase",
            traits: { email: "dup@example.com" },
            consent: { scope: "marketing" },
            properties: { order_id: "ord_b100_0", currency: "USD", value_minor: 1999 },
          });
        }
        if (i % 3 === 0) {
          return evt({
            event_id: `w2_batch100_${String(i).padStart(3, "0")}`,
            event_name: "purchase",
            identity: { instance_id: `iid_b_${i % 20}`, user_id: `uid_b_${i % 20}` },
            traits: { email: `shopper${i % 20}@example.com` },
            consent: { scope: "marketing" },
            properties: { order_id: `ord_b100_${i}`, currency: "USD", value_minor: 1999 },
          });
        }
        return evt({
          event_id: `w2_batch100_${String(i).padStart(3, "0")}`,
          event_name: i % 3 === 1 ? "product_added" : "page_view",
          identity: { instance_id: `iid_b_${i % 20}`, user_id: `uid_b_${i % 20}` },
          traits: { email: `shopper${i % 20}@example.com` },
          consent: { scope: "marketing" },
        });
      });

      counter.reset();
      const batchRes = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: batchEvents } });
      assert.equal(batchRes.status, 202, batchRes.text);
      assert.ok(counter.dataCount <= 6, `100-event batch with 33% browser purchases expected <= 6 SQL data statements, got ${counter.dataCount}`);
      assert.equal(batchRes.json.results[0].status, "accepted");
      assert.equal(batchRes.json.results[99].status, "duplicate", "intra-batch duplicate must return duplicate without breaking CTE");
      assert.equal(batchRes.json.results.filter((r: { status: string }) => r.status === "accepted").length, 99);
    } finally {
      counter.restore();
    }
  });

  it("readers-writer erasure locking blocks concurrent erasure during in-flight ingest and blocks post-erasure ingest with person_erased", async () => {
    const email = "race-erase@example.com";
    const held = holdClientSql(t.deps.db.$client, "WITH inserted_events AS", "before");
    let erasureFinishedBeforeRelease = false;
    try {
      // 1. Start normal ingest (holds pg_advisory_xact_lock_shared) and pause right before write CTE.
      const inFlightIngest = t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: evt({
          event_id: "w2_race_inflight_01",
          identity: { instance_id: "iid_race_erase" },
          traits: { email },
          consent: { scope: "marketing" },
        }),
      });
      await held.reached;

      // 2. Start GDPR erasure concurrently (needs exclusive pg_advisory_xact_lock): must wait for in-flight shared holder!
      const erasurePromise = erasePerson(t.deps, w.workspaceId, { email }).then((res) => {
        erasureFinishedBeforeRelease = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(erasureFinishedBeforeRelease, false, "exclusive erasePerson must wait for in-flight shared ingest lock");

      // 3. Release in-flight ingest -> it commits -> erasure immediately acquires exclusive lock, deletes the event & cancels deliveries, and writes tombstone!
      held.release();
      const [ingestRes, erasureRes] = await Promise.all([inFlightIngest, erasurePromise]);
      assert.equal(ingestRes.status, 202);
      assert.equal(ingestRes.json.results[0].status, "accepted");
      assert.equal(erasureRes.events_deleted, 1, "erasure must delete the event committed by the in-flight ingest");
      assert.equal(erasureRes.deliveries_cancelled, 3, "erasure must cancel all deliveries created by the in-flight ingest");

      // 4. Subsequent ingest for the erased person must see the tombstone and reject with person_erased!
      const afterRes = await t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: evt({
          event_id: "w2_race_after_01",
          identity: { instance_id: "iid_race_erase_2" },
          traits: { email },
          consent: { scope: "marketing" },
        }),
      });
      assert.equal(afterRes.status, 400);
      assert.deepEqual(afterRes.json.results[0].issues, [{ path: "identity", message: "person_erased" }]);

      const remaining = await t.db.select().from(events).where(eq(events.eventId, "w2_race_inflight_01"));
      assert.equal(remaining.length, 0);
    } finally {
      held.release();
      held.restore();
    }
  });

  it("exclusive consent withdrawal waits for in-flight shared ingest, cancels its pending deliveries, and blocks subsequent events", async () => {
    const iid = "iid_race_withdraw_1";
    const held = holdClientSql(t.deps.db.$client, "WITH inserted_events AS", "before");
    let withdrawalFinishedBeforeRelease = false;
    try {
      // 1. In-flight normal marketing event at 10:00 (holds shared erasure lock).
      const normalIngest = t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: evt({
          event_id: "w2_wd_earlier_01",
          occurred_at: "2026-12-19T05:00:00Z",
          identity: { instance_id: iid },
          consent: { scope: "marketing" },
        }),
      });
      await held.reached;

      // 2. Concurrent consent withdrawal at 05:30 (holds EXCLUSIVE erasure lock -> must wait for normalIngest!).
      const withdrawalIngest = t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: evt({
          event_id: "w2_wd_revoke_01",
          event_name: "consent_updated",
          type: "consent",
          occurred_at: "2026-12-19T05:30:00Z",
          identity: { instance_id: iid },
          consent: { scope: "denied" },
        }),
      }).then((res) => {
        withdrawalFinishedBeforeRelease = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(withdrawalFinishedBeforeRelease, false, "exclusive consent withdrawal must wait for in-flight shared ingest");

      held.release();
      const [normRes, wdRes] = await Promise.all([normalIngest, withdrawalIngest]);
      assert.equal(normRes.status, 202);
      assert.equal(wdRes.status, 202);

      // Earlier pending deliveries must now be blocked_consent!
      const earlierDels = await t.db.select().from(deliveries).where(eq(deliveries.eventId, "w2_wd_earlier_01"));
      assert.equal(earlierDels.length, 3);
      assert.ok(earlierDels.every((d) => d.status === "blocked_consent"), `expected all earlier deliveries blocked_consent, got ${JSON.stringify(earlierDels.map((d) => d.status))}`);

      // Late event occurring before the withdrawal must be blocked on its fresh post-lock read!
      const lateRes = await t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: evt({
          event_id: "w2_wd_late_01",
          occurred_at: "2026-12-19T05:15:00Z",
          identity: { instance_id: iid },
          consent: { scope: "marketing" },
        }),
      });
      assert.equal(lateRes.status, 202);
      assert.equal(lateRes.json.results[0].routed[w.dests.ads!], "blocked_consent");
      assert.equal(lateRes.json.results[0].routed[w.dests.analytics!], "blocked_consent");
    } finally {
      held.release();
      held.restore();
    }
  });

  it("enriches a matching prior server purchase and refund inside a mixed 100-event batch without shattering non-matching browser purchases", async () => {
    const [engineSource] = await t.db.select().from(sql`sources`).where(sql`id = ${w.engineSourceId}::uuid`) as unknown as Array<Parameters<typeof storeEngineEvent>[1]>;
    // Seed a server purchase (unknown consent) + subsequent server refund (unknown consent) for ord_late_42.
    const serverPurchase = {
      protocol_version: "archway.event.v1" as const,
      event_id: "purchase_ord_late_42",
      type: "track" as const,
      event_name: "purchase",
      occurred_at: "2026-12-19T05:50:00Z",
      source: "server" as const,
      environment: "production" as const,
      build: "engine",
      identity: { instance_id: null, session_id: null, user_id: null },
      traits: { email: "late42@example.com" },
      context: { click_ids: {} },
      consent: { scope: "unknown" as const },
      properties: { order_id: "ord_late_42", currency: "USD", value_minor: 8500 },
    };
    const serverRefund = {
      ...serverPurchase,
      event_id: "refund_ord_late_42_ref1",
      event_name: "refund",
      occurred_at: "2026-12-19T05:51:00Z",
      properties: { order_id: "ord_late_42", refund_id: "ref1", currency: "USD", value_minor: 2000 },
    };
    const [srcRow] = await t.db.execute<Parameters<typeof storeEngineEvent>[1]>(sql`SELECT id, workspace_id AS "workspaceId", kind, name, key_prefix AS "keyPrefix", key_hash AS "keyHash", hmac_secret_sealed AS "hmacSecretSealed", default_consent_scope AS "defaultConsentScope", environment, rate_limit_per_minute AS "rateLimitPerMinute", disabled_at AS "disabledAt", created_at AS "createdAt" FROM sources WHERE id = ${w.engineSourceId}::uuid`).then((r) => r.rows);
    assert.ok(srcRow && engineSource);
    const spRes = await storeEngineEvent(t.deps, srcRow, serverPurchase, false);
    assert.equal(spRes.status, "accepted");
    const srRes = await storeEngineEvent(t.deps, srcRow, serverRefund, false);
    assert.equal(srRes.status, "accepted");

    // Verify both server events are initially blocked_consent on ads.
    const beforeSpDel = await t.db.select().from(deliveries).where(and(eq(deliveries.eventId, "purchase_ord_late_42"), eq(deliveries.destinationId, w.dests.ads!)));
    const beforeSrDel = await t.db.select().from(deliveries).where(and(eq(deliveries.eventId, "refund_ord_late_42_ref1"), eq(deliveries.destinationId, w.dests.ads!)));
    assert.equal(beforeSpDel[0]?.status, "blocked_consent");
    assert.equal(beforeSrDel[0]?.status, "blocked_consent");

    // Now send a 100-event batch with 33 browser purchases, ONLY index 42 matching ord_late_42!
    const mixedBatch = Array.from({ length: 100 }, (_, i) => {
      if (i === 42) {
        return evt({
          event_id: "w2_late_browser_match_42",
          event_name: "purchase",
          occurred_at: "2026-12-19T05:50:30Z",
          identity: { instance_id: "iid_late_42", user_id: "uid_late_42" },
          traits: { email: "late42@example.com" },
          context: { click_ids: { gclid: "gcl_late_42" } },
          consent: { scope: "marketing" },
          properties: { order_id: "ord_late_42", currency: "USD", value_minor: 8500 },
        });
      }
      if (i % 3 === 0) {
        return evt({
          event_id: `w2_mix_purch_${String(i).padStart(3, "0")}`,
          event_name: "purchase",
          occurred_at: "2026-12-19T05:52:00Z",
          identity: { instance_id: `iid_mix_${i}` },
          consent: { scope: "marketing" },
          properties: { order_id: `ord_no_server_${i}`, currency: "USD", value_minor: 1500 },
        });
      }
      return evt({
        event_id: `w2_mix_pv_${String(i).padStart(3, "0")}`,
        occurred_at: "2026-12-19T05:52:00Z",
        identity: { instance_id: `iid_mix_${i}` },
        consent: { scope: "marketing" },
      });
    });

    const counter = countPoolSql(t.deps.db.$client);
    try {
      counter.reset();
      const res = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: mixedBatch } });
      assert.equal(res.status, 202, res.text);
      assert.equal(res.json.accepted, 100);
      // 4 base data queries + ~14 queries for the ONE matching enrichServerPurchaseFromLateBrowser + 1 batched attribution_links insert (vs 245+ previously!).
      assert.ok(counter.dataCount <= 20, `mixed 100-event batch with 1 matching server purchase expected <= 20 SQL data statements, got ${counter.dataCount}`);
    } finally {
      counter.restore();
    }

    // Both server purchase AND server refund must now be unlocked to marketing & pending!
    const [spRow] = await t.db.select().from(events).where(eq(events.eventId, "purchase_ord_late_42"));
    const [srRow] = await t.db.select().from(events).where(eq(events.eventId, "refund_ord_late_42_ref1"));
    assert.equal(spRow?.consentScope, "marketing");
    assert.equal(srRow?.consentScope, "marketing");
    assert.equal((spRow?.payload as { context?: { click_ids?: { gclid?: string } } }).context?.click_ids?.gclid, "gcl_late_42");
    assert.equal((srRow?.payload as { context?: { click_ids?: { gclid?: string } } }).context?.click_ids?.gclid, "gcl_late_42");

    const afterSpDel = await t.db.select().from(deliveries).where(and(eq(deliveries.eventId, "purchase_ord_late_42"), eq(deliveries.destinationId, w.dests.ads!)));
    const afterSrDel = await t.db.select().from(deliveries).where(and(eq(deliveries.eventId, "refund_ord_late_42_ref1"), eq(deliveries.destinationId, w.dests.ads!)));
    assert.equal(afterSpDel[0]?.status, "pending");
    assert.equal(afterSrDel[0]?.status, "pending");
  });

  it("worker wave-batched finishGroups, takeTokens, handBack, reauth old.attempts, 429 halt, and breaker threshold counting maintain 100% parity", async () => {
    const wsW = await seedWorkspace(t, {
      slug: "perf-wave2-worker",
      shop: "perf-wave2-worker.example.com",
      scope: "marketing",
      destinations: [{ type: "solo", name: "solo" }],
    });
    const destId = wsW.dests.solo!;
    // Disable other workspace's destinations so runWorkerOnce isolates wsW.
    await t.db.update(destinations).set({ enabled: false }).where(eq(destinations.workspaceId, w.workspaceId));
    try {
      // 1. takeTokens atomic multi-token reservation in 1 SQL query.
      await t.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
      const rlCounter = countPoolSql(t.deps.db.$client);
      try {
        rlCounter.reset();
        const first = await takeTokens(t.deps.db, destId, 5, 3);
        assert.equal(first.granted, 3);
        assert.equal(first.waitMs, 0);
        assert.equal(rlCounter.dataCount, 1);

        rlCounter.reset();
        const second = await takeTokens(t.deps.db, destId, 5, 4);
        assert.equal(second.granted, 2);
        assert.ok(second.waitMs > 0 && second.waitMs <= 200);
        assert.equal(rlCounter.dataCount, 1);
      } finally {
        rlCounter.restore();
        await t.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
      }

      // 2. Wave-batched multi-chunk delivery (4 single-item chunks in 1 wave -> 1 finishGroups + distinct per-chunk http logs!).
      const [srcRow] = await t.db.execute<Parameters<typeof ingestRaw>[1]>(sql`SELECT id, workspace_id AS "workspaceId", kind, name, key_prefix AS "keyPrefix", key_hash AS "keyHash", hmac_secret_sealed AS "hmacSecretSealed", default_consent_scope AS "defaultConsentScope", environment, rate_limit_per_minute AS "rateLimitPerMinute", disabled_at AS "disabledAt", created_at AS "createdAt" FROM sources WHERE id = ${wsW.httpSourceId}::uuid`).then((r) => r.rows);
      assert.ok(srcRow);
      await ingestRaw(
        t.deps,
        srcRow,
        Array.from({ length: 4 }, (_, i) => evt({ event_id: `w2_wave_ok_${i}`, traits: { email: `ok${i}@example.com` } })),
        {},
      );
      t.vendor.requests.length = 0;
      t.vendor.respond = () => ({ status: 200 });
      const wCounter = countPoolSql(t.deps.db.$client);
      try {
        wCounter.reset();
        const res = await runWorkerOnce(t.deps, { defaultConcurrency: 4 });
        assert.equal(res.delivered, 4);
        assert.equal(t.vendor.requests.length, 4);
        // 1 loadEnabled + lock + state + claim + 1 takeTokens + 1 markSending + 1 finishGroups + 1 recordRequest = 8 SQL data queries for 4 separate HTTP sends!
        assert.ok(wCounter.dataCount <= 9, `4-chunk wave expected <= 9 SQL data statements, got ${wCounter.dataCount}`);
      } finally {
        wCounter.restore();
      }
      // Verify each delivery_log row received its OWN distinct http summary!
      const waveLogs = await t.db.select().from(deliveryLog).where(eq(deliveryLog.destinationId, destId));
      assert.equal(waveLogs.length, 4);
      for (const l of waveLogs) {
        assert.equal(l.outcome, "delivered");
        assert.equal(l.attempt, 1);
        const httpRec = (l.http as Array<{ request?: { events?: string[] } }> | null)?.[0];
        assert.deepEqual(httpRec?.request?.events, [l.eventId], `delivery_log for ${l.eventId} must carry its own distinct http record`);
      }

      // 3. Reauth (401) in a multi-chunk wave logs old.attempts = 1 while resetting deliveries.attempts = 0!
      await ingestRaw(
        t.deps,
        srcRow,
        Array.from({ length: 2 }, (_, i) => evt({ event_id: `w2_wave_reauth_${i}` })),
        {},
      );
      t.vendor.respond = () => ({ status: 401 });
      const reauthRes = await runWorkerOnce(t.deps, { defaultConcurrency: 2 });
      assert.equal(reauthRes.reauth, 2);
      const reauthDels = await t.db.select().from(deliveries).where(and(eq(deliveries.destinationId, destId), eq(deliveries.status, "pending")));
      assert.equal(reauthDels.length, 2);
      assert.ok(reauthDels.every((d) => d.attempts === 0));
      const reauthLogs = await t.db.select().from(deliveryLog).where(and(eq(deliveryLog.destinationId, destId), eq(deliveryLog.outcome, "reauth")));
      assert.equal(reauthLogs.length, 2);
      assert.ok(reauthLogs.every((l) => l.attempt === 1), "reauth finishGroups must record pre-update old.attempts = 1");
      const [destAfterReauth] = await t.db.select().from(destinations).where(eq(destinations.id, destId));
      assert.ok(destAfterReauth?.needsReauthAt instanceof Date);

      // Clear reauth rows and destination state for 429 halt + batched handBack test.
      await t.db.delete(deliveries).where(eq(deliveries.destinationId, destId));
      await t.db.update(destinations).set({ needsReauthAt: null }).where(eq(destinations.id, destId));
      await t.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
      await t.db.execute(sql`DELETE FROM destination_runtime WHERE destination_id = ${destId}`);

      // 4. 429 halt on wave 1 (2 chunks) -> remaining 6 chunks handed back in 1 single batched release!
      await ingestRaw(
        t.deps,
        srcRow,
        Array.from({ length: 8 }, (_, i) => evt({ event_id: `w2_wave_429_${i}` })),
        {},
      );
      t.vendor.requests.length = 0;
      t.vendor.respond = () => ({ status: 429, headers: { "retry-after": "5" } });
      const r429Counter = countPoolSql(t.deps.db.$client);
      let r429;
      try {
        r429Counter.reset();
        r429 = await runWorkerOnce(t.deps, { limit: 8, defaultConcurrency: 2 });
        // 1 loadEnabled + lock + state + claim + 1 takeTokens + 1 markSending + 1 finishGroups + 2 recordRequest(throttled) + 1 batched release = 10 data statements!
        assert.ok(r429Counter.dataCount <= 11, `429 halt + single batched handBack expected <= 11 SQL data statements, got ${r429Counter.dataCount}`);
      } finally {
        r429Counter.restore();
      }
      assert.equal(r429.claimed, 8);
      assert.equal(r429.retried, 2);
      assert.equal(r429.deferred, 6);
      assert.equal(t.vendor.requests.length, 2, "must halt after wave 1 gets 429 and never start wave 2");
      const after429 = await t.db.select().from(deliveries).where(eq(deliveries.destinationId, destId));
      assert.equal(after429.length, 8);
      assert.ok(after429.every((d) => d.status === "pending" && d.attempts === 0 && d.leaseToken === null));

      // 5. Circuit breaker exact threshold counting across a wave of 503 failures!
      await t.db.delete(deliveries).where(eq(deliveries.destinationId, destId));
      await t.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
      await t.db.execute(sql`DELETE FROM destination_runtime WHERE destination_id = ${destId}`);
      await ingestRaw(
        t.deps,
        srcRow,
        Array.from({ length: 8 }, (_, i) => evt({ event_id: `w2_wave_brk_${i}` })),
        {},
      );
      t.vendor.requests.length = 0;
      t.vendor.respond = () => ({ status: 503 });
      const rBrk = await runWorkerOnce(t.deps, {
        limit: 8,
        defaultConcurrency: 4,
        breaker: { threshold: 3, openMs: 30_000, capMs: 60_000, probeMs: 10_000 },
      });
      assert.equal(rBrk.retried, 4);
      assert.equal(rBrk.deferred, 4);
      assert.equal(t.vendor.requests.length, 4, "wave 1 opens breaker at threshold 3; wave 2 must be deferred");
      const [rt] = await t.db.select().from(destinationRuntime).where(eq(destinationRuntime.destinationId, destId));
      assert.equal(rt?.breakerState, "open");
      assert.equal(rt?.consecutiveFailures, 4);
    } finally {
      await t.db.update(destinations).set({ enabled: true }).where(eq(destinations.workspaceId, w.workspaceId));
    }
  });

  it("takeTokens guards non-positive/non-finite maxCount and prevents PG int4 overflow on huge counts or rates", async () => {
    const destId = w.dests.ads!;
    await t.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
    const counter = countPoolSql(t.deps.db.$client);
    try {
      for (const badMax of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        counter.reset();
        const r = await takeTokens(t.deps.db, destId, 10, badMax);
        assert.deepEqual(r, { granted: 0, waitMs: 0 }, `maxCount=${String(badMax)} must return 0 granted`);
        assert.equal(counter.count, 0, `maxCount=${String(badMax)} must not execute SQL`);
      }

      const hugeMaxNormalRate = await takeTokens(t.deps.db, destId, 5, Number.MAX_SAFE_INTEGER);
      assert.equal(hugeMaxNormalRate.granted, 5);
      assert.ok(hugeMaxNormalRate.waitMs > 0);

      await t.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
      const hugeBoth = await takeTokens(t.deps.db, destId, 1e12, Number.MAX_SAFE_INTEGER);
      assert.equal(hugeBoth.granted, 2_147_483_647);
      assert.equal(hugeBoth.waitMs, 0);

      const secondHuge = await takeTokens(t.deps.db, destId, 1e12, Number.MAX_SAFE_INTEGER);
      assert.ok(secondHuge.granted >= 0 && secondHuge.granted <= 2_147_483_647);

      await t.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
      const badRps = await takeTokens(t.deps.db, destId, Number.POSITIVE_INFINITY, 2);
      assert.equal(badRps.granted, 1);
    } finally {
      counter.restore();
      await t.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
    }
  });

  it("preserves destinations.needsReauthAt across a mixed delivered + reauth wave and subsequent waves in the same cycle", async () => {
    const wsR = await seedWorkspace(t, {
      slug: "perf-wave2-reauth-mix",
      shop: "perf-wave2-reauth-mix.example.com",
      scope: "marketing",
      destinations: [{ type: "solo", name: "solo" }],
    });
    const destId = wsR.dests.solo!;
    const [srcRow] = await t.db
      .execute<Parameters<typeof ingestRaw>[1]>(sql`SELECT id, workspace_id AS "workspaceId", kind, name, key_prefix AS "keyPrefix", key_hash AS "keyHash", hmac_secret_sealed AS "hmacSecretSealed", default_consent_scope AS "defaultConsentScope", environment, rate_limit_per_minute AS "rateLimitPerMinute", disabled_at AS "disabledAt", created_at AS "createdAt" FROM sources WHERE id = ${wsR.httpSourceId}::uuid`)
      .then((r) => r.rows);
    assert.ok(srcRow);

    await t.db.update(destinations).set({ enabled: false }).where(sql`${destinations.id} <> ${destId}::uuid`);
    try {
      // Case 1: Mixed 401 + 200 inside the same wave sets and preserves needsReauthAt.
      await ingestRaw(
        t.deps,
        srcRow,
        [evt({ event_id: "w2_mix_reauth_0" }), evt({ event_id: "w2_mix_reauth_1" })],
        {},
      );
      t.vendor.respond = (_req, items) => (items[0]?.id === "w2_mix_reauth_0" ? { status: 401 } : { status: 200 });
      const res1 = await runWorkerOnce(t.deps, { limit: 2, defaultConcurrency: 2 });
      assert.equal(res1.reauth, 1);
      assert.equal(res1.delivered, 1);
      const [d1] = await t.db.select().from(destinations).where(eq(destinations.id, destId));
      assert.ok(d1?.needsReauthAt instanceof Date, "needsReauthAt must not be cleared by a concurrent delivered chunk in the same wave");

      // Case 2: Wave 1 has 401 + 200, wave 2 has 200 + 200 in the same work() invocation -> needsReauthAt stays set!
      await t.db.delete(deliveries).where(eq(deliveries.destinationId, destId));
      await t.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
      await t.db.execute(sql`DELETE FROM destination_runtime WHERE destination_id = ${destId}`);
      await ingestRaw(
        t.deps,
        srcRow,
        Array.from({ length: 4 }, (_, i) => evt({ event_id: `w2_multiwave_reauth_${i}` })),
        {},
      );
      t.vendor.respond = (_req, items) => (items[0]?.id === "w2_multiwave_reauth_0" ? { status: 401 } : { status: 200 });
      const res2 = await runWorkerOnce(t.deps, { limit: 4, defaultConcurrency: 2 });
      assert.equal(res2.reauth, 1);
      assert.equal(res2.delivered, 3);
      const [d2] = await t.db.select().from(destinations).where(eq(destinations.id, destId));
      assert.ok(d2?.needsReauthAt instanceof Date, "needsReauthAt must stay set when wave 1 saw reauth and wave 2 delivered");
    } finally {
      t.vendor.respond = () => ({ status: 200 });
      await t.db.update(destinations).set({ enabled: false }).where(eq(destinations.id, destId));
      await t.db.update(destinations).set({ enabled: true }).where(eq(destinations.workspaceId, w.workspaceId));
    }
  });

  it("evaluates breaker state against post-tryResume clock after resuming a paused destination", async () => {
    const wsP = await seedWorkspace(t, {
      slug: "perf-wave2-resume-clk",
      shop: "perf-wave2-resume-clk.example.com",
      scope: "marketing",
      destinations: [{ type: "solo", name: "solo" }],
    });
    const destId = wsP.dests.solo!;
    const [srcRow] = await t.db
      .execute<Parameters<typeof ingestRaw>[1]>(sql`SELECT id, workspace_id AS "workspaceId", kind, name, key_prefix AS "keyPrefix", key_hash AS "keyHash", hmac_secret_sealed AS "hmacSecretSealed", default_consent_scope AS "defaultConsentScope", environment, rate_limit_per_minute AS "rateLimitPerMinute", disabled_at AS "disabledAt", created_at AS "createdAt" FROM sources WHERE id = ${wsP.httpSourceId}::uuid`)
      .then((r) => r.rows);
    assert.ok(srcRow);

    await ingestRaw(t.deps, srcRow, [evt({ event_id: "w2_resume_clk_01" })], {});
    let localNow = new Date("2026-12-19T06:00:00Z");
    const openUntil = new Date(localNow.getTime() + 1000);
    await t.db.update(destinations).set({ pausedReason: "missing credentials", pausedAt: localNow }).where(eq(destinations.id, destId));
    await t.db.insert(destinationRuntime).values({
      destinationId: destId,
      breakerState: "open",
      consecutiveFailures: 3,
      openUntil,
      updatedAt: localNow,
    });
    t.vendor.respond = () => ({ status: 200 });
    try {
      const customDeps = {
        ...t.deps,
        now: () => localNow,
        credentials: {
          async get(q: Parameters<typeof t.deps.credentials.get>[0]) {
            // Advance clock past openUntil during tryResume credential lookup.
            localNow = new Date(localNow.getTime() + 2000);
            return t.deps.credentials.get(q);
          },
        },
      };
      const outcome = await runDestinationCycle(customDeps, destId, { defaultConcurrency: 1 });
      assert.equal(outcome.result.claimed, 1, "post-tryResume clock past openUntil must allow probe claim");
      assert.equal(outcome.result.delivered, 1);
    } finally {
      await t.db.update(destinations).set({ enabled: false }).where(eq(destinations.id, destId));
    }
  });

  it("never returns stale cached config when dest.config is mutated in place between decide() calls", async () => {
    const [dest] = await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    assert.ok(dest);
    const parsed = parseEvent(evt({ event_id: "w2_mut_cfg_01", consent: { scope: "marketing" } }));
    assert.ok(parsed.ok);
    const adapter = t.deps.adapters.fake_marketing!;
    const mutableConfig: Record<string, unknown> = { eventMap: { page_view: "pv_v1" } };
    const destCopy = { ...dest, config: mutableConfig };

    const first = decide(adapter, destCopy, parsed.event, clock);
    assert.equal(first.kind, "pending");
    assert.equal(first.vendorEventName, "pv_v1");

    mutableConfig.eventMap = { page_view: null };
    const second = decide(adapter, destCopy, parsed.event, clock);
    assert.equal(second.kind, "skipped");

    mutableConfig.eventMap = { page_view: "pv_v2" };
    const third = decide(adapter, destCopy, parsed.event, clock);
    assert.equal(third.kind, "pending");
    assert.equal(third.vendorEventName, "pv_v2");
  });

  it("enforces deterministic ORDER BY (destination_id, event_id) in upserted_deliveries across concurrent multi-source overlapping batches", async () => {
    const src2Res = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, {
      admin: true,
      body: { kind: "http", name: "web-secondary", default_consent_scope: "marketing" },
    });
    assert.equal(src2Res.status, 201, src2Res.text);
    const writeKey2 = src2Res.json.write_key as string;

    const capturedWriteSql: string[] = [];
    const pool = t.deps.db.$client;
    const origConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
    const wrappedClients = new Map<pg.PoolClient, (...args: unknown[]) => unknown>();
    const wrap = (client: pg.PoolClient | undefined) => {
      if (!client || wrappedClients.has(client)) return;
      const orig = client.query.bind(client) as (...args: unknown[]) => unknown;
      wrappedClients.set(client, orig);
      (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
        const text = sqlText(args[0]);
        if (text.includes("WITH inserted_events AS")) capturedWriteSql.push(text);
        return orig(...args);
      };
    };
    (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
      if (typeof args[0] === "function") {
        const cb = args[0] as (err: Error | undefined, client: pg.PoolClient | undefined, done: unknown) => void;
        return origConnect((err: Error | undefined, client: pg.PoolClient | undefined, done: unknown) => {
          wrap(client);
          cb(err, client, done);
        });
      }
      return (origConnect(...args) as Promise<pg.PoolClient>).then((client) => {
        wrap(client);
        return client;
      });
    };

    try {
      for (let round = 0; round < 4; round++) {
        const ids = Array.from({ length: 25 }, (_, i) => `w2_overlap_r${round}_${String(i).padStart(2, "0")}`);
        const batchAsc = ids.map((event_id) => evt({ event_id, source: "web", consent: { scope: "marketing" } }));
        const batchDesc = [...ids].reverse().map((event_id) => evt({ event_id, source: "server", consent: { scope: "marketing" } }));
        const [r1, r2] = await Promise.all([
          t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: batchAsc } }),
          t.call("POST", "/v1/batch", { key: writeKey2, body: { events: batchDesc } }),
        ]);
        assert.equal(r1.status, 202, r1.text);
        assert.equal(r2.status, 202, r2.text);
        assert.equal(r1.json.accepted, 25);
        assert.equal(r2.json.accepted, 25);
        const converged = await t.db
          .select({ trust: deliveries.trust })
          .from(deliveries)
          .where(sql`${deliveries.eventId} LIKE ${`w2_overlap_r${round}_%`}`);
        assert.equal(converged.length, 75, "25 events x 3 destinations");
        assert.ok(converged.every((d) => d.trust === 2), "higher-trust server batch must deterministically win every overlapping delivery");
      }
      assert.equal(capturedWriteSql.length, 8, `expected 8 captured write CTEs (4 rounds x 2 concurrent batches), got ${capturedWriteSql.length}`);
      assert.ok(
        capturedWriteSql.every((q) => q.includes("ORDER BY e.event_id") && q.includes("ORDER BY d.destination_id, d.event_id")),
        "every write CTE must sort inserted_events by event_id and upserted_deliveries by (destination_id, event_id)",
      );
    } finally {
      (pool as unknown as { connect: unknown }).connect = origConnect;
      for (const [client, orig] of wrappedClients) {
        (client as unknown as { query: unknown }).query = orig;
      }
      wrappedClients.clear();
    }
  });

  it("revokes synced cohort membership when a waiting 1-event denied withdrawal completes after a concurrent post-lock identity stitch", async () => {
    const tCdp = await createTestApp({ cdpEnabled: true, now: () => clock });
    const server = createServer((_req, res) => {
      res.writeHead(200).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    tCdp.deps.cohortLoopbackOrigin = `http://127.0.0.1:${addr.port}`;

    let held: ReturnType<typeof holdClientSql> | undefined;
    try {
      const wCdp = await seedWorkspace(tCdp, {
        slug: "perf-wave2-cdp-stitch-revoke",
        shop: "perf-wave2-cdp-stitch-revoke.example.com",
        scope: "marketing",
      });
      const cdpApi = (method: string, path: string, body?: unknown) =>
        tCdp.call(method, `/admin/v1/workspaces/${wCdp.slug}/cdp${path}`, { admin: true, body });

      const profRes = await cdpApi("POST", "/profiles", {
        email: "stitch-revoke@example.com",
        attributes: { country: "US" },
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
      });
      assert.equal(profRes.status, 201, profRes.text);
      const profileId = profRes.json.profile_id as string;

      const audRes = await cdpApi("POST", "/audiences", {
        name: "US-Revoke-Race",
        ir: {
          version: "audience-ir/1",
          workspaceId: wCdp.workspaceId,
          parentModel: "customers",
          root: { kind: "property", property: "country", op: "eq", value: "US" },
        },
      });
      assert.equal(audRes.status, 201, audRes.text);

      const syncRes = await cdpApi("POST", "/audience-syncs", {
        audience_id: audRes.json.audience_id,
        name: "local-sync",
        destination_type: "signed_webhook",
        config: { url: `${tCdp.deps.cohortLoopbackOrigin}/diff` },
        credentials: { secret: "test-cohort-signing-secret-0123456789" },
      });
      assert.equal(syncRes.status, 201, syncRes.text);
      const syncId = syncRes.json.sync_id as string;

      const matRes = await cdpApi("POST", "/materialize", { emit_cohort_events: true });
      assert.equal(matRes.status, 200, matRes.text);

      const beforeMembers = await tCdp.db.execute<{ profile_id: string }>(
        sql`SELECT profile_id FROM cdp_sync_members WHERE workspace_id = ${wCdp.workspaceId}::uuid AND sync_id = ${syncId}::uuid`,
      );
      assert.deepEqual(beforeMembers.rows.map((r) => r.profile_id), [profileId]);

      // Hold Tx 1 (marketing stitch of iid_stitch_race_1 -> profileId) after it acquires the exclusive lock on iid_stitch_race_1,
      // BEFORE it writes the event or stitches cdp_identities.
      held = holdClientSql(tCdp.deps.db.$client, "INSERT INTO events", "before");
      const stitchTx = tCdp.call("POST", "/v1/track", {
        key: wCdp.writeKey,
        body: evt({
          event_id: "w2_p1_stitch_01",
          occurred_at: "2026-12-19T05:58:00Z",
          identity: { instance_id: "iid_stitch_race_1" },
          traits: { email: "stitch-revoke@example.com" },
          consent: { scope: "marketing" },
        }),
      });
      await held.reached;

      // Launch Tx 2 (1-event denied withdrawal on iid_stitch_race_1): its pre-lock lookup sees 0 profiles,
      // then it blocks on acquireIngestLocks waiting for Tx 1 to commit the stitch.
      let withdrawDone = false;
      const withdrawTx = tCdp.call("POST", "/v1/track", {
        key: wCdp.writeKey,
        body: evt({
          event_id: "w2_p1_withdraw_01",
          occurred_at: "2026-12-19T05:59:00Z",
          identity: { instance_id: "iid_stitch_race_1" },
          consent: { scope: "denied" },
        }),
      }).then((r) => {
        withdrawDone = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(withdrawDone, false, "waiting withdrawal tx must block on iid advisory lock while stitch tx is in flight");

      // Release Tx 1 -> stitch commits -> Tx 2 acquires lock, sees stitched profile post-lock, and MUST revoke its cohort membership!
      held.release();
      const [stitchRes, withdrawRes] = await Promise.all([stitchTx, withdrawTx]);
      assert.equal(stitchRes.status, 202, stitchRes.text);
      assert.equal(withdrawRes.status, 202, withdrawRes.text);

      const afterMembers = await tCdp.db.execute<{ profile_id: string }>(
        sql`SELECT profile_id FROM cdp_sync_members WHERE workspace_id = ${wCdp.workspaceId}::uuid AND sync_id = ${syncId}::uuid`,
      );
      assert.equal(afterMembers.rows.length, 0, "post-lock withdrawal must revoke cohort membership for concurrently stitched profile");

      const removals = await tCdp.db.execute<{ action: string; priority: string; profile_id: string }>(
        sql`SELECT action, priority, profile_id FROM cdp_cohort_outbox WHERE workspace_id = ${wCdp.workspaceId}::uuid AND sync_id = ${syncId}::uuid AND action = 'remove'`,
      );
      assert.equal(removals.rows.length, 1);
      assert.equal(removals.rows[0]?.profile_id, profileId);
      assert.equal(removals.rows[0]?.priority, "urgent");
    } finally {
      held?.release();
      held?.restore();
      server.closeAllConnections();
      server.close();
      await tCdp.drop();
    }
  });

  it("flushes late-enriching browser purchase before subsequent withdrawals in the same batch to preserve consent metadata parity", async () => {
    const [srcRow] = await t.db
      .execute<Parameters<typeof storeEngineEvent>[1]>(sql`SELECT id, workspace_id AS "workspaceId", kind, name, key_prefix AS "keyPrefix", key_hash AS "keyHash", hmac_secret_sealed AS "hmacSecretSealed", default_consent_scope AS "defaultConsentScope", environment, rate_limit_per_minute AS "rateLimitPerMinute", disabled_at AS "disabledAt", created_at AS "createdAt" FROM sources WHERE id = ${w.engineSourceId}::uuid`)
      .then((r) => r.rows);
    assert.ok(srcRow);

    const serverPurchase = {
      protocol_version: "archway.event.v1" as const,
      event_id: "purchase_ord_p2_meta",
      type: "track" as const,
      event_name: "purchase",
      occurred_at: "2026-12-19T05:50:00Z",
      source: "server" as const,
      environment: "production" as const,
      build: "engine",
      identity: { instance_id: null, session_id: null, user_id: null },
      traits: { email: "p2meta@example.com" },
      context: { click_ids: {} },
      consent: { scope: "unknown" as const },
      properties: { order_id: "ord_p2_meta", currency: "USD", value_minor: 6400 },
    };
    const spRes = await storeEngineEvent(t.deps, srcRow, serverPurchase, false);
    assert.equal(spRes.status, "accepted");

    // Event 0: late-enriching browser purchase with rich analytics consent metadata.
    // Event 1: later monotonic analytics withdrawal for the same person in the same batch.
    // Event 0 MUST enrich purchase_ord_p2_meta BEFORE Event 1's withdrawal is recorded so Event 0's rich consent metadata is preserved.
    const res = await t.call("POST", "/v1/batch", {
      key: w.writeKey,
      body: {
        events: [
          evt({
            event_id: "w2_p2_late_browser_0",
            event_name: "purchase",
            occurred_at: "2026-12-19T05:50:30Z",
            identity: { instance_id: "iid_p2_meta_1" },
            traits: { email: "p2meta@example.com" },
            context: { click_ids: { ga: "ga_p2_meta" } },
            consent: {
              scope: "analytics",
              policy_revision: "v2026-rev9",
              analytics_storage: "granted",
              ad_storage: "denied",
              region: "US-CA",
              gpc: true,
            },
            properties: { order_id: "ord_p2_meta", currency: "USD", value_minor: 6400 },
          }),
          evt({
            event_id: "w2_p2_later_withdrawal_1",
            event_name: "page_view",
            occurred_at: "2026-12-19T05:55:00Z",
            identity: { instance_id: "iid_p2_meta_1" },
            consent: { scope: "analytics" },
          }),
        ],
      },
    });
    assert.equal(res.status, 202, res.text);
    assert.equal(res.json.accepted, 2);

    const [spRow] = await t.db.select().from(events).where(eq(events.eventId, "purchase_ord_p2_meta"));
    assert.equal(spRow?.consentScope, "analytics");
    const consent = (spRow?.payload as { consent?: Record<string, unknown> }).consent;
    assert.equal(consent?.scope, "analytics");
    assert.equal(consent?.policy_revision, "v2026-rev9");
    assert.equal(consent?.analytics_storage, "granted");
    assert.equal(consent?.ad_storage, "denied");
    assert.equal(consent?.region, "US-CA");
    assert.equal(consent?.gpc, true);

    const [anaDel] = await t.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.eventId, "purchase_ord_p2_meta"), eq(deliveries.destinationId, w.dests.analytics!)));
    assert.equal(anaDel?.status, "pending");
  });

  it("enriches a purchase and refund while replay holds their foreign key references", async () => {
    const shop = await seedWorkspace(t, { slug: "replay-references", scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads" }] });
    const [engine] = await t.db.select().from(sources).where(eq(sources.id, shop.engineSourceId));
    const [web] = await t.db.select().from(sources).where(eq(sources.id, shop.httpSourceId));
    assert.ok(engine && web);
    const purchase = parseEvent(purchaseEvt("replay_refs", {
      occurred_at: "2026-12-19T05:50:00Z", identity: { user_id: null }, consent: { scope: "unknown" },
    }));
    assert.ok(purchase.ok);
    const refund = {
      ...purchase.event, event_id: "refund_replay_refs_1", event_name: "refund", occurred_at: "2026-12-19T05:51:00Z",
      properties: { ...purchase.event.properties, refund_id: "1" },
    };
    for (const event of [purchase.event, refund]) {
      assert.equal((await storeEngineEvent(t.deps, engine, event, false)).status, "accepted");
    }
    await t.db.transaction(async replay => {
      const locked = await replay.execute(sql`select id from events where source_id = ${engine.id} for key share`);
      assert.equal(locked.rowCount, 2);
      await inTransaction({ ...t.deps, db: t.db }, async tx => {
        await tx.db.execute(sql`set local lock_timeout = '500ms'`);
        const [result] = await ingestRaw(tx, web, [evt({
          event_id: purchase.event.event_id, event_name: "purchase", occurred_at: "2026-12-19T05:50:30Z",
          identity: { user_id: "replay-reference-buyer" }, consent: { scope: "marketing" }, properties: purchase.event.properties,
        })], {});
        assert.equal(result?.status, "accepted");
      });
    });
    const enriched = await t.db.select({ scope: events.consentScope }).from(events).where(eq(events.sourceId, engine.id));
    assert.deepEqual(enriched, [{ scope: "marketing" }, { scope: "marketing" }]);
  });

  it("uses the current destination category for both the withdrawal and the enrichment upgrade", async () => {
    const shop = await seedWorkspace(t, { slug: "replay-category", scope: "marketing", destinations: [{ type: "fake_analytics", name: "visits" }] });
    const earlier = await t.db.select().from(destinations).where(eq(destinations.workspaceId, shop.workspaceId));
    const body = evt({ event_id: "replay_category_1", occurred_at: "2026-12-19T05:50:00Z", consent: { scope: "marketing" } });
    const accepted = await t.call("POST", "/v1/track", { key: shop.writeKey, body });
    assert.equal(accepted.status, 202);
    const [row] = await t.db.select().from(events).where(eq(events.workspaceId, shop.workspaceId));
    assert.ok(row);
    const status = async () => (await t.db.select().from(deliveries).where(eq(deliveries.eventRowId, row.id)))[0]?.status;
    assert.equal(await status(), "pending");
    await t.db.update(destinations).set({ consentCategory: "marketing" }).where(eq(destinations.id, shop.dests.visits!));
    await inTransaction({ ...t.deps, db: t.db }, async tx => {
      await routeEvent(tx, row, earlier, { allowSkippedUpgrade: true, withdrawn: "analytics" });
    });
    assert.equal(await status(), "blocked_consent");
  });

  it("blocks pending and claimed replays when late browser enrichment links a purchase to a withdrawn user", async () => {
    const names = ["queued", "claimed", "paused", "filtered", "ambiguous", "sending"];
    const shop = await seedWorkspace(t, {
      slug: "replay-enrichment", scope: "marketing",
      destinations: names.map(name => ({ type: "fake_marketing", name })),
    });
    const [engine] = await t.db.select().from(sources).where(eq(sources.id, shop.engineSourceId));
    assert.ok(engine);
    const orderId = "replay_enrichment";
    const userId = "late_withdrawn_buyer";
    const purchase = parseEvent(purchaseEvt(orderId, {
      occurred_at: "2026-12-19T05:50:00Z", identity: { user_id: null }, consent: { scope: "marketing" },
    }));
    assert.ok(purchase.ok);
    const { event_id: eventId, properties } = purchase.event;
    const stored = await storeEngineEvent(t.deps, engine, purchase.event, true);
    assert.equal(stored.status, "accepted");
    const failed = await t.db.update(deliveries).set({ status: "dead" })
      .where(and(eq(deliveries.eventId, eventId), eq(deliveries.status, "pending")));
    assert.equal(failed.rowCount, names.length);

    const routes = await t.db.select().from(destinations).where(eq(destinations.workspaceId, shop.workspaceId));
    await inTransaction({ ...t.deps, db: t.db }, async tx => {
      await applyReviewedProfileConsent(tx, shop.workspaceId, routes, clock, [{ userId, scope: "denied" }]);
    });
    for (const route of routes) {
      const replay = await t.call("POST", `/admin/v1/workspaces/${shop.slug}/destinations/${route.id}/replay`, {
        admin: true, body: { mode: "failed", from: purchase.event.occurred_at, to: clock.toISOString() },
      });
      assert.equal(replay.status, 200, replay.text);
      assert.equal(replay.json.requeued, 1);
    }

    const statuses = async () => (await t.db.select({ status: deliveries.status }).from(deliveries)
      .where(eq(deliveries.eventId, eventId))).map(row => row.status).sort();
    await t.db.update(deliveries).set({ attempts: 2 }).where(eq(deliveries.eventId, eventId));
    await t.db.update(destinations).set({ enabled: false }).where(eq(destinations.id, shop.dests.paused!));
    await t.db.update(destinations).set({ eventFilter: { include: ["identify"] } }).where(eq(destinations.id, shop.dests.filtered!));
    const started = new Date("2026-12-19T05:59:00Z");
    await t.db.update(deliveries).set({ sendStartedAt: started }).where(eq(deliveries.destinationId, shop.dests.ambiguous!));
    const lease = randomUUID();
    await t.db.update(deliveries).set({ sendStartedAt: started, status: "in_flight", leaseToken: lease })
      .where(eq(deliveries.destinationId, shop.dests.sending!));
    const vendor = fakeVendor();
    const deps = { ...t.deps, fetch: vendor.fetch };
    const held = holdClientSql(t.deps.db.$client, "set send_started_at =", "before");
    const worker = runDestinationCycle(deps, shop.dests.claimed!);
    try {
      await Promise.race([held.reached, worker]);
      assert.deepEqual(await statuses(), ["in_flight", "in_flight", "pending", "pending", "pending", "pending"]);
      const browser = await t.call("POST", "/v1/track", {
        key: shop.writeKey,
        body: evt({
          event_id: "late_browser_replay_enrichment", event_name: "purchase", occurred_at: "2026-12-19T05:50:30Z",
          identity: { user_id: userId }, consent: { scope: "marketing" }, properties,
        }),
      });
      assert.equal(browser.status, 202, browser.text);
      const [enriched] = await t.db.select().from(events).where(eq(events.eventId, eventId));
      assert.ok(enriched);
      assert.ok(enriched.personKeys.includes(`uid:${userId}`));
      assert.equal(storedEvent(enriched.payload).identity.user_id, userId);
    } finally {
      held.release();
      held.restore();
      await worker;
    }
    const lateRetry = await t.db.update(deliveries).set({ status: "pending" }).where(eq(deliveries.leaseToken, lease));
    assert.equal(lateRetry.rowCount, 0);
    await t.db.update(destinations).set({ enabled: true }).where(eq(destinations.id, shop.dests.paused!));
    await t.db.update(destinations).set({ eventFilter: {} }).where(eq(destinations.id, shop.dests.filtered!));
    for (const route of routes) await runDestinationCycle(deps, route.id);
    assert.deepEqual({ statuses: await statuses(), sends: vendor.requests.length }, {
      statuses: names.map(() => "blocked_consent"), sends: 0,
    });
    const blocked = await t.db.select({ destination: deliveries.destinationId, attempts: deliveries.attempts, logged: deliveryLog.attempt, marker: deliveries.sendStartedAt })
      .from(deliveries).innerJoin(deliveryLog, eq(deliveries.id, deliveryLog.deliveryId))
      .where(and(eq(deliveries.eventId, eventId), eq(deliveryLog.outcome, "blocked_consent")));
    assert.equal(blocked.length, names.length);
    for (const name of names) {
      const attempts = name === "claimed" ? 3 : 2;
      const marker = name === "sending" || name === "ambiguous" ? started : null;
      const destination = shop.dests[name];
      assert.deepEqual(blocked.find(row => row.destination === destination), { destination, attempts, logged: attempts, marker });
    }
  });
});
