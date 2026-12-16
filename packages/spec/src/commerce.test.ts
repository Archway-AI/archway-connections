import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEvent } from "./index.ts";

function propertiesOf(event: string, properties: Record<string, unknown>) {
  const result = parseEvent({ messageId: "seg_00000001", event, properties });
  assert.ok(result.ok, JSON.stringify(!result.ok && result.issues));
  return result.event.properties;
}

describe("commerce amounts", () => {
  it("keeps the original inputs, merchandise revenue, total and component amounts separate", () => {
    const raw = { order_id: "o1", currency: "KWD", revenue: 10.005, total: 12.345, subtotal: "10.010", shipping: "1.234", tax: 1.106, discount: 0 };
    assert.deepEqual(propertiesOf("Order Completed", raw), {
      ...raw, value_minor: 10005, revenue_minor: 10005, order_total_minor: 12345,
      subtotal_minor: 10010, shipping_minor: 1234, tax_minor: 1106, discount_minor: 0,
    });
    const explicit = { ...raw, value_minor: 0, order_total: "12.345", orderTotal: 12.345, tax_minor: 1106 };
    const result = propertiesOf("purchase", explicit);
    assert.equal(result.value_minor, 0);
    assert.equal(result.order_total_minor, 12345);
  });

  it("preserves historical value without describing it as revenue or a total", () => {
    const legacy = { order_id: "o1", currency: "USD", value_minor: 42 };
    assert.deepEqual(propertiesOf("purchase", legacy), legacy);
    const refund = propertiesOf("Order Refunded", { order_id: "o2", currency: "USD", revenue: 5.5 });
    assert.equal(refund.value_minor, 550);
    assert.equal(refund.revenue_minor, undefined);
    assert.equal(refund.refund_minor, undefined);
    const other = propertiesOf("an_unrelated_event", { currency: "USD", total: 12, shipping: 1 });
    assert.equal(other.value_minor, 1200);
    assert.equal(other.order_total_minor, undefined);
    assert.equal(other.shipping_minor, undefined);
    const custom = { items: [{ item_id: "1", unit_price_minor: 55 }] };
    assert.deepEqual(propertiesOf("an_unrelated_event", custom), custom);
  });

  it("fills compatibility value only from a supplied purchase or refund amount", () => {
    const order = { order_id: "o1", currency: "JPY" };
    assert.equal(propertiesOf("purchase", { ...order, revenue_minor: 0, order_total_minor: 11 }).value_minor, 0);
    const total = propertiesOf("Order Completed", { ...order, orderTotal: "12.5" });
    assert.equal(total.order_total_minor, 13);
    assert.equal(total.value_minor, 13);
    assert.equal(total.revenue_minor, undefined);
    for (const amount of [{ refund_minor: 13 }, { refund: 13 }, { refundAmount: "13" }, { refund_amount: 13 }, { total: 13 }]) {
      const refund = propertiesOf("Order Refunded", { ...order, ...amount });
      assert.equal(refund.refund_minor, 13);
      assert.equal(refund.value_minor, 13);
      assert.equal(refund.order_total_minor, undefined);
    }
    const checkout = propertiesOf("Checkout Started", { currency: "usd", order_total: "1.005", tax: 0 });
    assert.equal(checkout.order_total_minor, 101);
    assert.equal(checkout.currency, "USD");
    assert.equal(checkout.value_minor, 101);
    assert.equal(propertiesOf("Checkout Started", { currency: "JPY", shipping: 9 }).value_minor, undefined);
    assert.equal(propertiesOf("Coupon Applied", { coupon_id: "gift", currency: "USD", discount: 8 }).discount_minor, 800);
  });

  it("rejects conflicting and invalid amounts without returning their contents", () => {
    for (const properties of [
      { total: 12, orderTotal: 13 }, { revenue_minor: 2, revenue: 2 }, { shipping: "private@example.org" },
      { discount_minor: -1 }, { subtotal_minor: 1.5 }, { order_total_minor: Number.MAX_SAFE_INTEGER + 1 },
      { tax: "99999999999999999" }, { revenue: -1 },
    ]) {
      const result = parseEvent({ event_id: "purchase_01", event_name: "purchase", properties: { order_id: "o1", currency: "USD", value_minor: 1, ...properties } });
      assert.ok(!result.ok, JSON.stringify(properties));
      assert.match(result.issues[0]!.path, /^properties\.[a-z_]+_minor$/);
      assert.doesNotMatch(JSON.stringify(result.issues), /private@example/);
    }
  });

  it("uses unit_price_minor for items, products and single-product events without multiplying by quantity", () => {
    const item = { item_id: "sku1", quantity: 3, unit_price_minor: 125 };
    for (const input of [{ items: [item] }, { products: [item] }, { product: item }, item]) {
      const result = propertiesOf("Product Added", { ...input, currency: "USD" });
      assert.deepEqual(result.items, [{ item_id: "sku1", quantity: 3, price_minor: 125 }]);
    }
    for (const key of ["items", "products"]) {
      for (const invalid of [{ ...item, price_minor: 127 }, { ...item, unit_price_minor: -1 }]) {
        const result = parseEvent({ event_id: "product_001", event_name: "product_added", properties: { [key]: [invalid] } });
        assert.ok(!result.ok);
        assert.equal(result.issues[0]?.path, "properties.items.0.price_minor");
      }
    }
  });

  it("labels the Shopify checkout price as the observed order total", () => {
    const result = parseEvent({ id: "purchase_001", name: "checkout_completed",
      data: { checkout: { order: { id: "1" }, currencyCode: "USD", totalPrice: { amount: "25.50" } } } });
    assert.ok(result.ok);
    assert.equal(result.event.event_name, "purchase_observed");
    assert.equal(result.event.properties.order_total_minor, 2550);
    assert.equal(result.event.properties.value_minor, 2550);
    assert.equal(result.event.properties.revenue_minor, undefined);
  });
});
