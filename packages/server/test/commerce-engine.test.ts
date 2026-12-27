import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import { engineEventFrom } from "../src/sources/engine.ts";
import { mapWebhook } from "../src/sources/webhook-events.ts";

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

// Order fields as in the samples of https://shopify.dev/docs/api/admin-rest/latest/resources/order (retrieved 2026-12-24).
const entered = (code: unknown) => ({
  target_type: "line_item", type: "discount_code", value: "10.0", value_type: "fixed_amount",
  allocation_method: "across", target_selection: "all", code,
});

/** The code properties of a paid order. Both mappers must give the same ones, in an event that parses. */
function codesOf(discounts: Record<string, unknown>) {
  const body = { id: 1001, order_number: 1, currency: "USD", subtotal_price: "10.00", total_price: "10.00", ...discounts };
  const engine = engineEventFrom("orders/paid", body, new Date());
  const webhook = mapWebhook("shopify", "orders/paid", body, new Date().toISOString(), "source", "unknown");
  assert.ok(engine && "event" in engine && webhook && webhook !== "ignored");
  const [first, second] = [engine.event, webhook.event].map((event) => {
    const parsed = parseEvent(event);
    assert.ok(parsed.ok, JSON.stringify(!parsed.ok && parsed.issues));
    return Object.fromEntries(Object.entries((event as { properties: object }).properties).filter(([key]) => key === "coupon" || key === "discount_codes"));
  });
  assert.deepEqual(first, second);
  return first;
}

describe("discount codes of a paid order", () => {
  it("carries the code that the buyer entered", () => {
    assert.deepEqual(codesOf({ discount_applications: [entered("TENOFF")], discount_codes: [{ code: "TENOFF" }] }), { coupon: "TENOFF", discount_codes: ["TENOFF"] });
  });

  it("carries every distinct code in Shopify's order, trimmed and not upper-cased", () => {
    const discount_applications = [entered(" Summer5 "), entered("TENOFF"), entered("Summer5")];
    assert.deepEqual(codesOf({ discount_applications }), { coupon: "Summer5", discount_codes: ["Summer5", "TENOFF"] });
  });

  it("gives no code for an automatic or staff discount, whatever `discount_codes` says", () => {
    const discount_applications = [
      { target_type: "line_item", type: "manual", value: "30.0", value_type: "percentage", allocation_method: "across", target_selection: "all", title: "FAKE30", description: "FAKE30" },
      { type: "automatic", title: "AUTO10" },
      { type: "script", title: "SCRIPT10", code: "SCRIPT10" },
    ];
    assert.deepEqual(codesOf({ discount_applications, discount_codes: [{ code: "FAKE30" }] }), {});
  });

  it("gives no code without a list of discount applications", () => {
    const discount_codes = [{ code: "TENOFF" }];
    for (const discount_applications of [undefined, null, "TENOFF", 5, entered("TENOFF"), []]) {
      assert.deepEqual(codesOf({ discount_applications, discount_codes }), {}, JSON.stringify(discount_applications));
    }
    assert.deepEqual(codesOf({}), {});
  });

  it("skips what is not a code it can keep, and keeps the order", () => {
    const nul = String.fromCharCode(0);
    const half = String.fromCharCode(0xd800);
    const bad = [
      null, 7, "TEXT", [], {}, { type: "discount_code" },
      entered(12), entered({ code: "X" }), entered(["X"]), entered(""), entered("   "),
      entered("x".repeat(256)), entered(`A${nul}B`), entered(`A${half}`),
    ];
    assert.deepEqual(codesOf({ discount_applications: bad }), {});
    assert.deepEqual(codesOf({ discount_applications: [...bad, entered("KEPT")] }), { coupon: "KEPT", discount_codes: ["KEPT"] });
  });

  it("leaves out a code that holds an email address or a phone number, wherever it is in the list", () => {
    const contact = ["buyer@example.com", "VIP-Buyer%40example.co.uk", "+15551234567", "+44 (0)20 7946 0958"];
    assert.deepEqual(codesOf({ discount_applications: contact.map(entered) }), {});
    assert.deepEqual(codesOf({ discount_applications: [...contact, "TenOff", ...contact].map(entered) }), { coupon: "TenOff", discount_codes: ["TenOff"] });
    const codes = ["SAVE@10", "+10", "20261224", "A+B"];
    assert.deepEqual(codesOf({ discount_applications: codes.map(entered) }), { coupon: "SAVE@10", discount_codes: codes });
  });

  it("takes as `coupon` the first code that fits it, and never cuts one", () => {
    const long = "L".repeat(200);
    assert.deepEqual(codesOf({ discount_applications: [entered(long)] }), { discount_codes: [long] });
    assert.deepEqual(codesOf({ discount_applications: [entered(long), entered("S".repeat(128))] }), { coupon: "S".repeat(128), discount_codes: [long, "S".repeat(128)] });
    assert.deepEqual(codesOf({ discount_applications: [entered("m".repeat(255))] }), { discount_codes: ["m".repeat(255)] });
  });

  it("keeps at most 20 codes", () => {
    const codes = Array.from({ length: 25 }, (_, i) => `CODE${i}`);
    assert.deepEqual(codesOf({ discount_applications: codes.map(entered) }), { coupon: "CODE0", discount_codes: codes.slice(0, 20) });
  });
});
