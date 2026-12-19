// The normalizer takes the Shopify `data` of an event for its properties only when the event has no `properties` (`{}` is one). A statement names what a message names under both places, so a denied
// event that carries an order or a checkout in `data` refuses it whatever `properties` holds. Each set runs in every order of arrival and with a prune pass.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { erasePerson } from "../src/lifecycle.ts";
import { api, attrs, DENIED, startAttribution } from "./attribution-harness.ts";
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
/** A paid order that names the checkout `ck_9`. */
const O: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" }), { checkout_token: "ck_9" }) };
const track = (name: string, body: Record<string, unknown>): Step => ({ name, send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body }) });
const started = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  event_id: "checkout_1", event_name: "checkout_started", occurred_at: "2026-12-06T11:30:00Z", consent: DENIED, data: { checkout: { token: "ck_9" } }, ...over,
});
const completed = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  event_id: "checkout_2", event_name: "checkout_completed", occurred_at: "2026-12-06T11:30:00Z", consent: DENIED, data: { checkout: { token: "ck_other", order: { id: "o5" } } }, ...over,
});

describe("a checkout that a denied event names in its Shopify data is refused whatever its properties hold", () => {
  for (const [name, properties] of [["no properties", undefined], ["empty properties", {}], ["properties with another member", { title: "x" }], ["properties that are no object", 5], ["properties of another checkout", { checkout_id: "ck_8" }]] as [string, unknown][]) {
    it(`${name}`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, track("D", started({ properties }))], []), undefined);
    });
  }
  it("data that names another checkout hides nothing", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, track("D", started({ data: { checkout: { token: "ck_other" } }, properties: {} }))], M), undefined);
  });
  it("a Shopify name is no condition: data of an event that is no Shopify event is read as its properties would be", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, track("D", started({ event_name: "checkout_step", data: { checkout_id: "ck_9" }, properties: {} }))], []), undefined);
  });
});

describe("an order that a denied event names in its Shopify data is refused whatever its properties hold", () => {
  const OO: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" })) };
  for (const [name, properties] of [["no properties", undefined], ["empty properties", {}]] as [string, unknown][]) {
    it(`checkout_completed with ${name}`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [OO, track("D", completed({ properties }))], []), undefined);
    });
  }
  it("a checkout_completed that names another order hides nothing", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [OO, track("D", completed({ data: { checkout: { order: { id: "o6" } } }, properties: {} }))], [["o5", "marketing", { gclid: "g1" }]]), undefined);
  });
});

describe("an email that an event names in its Shopify data is linked to what it names, whatever its properties hold", () => {
  const email = "data.place@example.test";
  const named: Step = { name: "N", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: { event_id: "checkout_3", event_name: "checkout_started", occurred_at: "2026-12-06T11:30:00Z", consent: { scope: "analytics" }, data: { checkout: { token: "ck_9", email } }, properties: {} } }) };
  const erased: Step = { name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, { email }) };
  it("an erasure of the email hides the order of the checkout", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, named, erased], [], [false]), undefined);
  });
});

describe("a Shopify checkout names every email and phone that it holds, in the checkout and in both of its addresses", () => {
  // The normalizer takes the phone of the checkout, else the phone of the shipping address if there is one, else of the billing address. A checkout whose shipping address has no phone and whose billing address has one
  // names no phone in its stored event, and the erasure of that phone must still hide the order of the checkout.
  const phones = { shipping: "+15125550111", billing: "+15125550123", checkout: "+15125550199" };
  const emailOf = "checkout.email@example.test";
  const event = (checkout: Record<string, unknown>, over: Record<string, unknown> = {}): Step => ({
    name: "N", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: { event_id: "checkout_3", event_name: "checkout_started", occurred_at: "2026-12-06T11:30:00Z", consent: { scope: "analytics" }, data: { checkout: { token: "ck_9", ...checkout } }, ...over } }),
  });
  const erase = (who: { phone: string } | { email: string }): Step => ({ name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, who) });
  it("a shipping address without a phone beside a billing address with one: the erasure of the billing phone hides the order", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, event({ shippingAddress: { city: "Austin" }, billingAddress: { phone: phones.billing } }), erase({ phone: phones.billing })], [], [false]), undefined);
  });
  it("a checkout with the phone of the checkout and of both addresses names all three", async () => {
    await app(36);
    const holds = { phone: phones.checkout, shippingAddress: { phone: phones.shipping }, billingAddress: { phone: phones.billing } };
    for (const phone of Object.values(phones)) assert.equal(await failingOrder(h.t, a.shape, [O, event(holds), erase({ phone })], [], [false]), undefined, phone);
  });
  it("the email of the checkout is named whatever properties holds", async () => {
    await app(24);
    for (const over of [{}, { properties: {} }, { properties: { title: "x" } }]) assert.equal(await failingOrder(h.t, a.shape, [O, event({ email: emailOf }, over), erase({ email: emailOf })], [], [false]), undefined, JSON.stringify(over));
  });
  it("a phone of an address, with properties that hold something else, is named too", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, event({ billingAddress: { phone: phones.billing }, shippingAddress: { phone: phones.shipping } }, { properties: { title: "x" } }), erase({ phone: phones.billing })], [], [false]), undefined);
  });
  it("a phone that is no text is not named, and an erasure of another phone hides nothing (the order stays at analytics, as the event states)", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, event({ billingAddress: { phone: 5125550123 } }), erase({ phone: "+15125550000" })], [["o5", "analytics", {}]], [false]), undefined);
  });
});
