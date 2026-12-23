// A signed body is read in the same way on the engine route and on the webhook route, for every topic that either route accepts. What it names (an order, a checkout), every identity value it carries and
// the consent it states are recorded, whatever the mapper of the webhook makes of it. The tables here put a body on each topic and in each place, and send it in every order of arrival with a signed order
// and an erasure. A control without the erasure shows that the body was accepted and does not hide the order by itself.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { PersonSubject } from "@archwayai/connections-spec";
import { erasePerson } from "../src/lifecycle.ts";
import { api, attrs, FRESH_AT, reset, startAttribution, webhook } from "./attribution-harness.ts";
import type { Workspace } from "./attribution-harness.ts";

type Kind = "email" | "phone" | "user" | "visitor";
const subjectOf = (kind: Kind, value: string): PersonSubject => (kind === "email" ? { email: value } : kind === "phone" ? { phone: value } : kind === "user" ? { user_id: value } : { instance_id: value });

function* permutations<T>(items: readonly T[]): Generator<T[]> {
  if (items.length <= 1) { yield [...items]; return; }
  for (let i = 0; i < items.length; i++) for (const rest of permutations([...items.slice(0, i), ...items.slice(i + 1)])) yield [items[i]!, ...rest];
}

/** Where an identity value of one kind sits in a body. */
const POSITIONS: { name: string; kind: Kind; put: (value: string) => Record<string, unknown>; value: (n: number) => string }[] = [
  { name: "email at the top level", kind: "email", put: (v) => ({ email: v }), value: (n) => `wh.${n}@example.test` },
  { name: "email under contact_email (the webhook mapper does not read it)", kind: "email", put: (v) => ({ contact_email: v }), value: (n) => `wh.${n}@example.test` },
  { name: "email of the customer", kind: "email", put: (v) => ({ customer: { email: v } }), value: (n) => `wh.${n}@example.test` },
  { name: "email in a property of a line item", kind: "email", put: (v) => ({ line_items: [{ product_id: "p1", quantity: 1, properties: { email: v } }] }), value: (n) => `wh.${n}@example.test` },
  { name: "phone in the billing address", kind: "phone", put: (v) => ({ billing_address: { phone: v } }), value: (n) => `+1 555 020 ${String(1000 + n)}` },
  { name: "phone at the top level", kind: "phone", put: (v) => ({ phone: v }), value: (n) => `+1 555 030 ${String(1000 + n)}` },
  { name: "id of the customer", kind: "user", put: (v) => ({ customer: { id: v } }), value: (n) => `cu_wh_${n}` },
  { name: "customer_id at the top level", kind: "user", put: (v) => ({ customer_id: v }), value: (n) => `cu_wh_${n}` },
  { name: "visitor of the Archway block", kind: "visitor", put: (v) => ({ archway: { client_id: v } }), value: (n) => `v_wh_${n}` },
];

const ORDER = "whorder";
const CHECKOUT = "whcheckout";
/** The topics of the webhook mapper, and the engine's checkouts/abandoned. Each body names the signed order or its checkout. */
const TOPICS: { topic: string; names: string; body: () => Record<string, unknown> }[] = [
  { topic: "orders/paid", names: "the order", body: () => ({ id: ORDER, order_number: 1, financial_status: "paid", updated_at: FRESH_AT, subtotal_price: "42.50", currency: "USD" }) },
  { topic: "orders/create", names: "the order", body: () => ({ id: ORDER, order_number: 1, updated_at: FRESH_AT, subtotal_price: "42.50", currency: "USD" }) },
  { topic: "orders/paid", names: "the checkout of the order", body: () => ({ id: "whother", order_number: 2, financial_status: "paid", updated_at: FRESH_AT, subtotal_price: "42.50", currency: "USD", checkout_token: CHECKOUT }) },
  { topic: "refunds/create", names: "the order", body: () => ({ id: "whrefund", order_id: ORDER, updated_at: FRESH_AT, currency: "USD", transactions: [{ kind: "refund", status: "success", amount: "5.00", currency: "USD" }] }) },
  { topic: "checkouts/create", names: "the checkout", body: () => ({ id: "whck1", token: CHECKOUT, updated_at: FRESH_AT }) },
  { topic: "checkouts/update", names: "the checkout", body: () => ({ id: "whck1", token: CHECKOUT, updated_at: FRESH_AT }) },
  { topic: "checkouts/abandoned", names: "the checkout (the engine's shape; the webhook mapper does not map it)", body: () => ({ checkoutId: CHECKOUT, updated_at: FRESH_AT }) },
];

describe("a webhook body that names an order or a checkout links it to every identity value of the body", () => {
  for (const topic of TOPICS) {
    describe(`${topic.topic}, which names ${topic.names}`, () => {
      let h: Awaited<ReturnType<typeof startAttribution>>;
      let w: Workspace;
      let a: ReturnType<typeof api>;
      let hook: Awaited<ReturnType<typeof webhook>>;
      // One app for each topic: the limits of the engine and of the webhook route count the posts of an app.
      before(async () => { h = await startAttribution(); w = h.w; a = api(h.t, w); hook = await webhook(h.t, w); });
      after(async () => { await h.t.drop(); });

      let n = 0;
      for (const position of POSITIONS) {
        it(`${position.name}: the signed order is hidden by an erasure of the value, in every order of arrival (and is readable without it)`, async () => {
          const id = ++n;
          const value = position.value(id);
          const send = {
            order: () => a.postOrder(ORDER, attrs("marketing", { cid: `v_cart_wh_${id}` }), { checkout_token: CHECKOUT }),
            body: async () => { const r = await hook(topic.topic, { ...topic.body(), ...position.put(value) }); assert.ok(r.status === 202 || r.status === 400, `a body that is accepted or that does not map, not ${r.status}: ${r.text}`); },
            erase: () => erasePerson(h.t.deps, w.workspaceId, subjectOf(position.kind, value)),
          };
          for (const order of permutations(["order", "body"] as const)) {
            await reset(h.t);
            for (const step of order) await send[step]();
            assert.deepEqual((await a.read()).map((r) => r.order_id), [ORDER], `without an erasure: ${order.join(" -> ")}`);
          }
          for (const order of permutations(["order", "body", "erase"] as const)) {
            await reset(h.t);
            for (const step of order) await send[step]();
            assert.deepEqual((await a.read()).map((r) => r.order_id), [], order.join(" -> "));
          }
        });
      }
    });
  }

  describe("customers/create and customers/update", () => {
    let h: Awaited<ReturnType<typeof startAttribution>>;
    let a: ReturnType<typeof api>;
    let hook: Awaited<ReturnType<typeof webhook>>;
    before(async () => { h = await startAttribution(); a = api(h.t, h.w); hook = await webhook(h.t, h.w); });
    after(async () => { await h.t.drop(); });
    for (const topic of ["customers/create", "customers/update"]) {
      it(`${topic}: a customer body names no order and no checkout, so nothing links it to an order. The order stays readable, as the stored event of an order stays on main`, async () => {
        await reset(h.t);
        await a.postOrder(ORDER, attrs("marketing", { cid: "v_cart_cu" }), { customer: { id: "cu_whc_1" } });
        const r = await hook(topic, { id: "cu_whc_1", email: "wh.customer@example.test", updated_at: FRESH_AT, email_marketing_consent: { state: "subscribed" } });
        assert.equal(r.status, 202, r.text);
        await erasePerson(h.t.deps, h.w.workspaceId, { email: "wh.customer@example.test" });
        assert.deepEqual((await a.read()).map((x) => x.order_id), [ORDER]);
      });
    }
  });
});

describe("the cart consent of a webhook order body", () => {
  let h: Awaited<ReturnType<typeof startAttribution>>;
  let a: ReturnType<typeof api>;
  let hook: Awaited<ReturnType<typeof webhook>>;
  before(async () => { h = await startAttribution(); a = api(h.t, h.w); hook = await webhook(h.t, h.w); });
  after(async () => { await h.t.drop(); });
  for (const topic of ["orders/paid", "orders/create"]) {
    for (const [name, consent, expected] of [["denied", "denied", []], ["marketing", "marketing", [ORDER]]] as const) {
      it(`${topic} with a ${name} cart, in both orders of arrival with the signed order: ${expected.length === 0 ? "the order is hidden" : "the order stays readable"}`, async () => {
        for (const bodyFirst of [false, true]) {
          await reset(h.t);
          const send = {
            order: () => a.postOrder(ORDER, attrs("marketing", { cid: "v_cart_wc" })),
            body: async () => { const r = await hook(topic, { id: ORDER, order_number: 1, updated_at: FRESH_AT, subtotal_price: "42.50", currency: "USD", note_attributes: attrs(consent, { cid: "v_cart_wc" }) }); assert.equal(r.status, 202, r.text); },
          };
          for (const step of bodyFirst ? (["body", "order"] as const) : (["order", "body"] as const)) await send[step]();
          assert.deepEqual((await a.read()).map((r) => r.order_id), [...expected], bodyFirst ? "body first" : "order first");
        }
      });
    }
  }
});

describe("another provider whose mapper names an order", () => {
  let h: Awaited<ReturnType<typeof startAttribution>>;
  let a: ReturnType<typeof api>;
  let hook: Awaited<ReturnType<typeof webhook>>;
  before(async () => { h = await startAttribution(); a = api(h.t, h.w); hook = await webhook(h.t, h.w, "stripe"); });
  after(async () => { await h.t.drop(); });
  it("a payment whose metadata names the order and whose receipt email the mapper does not read: an erasure of the email hides the signed order, in every order of arrival", async () => {
    const email = "wh.stripe@example.test";
    const send = {
      order: () => a.postOrder(ORDER, attrs("marketing", { cid: "v_cart_st" })),
      body: async () => {
        const r = await hook("", { id: "evt_wh_1", type: "checkout.session.completed", created: Math.floor(new Date("2026-12-06T12:00:00Z").getTime() / 1000), data: { object: { id: "cs_wh_1", amount_total: 4250, currency: "usd", customer: "cus_wh_1", metadata: { order_id: ORDER }, receipt_email: email } } });
        assert.equal(r.status, 202, r.text);
      },
      erase: () => erasePerson(h.t.deps, h.w.workspaceId, { email }),
    };
    for (const order of permutations(["order", "body"] as const)) {
      await reset(h.t);
      for (const step of order) await send[step]();
      assert.deepEqual((await a.read()).map((r) => r.order_id), [ORDER], `without an erasure: ${order.join(" -> ")}`);
    }
    for (const order of permutations(["order", "body", "erase"] as const)) {
      await reset(h.t);
      for (const step of order) await send[step]();
      assert.deepEqual((await a.read()).map((r) => r.order_id), [], order.join(" -> "));
    }
  });
});

describe("a webhook body takes effect at the time that the webhook route gives it", () => {
  let h: Awaited<ReturnType<typeof startAttribution>>;
  let a: ReturnType<typeof api>;
  let hook: Awaited<ReturnType<typeof webhook>>;
  before(async () => { h = await startAttribution(); a = api(h.t, h.w); hook = await webhook(h.t, h.w); });
  after(async () => { await h.t.drop(); });
  // The route takes the time of a body of the shop provider from `updated_at`, then `processed_at`, then `created_at`, and the engine route from `processed_at` first. A body that holds both
  // is the same message on both routes, and a denial in it takes effect at the time of the route that received it.
  it("a body with processed_at before the order and updated_at after it: the denial hides the order, in either order of arrival", async () => {
    const send = {
      order: () => a.postOrder(ORDER, attrs("marketing", { cid: "v_wh_time" })),
      denial: async () => {
        const r = await hook("orders/paid", { id: "whother", order_number: 3, financial_status: "paid", processed_at: "2026-12-06T10:00:00Z", updated_at: FRESH_AT, subtotal_price: "42.50", currency: "USD", archway: { client_id: "v_wh_time", consent_scope: "denied" } });
        assert.equal(r.status, 202, r.text);
      },
    };
    for (const order of permutations(["order", "denial"] as const)) {
      await reset(h.t);
      for (const step of order) await send[step]();
      assert.deepEqual((await a.read()).map((r) => r.order_id), [], order.join(" -> "));
    }
  });
  it("a signed body that is not JSON states nothing: the webhook route answers 401, the engine route 200 rejected, a collection route 400, and the order stays", async () => {
    await reset(h.t);
    await a.postOrder(ORDER, attrs("marketing", { cid: "v_wh_json" }));
    const text = '{ "archway": { "client_id": "v_wh_json", "consent_scope": "denied" }, "id": "whother"';
    const viaWebhook = await hook("orders/paid", text);
    assert.equal(viaWebhook.status, 401, viaWebhook.text);
    const viaEngine = await a.post("orders/paid", text);
    assert.equal(viaEngine.status, 200, viaEngine.text);
    assert.equal(viaEngine.json.code, "invalid_json");
    const viaTrack = await h.t.call("POST", "/v1/track", { key: h.w.writeKey, raw: text });
    assert.equal(viaTrack.status, 400, viaTrack.text);
    assert.deepEqual((await a.read()).map((r) => r.order_id), [ORDER]);
  });
});
