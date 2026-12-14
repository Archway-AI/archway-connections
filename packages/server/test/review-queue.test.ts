// Review 6 Dec 2026, H2: the worker re-checks a row immediately before it sends, so an erasure (or any cancel) that lands after the claim stops the send.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { destinations, erasureReceipts } from "../src/db/schema.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
const sinkCalls: { workspaceId: string; personKeys: string[]; eventIds?: readonly string[] }[] = [];
before(async () => {
  const base = fakeAdapter("fake_marketing", "marketing", { maxBatchSize: 3, requestsPerSecond: 1000 });
  // One group per event, so one claim of three rows is three sequential requests.
  const adapters = { fake_marketing: { ...base, groupKey: (m: { eventId: string }) => String(m.eventId) } };
  t = await createTestApp({ adapters, credentials: new EnvCredentialSource({ CONNECTIONS_SHOP_FAKE_MARKETING_TOKEN: "tok_marketing_secret_123" }) });
  t.deps.erasureSinks = [{ name: "recorder", erase: async (i) => { sinkCalls.push(i as never); } }];
  w = await seedWorkspace(t, { scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads", credentialRef: "shop" }] });
  await t.deps.db.update(destinations).set({ maxConcurrency: 1 });
});
after(async () => { await t.drop(); });
beforeEach(async () => {
  await t.deps.db.execute(sql`truncate delivery_log, deliveries, events, erasure_receipts, consent_withdrawals, privacy_erasure_tombstones, privacy_erasure_pending_sinks restart identity cascade`);
  t.vendor.requests.length = 0; t.vendor.received.clear(); sinkCalls.length = 0;
});
const post = async (id: string, extra: Record<string, unknown> = {}) => { const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: id, ...extra }) }); assert.equal(r.status, 202, r.text); };

/** Runs one worker cycle whose FIRST vendor request waits on a gate. `during` runs while that request is in flight, then the gate opens. */
async function cycleWithGate(during: () => Promise<void>) {
  let release!: () => void;
  const gate = new Promise<void>((res) => { release = res; });
  let first = true;
  const slow = { ...t.deps, fetch: (async (...a: Parameters<typeof fetch>) => { if (first) { first = false; await gate; } return t.vendor.fetch(...a); }) as typeof fetch };
  const sending = runWorkerOnce(slow);
  await new Promise((res) => setTimeout(res, 250));
  await during();
  release();
  return sending;
}

describe("H2: a send after erasure is impossible", () => {
  const person = { email: "erase.me@example.com" };
  const seedThree = async () => { for (const id of ["er_000001", "er_000002", "er_000003"]) await post(id, { traits: person }); };

  it("rows claimed in the same cycle but not yet sent are not sent after the person is erased", async () => {
    await seedThree();
    let r!: Awaited<ReturnType<typeof erasePerson>>;
    await cycleWithGate(async () => { r = await erasePerson(t.deps, w.workspaceId, person); });
    assert.equal(t.vendor.received.size, 1, "only the request already on the wire may complete; the two claimed rows behind it must not be sent");
    assert.equal(r.events_deleted, 3);
    assert.equal(r.stopped_before_send, 2, "two deliveries were stopped before any send began");
    assert.equal(r.in_flight_cancelled, 1, "one send had already started: the vendor may hold it");
    assert.equal(r.deliveries_cancelled, 3);
  });
  it("a delivery that does not hold its lease token any more (the lease expired and another worker claimed it) is not sent", async () => {
    await seedThree();
    await cycleWithGate(async () => { await t.deps.db.execute(sql`update deliveries set lease_token = gen_random_uuid() where status = 'in_flight' and send_started_at is null`); });
    assert.equal(t.vendor.received.size, 1, "the rows whose token changed must not be sent by the old holder");
  });
  it("a cancelled delivery (status no longer in_flight) is not sent", async () => {
    await seedThree();
    await cycleWithGate(async () => { await t.deps.db.execute(sql`update deliveries set status = 'dropped', lease_token = null where status = 'in_flight' and send_started_at is null`); });
    assert.equal(t.vendor.received.size, 1);
  });
  it("the receipt stored with the erasure says what was stopped", async () => {
    await seedThree();
    await cycleWithGate(async () => { await erasePerson(t.deps, w.workspaceId, person, "ticket-1"); });
    const [row] = await t.deps.db.select().from(erasureReceipts);
    assert.equal(row!.stoppedBeforeSend, 2);
    assert.equal(row!.inFlightCancelled, 1);
    const listed = await t.call("GET", `/admin/v1/workspaces/${w.slug}/erasures`, { admin: true });
    assert.equal(listed.json[0].stopped_before_send, 2);
    assert.equal(listed.json[0].in_flight_cancelled, 1);
  });
  it("an erasure with nothing in flight stops queued deliveries and reports no send in progress", async () => {
    await seedThree();
    const r = await erasePerson(t.deps, w.workspaceId, person);
    assert.equal(r.stopped_before_send, 3);
    assert.equal(r.in_flight_cancelled, 0);
    assert.equal((await runWorkerOnce(t.deps)).claimed, 0);
    assert.equal(t.vendor.received.size, 0);
  });
  it("the sinks (ClickHouse) are told the event ids that were erased, not only the person keys", async () => {
    await seedThree();
    await erasePerson(t.deps, w.workspaceId, person);
    assert.equal(sinkCalls.length, 1);
    assert.deepEqual([...(sinkCalls[0]!.eventIds ?? [])].sort(), ["er_000001", "er_000002", "er_000003"]);
    assert.ok(sinkCalls[0]!.personKeys.length > 0);
  });
});
