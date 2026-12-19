// A signed body is read in at least as many places as the mapper of its route reads. For each topic that either mapper reads, a body that holds a different value in every place that the mapper reads is mapped,
// and then read by the reader of attribution: every order, checkout, customer id, email and phone that the mapper puts in its event must be among the values that the reader found.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { engineBody, engineEventFrom, SIGNED_TOPICS } from "../src/sources/engine.ts";
import { mapWebhook } from "../src/sources/webhook-events.ts";

const NOW = new Date("2026-12-06T12:00:00Z");
const AT = "2026-12-06T11:59:00Z";
const order = (over: Record<string, unknown> = {}) => ({
  id: 9001, order_number: 5, checkout_token: "rd_checkout_tok", checkout_id: 8001, currency: "USD", subtotal_price: "42.50", total_price: "42.50", totalMinor: "4250", processed_at: AT, updated_at: AT, financial_status: "paid",
  email: "rd.top@example.test", phone: "+1 555 060 0001", customer: { id: 7001, email: "rd.customer@example.test", phone: "+1 555 060 0002" }, billing_address: { phone: "+1 555 060 0003" },
  line_items: [{ product_id: 1, variant_id: 2, quantity: 1, price: "42.50", title: "Item" }], ...over,
});
const BODIES: Record<string, Record<string, unknown>> = {
  "orders/paid": order(),
  "orders/create": order(),
  "refunds/create": { id: 6001, order_id: 9001, transactions: [{ kind: "refund", status: "success", amount: "10.00", currency: "USD" }], currency: "USD", processed_at: AT, created_at: AT, customer: { id: 7001 } },
  "customers/create": { id: 7001, email: "rd.top@example.test", phone: "+1 555 060 0001", first_name: "A", last_name: "B", admin_graphql_api_id: "gid://shopify/Customer/7001", updated_at: AT, email_marketing_consent: { state: "subscribed" } },
  "customers/update": { id: 7001, email: "rd.top@example.test", phone: "+1 555 060 0001", first_name: "A", last_name: "B", admin_graphql_api_id: "gid://shopify/Customer/7001", updated_at: AT, email_marketing_consent: { state: "subscribed" } },
  "checkouts/create": { id: 8001, token: "rd_checkout_tok", email: "rd.top@example.test", phone: "+1 555 060 0001", currency: "USD", subtotal_price: "42.50", updated_at: AT, line_items: [{ product_id: 1, variant_id: 2, quantity: 1, price: "42.50", title: "Item" }], customer: { id: 7001 } },
  "checkouts/update": { id: 8001, token: "rd_checkout_tok", email: "rd.top@example.test", phone: "+1 555 060 0001", currency: "USD", subtotal_price: "42.50", updated_at: AT, line_items: [{ product_id: 1, variant_id: 2, quantity: 1, price: "42.50", title: "Item" }], customer: { id: 7001 } },
  "checkouts/abandoned": { token: "rd_checkout_tok", checkoutId: "rd_cart_1", email: "rd.top@example.test", phone: "+1 555 060 0001", lastActivityAt: AT, updated_at: AT },
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const valuesOf = (event: Obj) => ({
  orders: [obj(event.properties).order_id].filter((v): v is string => typeof v === "string"),
  checkouts: [obj(event.properties).checkout_id].filter((v): v is string => typeof v === "string"),
  emails: [obj(event.traits).email].filter((v): v is string => typeof v === "string"),
  phones: [obj(event.traits).phone].filter((v): v is string => typeof v === "string"),
  customers: [obj(event.properties).customer_id, obj(event.identity).user_id].filter((v): v is string => typeof v === "string"),
});

describe("the reader of attribution reads at least what each mapper reads", () => {
  it("lists every topic that either route reads", () => {
    assert.deepEqual([...SIGNED_TOPICS].sort(), Object.keys(BODIES).sort());
  });
  for (const topic of Object.keys(BODIES)) {
    const body = BODIES[topic]!;
    const read = engineBody(topic, [body], NOW);
    it(`${topic}: the body is read`, () => assert.ok(read, "the reader reads this topic"));
    const mappers: [string, Obj | undefined][] = [];
    const web = (() => { try { return mapWebhook("shopify", topic, body, AT, "rd_source", "marketing"); } catch { return undefined; } })();
    if (web && web !== "ignored") mappers.push(["the webhook mapper", web.event as Obj]);
    const engine = (() => { try { return engineEventFrom(topic, body, NOW); } catch { return undefined; } })();
    if (engine && "event" in engine) mappers.push(["the engine mapper", engine.event as Obj]);
    it(`${topic}: at least one mapper maps the body (so the table below compares something)`, () => assert.ok(mappers.length > 0, "no mapper maps this body"));
    for (const [name, event] of mappers) {
      it(`${topic}: what ${name} puts in its event is among the values that the reader found`, () => {
        const mapped = valuesOf(event!);
        const found = { orders: read!.orderIds, checkouts: read!.checkoutIds, emails: read!.identity.emails, phones: read!.identity.phones, users: read!.identity.userIds };
        for (const id of mapped.orders) assert.ok(found.orders.includes(id), `order ${id} in ${JSON.stringify(found.orders)}`);
        for (const id of mapped.checkouts) assert.ok(found.checkouts.includes(id), `checkout ${id} in ${JSON.stringify(found.checkouts)}`);
        for (const v of mapped.emails) assert.ok(found.emails.includes(v), `email ${v} in ${JSON.stringify(found.emails)}`);
        for (const v of mapped.phones) assert.ok(found.phones.includes(v), `phone ${v} in ${JSON.stringify(found.phones)}`);
        // The webhook mapper prefixes a customer id with its provider and source: the id itself is what the body holds.
        for (const v of mapped.customers) assert.ok(found.users.some((u) => v === u || v.endsWith(`:${u}`)), `customer ${v} in ${JSON.stringify(found.users)}`);
      });
    }
  }
});
