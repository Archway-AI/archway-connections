// What each message of the order attribution sweep sends. A message is a flat Spec (a field can be dropped to cut a failing set down). This file turns a Spec into the body that a route receives:
// a signed engine body, a signed webhook body, a browser event (with an alias or a defect on request) or a body that is not JSON. The sweep itself is in order-attribution-sweep.test.ts.
import { attrs } from "./attribution-harness.ts";

export type Obj = Record<string, unknown>;
/** One message. `k` is its kind; the other fields are flat. `rf` marks the one refusal that a property adds. */
export type Spec = { k?: "paid" | "refund" | "aband" | "cust" | "br" | "erase" | "hook" | "junk"; [field: string]: string | boolean | undefined };
/** A set of messages in the order they are sent. `redo` is the message that is sent again after `days` days. */
export type Case = { def: "unknown" | "marketing"; specs: Spec[]; redo?: number; days?: number };

export const V = ["v1", "v2"], O = ["o1", "o2"], CO = ["c1", "c2"], EM = ["e1", "e2"], G = ["g1", "g2"];
export const EMAIL: Record<string, string> = { e1: "sweep.one@example.test", e2: "sweep.two@example.test" };
export const PHONE = "+15555550123";
const DEEP = "wrap.a.b.c.d.e.f.g.h.i.j.k";
export const EMAIL_AT: Record<string, string> = { top: "email", customer: "customer.email", billing: "billing_address.email", default: "customer.default_address.email", contact: "contact_email", shipping: "shipping_address.email", buyer: "extra.buyer.work_email", camel: "buyerEmail" };
export const PHONE_AT: Record<string, string> = { top: "phone", customer: "customer.phone", billing: "billing_address.phone", shipping: "shipping_address.phone", contact: "contact_phone", camel: "buyerPhone" };
export const CUSTOMER_AT: Record<string, string> = { customer: "customer.id", top: "customer_id", camel: "customerId" };
export const CONSENTS = ["marketing", "analytics", "denied"];
export const ORDER_AT: Record<string, string> = { o1: "11:00", o2: "12:30" }, OTHER_AT: Record<string, string> = { o1: "11:30", o2: "12:15" };
export const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;
export const HOOK_TOPICS = ["checkouts/create", "orders/create", "orders/paid", "checkouts/update", "refunds/create", "customers/create", "customers/update"];
export const hashOf = (text: string): number => [...text].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);
/** The fields that only say how a message is sent or damaged: two sides of a comparison differ in them, so they never go into an id that is made from the message. */
const WAY = ["alias", "dfc", "g", "clk"];
export const sameMessage = (s: Spec): string => JSON.stringify(Object.fromEntries(Object.entries(s).filter(([f]) => !WAY.includes(f))));

const put = (body: Obj, path: string, value: unknown) => { const keys = path.split("."); let there = body; for (const k of keys.slice(0, -1)) there = (there[k] ??= {}) as Obj; there[keys.at(-1)!] = value; };

/** Padding: values that are not the shopper's, put into the body before the identity values, so that a limit of the reader meets them first. */
export const PADS = ["emails", "phones", "items", "deep", "mixed", "abyss"];
function padded(s: Spec, body: Obj): Obj {
  const pad = s.pad as string | undefined;
  if (pad === "emails" || pad === "mixed") put(body, "extra.contacts", Array.from({ length: 60 }, (_, i) => ({ email: `pad.${i}@example.test` })));
  if (pad === "phones") put(body, "extra.numbers", Array.from({ length: 60 }, (_, i) => ({ phone: `+1555555${1000 + i}` })));
  if (pad === "items" || pad === "mixed") body.line_items = Array.from({ length: 300 }, (_, i) => ({ product_id: `pad_${i}`, title: "Padding", price: "1.00", quantity: 1, properties: [{ name: "note", value: "x" }] }));
  if (pad === "abyss") body.__abyss = "{}";
  return body;
}
/** The text of a body. A body nested 9,000 deep cannot go through JSON.stringify, so its nesting is put in as text; the identity values of an abyss body sit at the bottom. */
export const serialize = (body: Obj): string => JSON.stringify(body).replace(/"__abyss":"((?:[^"\\]|\\.)*)"/, (_, escaped: string) => `"abyss":${'{"a":'.repeat(9000)}${JSON.parse(`"${escaped}"`) as string}${"}".repeat(9000)}`);

/** The identity values of a message, at the position that its spec names, and its Archway block (own consent, visitor). */
function withIdentity(s: Spec, body: Obj): Obj {
  if (s.pad === "abyss") {
    const bottom: Obj = {};
    if (s.em) put(bottom, EMAIL_AT[(s.emAt as string) ?? "top"] ?? "email", EMAIL[s.em as string]);
    if (s.ph) put(bottom, PHONE_AT[(s.phAt as string) ?? "top"] ?? "phone", PHONE);
    if (s.cu) put(bottom, CUSTOMER_AT[(s.cuAt as string) ?? "customer"] ?? "customer.id", s.cu);
    body.__abyss = JSON.stringify(bottom);
    return withIdentity({ ...s, em: undefined, ph: undefined, cu: undefined, pad: undefined }, body);
  }
  const deep = s.pad === "deep" ? `${DEEP}.` : "";
  if (s.em) put(body, deep + (EMAIL_AT[(s.emAt as string) ?? "top"] ?? "email"), EMAIL[s.em as string]);
  if (s.ph) put(body, deep + (PHONE_AT[(s.phAt as string) ?? "top"] ?? "phone"), PHONE);
  if (s.cu) put(body, deep + (CUSTOMER_AT[(s.cuAt as string) ?? "customer"] ?? "customer.id"), s.cu);
  if (s.ac) put(body, s.acTop ? "consent_scope" : "archway.consent_scope", s.ac);
  if (s.acid) put(body, "archway.client_id", s.acid);
  return body;
}
/** The cart attributes of an order: its consent, and its visitor and click ids when the message names them. */
const cartNotes = (s: Spec) => attrs(s.cc === "absent" ? "marketing" : (s.cc as string), { ...(s.cv ? { cid: s.cv as string } : {}), clicks: s.cg ? { gclid: s.cg } : {} })
  .filter((a) => (s.cc !== "absent" || a.name !== "__archway_consent") && (s.cv || a.name !== "__archway_cid"));

/** The topic and body of a post to the engine route. */
export function engineMessage(s: Spec): [string, Obj] {
  const when = (o: string) => (s.t === "alt" ? OTHER_AT[o]! : ORDER_AT[o] ?? "11:20");
  if (s.k === "paid") {
    const o = s.o as string, stamp = s.stale ? "2026-10-01T00:00:00Z" : at(when(o));
    const body: Obj = { id: o, currency: "USD", totalMinor: "4250", ...(s.t === "none" ? {} : s.t === "updated" || s.stale ? { updated_at: stamp } : { processed_at: stamp }), ...(s.co ? { checkout_token: s.co } : {}) };
    if (s.cc) body.note_attributes = cartNotes(s);
    return ["orders/paid", withIdentity(s, padded(s, body))];
  }
  if (s.k === "refund") return ["refunds/create", withIdentity(s, padded(s, { order_id: s.o, refundId: s.rid ?? "r1", amountMinor: "500", currency: "USD", updated_at: at("11:30") }))];
  if (s.k === "aband") return ["checkouts/abandoned", withIdentity(s, padded(s, { checkoutId: s.co, lastActivityAt: at("11:20"), updated_at: at("11:20") }))];
  return ["customers/create", withIdentity(s, padded(s, { id: s.cu ?? "cu1", updated_at: at("11:20") }))];
}

/** The topic and body of a post to the signed webhook route of the Shopify source. The signed time is a minute before the clock of the test app, which is what the route accepts. */
export function hookMessage(s: Spec): [string, Obj] {
  const tp = s.tp as string, common = { updated_at: at("11:59"), currency: "USD" };
  let body: Obj;
  if (tp.startsWith("orders/")) body = { id: s.o, order_number: 1, subtotal_price: "42.50", ...common, ...(s.co ? { [s.coAt === "id" ? "checkout_id" : "checkout_token"]: s.co } : {}), ...(s.cc ? { note_attributes: cartNotes(s) } : {}) };
  else if (tp === "refunds/create") body = { id: s.rid ?? "r1", order_id: s.o, transactions: [{ kind: "refund", status: "success", amount: "5.00", currency: "USD" }], ...common };
  else if (tp.startsWith("checkouts/")) body = { id: s.co, token: s.co, subtotal_price: "42.50", ...common };
  else body = { id: s.cu ?? "cu1", ...common };
  return [tp, withIdentity(tp.startsWith("customers/") ? { ...s, cu: undefined } : s, padded(s, body))];
}

/** A body that no route can read: not JSON, or JSON that is not an object. */
export const junkOf = (s: Spec): string => ["{ not json, order o1 denied", "[]", "null", '"text"'][hashOf(sameMessage(s)) % 4]!;

const NESTED: Record<string, Obj> = { veto: { scope: "unknown", analytics_storage: "unknown", ad_storage: "denied" }, undecided: { scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown" } };
export const BATCH: Record<string, unknown> = { denied: { scope: "denied" }, analytics: { scope: "analytics" }, marketing: { scope: "marketing" }, gpc: { scope: "marketing", gpc: true }, invalid: "not a consent" };
const CATEGORIES: Record<string, Obj> = { denied: { categoryPreferences: { Analytics: false } }, analytics: { categoryPreferences: { Analytics: true, Advertising: false } }, marketing: { categoryPreferences: { Analytics: true, Advertising: true } } };
const ctx = (e: Obj): Obj => (e.context ??= {}) as Obj;
const rename = (e: Obj, from: string, to: string) => { if (e[from] !== undefined) { e[to] = e[from]; delete e[from]; } };
const moveIdentity = (e: Obj, from: string, to: string) => { const id = e.identity as Obj; if (id[from] !== undefined) { e[to] = id[from]; delete id[from]; } };

/** Other spellings that the normalizer accepts for the same field. A spec names them in `alias` (joined by +). */
export const ALIASES: Record<string, (e: Obj, s: Spec) => void> = {
  id: (e, s) => { if (s.route !== "typed") rename(e, "event_id", "id"); },
  messageId: (e) => rename(e, "event_id", "messageId"),
  timestamp: (e) => rename(e, "occurred_at", "timestamp"),
  originalTimestamp: (e) => rename(e, "occurred_at", "originalTimestamp"),
  sentAt: (e) => rename(e, "sent_at", "sentAt"),
  anonymousId: (e) => moveIdentity(e, "instance_id", "anonymousId"),
  anonymous_id: (e) => moveIdentity(e, "instance_id", "anonymous_id"),
  clientId: (e) => moveIdentity(e, "instance_id", "clientId"),
  instance_id: (e) => moveIdentity(e, "instance_id", "instance_id"),
  identityAnonymous: (e) => { const id = e.identity as Obj; if (id.instance_id !== undefined) { id.anonymousId = id.instance_id; delete id.instance_id; } },
  userId: (e) => moveIdentity(e, "user_id", "userId"),
  user_id: (e) => moveIdentity(e, "user_id", "user_id"),
  archwayUser: (e) => { const id = e.identity as Obj; if (id.user_id !== undefined) { ctx(e).archway = { ...(ctx(e).archway as Obj), user_id: id.user_id }; delete id.user_id; } },
  orderId: (e) => { const p = e.properties as Obj; if (p.order_id !== undefined) { p.orderId = p.order_id; delete p.order_id; } },
  conversion: (e) => { const p = e.properties as Obj; if (p.order_id !== undefined) { p.conversion_key = `order:${p.order_id as string}`; delete p.order_id; } },
  gid: (e) => { const p = e.properties as Obj; if (p.order_id !== undefined) p.order_id = `gid://shopify/Order/${p.order_id as string}`; },
  contextConsent: (e) => { if (e.consent !== undefined) { ctx(e).consent = e.consent; delete e.consent; } },
  categories: (e, s) => { if (e.consent !== undefined && CATEGORIES[s.own as string] && !s.gpc) e.consent = CATEGORIES[s.own as string]; },
  data: (e, s) => {
    // Only a checkout start has the same meaning in the Shopify shape (a completed checkout is read as another event, purchase_observed).
    if (s.ev !== "checkout_started") return;
    const p = e.properties as Obj, checkout = { currencyCode: "USD", ...(p.checkout_id ? { token: p.checkout_id } : {}), ...(p.order_id ? { order: { id: p.order_id } } : {}), ...(s.em ? { email: EMAIL[s.em as string] } : {}) };
    delete e.properties; delete e.traits; e.data = { checkout };
  },
};
/** A field that attribution does not read and that fails the validation of the whole event. */
export const DEFECTS: Record<string, (e: Obj) => void> = {
  title: (e) => { ctx(e).title = 123; }, clickids: (e) => { ctx(e).click_ids = "x"; }, device: (e) => { ctx(e).device = "x"; }, locale: (e) => { ctx(e).locale = 5; },
  trait: (e) => { e.traits = { ...(e.traits as Obj), first_name: 5 }; }, session: (e) => { (e.identity as Obj).session_id = 5; }, build: (e) => { e.build = 5; }, value: (e) => { if (e.properties) (e.properties as Obj).value_minor = "not a number"; },
};

/** The browser event of a spec, as a route receives it. */
export function eventOf(s: Spec): Obj {
  const own = s.own === "undecided" ? NESTED.undecided : s.own ? { scope: s.own } : undefined;
  const eventId = s.eid === "p" && s.o ? `purchase_${s.o}` : s.eid ? `sweep_event_${s.eid}` : `sweep_${hashOf(sameMessage(s))}`;
  const sentAt = s.sa === true ? "12:00" : s.sa;
  const event: Obj = {
    event_id: eventId, event_name: s.ev, occurred_at: at((s.at as string) ?? "10:59"), ...(sentAt ? { sent_at: at(sentAt as string) } : {}), identity: { instance_id: s.v, ...(s.uid ? { user_id: s.uid } : {}) },
    ...(s.em ? { traits: { email: EMAIL[s.em as string] } } : {}), ...(own || s.gpc ? { consent: { ...(own ?? { scope: "marketing" }), ...(s.gpc ? { gpc: true } : {}) } } : {}),
    ...(s.nest ? { context: { archway: { consent: NESTED[s.nest as string] ?? { scope: s.nest } } } } : {}),
    properties: { ...(s.o ? { order_id: s.o } : {}), ...(s.co ? { checkout_id: s.co } : {}), currency: "USD", ...(s.ev === "purchase" ? { value_minor: s.bad ? "not a number" : 4250 } : {}), ...(s.ev === "alias" ? { previous_id: "sweep_previous" } : {}) },
  };
  for (const name of String(s.alias ?? "").split("+")) ALIASES[name]?.(event, s);
  DEFECTS[s.dfc as string]?.(event);
  return event;
}
