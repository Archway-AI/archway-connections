// An order stored without consent keeps no customer ID and no checkout token. It keeps a keyed hash of each instead:
// the checkout hash proves that a later pixel event is from the same checkout, and the customer hash lets a customer
// redaction find the order. Both are columns of the event row, so they are deleted with it and never copied elsewhere.
import { createHmac } from "node:crypto";

/** How far apart in arrival a paid order and the pixel's event for it may be. Measured with the server's clock. */
export const SHOPIFY_ORDER_PIXEL_MAX_GAP_MS = 7 * 24 * 3600_000;

export type OrderRefKind = "checkout" | "customer";

export const orderRef = (secretKey: string, workspaceId: string, kind: OrderRefKind, value: string): string =>
  createHmac("sha256", secretKey).update(JSON.stringify(["shopify-order-ref", kind, workspaceId, value])).digest("hex");

/** The hash of `value` under the current key and every previous one. */
export const orderRefs = (
  keys: { secretKey: string; previousSecretKeys?: readonly string[] }, workspaceId: string, kind: OrderRefKind, value: string,
): string[] => [keys.secretKey, ...(keys.previousSecretKeys ?? [])].map((key) => orderRef(key, workspaceId, kind, value));
