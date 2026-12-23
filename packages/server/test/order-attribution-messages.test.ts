// A message is known by everything that its statement is computed from, and it names every order that any reader can take from it.
// Two messages that share an event id and the times they state, but differ in what they say, are two messages: the order in which they arrive changes no row.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { erasePerson } from "../src/lifecycle.ts";
import { api, attrs, DENIED, MARKETING, startAttribution } from "./attribution-harness.ts";
import { failingOrder } from "./attribution-arrival.ts";
import type { Step } from "./attribution-arrival.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
let posts = 0;
const app = async (cost: number) => {
  if (!h || posts + cost > 90) { await h?.t.drop(); h = await startAttribution(); a = api(h.t, h.w); posts = 0; }
  posts += cost;
};
after(async () => { await h?.t.drop(); });

const O = (cid = "v1", id = "o5"): Step => ({ name: `O${id}`, send: () => a.postOrder(id, attrs("marketing", { cid })) });
const track = (name: string, body: Record<string, unknown>): Step => ({ name, send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body }) });
const batch = (name: string, body: Record<string, unknown>): Step => ({ name, send: () => h.t.call("POST", "/v1/b", { key: h.w.writeKey, body }) });
const D = (over: Record<string, unknown> = {}) => ({ event_id: "denial_03", event_name: "consent_updated", identity: { instance_id: "v1" }, occurred_at: "2026-12-06T10:00:00Z", consent: DENIED, ...over });

describe("two messages with one event id and the same stated times are two messages when their content differs", () => {
  it("a denial, and the same denial with a consent that cannot be read", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O(), track("D", D()), track("D7", D({ consent: 7 }))], []), undefined);
  });
  for (const [name, second] of [
    ["a consent with a scope that is none", { consent: { scope: "nope" } }],
    ["a nested consent that cannot be read", { context: { archway: { consent: { scope: "nope" } } } }],
    ["a consent of a string", { consent: "denied" }],
  ] as [string, Record<string, unknown>][]) {
    it(`a denial, and the same denial with ${name}`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O(), track("D", D()), track("Dx", D(second))], [], [false]), undefined);
    });
  }
  it("a denial of one visitor, and a denial of another with the same event id", async () => {
    await app(24);
    const at = "2026-12-06T11:30:00Z";
    assert.equal(await failingOrder(h.t, a.shape, [O("v1", "o5"), O("v2", "o6"), track("D1", D({ occurred_at: at })), track("D2", D({ occurred_at: at, identity: { instance_id: "v2" } }))], [], [false]), undefined);
  });
  it("a denial and a message of the same id with another time", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O(), track("D", D()), track("Dlate", D({ occurred_at: "2026-12-06T11:30:00Z" }))], []), undefined);
  });
  it("one event of a batch under a batch consent that denies, and under one that cannot be read", async () => {
    await app(12);
    const event = { event_id: "denial_03", event_name: "page_view", identity: { instance_id: "v1" }, occurred_at: "2026-12-06T10:00:00Z" };
    assert.equal(await failingOrder(h.t, a.shape, [O(), batch("B1", { consent: DENIED, batch: [event] }), batch("B2", { consent: 7, batch: [event] })], []), undefined);
  });
  it("a batch with no consent and a batch with `consent: null` are two messages", async () => {
    await app(12);
    const event = D({ occurred_at: "2026-12-06T10:00:00Z" });
    // Without a batch consent the denial stands at 10:00 and the order of 11:00 stays; a batch consent of null cannot be read, so it refuses from the time of receipt.
    assert.equal(await failingOrder(h.t, a.shape, [O(), batch("B", { events: [event] }), batch("Bnull", { events: [event], consent: null })], []), undefined);
  });
  it("a batch with no sent time and a batch whose sent time is no time are two messages", async () => {
    await app(12);
    const event = D({ occurred_at: "2026-12-06T10:00:00Z" });
    // Without a sent time the denial stands at 10:00 and the order of 11:00 stays; a sent time that cannot be read makes the batch take effect at the time of receipt, which hides the order.
    assert.equal(await failingOrder(h.t, a.shape, [O(), batch("B", { events: [event] }), batch("Bbad", { events: [event], sentAt: 7 })], []), undefined);
  });
  it("one signed body under two topics is two messages", async () => {
    await app(12);
    // The same bytes state a denial at 10:00 as a customer, and at 11:30 as an abandoned checkout (the time of its last activity), which hides the order of 11:00.
    const body = { cartId: "cart_9", checkoutId: "ck_9", created_at: "2026-12-06T10:00:00Z", lastActivityAt: "2026-12-06T11:30:00Z", archway: { client_id: "v1", consent_scope: "denied" } };
    const under = (topic: string): Step => ({ name: topic, send: () => a.post(topic, body) });
    assert.equal(await failingOrder(h.t, a.shape, [O(), under("customers/create"), under("checkouts/abandoned")], []), undefined);
  });
  it("a message that is sent again, byte for byte, is one message", async () => {
    await app(12);
    const body = D({ occurred_at: "2026-12-06T10:00:00Z" });
    assert.equal(await failingOrder(h.t, a.shape, [O(), track("D", body), track("Dagain", body)], [["o5", "marketing", { gclid: "g1" }]]), undefined);
  });
});

describe("a message names every order that any reader can take from it", () => {
  // The event id `purchase_o5` names one order, and `properties.order_id` another. Ingest's own correlation keeps the property for a match and the event id for a purchase.
  const T = (over: Record<string, unknown> = {}) => ({ event_id: "purchase_o5", event_name: "page_view", identity: { instance_id: "v2" }, occurred_at: "2026-12-06T10:00:00Z", consent: MARKETING, properties: { order_id: "other" }, ...over });
  const erase = (who: Record<string, string>): Step => ({ name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, who) });
  it("a denial that names two orders refuses both", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [erase({ instance_id: "v2" }), track("T", T({ consent: DENIED })), O()], []), undefined);
  });
  it("an erased visitor that a message links to both orders hides both", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [erase({ instance_id: "v2" }), track("T", T()), O()], []), undefined);
  });
  it("the same, with the two names the other way round", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [erase({ instance_id: "v2" }), track("T", T({ event_id: "purchase_other", properties: { order_id: "o5" } })), O()], []), undefined);
  });
});

describe("a cart that repeats its consent is read at the strictest of them", () => {
  const O2 = (extra: { name: string; value: string }[], id = "o5"): Step => ({ name: "O", send: () => a.postOrder(id, [...attrs("marketing", { cid: "v1" }), ...extra]) });
  it("a second consent of denied after marketing hides the order", async () => {
    await app(4);
    assert.equal(await failingOrder(h.t, a.shape, [O2([{ name: "__archway_consent", value: "denied" }])], []), undefined);
  });
  it("a second consent of analytics after marketing keeps the order at analytics, without click ids", async () => {
    await app(4);
    assert.equal(await failingOrder(h.t, a.shape, [O2([{ name: "__archway_consent", value: "analytics" }])], [["o5", "analytics", {}]]), undefined);
  });
  it("a second consent with a value outside the three hides the order", async () => {
    await app(4);
    assert.equal(await failingOrder(h.t, a.shape, [O2([{ name: "__archway_consent", value: "yes" }])], []), undefined);
  });
  it("a repeated consent of marketing is the same cart", async () => {
    await app(4);
    assert.equal(await failingOrder(h.t, a.shape, [O2([{ name: "__archway_consent", value: "marketing" }])], [["o5", "marketing", { gclid: "g1" }]]), undefined);
  });
});
