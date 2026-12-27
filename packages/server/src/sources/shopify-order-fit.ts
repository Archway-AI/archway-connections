// A paid order or a refund must not be lost over one field Shopify allows and the event shape does not. Only what
// describes the order is shortened or left out. Its ID, currency and amounts are never changed.
import { Item, Traits } from "@archwayai/connections-spec";

type Obj = Record<string, unknown>;

/** The most items the event shape takes. */
const MAX_ITEMS = 200;
/** Shortened when too long. Anything else that is too long is an identifier or an address: cut short, it names another. */
const SHORTENED = { first_name: 100, last_name: 100, city: 100, region: 100, country: 64, name: 512 } as const;

/** Postgres refuses the null character and half of a surrogate pair. */
function clean(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("\u0000", "").toWellFormed();
  if (Array.isArray(value)) return value.map(clean);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, clean(field)]));
}

/** At most `max` UTF-16 units, without cutting a pair in two. */
const cut = (text: string, max: number): string => (text.length <= max ? text : text.slice(0, max).toWellFormed().replace(/\uFFFD$/, ""));

function shorten(fields: Obj): Obj {
  for (const [key, max] of Object.entries(SHORTENED)) {
    if (typeof fields[key] === "string") fields[key] = cut(fields[key], max);
  }
  return fields;
}

/** Without the fields the schema refuses. */
function accepted(fields: Obj, shape: Record<string, { safeParse(v: unknown): { success: boolean } }>): Obj {
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) => !shape[key] || shape[key].safeParse(value).success));
}

function item(raw: unknown): Obj | undefined {
  const fields = shorten({ ...(raw as Obj) });
  if (typeof fields.quantity === "number") fields.quantity = Math.min(100_000, Math.max(1, Math.trunc(fields.quantity)));
  const kept = accepted(fields, Item.shape);
  return Item.safeParse(kept).success ? kept : undefined;
}

/** The mapped event of a store's order or refund, made to fit. */
export function fitShopifyOrder(event: unknown): unknown {
  const e = clean(event) as { identity: Obj; traits?: Obj; properties: Obj };
  for (const key of ["user_id", "instance_id", "session_id"]) {
    if (typeof e.identity[key] === "string" && e.identity[key].length > 128) delete e.identity[key];
  }
  if (e.traits) e.traits = accepted(shorten(e.traits), Traits.shape);
  const p = e.properties;
  if (typeof p.checkout_id === "string" && p.checkout_id.length > 128) delete p.checkout_id;
  if (Array.isArray(p.items)) {
    const all = p.items.map(item);
    const items = all.filter((i) => i !== undefined).slice(0, MAX_ITEMS);
    if (items.length < all.length) Object.assign(p, { items_truncated: true, items_total: all.length });
    p.items = items;
  }
  return e;
}
