// Ad ids and one touch per visit travel in the event. The consent that gates them is the one that the event already had: nothing about an event's consent changes here.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { deliveries, events } from "../src/db/schema.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
before(async () => {
  t = await createTestApp({ adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") }, now: () => new Date("2026-12-06T12:00:00Z") });
  w = await seedWorkspace(t, { scope: "unknown", destinations: [{ type: "fake_marketing", name: "ads" }] });
});
after(async () => { await t.drop(); });

const stored = async (eventId: string) => (await t.deps.db.select().from(events).where(eq(events.eventId, eventId)))[0]!;
const withAd = (over: Record<string, unknown> = {}) => evt({
  context: { campaign: { source: "example", medium: "paid", ad_id: "ad_7", campaign_id: "cmp_7" }, touch: { id: "tch_0001", at: "2026-12-06T09:59:00Z", landing_path: "/p" } }, ...over,
});

describe("ad ids and touch in the event", () => {
  it("keeps them at analytics and removes them at unknown and denied", async () => {
    for (const [scope, kept] of [["marketing", true], ["analytics", true], ["unknown", false], ["denied", false]] as const) {
      const event = withAd({ consent: { scope } });
      assert.equal((await t.call("POST", "/v1/track", { key: w.writeKey, body: event })).status, 202);
      const row = await stored(event.event_id as string);
      const context = (row.payload as { context: { campaign?: { ad_id?: string }; touch?: { id: string } } }).context;
      assert.equal(context.campaign?.ad_id, kept ? "ad_7" : undefined, scope);
      assert.equal(context.touch?.id, kept ? "tch_0001" : undefined, scope);
    }
  });

  it("a nested Pixel consent changes nothing for the stored event, and a decided denial keeps the Pixel's ad fields out", async () => {
    const event = withAd({ context: { campaign: undefined, touch: undefined, archway: { consent: { scope: "denied" }, ad: { ad_id: "ad_8" }, touch: { id: "tch_0008", at: "2026-12-06T09:59:00Z" } } } });
    assert.equal((await t.call("POST", "/v1/b", { key: w.writeKey, body: { events: [event], consent: { scope: "marketing" } } })).status, 202);
    const row = await stored(event.event_id as string);
    assert.equal(row.consentScope, "marketing");
    assert.equal(row.consentStated, true, "the batch stated it, as before");
    assert.equal(JSON.stringify(row.payload).includes("ad_8"), false);
    assert.equal(JSON.stringify(row.payload).includes("tch_0008"), false);
  });

  it("a batch that decided still decides an event that has no consent of its own, and its click ids are removed", async () => {
    const event = evt({ context: { archway: { consent: { scope: "marketing" }, click_ids: { gclid: "g_nested" } } } });
    const res = await t.call("POST", "/v1/b", { key: w.writeKey, body: { events: [event], consent: { scope: "denied" } } });
    assert.equal(res.status, 202);
    const row = await stored(event.event_id as string);
    assert.equal(row.consentScope, "denied");
    assert.equal(JSON.stringify(row.payload).includes("g_nested"), false);
    const rows = await t.deps.db.select().from(deliveries).where(eq(deliveries.eventRowId, row.id));
    assert.deepEqual(rows.map((d) => d.status).filter((status) => status === "pending" || status === "in_flight" || status === "delivered"), []);
  });

  it("an event's own consent wins over its batch, as before", async () => {
    const event = evt({ consent: { scope: "marketing" }, context: { archway: { click_ids: { gclid: "g_own" } } } });
    const res = await t.call("POST", "/v1/b", { key: w.writeKey, body: { events: [event], consent: { scope: "denied" } } });
    assert.equal(res.status, 202);
    const row = await stored(event.event_id as string);
    assert.equal(row.consentScope, "marketing");
    assert.equal(row.consentStated, true);
    assert.equal(JSON.stringify(row.payload).includes("g_own"), true);
  });
});
