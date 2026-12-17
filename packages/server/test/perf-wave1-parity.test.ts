import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { eq, sql } from "drizzle-orm";
import { destinationHealth } from "../src/admin/inspect.ts";
import { materializeWorkspaceCdp } from "../src/cdp/materializer.ts";
import { deliveries, deliveryLog, destinationRuntime, destinations } from "../src/db/schema.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { takeToken } from "../src/ratelimit.ts";
import { recordRequest } from "../src/runtime.ts";
import { backfillEvents } from "../src/sinks/backfill.ts";
import { drain, runDestinationCycle, runWorkerOnce } from "../src/worker.ts";
import { countPoolSql, createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("Connections Wave 1 runtime performance & parity (Live Postgres 18)", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let clock = new Date("2026-12-17T12:00:00Z");

  before(async () => {
    t = await createTestApp({
      adapters: {
        batch10: fakeAdapter("batch10", "marketing", { maxBatchSize: 10, requestsPerSecond: 1000 }),
      },
      now: () => clock,
      cdpEnabled: true,
      credentials: new EnvCredentialSource({ CONNECTIONS_BATCH10_TOKEN: "tok_wave1_secret_999" }),
    });
    w = await seedWorkspace(t, {
      slug: "perf-wave1",
      shop: "perf-wave1.example.com",
      scope: "marketing",
      destinations: [{ type: "batch10", name: "ads" }],
    });
  });

  after(async () => {
    await t.drop();
  });

  it("takeToken runs in 1 SQL statement per call, enforces concurrency cap, and refills cleanly", async () => {
    const destId = w.dests.ads!;
    await t.deps.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
    const counter = countPoolSql(t.db.$client);
    try {
      counter.reset();
      const grants = await Promise.all(Array.from({ length: 5 }, () => takeToken(t.deps.db, destId, 2)));
      assert.equal(counter.count, 5, "expected 1 SQL statement per takeToken call");
      assert.equal(grants.filter((ms) => ms === 0).length, 2, `expected exactly 2 grants for rps=2, got ${JSON.stringify(grants)}`);
      assert.ok(grants.filter((ms) => ms > 0).every((ms) => ms > 0 && ms <= 1000));
    } finally {
      counter.restore();
      await t.deps.db.execute(sql`DELETE FROM rate_buckets WHERE destination_id = ${destId}`);
    }
  });

  it("recordRequest executes healthy ok and throttled verdicts in 1 SQL statement each", async () => {
    const destId = w.dests.ads!;
    await t.deps.db.execute(sql`DELETE FROM destination_runtime WHERE destination_id = ${destId}`);
    const counter = countPoolSql(t.db.$client);
    try {
      counter.reset();
      const okEmpty = await recordRequest(t.deps.db, destId, "ok", clock);
      assert.deepEqual(okEmpty, { state: "closed", opened: false });
      assert.equal(counter.count, 1);

      counter.reset();
      const throttled = await recordRequest(t.deps.db, destId, "throttled", clock, { retryAfterMs: 2000 });
      assert.deepEqual(throttled, { state: "closed", opened: false });
      assert.equal(counter.count, 1);

      counter.reset();
      const fail1 = await recordRequest(t.deps.db, destId, "failure", clock, { breaker: { threshold: 1, openMs: 1000, capMs: 4000, probeMs: 1000 } });
      assert.deepEqual(fail1, { state: "open", opened: true });
      assert.equal(counter.count, 1);

      counter.reset();
      const recover = await recordRequest(t.deps.db, destId, "ok", clock);
      assert.deepEqual(recover, { state: "closed", opened: false });
      assert.equal(counter.count, 1);

      const [rt] = await t.deps.db.select().from(destinationRuntime).where(eq(destinationRuntime.destinationId, destId));
      assert.equal(rt?.breakerState, "closed");
      assert.equal(rt?.consecutiveFailures, 0);
    } finally {
      counter.restore();
      await t.deps.db.execute(sql`DELETE FROM destination_runtime WHERE destination_id = ${destId}`);
    }
  });

  it("idle worker cycle executes 1 SQL statement and atomic finishMany logs pre-update attempt even when attemptsDelta = -1", async () => {
    const destId = w.dests.ads!;
    const counter = countPoolSql(t.db.$client);
    try {
      counter.reset();
      const idle = await runDestinationCycle(t.deps, destId);
      assert.equal(idle.result.claimed, 0);
      assert.equal(counter.count, 1, "idle destination cycle must short-circuit in 1 SQL query");
    } finally {
      counter.restore();
    }

    // 401 reauth applies attemptsDelta = -1: deliveries.attempts returns to 0 while delivery_log.attempt records 1 (the attempt that ran).
    await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: "evt_cte_reauth_1", traits: { email: "reauth@example.com" } }) });
    t.vendor.respond = () => ({ status: 401 });
    const r = await runWorkerOnce(t.deps);
    assert.equal(r.reauth, 1);
    const [d] = await t.deps.db.select().from(deliveries).where(eq(deliveries.eventId, "evt_cte_reauth_1"));
    assert.equal(d?.attempts, 0);
    assert.equal(d?.status, "pending");
    const logs = await t.deps.db.select().from(deliveryLog).where(eq(deliveryLog.eventId, "evt_cte_reauth_1"));
    assert.equal(logs.length, 1);
    assert.equal(logs[0]?.attempt, 1);
    assert.equal(logs[0]?.outcome, "reauth");

    // Clean up and deliver one event so destinationHealth can be verified in 1 SQL query.
    t.vendor.respond = () => ({ status: 200 });
    clock = new Date(clock.getTime() + 16 * 60_000);
    await drain(t.deps);
    const hCounter = countPoolSql(t.db.$client);
    try {
      hCounter.reset();
      const health = await destinationHealth(t.deps, w.workspaceId, destId, 24);
      assert.equal(hCounter.count, 1, "destinationHealth must execute in 1 SQL query");
      assert.equal(health?.counts.delivered, 1);
      assert.equal(health?.success_rate, 1);
      assert.ok(health?.last_success_at instanceof Date);
      assert.ok(health?.last_error?.at instanceof Date);
      assert.equal(health?.last_error?.outcome, "reauth");
      assert.equal(health?.match_inputs.present.em, 1);
    } finally {
      hCounter.restore();
    }
  });

  it("backfillEvents batches pre-send tombstones, withdrawals, and post-send concurrent erasure reconciliation in O(1) PG queries per batch", async () => {
    const prevAllowed = process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS;
    process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS = "http://127.0.0.1:8123";
    const wBf = await seedWorkspace(t, { slug: "perf-bf", shop: "perf-bf.example.com", scope: "analytics" });
    try {
      const batch = Array.from({ length: 40 }, (_, i) =>
        evt({
          event_id: `evt_bf_batch_${String(i).padStart(3, "0")}`,
          occurred_at: "2026-12-10T10:00:00Z",
          identity: { instance_id: `cid_bf_${i}`, user_id: `uid_bf_${i}` },
          traits: { email: `bf${i}@example.com` },
          consent: { scope: "analytics" },
        }),
      );
      await t.call("POST", "/v1/batch", { key: wBf.writeKey, body: { events: batch } });
      // Withdraw person 1 after occurred_at so their historical row must be skipped.
      await t.call("POST", "/v1/track", {
        key: wBf.writeKey,
        body: evt({
          event_id: "evt_bf_withdraw_1",
          occurred_at: "2026-12-12T10:00:00Z",
          identity: { instance_id: "cid_bf_1", user_id: "uid_bf_1" },
          consent: { scope: "denied" },
        }),
      });
      // Erase person 2 pre-send so they are tombstoned and skipped.
      await erasePerson(t.deps, wBf.workspaceId, { email: "bf2@example.com" });

      // First measure pure batched backfill query count on a clean batch (should be 4 PG queries total, not 120+).
      const noopFetch = (async () => new Response("", { status: 200 })) as typeof fetch;
      const pureCounter = countPoolSql(t.db.$client);
      try {
        pureCounter.reset();
        const pureRes = await backfillEvents(
          t.deps.db,
          { url: "http://127.0.0.1:8123", database: "default", fetch: noopFetch },
          { workspaceId: wBf.workspaceId, batchSize: 500 },
        );
        assert.equal(pureRes.sent, 38);
        assert.equal(pureRes.skippedConsent, 2);
        assert.equal(pureCounter.count, 4, "batched backfill must run exactly 4 PG queries (select events, pre-tombstones, withdrawals, post-tombstones)");
      } finally {
        pureCounter.restore();
      }

      // Now erase person 3 CONCURRENTLY while the ClickHouse HTTP insert is in flight to verify post-send batch reconciliation.
      const chBodies: string[] = [];
      let insertCount = 0;
      const chFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = typeof init?.body === "string" ? init.body : "";
        chBodies.push(body);
        if (body.includes("evt_bf_batch_003") && insertCount++ === 0) {
          await erasePerson(t.deps, wBf.workspaceId, { email: "bf3@example.com" });
        }
        if (url.includes("SELECT") || body.startsWith("SELECT")) {
          return new Response("1\n", { status: 200 });
        }
        return new Response("", { status: 200 });
      }) as typeof fetch;

      const res = await backfillEvents(
        t.deps.db,
        { url: "http://127.0.0.1:8123", database: "default", fetch: chFetch },
        { workspaceId: wBf.workspaceId, batchSize: 500 },
      );
      assert.equal(res.sent, 38);
      assert.ok(
        chBodies.some((b) => b.includes("DELETE FROM") && b.includes("evt_bf_batch_003")),
        "concurrent post-send erasure must trigger ClickHouse purge for resurrected event",
      );
    } finally {
      if (prevAllowed === undefined) delete process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS;
      else process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS = prevAllowed;
    }
  });

  it("compileAudienceExplain preserves SQL 3-valued NULL negation and steady-state materialize skips unchanged profile rewrites", async () => {
    const wCdp = await seedWorkspace(t, { slug: "perf-cdp", shop: "perf-cdp.example.com", scope: "marketing" });
    const base = `/admin/v1/workspaces/${wCdp.slug}/cdp`;
    const pMatch = (await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        email: "match@perf-cdp.example.invalid",
        attributes: { country: "US", tier: "gold" },
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
      },
    })).json.profile_id as string;
    const pNullTier = (await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        email: "nulltier@perf-cdp.example.invalid",
        attributes: { country: "US" },
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
      },
    })).json.profile_id as string;

    // Negated AND group: NOT (country = 'US' AND tier = 'gold').
    // For pNullTier: (TRUE AND NULL) -> NULL -> NOT (NULL) -> NULL (falsy!), NOT true!
    const negAud = await t.call("POST", `${base}/audiences`, {
      admin: true,
      body: {
        name: "Negated Three-Valued",
        ir: {
          version: "audience-ir/1",
          workspaceId: wCdp.workspaceId,
          parentModel: "customers",
          root: {
            kind: "group",
            op: "and",
            negated: true,
            children: [
              { kind: "property", property: "country", op: "eq", value: "US" },
              { kind: "property", property: "tier", op: "eq", value: "gold" },
            ],
          },
        },
      },
    });
    assert.equal(negAud.status, 201, negAud.text);
    const negAudId = negAud.json.audience_id as string;

    const expNull = await t.call("POST", `${base}/audiences/${negAudId}/explain`, {
      admin: true,
      body: { profile_id: pNullTier },
    });
    assert.equal(expNull.status, 200, expNull.text);
    assert.equal(expNull.json.matched, false, "NOT (TRUE AND NULL) must remain falsy under SQL 3-valued logic");
    assert.equal(expNull.json.clauses[0].matched, true);
    assert.equal(expNull.json.clauses[1].matched, false);

    // Positive multi-clause audience for materializer steady-state check.
    const posAud = await t.call("POST", `${base}/audiences`, {
      admin: true,
      body: {
        name: "Gold US",
        ir: {
          version: "audience-ir/1",
          workspaceId: wCdp.workspaceId,
          parentModel: "customers",
          root: {
            kind: "group",
            op: "and",
            children: [
              { kind: "property", property: "country", op: "eq", value: "US" },
              { kind: "property", property: "tier", op: "eq", value: "gold" },
              { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
            ],
          },
        },
      },
    });
    assert.equal(posAud.status, 201, posAud.text);

    const m1 = await materializeWorkspaceCdp(t.deps, wCdp.workspaceId, { emitCohortEvents: false });
    assert.equal(m1.profiles_traits_updated, 2);
    assert.equal(m1.audience_entries, 1);

    // Steady-state rerun: 0 profiles changed -> 0 traits rewrites, 0 entries, 0 exits!
    const m2 = await materializeWorkspaceCdp(t.deps, wCdp.workspaceId, { emitCohortEvents: false });
    assert.equal(m2.profiles_traits_updated, 0);
    assert.equal(m2.audience_entries, 0);
    assert.equal(m2.audience_exits, 0);

    // Unsubscribe pMatch -> triggers exactly 1 trait rewrite + 1 exit!
    clock = new Date(clock.getTime() + 60_000);
    await t.call("POST", `${base}/profiles/${pMatch}/consent`, {
      admin: true,
      body: { channel: "email", purpose: "marketing", status: "unsubscribed", effective_at: clock.toISOString() },
    });
    const m3 = await materializeWorkspaceCdp(t.deps, wCdp.workspaceId, { emitCohortEvents: false });
    assert.equal(m3.profiles_traits_updated, 1);
    assert.equal(m3.audience_exits, 1);

    // Keep unused import check clean
    assert.ok(destinations && randomUUID());
  });
});
