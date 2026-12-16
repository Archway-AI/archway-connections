import { z } from "zod";
import type { ArchwayEvent } from "@archwayai/connections-spec";

export const MoneyMappingSchema = z.strictObject({
  purchase: z.enum(["legacy", "revenue", "order_total"]).describe("Use the original value, merchandise revenue after discounts, or the full order total including tax and shipping. Applies to purchase, purchase_observed and order_completed."),
  refund: z.enum(["legacy", "refund"]).describe("Use the original value or require the individual amount for refund and order_refunded. Cumulative snapshots cannot supply the individual amount."),
});
export type MoneyMapping = z.infer<typeof MoneyMappingSchema>;
export const LEGACY_MONEY: MoneyMapping = Object.freeze({ purchase: "legacy", refund: "legacy" });

const PURCHASE_NAMES = ["purchase", "purchase_observed", "order_completed"];
const REFUND_NAMES = ["refund", "order_refunded"];
export const MONEY_EVENT_NAMES = Object.freeze([...PURCHASE_NAMES, ...REFUND_NAMES]);

type MoneySelection = { kind: "event"; event: ArchwayEvent } | { kind: "skip"; reason: string };

/** Project only the selected amount for a single adapter. Never change the stored event or the next destination's input. */
export function selectDestinationMoney(event: ArchwayEvent, mapping: MoneyMapping = LEGACY_MONEY): MoneySelection {
  const name = event.event_name;
  const basis = PURCHASE_NAMES.includes(name) ? mapping.purchase : REFUND_NAMES.includes(name) ? mapping.refund : "legacy";
  if (basis === "legacy") return { kind: "event", event };

  const field = `${basis}_minor`;
  const amount = event.properties[field];
  const currency = event.properties.currency;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) {
    return { kind: "skip", reason: `Money mapping requires properties.${field}` };
  }
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
    return { kind: "skip", reason: "Money mapping requires properties.currency" };
  }
  return { kind: "event", event: { ...event, properties: { ...event.properties, value_minor: amount } } };
}
