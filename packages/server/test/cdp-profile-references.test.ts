import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { flushCohortOutbox } from "../src/cdp/materializer.ts";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";

it("projects batch audience entries, a single exit and inbox telemetry onto strict-auth owners", async ctx => {
  let now = new Date("2026-12-15T12:00:00Z");
  const t = await createTestApp({ cdpEnabled: true, now: () => now });
  ctx.after(() => t.drop());
  const pool = t.db.$client;
  const w = await seedWorkspace(t, { scope: "marketing" });
  const base = `/admin/v1/workspaces/${w.slug}/cdp`;
  const request = (method: string, path: string, body: unknown) => t.call(method, base + path, { admin: true, body });
  assert.equal((await request("PUT", "/idr-policy", { strict_auth: true })).status, 200);
  const createShopper = async (customerId: string) => {
    const r = await request("POST", "/profiles", {
      customer_id: customerId, email: customerId + "@example.test", attributes: { country: "US" },
      consent: [
        { channel: "email", purpose: "marketing", status: "subscribed" },
        { channel: "analytics", purpose: "analytics", status: "subscribed" },
      ],
    });
    assert.equal(r.status, 201, r.text);
    return r.json.profile_id as string;
  };
  const first = await createShopper("shopper_42");
  const second = await createShopper("shopper_43");
  const audience = await request("POST", "/audiences", {
    name: "US",
    ir: {
      version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
      root: { kind: "property", property: "country", op: "eq", value: "US" },
    },
  });
  assert.equal(audience.status, 201, audience.text);
  for (const eventName of ["audience_entered", "audience_exited"]) {
    const journeyId = randomUUID();
    const r = await request("POST", "/journeys", {
      journey_id: journeyId, name: eventName, status: "active",
      graph: {
        journeyId, versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [],
        nodes: [
          { id: "entry", type: "entry", triggerKind: "event", eventName, next: "delay" },
          { id: "delay", type: "time_delay", delaySec: 600, next: null },
        ],
      },
    });
    assert.equal(r.status, 201, r.text);
  }
  const enter = await request("POST", "/materialize", { emit_cohort_events: true });
  assert.equal(enter.json.cohort_events_emitted, 2, enter.text);
  now = new Date(now.getTime() + 60_000);
  const patch = await request("PATCH", "/profiles/" + first, { ops: [{ op: "set", key: "country", value: "CA" }] });
  assert.equal(patch.status, 200, patch.text);
  const exit = await request("POST", "/materialize", { emit_cohort_events: true });
  assert.equal(exit.json.audience_exits, 1, exit.text);
  assert.equal(exit.json.cohort_events_emitted, 1, exit.text);
  const runs = await pool.query(`SELECT e.event_name, e.profile_id FROM cdp_events e
    JOIN journey_runs j ON j.workspace_id=e.workspace_id AND j.profile_id=e.profile_id AND j.trigger_event_id=e.event_id
    WHERE e.workspace_id=$1 ORDER BY e.event_name, e.profile_id`, [w.workspaceId]);
  assert.deepEqual(runs.rows, [
    ...[first, second].sort().map(profile_id => ({ event_name: "audience_entered", profile_id })),
    { event_name: "audience_exited", profile_id: first },
  ]);

  const inbox = await request("POST", "/in-app/messages", { profile_id: first, source_module: "campaigns", payload: { title: "Test" } });
  assert.equal(inbox.status, 201, inbox.text);
  assert.deepEqual((await pool.query("SELECT profile_id FROM cdp_events WHERE event_name='message_delivered'")).rows, [{ profile_id: first }]);
  assert.equal((await pool.query("SELECT * FROM cdp_idr_conflicts")).rowCount, 0);

  // The same wire payload from an ordinary producer must still follow strict_auth.
  const event = evt({
    type: "track", event_name: "audience_entered", source: "server", identity: { user_id: first },
    occurred_at: now.toISOString(), properties: { audience_id: audience.json.audience_id, audience_name: "US" },
  });
  const external = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [event] } });
  assert.equal(external.json.accepted, 1, external.text);
  assert.deepEqual((await pool.query("SELECT reason FROM cdp_idr_conflicts")).rows, [{ reason: "strict_auth_collision" }]);
  assert.equal((await pool.query("SELECT * FROM cdp_events WHERE event_id=$1", [event.event_id])).rowCount, 0);
  assert.deepEqual((await pool.query("SELECT profile_id,id_value_norm FROM cdp_identities WHERE id_type='customer_id' ORDER BY id_value_norm")).rows, [
    { profile_id: first, id_value_norm: "shopper_42" }, { profile_id: second, id_value_norm: "shopper_43" },
  ]);
});

it("never creates profiles or falls back to a customer ID for stale cohort references", async ctx => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const other = await seedWorkspace(t, { slug: "other" });
  const pool = t.db.$client;
  const foreign = randomUUID();
  const local = randomUUID();
  await pool.query("INSERT INTO cdp_profiles(workspace_id,profile_id) VALUES ($1,$2),($3,$4)", [other.workspaceId, foreign, w.workspaceId, local]);
  await pool.query(`INSERT INTO cdp_identities(workspace_id,profile_id,id_type,id_value_norm,priority)
    VALUES ($1,$2,'customer_id',$3,10)`, [w.workspaceId, local, foreign]);
  for (const id of [foreign, randomUUID()]) {
    const event = evt({ type: "track", event_name: "audience_entered", identity: { user_id: id }, consent: { scope: "marketing" } });
    await pool.query("INSERT INTO cdp_cohort_outbox(workspace_id,event_id,payload_json) VALUES ($1,$2,$3)", [w.workspaceId, event.event_id, event]);
  }
  assert.equal(await flushCohortOutbox(t.deps, w.workspaceId), 2);
  assert.equal((await pool.query("SELECT * FROM cdp_events")).rowCount, 0);
  assert.equal((await pool.query("SELECT * FROM cdp_profiles")).rowCount, 2);
  assert.equal((await pool.query("SELECT * FROM cdp_identities")).rowCount, 1);
});
