import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { erasePerson } from "../src/lifecycle.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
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
});
