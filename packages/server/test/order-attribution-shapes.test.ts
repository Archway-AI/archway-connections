// A signed body is read for what it states and what it names, whatever its shape and its topic: statements are read loosely. An order topic reads the cart and every name whatever the shape of the body,
// the whole cart is read (no limit on the number of attributes), and a cart consent that cannot be read refuses the order. Each set runs in both orders of arrival.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { api, attrs, FRESH_AT, reset, startAttribution, webhook } from "./attribution-harness.ts";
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

const V = "v_shape_1";
const O: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: V })) };
const DENIED_CART = attrs("denied", { cid: V });
const onEngine = (topic: string, body: Record<string, unknown>): Step => ({ name: `X(${topic})`, send: () => a.post(topic, { currency: "USD", totalMinor: "4250", processed_at: "2026-12-06T11:00:00Z", ...body }) });
const onWebhook = (topic: string, body: Record<string, unknown>): Step => ({ name: `W(${topic})`, send: async () => (await webhook(h.t, h.w))(topic, { updated_at: FRESH_AT, subtotal_price: "42.50", currency: "USD", ...body }) });

describe("an order body that carries order_id and transactions is still a paid order whose cart is read", () => {
  it("a second copy of the order with a denied cart refuses the order, in both orders of arrival", async () => {
    await app(8);
    assert.equal(await failingOrder(h.t, a.shape, [O, onEngine("orders/paid", { id: "o5", order_id: "o5", transactions: [], note_attributes: DENIED_CART })], []), undefined);
  });
  it("the same with the refund shape of a Shopify refund under the topic of an order", async () => {
    await app(8);
    assert.equal(await failingOrder(h.t, a.shape, [O, onEngine("orders/paid", { id: "r1", order_id: "o5", transactions: [{ kind: "refund", status: "success", amount: "1.00", currency: "USD" }], note_attributes: DENIED_CART })], []), undefined);
  });
});

const SHAPES: { name: string; body: (extra: Record<string, unknown>) => Record<string, unknown>; ordersByTopic: (topic: string) => boolean }[] = [
  { name: "the shape of an order (id)", body: (e) => ({ id: "o5", ...e }), ordersByTopic: (t) => ["orders/paid", "orders/create", "refunds/create"].includes(t) },
  { name: "the shape of a refund (order_id and transactions)", body: (e) => ({ id: "r1", order_id: "o5", transactions: [], ...e }), ordersByTopic: () => true },
  { name: "a mix of both (id, order_id and transactions)", body: (e) => ({ id: "o5", order_id: "o5", transactions: [], ...e }), ordersByTopic: () => true },
];
describe("a denied cart in a body of each topic and each shape refuses the order that the body names", () => {
  const ENGINE = ["orders/paid", "refunds/create", "customers/create", "checkouts/abandoned"];
  const HOOK = [...ENGINE, "orders/create", "customers/update", "checkouts/create", "checkouts/update"];
  for (const shape of SHAPES) {
    for (const [route, topics, make] of [["engine", ENGINE, onEngine], ["webhook", HOOK, onWebhook]] as const) {
      for (const topic of topics) {
        it(`${route} route, ${topic}, ${shape.name}`, async () => {
          await app(route === "engine" ? 6 : 3);
          const expected = shape.ordersByTopic(topic) ? [] : [["o5", "marketing", { gclid: "g1" }]];
          assert.equal(await failingOrder(h.t, a.shape, [O, make(topic, shape.body({ note_attributes: DENIED_CART }))], expected, [false]), undefined);
        });
      }
    }
  }
});

describe("the whole cart is read", () => {
  const filler = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `note_${i}`, value: `v${i}` }));
  const cartWithDenialAt = (position: number) => { const list = filler(Math.max(position - 1, 0)); list.splice(position - 1, 0, { name: "__archway_consent", value: "denied" } as never); return [...list, ...attrs("marketing", { cid: V }).slice(1)]; };
  for (const position of [1, 100, 101, 5000]) {
    for (const [route, make] of [["engine", onEngine], ["webhook", onWebhook]] as const) {
      it(`a denial at position ${position} on the ${route} route`, async () => {
        await app(route === "engine" ? 6 : 3);
        const topic = route === "engine" ? "orders/paid" : "orders/create";
        assert.equal(await failingOrder(h.t, a.shape, [O, make(topic, { id: "o5", note_attributes: cartWithDenialAt(position) })], [], [false]), undefined);
      });
    }
  }
  const unreadable: [string, unknown][] = [["Denied", "Denied"], [" denied ", " denied "], ["no", "no"], ["an empty string", ""], ["a number", 0], ["null", null], ["an object", { a: 1 }], ["Marketing (not exact)", "Marketing"]];
  for (const [name, value] of unreadable) {
    for (const [route, make] of [["engine", onEngine], ["webhook", onWebhook]] as const) {
      it(`a consent attribute that is ${name} on the ${route} route refuses the order`, async () => {
        await app(route === "engine" ? 6 : 3);
        const topic = route === "engine" ? "orders/paid" : "orders/create";
        const cart = [{ name: "__archway_consent", value }, ...attrs("marketing", { cid: V }).slice(1)];
        assert.equal(await failingOrder(h.t, a.shape, [O, make(topic, { id: "o5", note_attributes: cart })], [], [false]), undefined);
      });
    }
  }
  it("another attribute of the Archway whose value is not a string refuses the order", async () => {
    await app(6);
    const cart = [...attrs("marketing", { cid: V }), { name: "__archway_touches", value: 5 }];
    assert.equal(await failingOrder(h.t, a.shape, [O, onEngine("orders/paid", { id: "o5", note_attributes: cart })], [], [false]), undefined);
  });
  for (const [name, value] of [["an object", { __archway_consent: "denied" }], ["a string", "__archway_consent=denied"]] as const) {
    it(`a note_attributes that is ${name}, and not a list, refuses the order`, async () => {
      await app(6);
      assert.equal(await failingOrder(h.t, a.shape, [O, onEngine("orders/paid", { id: "o5", note_attributes: value })], [], [false]), undefined);
    });
  }
  it("a consent scope of the Archway block that is not one refuses the order that the body names", async () => {
    await app(6);
    assert.equal(await failingOrder(h.t, a.shape, [O, onEngine("orders/paid", { id: "o5", archway: { client_id: V, consent_scope: "bogus" } })], [], [false]), undefined);
  });
  describe("a consent scope that is present and is null cannot be read, as a consent of null in a batch cannot", () => {
    const paid = (over: Record<string, unknown>): Step => ({ name: "P", send: () => a.postOrder("o5", attrs("marketing", { cid: V }), over) });
    const M = [["o5", "marketing", { gclid: "g1" }]];
    it("archway.consent_scope: null refuses the order", async () => {
      await app(4);
      assert.equal(await failingOrder(h.t, a.shape, [paid({ archway: { client_id: V, consent_scope: null } })], [], [false]), undefined);
    });
    it("a top-level consent_scope: null refuses the order", async () => {
      await app(4);
      assert.equal(await failingOrder(h.t, a.shape, [paid({ consent_scope: null })], [], [false]), undefined);
    });
    it("a null in the Archway block decides by presence: it is not replaced by the top-level scope", async () => {
      await app(4);
      assert.equal(await failingOrder(h.t, a.shape, [paid({ archway: { client_id: V, consent_scope: null }, consent_scope: "marketing" })], [], [false]), undefined);
    });
    it("a scope in the Archway block beside a null at the top level: the Archway block states it, as the mapper reads it", async () => {
      await app(4);
      assert.equal(await failingOrder(h.t, a.shape, [paid({ archway: { client_id: V, consent_scope: "marketing" }, consent_scope: null })], M, [false]), undefined);
    });
    it("a body with no consent_scope at all is unchanged, with an Archway block or without", async () => {
      await app(4);
      assert.equal(await failingOrder(h.t, a.shape, [paid({ archway: { client_id: V } })], M, [false]), undefined);
      assert.equal(await failingOrder(h.t, a.shape, [paid({})], M, [false]), undefined);
    });
    it("a null scope in a second copy refuses the order that the first copy made readable, in both orders", async () => {
      await app(8);
      const first: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: V })) };
      const second: Step = { name: "N", send: () => a.post("orders/paid", { id: "o5", currency: "USD", totalMinor: "4250", processed_at: "2026-12-06T11:00:00Z", note_attributes: attrs("marketing", { cid: V }), archway: { client_id: V, consent_scope: null } }) };
      assert.equal(await failingOrder(h.t, a.shape, [first, second], []), undefined);
    });
  });
  it("a valid cart with more than 100 attributes still gives its fact", async () => {
    await app(2);
    await reset(h.t);
    await a.postOrder("o7", [...filler(300), ...attrs("marketing", { cid: V })]);
    assert.deepEqual(await a.shape(), [["o7", "marketing", { gclid: "g1" }]]);
  });
});

describe("the readers of shape and cart are switched off", () => {
  it("the old shape reading loses the denied cart of a body with order_id and transactions (a switch of the tests)", async () => {
    await app(8);
    h.t.deps.attributionVariant = "shapes";
    try {
      assert.notEqual(await failingOrder(h.t, a.shape, [O, onWebhook("orders/create", { id: "o5", order_id: "o5", transactions: [], note_attributes: DENIED_CART })], [], [false]), undefined);
    } finally { h.t.deps.attributionVariant = undefined; }
  });
  it("the old cart limit loses a denial at position 101 (a switch of the tests)", async () => {
    await app(8);
    h.t.deps.attributionVariant = "cartlimit";
    try {
      const list = Array.from({ length: 100 }, (_, i) => ({ name: `note_${i}`, value: "x" }));
      const cart = [...list, { name: "__archway_consent", value: "denied" }, ...attrs("marketing", { cid: V }).slice(1)];
      assert.notEqual(await failingOrder(h.t, a.shape, [O, onWebhook("orders/create", { id: "o5", note_attributes: cart })], [], [false]), undefined);
    } finally { h.t.deps.attributionVariant = undefined; }
  });
});
