// Three malformed messages that must still state and name what they can. Each case runs in every order of arrival, with and without a prune pass.
//   1. A signed body whose `note_attributes` is present and is null cannot be read, as one that is no list cannot: it refuses what it names. Only an absent member states nothing.
//   2. A Shopify pixel checkout names its phone when the phone is a number, in each of the three places on its own (the checkout, the shipping address, the billing address).
//   3. A message whose readings all throw (a consent with a value nested 9,000 deep) still names the order and the checkout of a Shopify `data` place.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { erasePerson } from "../src/lifecycle.ts";
import { api, attrs, startAttribution } from "./attribution-harness.ts";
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

const M = [["o5", "marketing", { gclid: "g1" }]];
/** The paid order of the reports: it names the checkout `ck_9`, and its cart names the visitor `v1`. */
const O: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" }), { checkout_token: "ck_9" }) };

describe("a note_attributes that is null cannot be read", () => {
  const abandoned = (over: Record<string, unknown>): Step => ({ name: "A", send: () => a.post("checkouts/abandoned", { token: "ck_9", updated_at: "2026-12-06T11:30:00Z", ...over }) });
  it("an abandoned checkout of the same checkout with note_attributes null hides the order", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, abandoned({ note_attributes: null })], []), undefined);
  });
  it("the same checkout without note_attributes states nothing", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, abandoned({})], M), undefined);
  });
  it("the same checkout with an empty list states nothing", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, abandoned({ note_attributes: [] })], M), undefined);
  });
  it("a second paid order of the visitor with note_attributes null refuses the visitor, and so hides the first", async () => {
    await app(12);
    const second: Step = { name: "O6", send: () => a.post("orders/paid", { id: "o6", currency: "USD", totalMinor: "4250", processed_at: "2026-12-06T11:00:00Z", archway: { client_id: "v1" }, note_attributes: null }) };
    assert.equal(await failingOrder(h.t, a.shape, [O, second], []), undefined);
  });
});

describe("a phone of a Shopify pixel checkout that is a number is named", () => {
  const checkout = (extra: Record<string, unknown>): Step => ({
    // After an erasure of the phone the event is rejected (person_erased), so the answer is not asserted: the step records what the event names in either case.
    name: "N", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: { event_id: "checkout_3", event_name: "checkout_started", occurred_at: "2026-12-06T10:00:00Z", consent: { scope: "marketing" }, data: { checkout: { token: "ck_9", ...extra } } } }),
  });
  const erase: Step = { name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, { phone: "15125550123" }) };
  const places: [string, Record<string, unknown>][] = [
    ["the checkout", { phone: 15125550123 }],
    ["the shipping address", { shippingAddress: { phone: 15125550123 } }],
    ["the billing address, beside a shipping address without a phone", { shippingAddress: { city: "Austin" }, billingAddress: { phone: 15125550123 } }],
    ["the billing address beside a shipping address with a phone", { shippingAddress: { phone: "+15125550111" }, billingAddress: { phone: 15125550123 } }],
  ];
  for (const [name, extra] of places) {
    it(`${name}: the erasure of the phone hides the order of the checkout`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, checkout(extra), erase], [], [false]), undefined);
    });
  }
  it("the erasure of another phone hides nothing", async () => {
    await app(12);
    const other: Step = { name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, { phone: "15125550000" }) };
    assert.equal(await failingOrder(h.t, a.shape, [O, checkout({ phone: 15125550123 }), other], [["o5", "marketing", { gclid: "g1" }]], [false]), undefined);
  });
});

describe("a message whose readings throw still names the order and the checkout of its Shopify data", () => {
  const deep = `${"[".repeat(9_000)}0${"]".repeat(9_000)}`;
  const send = (name: string, text: string): Step => ({ name, send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, raw: text }) });
  const DENIED_CTX = `"context":{"consent":{"scope":"denied"}}`;
  it("a checkout event with only a token in its checkout, an own consent 9,000 levels deep and a denial in the Segment context", async () => {
    await app(12);
    const text = `{"event_id":"checkout_1","event_name":"checkout_started","occurred_at":"2026-12-06T10:00:00Z","data":{"checkout":{"token":"ck_9"}},"consent":{"scope":"unknown","source":${deep}},${DENIED_CTX}}`;
    assert.equal(await failingOrder(h.t, a.shape, [O, send("D", text)], []), undefined);
  });
  it("a checkout_completed event that names its order, in the same hostile message", async () => {
    await app(12);
    const text = `{"event_id":"checkout_2","event_name":"checkout_completed","occurred_at":"2026-12-06T10:00:00Z","data":{"checkout":{"token":"ck_other","order":{"id":"o5"}}},"consent":{"scope":"unknown","source":${deep}},${DENIED_CTX}}`;
    const withoutCheckout: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" })) };
    assert.equal(await failingOrder(h.t, a.shape, [withoutCheckout, send("D", text)], []), undefined);
  });
  it("a hostile message that names another checkout hides nothing", async () => {
    await app(12);
    const text = `{"event_id":"checkout_3","event_name":"checkout_started","occurred_at":"2026-12-06T10:00:00Z","data":{"checkout":{"token":"ck_other"}},"consent":{"scope":"unknown","source":${deep}},${DENIED_CTX}}`;
    // It cannot be read, so it refuses what it names and its visitor from the time of receipt. It names no visitor and no key, so the order stays.
    assert.equal(await failingOrder(h.t, a.shape, [O, send("D", text)], M), undefined);
  });
});
