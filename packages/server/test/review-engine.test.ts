// Review 6 Dec 2026, M6: only the body of an engine webhook is signed. The topic and webhook-id headers are not, so an event id must come from the body, and a captured body must not be accepted forever.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { like } from "drizzle-orm";
import { events } from "../src/db/schema.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { createTestApp, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
const NOW = new Date("2026-12-06T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString();
before(async () => {
  t = await createTestApp({ adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") }, now: () => NOW });
  w = await seedWorkspace(t, { scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads" }] });
});
after(async () => { await t.drop(); });

const post = (topic: string, payload: unknown, o: { id?: string; sigOver?: string } = {}) => {
  const raw = JSON.stringify(payload);
  return t.call("POST", "/v1/sources/engine", { raw, headers: { "x-shopify-topic": topic, "x-shopify-shop-domain": "shop.example.com", "x-shopify-hmac-sha256": signShopifyBody(o.sigOver ?? raw, w.engineSecret), "x-shopify-webhook-id": o.id ?? `wh_${Math.random().toString(36).slice(2)}` } });
};
const stored = async (prefix: string) => (await t.deps.db.select({ id: events.eventId }).from(events).where(like(events.eventId, `${prefix}%`))).map((r) => r.id).sort();

describe("M6: a replay window on the signed timestamp", () => {
  it("accepts a webhook whose signed processed_at is inside the window", async () => {
    const r = await post("orders/paid", { id: 6001, currency: "USD", totalMinor: "100", processed_at: hoursAgo(5) });
    assert.equal(r.status, 202, r.text);
  });
  it("rejects a captured webhook older than the window with 200 (the engine must not retry it) and stores nothing", async () => {
    const r = await post("orders/paid", { id: 6002, currency: "USD", totalMinor: "100", processed_at: hoursAgo(24 * 30) });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.status, "rejected");
    assert.match(r.json.error, /window/);
    assert.deepEqual(await stored("purchase_6002"), []);
  });
  it("rejects a timestamp far in the future", async () => {
    const r = await post("orders/paid", { id: 6003, currency: "USD", totalMinor: "100", processed_at: hoursAgo(-48) });
    assert.equal(r.json.status, "rejected");
  });
  it("uses the first signed timestamp the payload carries (processed_at, else updated_at, else created_at)", async () => {
    assert.equal((await post("orders/paid", { id: 6004, currency: "USD", totalMinor: "100", updated_at: hoursAgo(24 * 30) })).json.status, "rejected");
    assert.equal((await post("orders/paid", { id: 6005, currency: "USD", totalMinor: "100", created_at: hoursAgo(24 * 30) })).json.status, "rejected");
  });
  it("a payload with no timestamp at all is still accepted: its event id is its content, so a replay is a duplicate", async () => {
    assert.equal((await post("orders/paid", { id: 6006, currency: "USD", totalMinor: "100" })).status, 202);
    assert.equal((await post("orders/paid", { id: 6006, currency: "USD", totalMinor: "100" })).json.status, "duplicate");
  });
  it("the window is a setting", async () => {
    t.deps.engineReplayWindowMs = 2 * 3600_000;
    try { assert.equal((await post("orders/paid", { id: 6007, currency: "USD", totalMinor: "100", processed_at: hoursAgo(5) })).json.status, "rejected"); }
    finally { t.deps.engineReplayWindowMs = undefined; }
  });
});

describe("M6: the event id comes from signed content only", () => {
  const refund = { id: 6101, currency: "USD", refundedMinor: "500", processed_at: hoursAgo(1) };
  it("a refund with a signed refund id: the same body under another webhook id is the same event", async () => {
    assert.equal((await post("refunds/create", { ...refund, stripeRefundId: "re_6101" }, { id: "wh_a" })).status, 202);
    const again = await post("refunds/create", { ...refund, stripeRefundId: "re_6101" }, { id: "wh_b" });
    assert.equal(again.json.status, "duplicate");
    assert.deepEqual(await stored("refund_6101"), ["refund_6101_re_6101"]);
  });
  it("a refund with no refund id: the webhook id header is never part of the event id", async () => {
    const body = { ...refund, id: 6102, updated_at: hoursAgo(1) };
    assert.equal((await post("refunds/create", body, { id: "wh_c" })).status, 202);
    const again = await post("refunds/create", body, { id: "wh_d" });
    assert.equal(again.json.status, "duplicate", "the same signed body is the same refund however the unsigned header changes");
    const ids = await stored("refund_6102");
    assert.equal(ids.length, 1);
    assert.ok(!ids[0]!.includes("wh_"), ids[0]);
  });
  it("a different refund of the same order (a different signed updated_at) is a different event", async () => {
    const a = { id: 6103, currency: "USD", refundedMinor: "100", updated_at: hoursAgo(3) };
    await post("refunds/create", a);
    await post("refunds/create", { ...a, refundedMinor: "200", updated_at: hoursAgo(2) });
    assert.equal((await stored("refund_6103")).length, 2);
  });
  it("an orders/paid body replayed under the refunds/create topic is not a refund (the topic header is not signed)", async () => {
    const paid = { id: 6104, currency: "USD", totalMinor: "9900", processed_at: hoursAgo(1) };
    const r = await post("refunds/create", paid, { id: "wh_attacker" });
    assert.equal(r.json.status, "rejected");
    assert.deepEqual(await stored("refund_6104"), []);
  });
  it("a body that names its own topic must match the topic header", async () => {
    const r = await post("customers/create", { id: 6105, email: "x@example.com", topic: "orders/paid", processed_at: hoursAgo(1) });
    assert.equal(r.json.status, "rejected");
    assert.deepEqual(await stored("customer_6105"), []);
  });
});
