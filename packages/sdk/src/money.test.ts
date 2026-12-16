import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import { selectDestinationMoney, MoneyMappingSchema } from "./index.ts";

function order(event_name = "purchase") {
  const parsed = parseEvent({
    event_id: "purchase_demo", event_name, source: "server",
    properties: { currency: "USD", order_id: "demo", value_minor: 3100, revenue_minor: 2900, order_total_minor: 3400 },
  });
  assert.ok(parsed.ok);
  return parsed.event;
}

const money = { purchase: "revenue", refund: "refund" } as const;
test("money selection is local to one mapping, and legacy and unrelated events pass through", () => {
  for (const name of ["purchase", "purchase_observed"]) {
    const e = order(name);
    Object.freeze(e.properties);
    Object.freeze(e);
    for (const [purchase, amount] of [["revenue", 2900], ["order_total", 3400], ["legacy", 3100]] as const) {
      const result = selectDestinationMoney(e, { ...money, purchase });
      assert.equal(result.kind, "event");
      assert.deepEqual(result.event.properties, { ...e.properties, value_minor: amount });
    }
    assert.deepEqual(selectDestinationMoney(e), { kind: "event", event: e });
    assert.equal(e.properties.value_minor, 3100);
  }
  const e = order("my_custom_event");
  assert.deepEqual(selectDestinationMoney(e, money), { kind: "event", event: e });
});

test("missing, invalid and cumulative values never become a per-refund amount and zero is meaningful", () => {
  const e = order("refund");
  e.properties.cumulative_refund_minor = 119;
  for (const bad of [null, undefined, -3, 0.1, Number.MAX_SAFE_INTEGER + 1, "100"]) {
    e.properties.refund_minor = bad;
    assert.equal(selectDestinationMoney(e, money).kind, "skip");
  }
  e.properties.refund_minor = 0;
  const result = selectDestinationMoney(e, money);
  assert.equal(result.kind, "event");
  assert.equal(result.event.properties.value_minor, 0);
  delete e.properties.currency;
  assert.equal(selectDestinationMoney(e, money).kind, "skip");
});

test("only complete, supported money mappings are valid", () => {
  assert.ok(MoneyMappingSchema.safeParse(money).success);
  for (const invalid of [{}, { purchase: "revenue" }, { ...money, extra: true }, { ...money, purchase: "refund" }, { ...money, refund: "revenue" }]) {
    assert.equal(MoneyMappingSchema.safeParse(invalid).success, false);
  }
});

test("applies the same choice to order and refund webhooks without substituting subtotal for revenue", () => {
  const event = order("order_completed");
  delete event.properties.revenue_minor;
  event.properties.subtotal_minor = 2900;
  assert.equal(selectDestinationMoney(event, money).kind, "skip");
  const total = selectDestinationMoney(event, { ...money, purchase: "order_total" });
  assert.equal(total.kind, "event");
  assert.equal(total.event.properties.value_minor, 3400);
  const refund = order("order_refunded");
  refund.properties.refund_minor = 700;
  const result = selectDestinationMoney(refund, money);
  assert.equal(result.kind, "event");
  assert.equal(result.event.properties.value_minor, 700);
});
