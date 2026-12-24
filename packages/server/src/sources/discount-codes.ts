// The discount codes that a buyer entered on a Shopify order. The order's `discount_codes` cannot be read for this: for a discount that staff set
// by hand it holds the discount's title. Only a `discount_applications` entry of type `discount_code` holds a code that was entered.
// https://shopify.dev/docs/api/admin-rest/latest/resources/order (retrieved 2026-12-24)
import { firstUnstorable } from "@archwayai/connections-spec";

/** A longer `coupon` makes the whole event invalid. */
const MAX_COUPON = 128;
const MAX_CODE = 255;
const MAX_CODES = 20;
/** An email address, or a phone number with its country code. Tested on at most `MAX_CODE` characters. */
const CONTACT_DETAIL = /(?:@|%40)[^\s@]+\.[^\s@]|^\+[\d\s().-]{7,}$/i;
/** The two properties that this file fills. */
export const DISCOUNT_PROPERTIES = ["coupon", "discount_codes"] as const;

/** `coupon` and `discount_codes` for the event of an order, or nothing when no code was entered. A code that cannot be kept is left out, never cut short: a part of a code is another code. */
export function discountCodes(order: Record<string, unknown>): { coupon?: string; discount_codes?: string[] } {
  if (!Array.isArray(order.discount_applications)) return {};
  const codes = new Set<string>();
  for (const entry of order.discount_applications) {
    const { type, code } = (entry ?? {}) as { type?: unknown; code?: unknown };
    if (type !== "discount_code" || typeof code !== "string") continue;
    const text = code.trim();
    if (text && text.length <= MAX_CODE && !CONTACT_DETAIL.test(text) && !firstUnstorable(text)) codes.add(text);
    if (codes.size === MAX_CODES) break;
  }
  if (codes.size === 0) return {};
  const all = [...codes];
  const coupon = all.find((code) => code.length <= MAX_COUPON);
  return { ...(coupon ? { coupon } : {}), discount_codes: all };
}
