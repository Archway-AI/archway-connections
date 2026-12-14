// Review 6 Dec 2026, M5: deliveries are pruned after 30 days but events live 90. A replay must not take a pruned delivery for "never sent" and send the event again.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { destinations } from "../src/db/schema.ts";
import { pruneOnce } from "../src/lifecycle.ts";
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
  await t.deps.db.execute(sql`truncate delivery_log, deliveries, events restart identity cascade`);
  await t.deps.db.execute(sql`delete from rate_buckets`);
  await t.deps.db.execute(sql`delete from destination_runtime`);
  await t.deps.db.update(destinations).set({ deliveriesPrunedThrough: null, createdAt: new Date("2026-01-01T00:00:00Z") });
  clock = new Date("2026-10-01T12:00:00Z");
});
const post = async (id: string, occurredAt: string) => { const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: id, occurred_at: occurredAt }) }); assert.equal(r.status, 202, r.text); };
const replay = (mode?: "failed" | "all") => t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads!}/replay`, { admin: true, body: { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z", ...(mode ? { mode } : {}) } });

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
    await t.deps.db.execute(sql`delete from deliveries`);
    await t.deps.db.update(destinations).set({ createdAt: new Date("2026-10-15T00:00:00Z"), deliveriesPrunedThrough: new Date("2026-11-20T00:00:00Z") });
    const r = await replay("failed");
    assert.equal(r.json.requeued, 1);
    assert.equal(r.json.past_retention, 0);
  });
  it("events newer than the pruned horizon with no delivery are replayed as before", async () => {
    await post("m5_new_000001", "2026-10-01T11:00:00Z");
    await t.deps.db.execute(sql`delete from deliveries`);
    await t.deps.db.update(destinations).set({ deliveriesPrunedThrough: new Date("2026-09-01T00:00:00Z") });
    assert.equal((await replay("failed")).json.requeued, 1);
  });
  it("prune records the horizon only for destinations whose rows it deleted", async () => {
    await post("m5_old_000003", "2026-10-01T11:00:00Z");
    await runWorkerOnce(t.deps);
    assert.equal((await t.deps.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!)))[0]!.deliveriesPrunedThrough, null);
    clock = new Date(clock.getTime() + 31 * DAY);
    await pruneOnce(t.deps);
    const [d] = await t.deps.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
    assert.ok(d!.deliveriesPrunedThrough);
    assert.equal(d!.deliveriesPrunedThrough!.getTime(), clock.getTime() - 30 * DAY);
  });
});
