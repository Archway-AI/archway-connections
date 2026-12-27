// What a raw message names, from every place that the normalizer reads it from (ALIAS_PATHS in the spec package). The normalizer keeps the first alias that holds a text and drops the rest, and a value
// that is no text; ingest, the erasure and the mappers read the event that it makes. A statement names all of them: every instance id, user id, previous id, order and event id that the message holds
// under any alias, in any form that `idForms` reads (a text, a number, a boolean), and the email and phone that it holds. It reads fixed places only, so a message of any depth is read.
import { ALIAS_PATHS, legacyPhonePersonKeys, personKeysOf, toCanonicalInput, valuesAtPaths } from "@archwayai/connections-spec";
import type { ArchwayEvent, NormalizeDefaults } from "@archwayai/connections-spec";
import { idForms } from "./attribution-id.ts";
import { aliasPreviousPersonKeys } from "./cdp/bridge.ts";

/** The places in which a Shopify pixel checkout holds an email and a phone. The normalizer keeps the phone of the checkout, else of the first address that exists (shipping, else billing), so a phone of the other one is dropped. */
const CHECKOUT_EMAIL_PATHS: readonly (readonly string[])[] = [["data", "checkout", "email"]];
const CHECKOUT_PHONE_PATHS: readonly (readonly string[])[] = [["data", "checkout", "phone"], ["data", "checkout", "shippingAddress", "phone"], ["data", "checkout", "billingAddress", "phone"]];

export type RawNames = { /** Person keys: `iid:`, `uid:`, `em:`, `ph:`. */ keys: string[]; orders: string[]; checkouts: string[] };

const unique = (values: readonly string[]): string[] => [...new Set(values)];
/** The inputs that the person keys of an id are made from: a text as it came (its trimmed and untrimmed spellings are both keys), another scalar by every form. */
const inputsOf = (value: unknown): string[] => (typeof value === "string" ? [value] : idForms(value));

/** The keys of a phone: the present one, and the one under which an earlier release stored it, so that an erasure of either is met. */
const phoneKeysOf = (phone: string): string[] => [...personKeysOf({ phone }), ...legacyPhonePersonKeys(phone)];

/** The orders that an event id of the form `purchase_<id>` names. */
const purchaseOrders = (eventId: unknown): string[] => (typeof eventId === "string" && eventId.startsWith("purchase_") ? unique([eventId.slice("purchase_".length), ...idForms(eventId.slice("purchase_".length))]) : []);

/**
 * Reads the names of a raw message. `alias` says that the message is an alias event (the previous identity is then a key that ingest guards). It never throws and never recurses.
 * The test switch `aliases` reads only the first alias of each id, as the normalizer does.
 */
export function rawNamesOf(raw: unknown, alias: boolean, first = false): RawNames {
  const only = <T>(values: T[]): T[] => (first ? values.slice(0, 1) : values);
  const keys: string[] = [];
  for (const value of only(valuesAtPaths(raw, ALIAS_PATHS.instance_id))) for (const input of inputsOf(value)) keys.push(...personKeysOf({ instance_id: input }));
  for (const value of only(valuesAtPaths(raw, ALIAS_PATHS.user_id))) for (const input of inputsOf(value)) keys.push(...personKeysOf({ user_id: input }));
  for (const value of only(valuesAtPaths(raw, ALIAS_PATHS.email))) if (typeof value === "string") keys.push(...personKeysOf({ email: value }));
  for (const value of only(valuesAtPaths(raw, ALIAS_PATHS.phone))) for (const input of inputsOf(value)) keys.push(...phoneKeysOf(input));
  // A Shopify pixel checkout names every email and phone that it holds, whatever `properties` holds and whichever the normalizer keeps (each when it is a text).
  for (const value of valuesAtPaths(raw, CHECKOUT_EMAIL_PATHS)) if (typeof value === "string") keys.push(...personKeysOf({ email: value }));
  // Each place on its own, as the other phone paths are read: a number is named as the normalizer names it (its text).
  for (const value of valuesAtPaths(raw, CHECKOUT_PHONE_PATHS)) for (const input of inputsOf(value)) keys.push(...phoneKeysOf(input));
  if (alias) for (const value of only(valuesAtPaths(raw, ALIAS_PATHS.previous_id))) for (const input of inputsOf(value)) keys.push(...aliasPreviousPersonKeys({ type: "alias", properties: { previous_id: input } } as unknown as ArchwayEvent));
  const conversion = valuesAtPaths(raw, ALIAS_PATHS.conversion_key).flatMap((v) => (typeof v === "string" && v.startsWith("order:") ? idForms(v.slice("order:".length)) : []));
  const orders = [...valuesAtPaths(raw, ALIAS_PATHS.order_id).flatMap(idForms), ...conversion, ...valuesAtPaths(raw, ALIAS_PATHS.event_id).flatMap(purchaseOrders)];
  const checkouts = valuesAtPaths(raw, [["properties", "checkout_id"]]).flatMap(idForms);
  return { keys: unique(keys), orders: unique(orders), checkouts: unique(checkouts) };
}

/**
 * The order and the checkout that the Shopify `data` of a message names (`data.checkout.order.id` and `data.checkout.token`), read from the raw message by two fixed paths. It never throws, never recurses and needs no
 * normalizer, so it is what a message names in its `data` when every other reading of the message threw.
 */
export function shopifyAnchorsOf(raw: unknown): RawNames {
  const orders = valuesAtPaths(raw, [["data", "checkout", "order", "id"]]).flatMap((value) => [...idForms(value), ...(typeof value === "string" && value.includes("/") ? idForms(value.split("/").pop()) : [])]);
  const checkouts = valuesAtPaths(raw, [["data", "checkout", "token"]]).flatMap(idForms);
  return { keys: [], orders: unique(orders), checkouts: unique(checkouts) };
}

/**
 * The ids that the generic `data` place of a message names. The normalizer takes `data` for the properties of any event that has no `properties`, so `data.order_id`, `data.orderId`, `data.conversion_key`,
 * `data.checkout_id`, `data.previous_id` (an alias) and the `traits` of `data` are read as the same places of `properties` are, by the same fixed paths. It never throws, never recurses and needs no normalizer,
 * so it is what a message names in its `data` when every other reading of the message threw. Empty when the message has no `data` object.
 */
export function genericDataNamesOf(raw: unknown, alias: boolean): RawNames {
  const data = valuesAtPaths(raw, [["data"]])[0];
  if (!data || typeof data !== "object" || Array.isArray(data)) return { keys: [], orders: [], checkouts: [] };
  return rawNamesOf({ properties: data }, alias);
}

/** The names of two readings of one message, together. */
export const mergeNames = (a: RawNames, b: RawNames): RawNames => ({ keys: unique([...a.keys, ...b.keys]), orders: unique([...a.orders, ...b.orders]), checkouts: unique([...a.checkouts, ...b.checkouts]) });

/**
 * The names of the place that the normalizer does not read when a message holds both. The normalizer takes the `data` of a Shopify pixel event for the properties only when the message has no `properties`
 * (any truthy value, `{}` too); when it has, `data` is ignored, and so is the order, the checkout, the email and the phone that it names. A statement is read loosely, so a message that holds both is also read as
 * the normalizer would read it without its `properties`, and what that reading names is added. The stored event keeps the normalizer's own choice. Undefined when the message has no such second place.
 * It throws as the normalizer does; the caller guards it.
 */
export function dataPlaceNamesOf(raw: unknown, alias: boolean, defaults: NormalizeDefaults): RawNames | undefined {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  const data = r?.data;
  if (!r || !r.properties || !data || typeof data !== "object" || Array.isArray(data)) return undefined;
  return rawNamesOf(toCanonicalInput({ ...r, properties: undefined }, defaults), alias);
}
