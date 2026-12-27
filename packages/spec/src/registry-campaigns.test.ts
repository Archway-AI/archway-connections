// The events archway-campaigns needs for commerce, fulfillment, SMS and subscription flows are registered, so their properties are checked at the boundary.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CANONICAL_EVENT_NAMES, familyOf, isKnownEvent, parseEvent } from "./index.ts";

const COMMERCE = [
  "ordered_product", "order_cancelled", "order_partially_fulfilled", "order_fulfilled", "shipment_in_transit", "out_for_delivery",
  "order_delivered", "delivery_exception", "return_requested", "return_completed", "subscribed_to_back_in_stock",
  "back_in_stock_notified", "back_in_stock_ready", "price_dropped",
];
const SMS = [
  "sms_opt_in", "sms_double_opt_in_sent", "sms_double_opt_in_confirmed", "sms_opt_out", "sms_reply_received",
  "sms_keyword_received", "sms_failed_delivery",
];
const SUBSCRIPTION = [
  "subscription_created", "subscription_renewed", "subscription_upcoming_charge", "subscription_paused", "subscription_resumed",
  "subscription_skipped", "subscription_swapped", "subscription_cancelled", "subscription_payment_failed",
];
const parse = (event_name: string, properties: Record<string, unknown>) =>
  parseEvent({ event_id: "evt_" + event_name, event_name, occurred_at: "2026-12-06T10:00:00Z", properties });

test("every campaigns event is registered under a family, and the original 61 are kept", () => {
  for (const name of [...COMMERCE, ...SMS, ...SUBSCRIPTION]) {
    assert.ok(isKnownEvent(name), name);
    assert.ok(CANONICAL_EVENT_NAMES.includes(name as never), name);
  }
  for (const name of COMMERCE) assert.equal(familyOf(name), "commerce", name);
  for (const name of SMS) assert.equal(familyOf(name), "messaging", name);
  for (const name of SUBSCRIPTION) assert.equal(familyOf(name), "lifecycle", name);
  for (const name of ["purchase", "refund", "fulfillment_created", "message_sent", "message_unsubscribed", "consent_updated"]) assert.ok(isKnownEvent(name), name);
  assert.equal(new Set(CANONICAL_EVENT_NAMES).size, 91);
});

test("order and shipment events require an order id and accept items and tracking", () => {
  for (const name of COMMERCE.filter((n) => !n.includes("back_in_stock") && n !== "price_dropped")) {
    const ok = parse(name, { order_id: "o_1", items: [{ item_id: "p_1", quantity: 2 }], currency: "USD", value_minor: 1200 });
    assert.ok(ok.ok, `${name}: ${JSON.stringify(!ok.ok && ok.issues)}`);
    assert.equal(parse(name, { items: [{ item_id: "p_1" }] }).ok, false, `${name} without order_id`);
  }
  const shipped = parse("shipment_in_transit", { order_id: "o_1", carrier: "UPS", tracking_number: "1Z999", tracking_url: "https://track.example/1Z999" });
  assert.ok(shipped.ok, JSON.stringify(!shipped.ok && shipped.issues));
  assert.equal(parse("order_delivered", { order_id: "o_1", currency: "usd" }).ok, false, "a currency code is upper case");
});

test("back in stock and price events check their product and money fields", () => {
  for (const name of ["subscribed_to_back_in_stock", "back_in_stock_notified", "back_in_stock_ready"]) {
    const ok = parse(name, { product_id: "p_1", items: [{ item_id: "p_1", variant_id: "v_1" }], channel: "sms" });
    assert.ok(ok.ok, `${name}: ${JSON.stringify(!ok.ok && ok.issues)}`);
  }
  const drop = parse("price_dropped", { product_id: "p_1", currency: "USD", new_price_minor: 900, previous_price_minor: 1200 });
  assert.ok(drop.ok, JSON.stringify(!drop.ok && drop.issues));
  assert.equal(parse("price_dropped", { product_id: "p_1", new_price_minor: -1 }).ok, false);
});

test("SMS events carry the messaging fields, and keyword events require the keyword", () => {
  for (const name of SMS) {
    const ok = parse(name, { channel: "sms", message_id: "m_1", campaign_id: "c_1", keyword: "STOP" });
    assert.ok(ok.ok, `${name}: ${JSON.stringify(!ok.ok && ok.issues)}`);
  }
  assert.equal(parse("sms_keyword_received", { channel: "sms" }).ok, false);
  assert.equal(parse("sms_failed_delivery", { channel: "sms", error_code: "30003", reason: "unreachable" }).ok, true);
  assert.equal(parse("sms_opt_in", { channel: "fax" }).ok, false);
});

test("subscription events need no subscription id, because a consent gate can remove it", () => {
  for (const name of SUBSCRIPTION) {
    const ok = parse(name, { subscription_id: "sub_1", currency: "USD", value_minor: 2400, interval: "month", next_charge_at: "2026-12-30T10:00:00Z" });
    assert.ok(ok.ok, `${name}: ${JSON.stringify(!ok.ok && ok.issues)}`);
    assert.ok(parse(name, { status: "active" }).ok, `${name} without subscription_id`);
  }
  assert.equal(parse("subscription_upcoming_charge", { next_charge_at: "tomorrow" }).ok, false);
});
