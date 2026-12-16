// Shopify customer events (Web Pixels standard events) to the canonical spec. Only the fields destinations use are read.
// Shapes: https://shopify.dev/docs/api/web-pixels-api/standard-events (names and payload keys as the pixel forwards them in `data`).
import { toMinor } from "./money.ts";
import type { Item } from "./names.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : undefined);
/** Shopify ids are `gid://shopify/Product/123` or plain numbers; the number is the part destinations know. */
const bareId = (v: unknown): string | undefined => str(v)?.split("/").pop();

type Money = { amount: number; currency: string };
function moneyOf(v: unknown, fallbackCurrency?: string): { minor?: number; currency?: string } {
  const m = obj(v);
  const currency = str(m?.currencyCode) ?? fallbackCurrency;
  const amount = typeof m?.amount === "number" || typeof m?.amount === "string" ? (m.amount as string | number) : undefined;
  return { minor: currency && amount !== undefined ? toMinor(amount, currency) : undefined, currency };
}
export type { Money };

function merchandiseItem(merchandise: unknown, quantity: unknown, fallbackCurrency?: string): { item?: Item; currency?: string } {
  const m = obj(merchandise);
  if (!m) return {};
  const { minor, currency } = moneyOf(m.price, fallbackCurrency);
  const product = obj(m.product);
  const id = bareId(product?.id) ?? bareId(m.id);
  if (!id) return { currency };
  return {
    currency,
    item: {
      item_id: id, variant_id: bareId(m.id), sku: str(m.sku), name: str(product?.title) ?? str(m.title), brand: str(product?.vendor), category: str(product?.type),
      variant: str(m.title), ...(minor !== undefined ? { price_minor: minor } : {}), quantity: typeof quantity === "number" && quantity >= 1 ? Math.floor(quantity) : 1,
    },
  };
}

function lineItems(lines: unknown, currencyHint?: string): { items: Item[]; currency?: string } {
  const items: Item[] = [];
  let currency = currencyHint;
  if (Array.isArray(lines)) {
    for (const line of lines) {
      const l = obj(line);
      if (!l) continue;
      const variant = obj(l.variant);
      const { item, currency: c } = merchandiseItem(variant ?? l.merchandise, l.quantity, currencyHint);
      if (item) { items.push({ ...item, name: str(l.title) ?? item.name }); currency ??= c; }
    }
  }
  return { items, currency };
}

export type Converted = { properties: Obj; traits: Obj; checkoutToken?: string };

/** `data` of a Shopify standard event to canonical properties and traits (checkout events carry an email, phone and addresses). */
export function convertShopifyData(shopifyName: string, canonicalName: string, data: unknown): Converted {
  const d = obj(data) ?? {};
  const out: Converted = { properties: {}, traits: {} };
  if (canonicalName === "product_view" || canonicalName === "product_added" || canonicalName === "product_removed") {
    const cartLine = obj(d.cartLine);
    const { item, currency } = cartLine ? merchandiseItem(cartLine.merchandise, cartLine.quantity) : merchandiseItem(d.productVariant, 1);
    if (item) {
      out.properties.items = [item];
      if (currency) out.properties.currency = currency;
      if (item.price_minor !== undefined && currency) out.properties.value_minor = item.price_minor * item.quantity;
    }
  } else if (canonicalName === "collection_view") {
    const c = obj(d.collection);
    if (c) Object.assign(out.properties, { collection_id: bareId(c.id), title: str(c.title) });
  } else if (canonicalName === "search") {
    out.properties.query = str(obj(d.searchResult)?.query);
  } else if (canonicalName === "cart_view") {
    const cart = obj(d.cart);
    const { items, currency } = lineItems(cart?.lines);
    const total = moneyOf(obj(cart?.cost)?.totalAmount, currency);
    Object.assign(out.properties, { items, currency: total.currency, value_minor: total.minor });
  } else if (canonicalName.startsWith("checkout") || canonicalName === "purchase_observed" || shopifyName === "payment_info_submitted") {
    const checkout = obj(d.checkout);
    if (checkout) {
      const currency = str(checkout.currencyCode);
      const total = moneyOf(checkout.totalPrice, currency);
      const { items } = lineItems(checkout.lineItems, currency ?? total.currency);
      Object.assign(out.properties, {
        currency: total.currency ?? currency, value_minor: total.minor, order_total_minor: total.minor, items, order_id: bareId(obj(checkout.order)?.id),
        checkout_id: str(checkout.token), step: shopifyName,
      });
      out.checkoutToken = str(checkout.token);
      const ship = obj(checkout.shippingAddress) ?? obj(checkout.billingAddress);
      Object.assign(out.traits, {
        email: str(checkout.email), phone: str(checkout.phone) ?? str(ship?.phone),
        first_name: str(ship?.firstName), last_name: str(ship?.lastName), city: str(ship?.city), region: str(ship?.provinceCode),
        postal_code: str(ship?.zip), country: str(ship?.countryCode),
      });
    }
  }
  for (const key of Object.keys(out.properties)) if (out.properties[key] === undefined) delete out.properties[key];
  for (const key of Object.keys(out.traits)) if (out.traits[key] === undefined) delete out.traits[key];
  return out;
}
