import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import { engineEventFrom } from "../src/sources/engine.ts";

function mapped(topic: string, data: Record<string, unknown>) {
  const result = engineEventFrom(topic, { currency: "USD", id: "1001", ...data }, new Date());
  assert.ok(result && "event" in result);
  const parsed = parseEvent(result.event);
  assert.ok(parsed.ok);
  return parsed.event.properties;
}

describe("engine commerce amounts", () => {
  it("labels a paid order total without inferring merchandise revenue", () => {
    for (const input of [{ totalMinor: "3500" }, { total_price: "35.00" }]) {
      const properties = mapped("orders/paid", input);
      assert.equal(properties.value_minor, 3500);
      assert.equal(properties.order_total_minor, 3500);
      assert.equal(properties.revenue_minor, undefined);
    }
  });

  it("labels the settled Shopify refund and the engine's per-refund amount", () => {
    const transactions = ["1.25", "2.00"].map((amount) => ({ amount, kind: "refund", status: "success", currency: "USD" }));
    for (const input of [{ order_id: "abc", transactions }, { refundId: "ref1", amountMinor: "325", refundedMinor: "500" }]) {
      const properties = mapped("refunds/create", input);
      assert.equal(properties.value_minor, 325);
      assert.equal(properties.refund_minor, 325);
      assert.equal(properties.revenue_minor, undefined);
    }
  });

  it("rejects inconsistent major and minor spellings of the same signed amount", () => {
    const input = { id: "1001", currency: "USD" };
    const order = engineEventFrom("orders/paid", { ...input, totalMinor: "200", total_price: "2.01" }, new Date());
    assert.ok(order && "rejected" in order);
    const transactions = [{ kind: "refund", status: "success", amount: "1.00", amountMinor: "200" }];
    const refund = engineEventFrom("refunds/create", { ...input, order_id: "o1", transactions }, new Date());
    assert.ok(refund && "rejected" in refund);
  });

  it("marks a cumulative refund separately from individual refunds", () => {
    const properties = mapped("refunds/create", { refundId: "ref2", refundedMinor: "500" });
    assert.equal(properties.value_minor, 500);
    assert.equal(properties.cumulative_refund_minor, 500);
    assert.equal(properties.refund_minor, undefined);
  });
});
