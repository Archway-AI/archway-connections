// An id in every form that a sender may write it in, in every place that a mapper reads one: what each mapper puts in its event is among the values that the reader of attribution found.
// The table of forms is the one in attribution-id.ts; the topics are the ones that either route reads.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { engineBody, engineEventFrom, SIGNED_TOPICS } from "../src/sources/engine.ts";
import { mapWebhook } from "../src/sources/webhook-events.ts";

const NOW = new Date("2026-12-06T12:00:00Z");
const AT = "2026-12-06T11:59:00Z";
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const order = (ids: { id: unknown; checkout: unknown; customer: unknown }): Obj => ({
  id: ids.id, order_number: 5, checkout_token: "fm_checkout_tok", checkout_id: ids.checkout, currency: "USD", subtotal_price: "42.50", total_price: "42.50", totalMinor: "4250", processed_at: AT, updated_at: AT, financial_status: "paid",
  email: "fm.top@example.test", customer: { id: ids.customer, email: "fm.customer@example.test" }, line_items: [{ product_id: 1, variant_id: 2, quantity: 1, price: "42.50", title: "Item" }],
});
const bodies = (ids: { id: unknown; checkout: unknown; customer: unknown }): Record<string, Obj> => ({
  "orders/paid": order(ids), "orders/create": order(ids),
  "refunds/create": { id: "6001", order_id: ids.id, transactions: [{ kind: "refund", status: "success", amount: "10.00", currency: "USD" }], currency: "USD", processed_at: AT, created_at: AT, customer: { id: ids.customer } },
  "customers/create": { id: ids.customer, email: "fm.top@example.test", first_name: "A", last_name: "B", updated_at: AT },
  "customers/update": { id: ids.customer, email: "fm.top@example.test", first_name: "A", last_name: "B", updated_at: AT },
  "checkouts/create": { id: ids.checkout, token: "fm_checkout_tok", email: "fm.top@example.test", currency: "USD", subtotal_price: "42.50", updated_at: AT, line_items: [{ product_id: 1, variant_id: 2, quantity: 1, price: "42.50", title: "Item" }] },
  "checkouts/update": { id: ids.checkout, token: "fm_checkout_tok", email: "fm.top@example.test", currency: "USD", subtotal_price: "42.50", updated_at: AT, line_items: [{ product_id: 1, variant_id: 2, quantity: 1, price: "42.50", title: "Item" }] },
  "checkouts/abandoned": { token: "fm_checkout_tok", checkoutId: ids.checkout, email: "fm.top@example.test", lastActivityAt: AT, updated_at: AT },
});
const FORMS: [string, (n: number) => unknown][] = [
  ["a string", (n) => String(n)], ["a padded string", (n) => ` ${n} `], ["an integer", (n) => n], ["a Shopify gid", (n) => `gid://shopify/Order/${n}`], ["a fraction", (n) => n + 0.5],
];

let compared = 0;
describe("an id in every form: the reader of attribution reads at least what each mapper reads", () => {
  for (const [form, make] of FORMS) {
    const all = bodies({ id: make(9001), checkout: make(8001), customer: make(7001) });
    for (const topic of SIGNED_TOPICS) {
      it(`${topic}, ids as ${form}`, () => {
        const body = all[topic]!;
        const read = engineBody(topic, [body], NOW);
        assert.ok(read, "the reader reads this topic");
        const events: Obj[] = [];
        const web = (() => { try { return mapWebhook("shopify", topic, body, AT, "fm_source", "marketing"); } catch { return undefined; } })();
        if (web && web !== "ignored") events.push(web.event as Obj);
        const engine = (() => { try { return engineEventFrom(topic, body, NOW); } catch { return undefined; } })();
        if (engine && "event" in engine) events.push(engine.event as Obj);
        for (const event of events) {
          compared++;
          const orders = [obj(event.properties).order_id].filter((v): v is string => typeof v === "string");
          const checkouts = [obj(event.properties).checkout_id].filter((v): v is string => typeof v === "string");
          const users = [obj(event.properties).customer_id, obj(event.identity).user_id].filter((v): v is string => typeof v === "string");
          for (const id of orders) assert.ok(read.orderIds.includes(id), `order ${id} in ${JSON.stringify(read.orderIds)}`);
          for (const id of checkouts) assert.ok(read.checkoutIds.includes(id), `checkout ${id} in ${JSON.stringify(read.checkoutIds)}`);
          for (const v of users) assert.ok(read.identity.userIds.some((u) => v === u || v.endsWith(`:${u}`)), `customer ${v} in ${JSON.stringify(read.identity.userIds)}`);
        }
      });
    }
  }
  it("the table compares what the mappers map (it is not empty)", () => assert.ok(compared >= 40, `compared ${compared}`));
});
