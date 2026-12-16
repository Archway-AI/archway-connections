import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import schema from "../schema/archway-event.v1.schema.json" with { type: "json" };
import { COMMERCE_AMOUNTS } from "./field-definitions.ts";
import { EVENT_FIELD_CATALOG, EventEnvelope, PROPERTY_SCHEMAS, formatMinor, lookupEventFields, moneyView, toMinor } from "./index.ts";

function paths(shape: z.core.JSONSchema.JSONSchema, prefix = ""): string[] {
  const result: string[] = [];
  for (const [key, field] of Object.entries(shape.properties ?? {})) {
    if (typeof field === "boolean") continue;
    result.push(prefix + key, ...paths(field, prefix + key + "."));
    if (field.items && !Array.isArray(field.items) && typeof field.items !== "boolean") {
      result.push(...paths(field.items, prefix + key + "[]."));
    }
  }
  return result;
}

test("every declared envelope and event property has exactly one discoverable definition", () => {
  const fixed = paths(z.toJSONSchema(EventEnvelope, { io: "input", unrepresentable: "any" }));
  const all = new Set(fixed);
  for (const [event_name, properties] of Object.entries(PROPERTY_SCHEMAS)) {
    const keys = paths(z.toJSONSchema(properties!, { io: "input", unrepresentable: "any" }), "properties.");
    keys.forEach((key) => all.add(key));
    assert.deepEqual(lookupEventFields({ event_name }).map((f) => f.path).sort(), [...fixed, ...keys].sort(), event_name);
  }
  assert.deepEqual(EVENT_FIELD_CATALOG.map((f) => f.path).sort(), [...all].sort());
  for (const f of EVENT_FIELD_CATALOG) assert.ok(f.name && f.description && f.privacy && f.type, f.path);
  for (const amount of COMMERCE_AMOUNTS) {
    const [f] = lookupEventFields({ field: amount.key });
    assert.deepEqual(f?.events?.slice().sort(), [...amount.events].sort());
    assert.equal(f?.currency, "properties.currency");
  }
  assert.deepEqual(schema["x-archway-fields"], EVENT_FIELD_CATALOG);
});

test("aliases expose one wire path, with ambiguity only across event scopes", () => {
  for (const field of ["anonymousId", "anonymous_id", "identity.anonymous_id", "instance_id", "identity.instance_id", "clientId"]) {
    assert.deepEqual(lookupEventFields({ field }).map((f) => f.path), ["identity.instance_id"]);
  }
  assert.equal(lookupEventFields({ field: "total" }).length, 2);
  assert.equal(lookupEventFields({ field: "properties.total", event_name: "refund" })[0]?.path, "properties.refund_minor");
  assert.deepEqual(lookupEventFields({ field: "revenue", event_name: "custom" }), []);
  assert.deepEqual(lookupEventFields({ field: "__proto__" }), []);
});

test("decimal views preserve integer accuracy, distinguish zero from missing, and ignore legacy values", () => {
  assert.equal(formatMinor(Number.MAX_SAFE_INTEGER, "USD"), "90071992547409.91");
  for (const currency of ["USD", "KWD", "JPY"]) for (const n of [0, 1, -1, 999, Number.MAX_SAFE_INTEGER]) {
    assert.equal(toMinor(formatMinor(n, currency), currency), n);
  }
  assert.throws(() => formatMinor(0.1, "USD"));
  assert.throws(() => formatMinor(2, ""));
  assert.deepEqual(moneyView({ event_name: "purchase", properties: { value_minor: 100, currency: "USD" } }), {});
  assert.deepEqual(moneyView({ event_name: "purchase", properties: { revenue_minor: 0, order_total_minor: 179, currency: "KWD" } }), { revenue: "0.000", order_total: "0.179" });
  assert.deepEqual(moneyView({ event_name: "refund", properties: { refund_minor: 51, revenue_minor: 123, currency: "JPY" } }), { refund: "51" });
  assert.deepEqual(moneyView({ event_name: "purchase", properties: { revenue_minor: 123 } }), {});
});

test("provider mappings stay distinct from generic input aliases", () => {
  for (const [field, event_name, expected] of [
    ["data.checkout.totalPrice.amount", "checkout_started", "properties.order_total_minor"],
    ["refundedMinor", "refund", "properties.cumulative_refund_minor"],
    ["totalMinor", "purchase", "properties.order_total_minor"],
    ["total_price", "order_completed", "properties.order_total_minor"],
    ["amountMinor", "refund", "properties.refund_minor"],
    ["amount_paid", "order_completed", "properties.value_minor"],
    ["traits.firstName", "identify", "traits.first_name"],
    ["properties.items[].unit_price_minor", "purchase", "properties.items[].price_minor"],
  ] as const) {
    assert.deepEqual(lookupEventFields({ field, event_name }).map((f) => f.path), [expected], field);
  }
  assert.deepEqual(lookupEventFields({ field: "total", event_name: "order_refunded" }), []);
  assert.deepEqual(lookupEventFields({ field: "coupon_id", event_name: "purchase" }), []);
  assert.equal(lookupEventFields({ field: "coupon_id", event_name: "coupon_removed" })[0]?.path, "properties.coupon");
  assert.deepEqual(lookupEventFields({ field: "amount_paid", event_name: "purchase" }), []);
  assert.deepEqual(moneyView({ event_name: "refund", properties: { cumulative_refund_minor: 501, currency: "USD" } }), { cumulative_refund: "5.01" });
  assert.deepEqual(moneyView({ event_name: "order_refunded", properties: { refund_minor: 7, currency: "USD" } }), { refund: "0.07" });
});
