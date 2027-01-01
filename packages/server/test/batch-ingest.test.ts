import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { ingestRaw, storeEngineEvent } from "../src/ingest.ts";
import { sources } from "../src/db/schema.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { countPoolSql, createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("batch ingest with Postgres 18 and CDP enabled", () => {
  let t: TestApp;
  const now = new Date("2026-12-06T12:00:00Z");

  const workspace = (slug: string) => seedWorkspace(t, {
    slug,
    scope: "marketing",
    destinations: [{ type: "fake_marketing", name: "ads" }, { type: "fake_analytics", name: "analytics" }],
  });
  const sendBatch = async (key: string, events: unknown[]) => {
    const res = await t.call("POST", "/v1/batch", { key, body: { events } });
    assert.equal(res.status, 202, res.text);
    return res.json.results;
  };

  before(async () => {
    t = await createTestApp({
      cdpEnabled: true,
      now: () => now,
      adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing"), fake_analytics: fakeAdapter("fake_analytics", "analytics") },
    });
  });
  after(async () => { await t?.drop(); });

  it("keeps a started send blocked when another source submits a copy via track or batch", async () => {
    const w = await workspace("started-send");
    const source = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, {
      admin: true, body: { kind: "http", name: "second", default_consent_scope: "marketing" },
    });
    assert.equal(source.status, 201, source.text);
    const track = evt({ event_id: "started_track" });
    const batch = evt({ event_id: "started_batch" });
    const internal = evt({ event_id: "started_internal" });
    const purchase = evt({ event_id: "purchase_7021" });
    await sendBatch(w.writeKey, [track, batch, internal, purchase]);
    const read = async () => (await t.pool.query(
      "select event_row_id, status, attempts, send_started_at from deliveries where destination_id = $1 order by event_id",
      [w.dests.ads],
    )).rows;
    await t.pool.query(
      "update deliveries set status = 'blocked_consent', attempts = 2, send_started_at = $1 where destination_id = $2",
      [now, w.dests.ads],
    );
    const original = await read();
    assert.equal(original.length, 4);
    // Only the marketing copies have prior receipts. The other route must still enqueue.
    await t.pool.query("delete from deliveries where destination_id = $1", [w.dests.analytics]);
    const key = source.json.write_key;
    const result = await t.call("POST", "/v1/track", { key, body: track });
    assert.equal(result.status, 202, result.text);
    const [copy, fresh] = await sendBatch(key, [batch, evt({ event_id: "fresh_batch" })]);
    // Public results describe the source's plan, independent of delivery state.
    assert.deepEqual(result.json.results[0].routed, fresh.routed);
    assert.deepEqual(copy.routed, fresh.routed);
    assert.deepEqual(fresh.routed, { [w.dests.ads!]: "pending", [w.dests.analytics!]: "pending" });
    const second = (await t.db.select().from(sources)).find((s) => s.id === source.json.id);
    assert.ok(second);
    const [receipt] = await ingestRaw(t.deps, second, [internal], {});
    assert.ok(receipt?.status === "accepted");
    assert.deepEqual(receipt.routed, { [w.dests.ads!]: "left_alone", [w.dests.analytics!]: "pending" });
    const raw = JSON.stringify({ id: 7021, currency: "USD", totalMinor: "100", processed_at: now.toISOString() });
    const signed = await t.call("POST", "/v1/sources/engine", {
      raw, headers: {
        "x-shopify-topic": "orders/paid",
        "x-shopify-shop-domain": `${w.slug}.example.com`,
        "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret),
      },
    });
    assert.equal(signed.status, 202, signed.text);
    assert.deepEqual(signed.json.routed, fresh.routed);
    const [newDelivery, ...prior] = await read();
    assert.equal(newDelivery.status, "pending");
    assert.deepEqual(prior, original);
  });

  it("reuses existing and newly created iid profiles, preserving first accepted duplicates and rejecting erased neighbors", async () => {
    const w = await workspace("batch-profile-dedupe");
    const event = (eventId: string, iid: string) => evt({ event_id: eventId, identity: { instance_id: iid } });
    await sendBatch(w.writeKey, [event("seed_existing", "browser_one"), event("seed_erased", "browser_erased")]);
    await erasePerson(t.deps, w.workspaceId, { instance_id: "browser_erased" });

    const batch = [
      event("existing_second", "browser_one"),
      event("blocked_iid", "browser_erased"),
      event("first_new_iid", "browser_two"),
      event("first_new_iid", "duplicate_browser"),
      event("second_new_iid", "browser_two"),
      event("seed_existing", "duplicate_browser"),
    ];
    const results = await sendBatch(w.writeKey, batch);
    assert.deepEqual(results.map((r: { status: string }) => r.status), ["accepted", "rejected", "accepted", "duplicate", "accepted", "duplicate"]);
    assert.deepEqual(results[1].issues, [{ path: "identity", message: "person_erased" }]);
    assert.deepEqual(results[0].routed, { [w.dests.ads!]: "pending", [w.dests.analytics!]: "pending" });

    const { rows } = await t.db.execute<{ id_value_norm: string; event_ids: string[] }>(sql`
      SELECT i.id_value_norm, array_agg(e.event_id ORDER BY e.event_id) AS event_ids
      FROM cdp_identities i JOIN cdp_events e USING (workspace_id, profile_id)
      WHERE i.workspace_id = ${w.workspaceId}::uuid
      GROUP BY i.id_value_norm ORDER BY i.id_value_norm`);
    assert.deepEqual(rows, [
      { id_value_norm: "browser_one", event_ids: ["existing_second", "seed_existing"] },
      { id_value_norm: "browser_two", event_ids: ["first_new_iid", "second_new_iid"] },
    ]);
    const deliveryCount = await t.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM deliveries WHERE workspace_id = ${w.workspaceId}::uuid`);
    assert.equal(deliveryCount.rows[0]?.n, 8);
  });

  it("applies a withdrawal recorded under a phone's legacy bare 10-digit hash to a late event of that phone", async () => {
    const w = await workspace("batch-legacy-phone-withdrawal");
    const legacyKey = `ph:${createHash("sha256").update("5551234567", "utf8").digest("hex")}`;
    await t.db.execute(sql`INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
      VALUES (${w.workspaceId}::uuid, ${legacyKey}, 'denied', '2026-12-06T11:00:00Z')`);
    const results = await sendBatch(w.writeKey, [
      evt({ event_id: "legacy_phone_late", identity: { instance_id: "browser_legacy_phone" }, traits: { phone: "+1 (555) 123-4567" }, occurred_at: "2026-12-06T10:00:00Z" }),
      evt({ event_id: "legacy_phone_after", identity: { instance_id: "browser_legacy_phone_2" }, traits: { phone: "5551234567" }, occurred_at: "2026-12-06T11:30:00Z" }),
    ]);
    assert.deepEqual([results[0].routed[w.dests.ads!], results[0].routed[w.dests.analytics!]], ["blocked_consent", "blocked_consent"]);
    assert.deepEqual([results[1].routed[w.dests.ads!], results[1].routed[w.dests.analytics!]], ["pending", "pending"]);

    const replay = await t.call("POST", `/admin/v1/workspaces/batch-legacy-phone-withdrawal/destinations/${w.dests.ads}/replay`, {
      admin: true, body: { from: "2026-12-06T09:00:00Z", to: now.toISOString(), mode: "failed" },
    });
    assert.equal(replay.status, 200, replay.text);
    assert.deepEqual(replay.json, { examined: 2, blocked_consent: 1, requeued: 0, left_alone: 1, filtered: 0, skipped: 0, past_retention: 0 });
    const { rows } = await t.pool.query("SELECT event_id, status FROM deliveries WHERE destination_id = $1 ORDER BY event_id", [w.dests.ads]);
    assert.deepEqual(rows, [
      { event_id: "legacy_phone_after", status: "pending" },
      { event_id: "legacy_phone_late", status: "blocked_consent" },
    ]);
  });

  it("matches a canonical withdrawal when replaying an event stored with a legacy phone key", async () => {
    const w = await workspace("replay-old-phone");
    const phoneKey = (digits: string) => "ph:" + createHash("sha256").update(digits).digest("hex");
    const oldKey = phoneKey("5551234567");
    await sendBatch(w.writeKey, [
      evt({ event_id: "old_phone_event", traits: { phone: "5551234567" }, occurred_at: "2026-12-06T10:00:00Z" }),
    ]);
    await t.db.execute(sql`update events set person_keys = array[${oldKey}] where workspace_id = ${w.workspaceId}`);
    await t.db.execute(sql`update deliveries set status = 'dead' where workspace_id = ${w.workspaceId}`);
    await t.db.execute(sql`insert into consent_withdrawals (workspace_id, person_key, scope, effective_at)
      values (${w.workspaceId}, ${phoneKey("15551234567")}, 'denied', '2026-12-06T11:00:00Z')`);
    const r = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads}/replay`, {
      admin: true, body: { from: "2026-12-06T09:00:00Z", to: now.toISOString(), mode: "failed" },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.blocked_consent, 1);
    const stored = await t.pool.query("select person_keys from events where workspace_id = $1", [w.workspaceId]);
    assert.deepEqual(stored.rows, [{ person_keys: [oldKey] }]);
  });

  it("applies a legacy bare 10-digit phone withdrawal to a single-event engine order of that phone", async () => {
    const w = await workspace("engine-legacy-phone-withdrawal");
    const legacyKey = `ph:${createHash("sha256").update("5551234567", "utf8").digest("hex")}`;
    await t.db.execute(sql`INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
      VALUES (${w.workspaceId}::uuid, ${legacyKey}, 'denied', '2026-12-06T11:00:00Z')`);
    const { rows: [source] } = await t.db.execute<Parameters<typeof storeEngineEvent>[1]>(sql`SELECT id, workspace_id AS "workspaceId", kind, name, key_prefix AS "keyPrefix", key_hash AS "keyHash", hmac_secret_sealed AS "hmacSecretSealed", default_consent_scope AS "defaultConsentScope", environment, rate_limit_per_minute AS "rateLimitPerMinute", disabled_at AS "disabledAt", created_at AS "createdAt" FROM sources WHERE id = ${w.engineSourceId}::uuid`);
    assert.ok(source);
    const order = (id: string, occurredAt: string, phone: string) => ({
      protocol_version: "archway.event.v1" as const,
      event_id: `purchase_${id}`,
      type: "track" as const,
      event_name: "purchase",
      occurred_at: occurredAt,
      source: "server" as const,
      environment: "production" as const,
      build: "engine",
      identity: { instance_id: null, session_id: null, user_id: null },
      traits: { phone },
      context: { click_ids: {} },
      consent: { scope: "marketing" as const },
      properties: { order_id: id, currency: "USD", value_minor: 2500 },
    });
    const routedOf = (r: Awaited<ReturnType<typeof storeEngineEvent>>) => ("routed" in r && r.routed ? [r.routed[w.dests.ads!], r.routed[w.dests.analytics!]] : []);
    const late = await storeEngineEvent(t.deps, source, order("engine_legacy_late", "2026-12-06T10:00:00Z", "5551234567"), false);
    assert.equal(late.status, "accepted");
    assert.deepEqual(routedOf(late), ["blocked_consent", "blocked_consent"]);
    const after = await storeEngineEvent(t.deps, source, order("engine_legacy_after", "2026-12-06T11:30:00Z", "5551234567"), false);
    assert.deepEqual(routedOf(after), ["pending", "pending"]);
    const { rows } = await t.db.execute<{ person_keys: string[] }>(sql`SELECT person_keys FROM events WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = 'purchase_engine_legacy_late'`);
    assert.ok(rows[0] && !rows[0].person_keys.includes(legacyKey), "events.person_keys stays canonical");
  });

  it("applies legacy padded withdrawals and preserves the order and scope of withdrawals within a batch", async () => {
    const w = await workspace("batch-withdrawals");
    await t.db.execute(sql`INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
      VALUES (${w.workspaceId}::uuid, 'iid: padded ', 'denied', '2026-12-06T11:00:00Z')`);

    const browserEvent = (id: string, time: string, scope?: "denied" | "analytics") => evt({
      event_id: id, identity: { instance_id: "browser_consents" }, occurred_at: `2026-12-06T${time}:00Z`, ...(scope ? { consent: { scope } } : {}),
    });
    const results = await sendBatch(w.writeKey, [
      evt({ event_id: "legacy_covered", identity: { instance_id: "padded" } }),
      evt({ event_id: "skipped_for_mapping", event_name: "custom_skip_me" }),
      browserEvent("earlier_view", "10:05"),
      browserEvent("first_withdrawal", "11:00", "denied"),
      browserEvent("covered_late", "10:55"),
      browserEvent("later_withdrawal", "11:30", "analytics"),
      browserEvent("still_denied", "11:15"),
      browserEvent("new_view", "11:45"),
    ]);
    const routeKinds = (index: number) => [results[index].routed[w.dests.ads!], results[index].routed[w.dests.analytics!]];
    assert.deepEqual(routeKinds(0), ["blocked_consent", "blocked_consent"]);
    assert.deepEqual(routeKinds(1), ["skipped", "skipped"]);
    assert.deepEqual(routeKinds(2), ["pending", "pending"]);
    assert.deepEqual(routeKinds(4), ["blocked_consent", "blocked_consent"]);
    assert.deepEqual(routeKinds(6), ["blocked_consent", "blocked_consent"]);
    assert.deepEqual(routeKinds(7), ["pending", "pending"]);

    const deliveryStatus = await t.db.execute<{ status: string }>(sql`
      SELECT status FROM deliveries WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = 'earlier_view'`);
    assert.deepEqual(deliveryStatus.rows, [{ status: "blocked_consent" }, { status: "blocked_consent" }]);
    const log = await t.db.execute<{ outcome: string }>(sql`
      SELECT outcome FROM delivery_log WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = 'skipped_for_mapping'`);
    assert.deepEqual(log.rows, [{ outcome: "skipped" }, { outcome: "skipped" }]);

    const projected = await t.db.execute<{ event_id: string }>(sql`
      SELECT event_id FROM cdp_events WHERE workspace_id = ${w.workspaceId}::uuid ORDER BY event_id`);
    assert.deepEqual(projected.rows.map((row) => row.event_id), ["earlier_view", "later_withdrawal", "new_view", "skipped_for_mapping"]);
  });

  it("lets a later event exit a journey enrolled by the first event of the same batch", async () => {
    const w = await workspace("batch-journey-transition");
    const journeyId = randomUUID();
    const graph: JourneyGraph = {
      journeyId, versionId: randomUUID(), versionNum: 1, entryNodeId: "entry",
      exitRules: [{ eventName: "custom_batch_exit", matchCorrelationKey: false, reason: "stopped" }],
      nodes: [{ id: "entry", type: "entry", triggerKind: "event", eventName: "custom_batch_entry", next: null }],
    };
    const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
      admin: true, body: { journey_id: journeyId, name: "Batch enrollment", status: "active", graph },
    });
    assert.equal(created.status, 201, created.text);
    await sendBatch(w.writeKey, [
      evt({ event_id: "entry_view", event_name: "custom_batch_entry" }),
      evt({ event_id: "other_withdrawal", identity: { instance_id: "browser_other" }, consent: { scope: "denied" } }),
      evt({ event_id: "exit_view", event_name: "custom_batch_exit" }),
    ]);
    const runs = await t.db.execute<{ trigger_event_id: string; status: string }>(sql`
      SELECT trigger_event_id, status FROM journey_runs WHERE workspace_id = ${w.workspaceId}::uuid`);
    assert.deepEqual(runs.rows, [{ trigger_event_id: "entry_view", status: "exited" }]);
  });

  it("keeps 1,000 anon page_view events bounded to <=25 SQL per 100-event batch with an unrelated active journey while enrolling matching triggers", async () => {
    const w = await workspace("batch-active-journey-fastpath");
    const journeyId = randomUUID();
    const graph: JourneyGraph = {
      journeyId,
      versionId: randomUUID(),
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [{ eventName: "purchase", matchCorrelationKey: false, reason: "purchased" }],
      nodes: [{ id: "entry", type: "entry", triggerKind: "event", eventName: "cart_updated", next: null }],
    };
    const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
      admin: true,
      body: { journey_id: journeyId, name: "Cart Recovery", status: "active", graph },
    });
    assert.equal(created.status, 201, created.text);

    const counter = countPoolSql(t.deps.db.$client);
    try {
      for (let b = 0; b < 10; b++) {
        const batch = Array.from({ length: 100 }, (_, i) =>
          evt({ event_id: `anon_j_${b}_${i}`, event_name: "page_view", identity: { instance_id: `anon_dev_${b}_${i}` } }),
        );
        counter.reset();
        await sendBatch(w.writeKey, batch);
        assert.ok(counter.dataCount <= 25, `batch ${b} expected <=25 SQL data queries with unrelated active journey, got ${counter.dataCount}`);
      }
    } finally {
      counter.restore();
    }

    const counts = await t.db.execute<{ profiles: number; events: number; runs: number }>(sql`
      SELECT
        (SELECT count(*)::int FROM cdp_profiles WHERE workspace_id = ${w.workspaceId}::uuid) AS profiles,
        (SELECT count(*)::int FROM cdp_events WHERE workspace_id = ${w.workspaceId}::uuid) AS events,
        (SELECT count(*)::int FROM journey_runs WHERE workspace_id = ${w.workspaceId}::uuid) AS runs`);
    assert.deepEqual(counts.rows[0], { profiles: 1000, events: 1000, runs: 0 });

    await sendBatch(w.writeKey, [
      evt({ event_id: "mix_pv_1", event_name: "page_view", identity: { instance_id: "mix_dev_1" } }),
      evt({ event_id: "mix_cart_1", event_name: "cart_updated", identity: { instance_id: "mix_dev_cart" } }),
      evt({ event_id: "mix_pv_2", event_name: "page_view", identity: { instance_id: "mix_dev_2" } }),
    ]);
    const runs = await t.db.execute<{ trigger_event_id: string; status: string }>(sql`
      SELECT trigger_event_id, status FROM journey_runs WHERE workspace_id = ${w.workspaceId}::uuid`);
    assert.deepEqual(runs.rows, [{ trigger_event_id: "mix_cart_1", status: "waiting_time" }]);
  });

  it("bulk-projects known-user + traits + identify batches while preserving merges, shared-device isolation, and tombstones", async () => {
    const w = await workspace("batch-known-users");
    await sendBatch(w.writeKey, [
      evt({ event_id: "seed_anon_merge", event_name: "page_view", identity: { instance_id: "merge_dev_1" } }),
      evt({
        event_id: "seed_existing_known",
        type: "identify",
        event_name: "identify",
        identity: { user_id: "existing_u_1", instance_id: "existing_dev_1" },
        traits: { first_name: "Old", country: "US", email: "existing@example.test" },
      }),
      evt({ event_id: "seed_erased_user", type: "identify", event_name: "identify", identity: { user_id: "erased_u_1" } }),
    ]);
    await erasePerson(t.deps, w.workspaceId, { user_id: "erased_u_1" });

    const pureBatch = Array.from({ length: 100 }, (_, i) =>
      evt({
        event_id: `ku_bulk_${i}`,
        type: i % 2 === 0 ? "identify" : "track",
        event_name: i % 2 === 0 ? "identify" : "page_view",
        identity: { user_id: `ku_user_${i}`, instance_id: `ku_dev_${i}` },
        traits: {
          first_name: `User${i}`,
          email: `user${i}@example.test`,
          phone: `+1555000${String(i).padStart(4, "0")}`,
          extra: { tier: i % 2 === 0 ? "vip" : "std" },
        },
      }),
    );
    const counter = countPoolSql(t.deps.db.$client);
    try {
      counter.reset();
      await sendBatch(w.writeKey, pureBatch);
      assert.ok(counter.dataCount <= 25, `known-user 100-event batch expected <=25 SQL data queries, got ${counter.dataCount}`);
    } finally {
      counter.restore();
    }

    const mixedResults = await sendBatch(w.writeKey, [
      evt({
        event_id: "upd_existing_known",
        type: "identify",
        event_name: "identify",
        identity: { user_id: "existing_u_1", instance_id: "existing_dev_1" },
        traits: { first_name: "Updated", city: "Austin" },
      }),
      evt({
        event_id: "merge_into_known",
        type: "identify",
        event_name: "identify",
        identity: { user_id: "merge_known_1", instance_id: "merge_dev_1" },
        traits: { first_name: "Merged", email: "merged@example.test" },
      }),
      evt({
        event_id: "blocked_erased_u",
        type: "identify",
        event_name: "identify",
        identity: { user_id: "erased_u_1" },
        traits: { first_name: "Ghost" },
      }),
      evt({
        event_id: "shared_dev_other_user",
        type: "track",
        event_name: "page_view",
        identity: { user_id: "other_u_2", instance_id: "existing_dev_1" },
        traits: { first_name: "Other" },
      }),
    ]);
    assert.deepEqual(mixedResults.map((r: { status: string }) => r.status), ["accepted", "accepted", "rejected", "accepted"]);
    assert.deepEqual(mixedResults[2].issues, [{ path: "identity", message: "person_erased" }]);

    const existingProf = await t.db.execute<{ profile_id: string; attributes: Record<string, unknown> }>(sql`
      SELECT p.profile_id, p.attributes
      FROM cdp_profiles p JOIN cdp_identities i USING (workspace_id, profile_id)
      WHERE i.workspace_id = ${w.workspaceId}::uuid AND i.id_type = 'customer_id' AND i.id_value_norm = 'existing_u_1'`);
    assert.deepEqual(existingProf.rows[0]?.attributes, { first_name: "Updated", country: "US", city: "Austin" });

    const otherProf = await t.db.execute<{ profile_id: string; attributes: Record<string, unknown> }>(sql`
      SELECT p.profile_id, p.attributes
      FROM cdp_profiles p JOIN cdp_identities i USING (workspace_id, profile_id)
      WHERE i.workspace_id = ${w.workspaceId}::uuid AND i.id_type = 'customer_id' AND i.id_value_norm = 'other_u_2'`);
    assert.equal(otherProf.rows.length, 1);
    assert.notEqual(otherProf.rows[0]?.profile_id, existingProf.rows[0]?.profile_id);
    assert.deepEqual(otherProf.rows[0]?.attributes, { first_name: "Other" });

    const mergedProf = await t.db.execute<{ profile_id: string; attributes: Record<string, unknown> }>(sql`
      SELECT p.profile_id, p.attributes
      FROM cdp_profiles p JOIN cdp_identities i USING (workspace_id, profile_id)
      WHERE i.workspace_id = ${w.workspaceId}::uuid AND i.id_type = 'customer_id' AND i.id_value_norm = 'merge_known_1'`);
    assert.equal(mergedProf.rows.length, 1);
    assert.deepEqual(mergedProf.rows[0]?.attributes, { first_name: "Merged" });
    const mergedEvents = await t.db.execute<{ event_id: string }>(sql`
      SELECT event_id FROM cdp_events WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${mergedProf.rows[0]!.profile_id}::uuid ORDER BY event_id`);
    assert.deepEqual(mergedEvents.rows.map((r) => r.event_id), ["merge_into_known", "seed_anon_merge"]);

    const bulkSummary = await t.db.execute<{ email_eps: number; sms_eps: number; erased_ids: number }>(sql`
      SELECT
        (SELECT count(*)::int FROM cdp_channel_endpoints WHERE workspace_id = ${w.workspaceId}::uuid AND channel = 'email') AS email_eps,
        (SELECT count(*)::int FROM cdp_channel_endpoints WHERE workspace_id = ${w.workspaceId}::uuid AND channel = 'sms') AS sms_eps,
        (SELECT count(*)::int FROM cdp_identities WHERE workspace_id = ${w.workspaceId}::uuid AND id_value_norm = 'erased_u_1') AS erased_ids`);
    assert.deepEqual(bulkSummary.rows[0], { email_eps: 102, sms_eps: 100, erased_ids: 0 });
  });

  it("batches stated analytics and denied withdrawals in bounded SQL while preserving routing, revocation, and tombstone parity", async () => {
    const w = await workspace("batch-consent-withdrawals-perf");

    // Seed an earlier marketing event to verify retroactive stopping + delivery_log inside the bulk withdrawal path,
    // and erase one user_id to verify an erased uid is never recorded in consent_withdrawals while the live device still withdraws.
    await sendBatch(w.writeKey, [
      evt({
        event_id: "prior_mkt_to_stop",
        identity: { instance_id: "retro_dev_0" },
        occurred_at: "2026-12-06T10:00:00Z",
        consent: { scope: "marketing" },
      }),
      evt({
        event_id: "seed_erased_revoke_uid",
        identity: { user_id: "erased_revoke_u" },
        occurred_at: "2026-12-06T10:00:00Z",
        consent: { scope: "marketing" },
      }),
    ]);
    await erasePerson(t.deps, w.workspaceId, { user_id: "erased_revoke_u" });

    const analyticsDistinct = Array.from({ length: 100 }, (_, i) =>
      evt({
        event_id: `an_dist_${i}`,
        event_name: "page_view",
        occurred_at: new Date(now.getTime() - (100 - i) * 1000).toISOString(),
        identity: { instance_id: i === 0 ? "retro_dev_0" : `an_dev_${i}` },
        traits: { email: `an_${i}@example.test` },
        consent: { scope: "analytics", analytics_storage: "granted", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" },
      }),
    );

    const analyticsSamePerson = Array.from({ length: 100 }, (_, i) =>
      evt({
        event_id: `an_same_${i}`,
        event_name: "page_view",
        occurred_at: new Date(now.getTime() - (100 - i) * 1000).toISOString(),
        identity: { instance_id: "same_person_dev" },
        traits: { email: "same_person@example.test" },
        consent: { scope: "analytics", analytics_storage: "granted", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" },
      }),
    );

    const deniedDistinct = Array.from({ length: 100 }, (_, i) =>
      evt({
        event_id: `den_dist_${i}`,
        event_name: "page_view",
        occurred_at: new Date(now.getTime() - (100 - i) * 1000).toISOString(),
        identity: {
          instance_id: `den_dev_${i}`,
          user_id: i === 0 ? "erased_revoke_u" : i % 4 === 0 ? `den_uid_${i}` : null,
        },
        consent: { scope: "denied", analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" },
      }),
    );

    const counter = countPoolSql(t.deps.db.$client);
    try {
      counter.reset();
      const anDistRes = await sendBatch(w.writeKey, analyticsDistinct);
      assert.ok(counter.dataCount <= 30, `analytics 100-distinct batch expected <=30 SQL data queries, got ${counter.dataCount}`);
      assert.equal(anDistRes.every((r: { status: string }) => r.status === "accepted"), true);
      assert.deepEqual(anDistRes[0].routed, { [w.dests.ads!]: "blocked_consent", [w.dests.analytics!]: "pending" });

      counter.reset();
      const anSameRes = await sendBatch(w.writeKey, analyticsSamePerson);
      assert.ok(counter.dataCount <= 25, `analytics 100-same-person batch expected <=25 SQL data queries, got ${counter.dataCount}`);
      assert.equal(anSameRes.every((r: { status: string }) => r.status === "accepted"), true);

      counter.reset();
      const denRes = await sendBatch(w.writeKey, deniedDistinct);
      assert.ok(counter.dataCount <= 20, `denied 100-distinct batch expected <=20 SQL data queries, got ${counter.dataCount}`);
      assert.equal(denRes.every((r: { status: string }) => r.status === "accepted"), true);
      assert.deepEqual(denRes[0].routed, { [w.dests.ads!]: "blocked_consent", [w.dests.analytics!]: "blocked_consent" });
    } finally {
      counter.restore();
    }

    // Prior marketing delivery for retro_dev_0 must be retroactively blocked + logged while its analytics delivery stays pending.
    const retroDeliveries = await t.db.execute<{ dest: string; status: string; last_error: string | null }>(sql`
      SELECT x.name AS dest, d.status, d.last_error
      FROM deliveries d JOIN destinations x ON x.id = d.destination_id
      WHERE d.workspace_id = ${w.workspaceId}::uuid AND d.event_id = 'prior_mkt_to_stop'
      ORDER BY x.name`);
    assert.deepEqual(retroDeliveries.rows, [
      { dest: "ads", status: "blocked_consent", last_error: "consent withdrawn" },
      { dest: "analytics", status: "pending", last_error: null },
    ]);
    const retroLog = await t.db.execute<{ outcome: string; error: string | null }>(sql`
      SELECT outcome, error FROM delivery_log WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = 'prior_mkt_to_stop'`);
    assert.deepEqual(retroLog.rows, [{ outcome: "blocked_consent", error: "consent withdrawn" }]);

    // Monotonic same-person analytics events must keep sequential error reason (not falsely marked "consent withdrawn" by a later event in the slice).
    const firstSameErr = await t.db.execute<{ last_error: string | null }>(sql`
      SELECT last_error FROM deliveries
      WHERE workspace_id = ${w.workspaceId}::uuid AND destination_id = ${w.dests.ads!}::uuid AND event_id = 'an_same_0'`);
    assert.equal(firstSameErr.rows[0]?.last_error, "needs marketing consent, event scope is analytics");

    // Non-erased denied revocation uids are recorded; erased uid is excluded while its live device iid is still recorded.
    const revocationCheck = await t.db.execute<{ person_key: string; scope: string }>(sql`
      SELECT person_key, scope FROM consent_withdrawals
      WHERE workspace_id = ${w.workspaceId}::uuid
        AND person_key IN ('uid:erased_revoke_u', 'iid:den_dev_0', 'uid:den_uid_4')
      ORDER BY person_key`);
    assert.deepEqual(revocationCheck.rows, [
      { person_key: "iid:den_dev_0", scope: "denied" },
      { person_key: "uid:den_uid_4", scope: "denied" },
    ]);
  });
});
