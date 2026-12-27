// The cart attributes of a Commerce order, read from a paid order's `note_attributes` (Shopify shape: an array of { name, value }).
// A shopper can edit cart attributes, so they give attribution facts only and never identity. Every value is untrusted: each one is bounded, checked, and ignored when malformed.
// A bad value never rejects the order. The facts go to the `order_attribution` table (order-attribution.ts) and never into the order's event.
//   __archway_consent     -> consent scope, only the exact values "analytics", "marketing" and "denied". Consent is never inferred from the other attributes.
//                            A consent that is present and has another value (also "Denied", " denied ", "no", an empty text, a number) cannot be read, and what cannot be read is a refusal: it reads as "denied".
//                            So does any attribute of the Archway whose value is not a text, and a list of attributes that is not a list. Every attribute is read, however many there are (the body is at most 512 KB).
//                            A consent that is repeated: every one is read, and the strictest wins (denied, then analytics, then marketing). Every other attribute keeps its first value.
//   __archway_cid         -> visitor id. Read at "analytics" and "marketing" only.
//   __archway_touches     -> the touches, in readable names, in the cart's order. Read at "analytics" and "marketing" only.
//   __archway_click_ids   -> click ids, known keys only. Read at "marketing" only.
// The attributes never carry money, the order id or the tenant.
import { AD_PLATFORM_ID_PATTERN, CLICK_ID_KEYS } from "@archwayai/connections-spec";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);

export const MAX_TOUCHES_BYTES = 4096;
export const MAX_TOUCHES = 10;
export const MAX_CLICK_IDS_BYTES = 2048;
/** A touch dated later than this after the order is ignored: it cannot have led to the order. */
export const MAX_TOUCH_AFTER_ORDER_MS = 5 * 60_000;
const CID_PATTERN = /^[\x21-\x7E]{1,128}$/;
const ISO_TIME = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;

export type CartConsent = "analytics" | "marketing" | "denied";
export type CartAttributes = {
  consentScope?: CartConsent;
  /** The cart holds a consent, or any other attribute of the Archway, that cannot be read. It refuses its order (`consentScope` is `denied`), and the message that holds it refuses what it names, its visitor too. A cart that says `denied` has no such flag. */
  unreadable?: boolean;
  visitorId?: string;
  /** The touches in readable names, in the cart's order. */
  touches?: Obj[];
  clickIds?: Obj;
};

// Postgres refuses a NUL, and jsonb refuses a lone surrogate. A value with either is dropped here, so it cannot reject the order.
const storable = (s: string): boolean => !s.includes("\u0000") && s.isWellFormed();
const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t && t.length <= max && storable(t) ? t : undefined;
};
const withinBytes = (v: string, max: number): boolean => Buffer.byteLength(v, "utf8") <= max;
const json = (v: string | undefined, max: number): unknown => {
  if (v === undefined || !withinBytes(v, max)) return undefined;
  try { return JSON.parse(v); } catch { return undefined; }
};
const defined = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const daysIn = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** The time of an ISO timestamp with a real calendar date and clock time, or undefined. */
function timeOf(value: unknown): number | undefined {
  const ts = text(value, 40);
  const m = ts ? ISO_TIME.exec(ts) : null;
  if (!ts || !m) return undefined;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > daysIn(year, month) || hour > 23 || minute > 59 || second > 59) return undefined;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? undefined : ms;
}

/** The origin of an http or https URL, or undefined. */
function originOf(value: unknown): string | undefined {
  const t = text(value, 255);
  if (!t) return undefined;
  try {
    const url = new URL(t);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin.length <= 255 ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function touchOf(raw: unknown, orderMs: number): { item: Obj; at: number } | undefined {
  const t = obj(raw);
  const at = timeOf(t?.ts);
  if (!t || at === undefined || (t.dir !== 0 && t.dir !== 1) || at > orderMs + MAX_TOUCH_AFTER_ORDER_MS) return undefined;
  const platformId = (value: unknown) => {
    const id = text(value, 64);
    return id && AD_PLATFORM_ID_PATTERN.test(id) ? id : undefined;
  };
  const lp = text(t.lp, 256);
  const item = defined({
    at: new Date(at).toISOString(),
    direct: t.dir === 1,
    utm_source: text(t.us, 256), utm_medium: text(t.um, 256), utm_campaign: text(t.uc, 256), utm_content: text(t.ux, 256), utm_term: text(t.ut, 256),
    campaign_id: platformId(t.cmp), adset_id: platformId(t.aset), ad_id: platformId(t.aid),
    landing_path: lp && !/[?#]/.test(lp) ? lp : undefined,
    referrer_origin: originOf(t.ref),
  });
  return { item, at };
}

function readTouches(value: string | undefined, orderMs: number): Obj[] | undefined {
  const payload = obj(json(value, MAX_TOUCHES_BYTES));
  if (!payload || payload.v !== 1 || !Array.isArray(payload.items) || payload.items.length > MAX_TOUCHES) return undefined;
  const read = payload.items.flatMap((raw) => touchOf(raw, orderMs) ?? []);
  return read.length > 0 ? read.map((r) => r.item) : undefined;
}

function readClickIds(value: string | undefined): Obj | undefined {
  const raw = obj(json(value, MAX_CLICK_IDS_BYTES));
  if (!raw) return undefined;
  const out = defined(Object.fromEntries(CLICK_ID_KEYS.map((key) => [key, Object.hasOwn(raw, key) ? text(raw[key], 512) : undefined])));
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The cart as it is when the consent or any other attribute of the Archway cannot be read. A value that cannot be read is a refusal, as an unreadable consent is: the cart is denied and it is flagged `unreadable`. A cart that says `denied` is not this. */
const REFUSED: CartAttributes = { consentScope: "denied", unreadable: true };

/**
 * `orderMs` is the time of the order. `limit` is for the tests only: it reads the old way, the first `limit` attributes and no refusal for what cannot be read.
 * The first attribute of a name wins, so a repeated name cannot change what was read, except `__archway_consent`: every one of them is read, a value outside the three is a refusal, and otherwise the
 * strictest wins (a shopper who edits a cart can add a second consent, and the cart must not read as the more generous of the two). A name is compared in lower case and trimmed.
 */
export function readCartAttributes(payload: Obj, orderMs: number, limit?: number): CartAttributes {
  const list = payload.note_attributes;
  // Only an absent member states nothing. One that is present and is no list, null too, cannot be read.
  if (list === undefined) return {};
  if (!Array.isArray(list)) return limit === undefined ? REFUSED : {};
  const found = new Map<string, string>();
  const consents: string[] = [];
  let unreadable = false;
  for (const entry of limit === undefined ? list : list.slice(0, limit)) {
    const e = obj(entry);
    const name = typeof e?.name === "string" ? (limit === undefined ? e.name.trim().toLowerCase() : e.name) : undefined;
    if (!name?.startsWith("__archway_")) continue;
    if (typeof e?.value !== "string") { unreadable = true; continue; }
    if (name === "__archway_consent") consents.push(e.value);
    if (!found.has(name)) found.set(name, e.value);
  }
  if (unreadable && limit === undefined) return REFUSED;
  if (consents.length === 0) return {};
  // The old reading (tests only) keeps the first consent, as every other attribute.
  const given = limit === undefined ? consents : consents.slice(0, 1);
  if (given.some((c) => c !== "analytics" && c !== "marketing" && c !== "denied")) return limit === undefined ? REFUSED : {};
  const consent: CartConsent = given.includes("denied") ? "denied" : given.includes("analytics") ? "analytics" : "marketing";
  if (consent === "denied") return { consentScope: consent };
  const cid = found.get("__archway_cid")?.trim();
  return defined({
    consentScope: consent,
    visitorId: cid && CID_PATTERN.test(cid) ? cid : undefined,
    clickIds: consent === "marketing" ? readClickIds(found.get("__archway_click_ids")) : undefined,
    touches: readTouches(found.get("__archway_touches"), orderMs),
  }) as CartAttributes;
}
