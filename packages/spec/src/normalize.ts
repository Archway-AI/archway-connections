// The one boundary that accepts other spellings. Producers (Archway Pixel, Shopify-named events, Segment analytics-next/swift/kotlin/server SDKs)
// are rewritten to the canonical envelope here, then parsed once. Nothing else in the service knows the aliases.
import { z } from "zod";
import { allowsIdentityLinking, ConsentBlock, effectiveScope } from "./consent.ts";
import type { ConsentScope } from "./consent.ts";
import { EventEnvelope, LEGACY_PROTOCOL_VERSIONS, PROTOCOL_VERSION, sourceTrust } from "./event.ts";
import type { ArchwayEvent, EventSource } from "./event.ts";
import { COMMERCE_AMOUNTS, TRAIT_ALIASES } from "./field-definitions.ts";
import { applyBatchIntegrations, normalizeIntegrations } from "./integrations.ts";
import { toMinor } from "./money.ts";
import { familyOf, PIXEL_EVENT_ALIASES, SEGMENT_EVENT_ALIASES, SHOPIFY_EVENT_ALIASES, toSnakeEventName } from "./names.ts";
import { convertShopifyData } from "./shopify.ts";
import { mergeArchwayAd } from "./ad-fields.ts";
import { firstUnstorable } from "./storable.ts";
import { sanitizeIdentityId } from "./taxonomy.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function setProp(dst: Obj, k: string, v: unknown): void {
  if (k === "__proto__") {
    Object.defineProperty(dst, k, { value: v, enumerable: true, writable: true, configurable: true });
  } else {
    dst[k] = v;
  }
}

const LEGACY_PROTOCOLS: ReadonlySet<string> = new Set(LEGACY_PROTOCOL_VERSIONS);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHOPIFY_GID_RE = /^gid:\/\/shopify\/[A-Za-z]+\/([^/?#]+)(?:[?#].*)?$/i;
const SAFE_ORDER_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

function bareShopifyId(raw: string): string {
  const trimmed = raw.trim();
  const m = SHOPIFY_GID_RE.exec(trimmed);
  return m ? m[1]! : trimmed;
}

const UNDECIDED_CONSENT_KEYS = new Set([
  "scope",
  "policy_revision",
  "analytics_storage",
  "ad_storage",
  "ad_user_data",
  "ad_personalization",
  "functionality_storage",
  "sale_of_data",
  "gpc",
  "region",
  "source",
]);

/**
 * True when a schema-valid consent block represents an undecided pre-consent capture placeholder (`scope: "unknown"`,
 * only recognized canonical/`@archwayai/pixel` consent fields present, every present purpose/functionality/sale_of_data
 * field still `"unknown"`, and storable), such as `@archwayai/pixel` events buffered before the CMP banner was
 * answered. `gpc: true` is allowed here as a browser marketing cap and is preserved onto the promoted consent block
 * so marketing consent can never bypass GPC.
 */
export function isUndecidedConsent(c: ConsentBlock | undefined): boolean {
  if (!c) return false;
  const raw = obj(c);
  if (!raw) return false;
  for (const key of Object.keys(raw)) {
    if (!UNDECIDED_CONSENT_KEYS.has(key)) return false;
  }
  const parsed = ConsentBlock.safeParse(c);
  if (!parsed.success || parsed.data.scope !== "unknown") return false;
  if (firstUnstorable(c)) return false;
  if (raw.sale_of_data !== undefined && raw.sale_of_data !== "unknown") return false;
  if (raw.functionality_storage !== undefined && raw.functionality_storage !== "unknown") return false;
  if (raw.source !== undefined && (typeof raw.source !== "string" || raw.source.length > 32)) return false;
  const { analytics_storage, ad_storage, ad_user_data, ad_personalization } = parsed.data;
  return (
    (analytics_storage === undefined || analytics_storage === "unknown") &&
    (ad_storage === undefined || ad_storage === "unknown") &&
    (ad_user_data === undefined || ad_user_data === "unknown") &&
    (ad_personalization === undefined || ad_personalization === "unknown")
  );
}

/**
 * True when the consent block that a sender wrote for an event is an undecided placeholder: it states an unknown scope (as `scope`, or as `consent_scope` in the spelling of `@archwayai/pixel`) and its
 * canonical form is undecided (`isUndecidedConsent`). It is the one test for both readers of such a block: `toCanonicalInput` replaces it by a batch consent that has decided, and `consentStatement`
 * reads it as no statement when its event is sent alone, so the two never differ for one block.
 */
function isSentPlaceholder(sent: unknown): boolean {
  const o = obj(sent);
  if (!o || (o.scope !== "unknown" && o.consent_scope !== "unknown")) return false;
  return isUndecidedConsent(consentFromCategories(o));
}

// Apply the lower effective scope when a producer supplies both Archway and Segment consent.
// Leave malformed values for the ordinary schema check instead of replacing them with a grant.
function narrowConsent(primary: ConsentBlock, other: ConsentBlock | undefined): ConsentBlock | undefined {
  const left = ConsentBlock.safeParse(primary);
  const right = ConsentBlock.safeParse(other);
  if (!left.success || !right.success) return undefined;
  const order = ["denied", "unknown", "analytics", "marketing"];
  const cap = effectiveScope(right.data);
  const scope = order.indexOf(cap) < order.indexOf(effectiveScope(left.data)) ? cap : primary.scope;
  return { ...primary, scope, ...(right.data.gpc && { gpc: true }) };
}

/**
 * Normalizes consent blocks from:
 *   1. Connections canonical shape (`{ scope, analytics_storage?, ad_storage?, ... }`),
 *   2. `@archwayai/pixel` shape (`{ consent_scope, analytics_storage, ad_storage, ... }`),
 *   3. Segment Consent Wrapper shape (`{ categoryPreferences: { Advertising, Analytics, ... } }`),
 *   4. Legacy pixel/Shopify category booleans (`{ analytics, marketing, sale_of_data }`).
 */
export function consentFromCategories(c: unknown): ConsentBlock | undefined {
  const o = obj(c);
  if (!o) return undefined;
  const saleOptOut = o.sale_of_data === false || o.sale_of_data === "denied";
  if (o.scope !== undefined || o.consent_scope !== undefined) {
    const scope = o.scope !== undefined ? o.scope : o.consent_scope;
    const isGrantedScope = scope === "marketing" || scope === "analytics";
    const needsSaleCap = isGrantedScope && saleOptOut;
    const needsNarrow = isGrantedScope && (o.categoryPreferences !== undefined || o.analytics !== undefined || o.marketing !== undefined);
    if (!Object.hasOwn(o, "consent_scope") && !needsSaleCap && !needsNarrow) {
      return { ...o } as ConsentBlock;
    }
    const explicit: Obj = {};
    for (const k in o) {
      if (k !== "consent_scope" && Object.hasOwn(o, k)) setProp(explicit, k, o[k]);
    }
    explicit.scope = scope;
    if (needsSaleCap) explicit.ad_user_data = "denied";
    if (needsNarrow) {
      return narrowConsent(explicit as ConsentBlock, consentFromCategories({
        categoryPreferences: o.categoryPreferences, analytics: o.analytics, marketing: o.marketing,
      }));
    }
    return explicit as ConsentBlock;
  }
  const gpcField: Obj = o.gpc !== undefined ? { gpc: o.gpc } : {};
  const extraFallbackFields: Obj = {};
  for (const k of [
    "analytics_storage", "ad_storage", "ad_user_data", "ad_personalization",
    "functionality_storage", "sale_of_data", "gpc", "policy_revision", "region",
  ] as const) {
    if (o[k] !== undefined) extraFallbackFields[k] = o[k];
  }
  const prefs = obj(o.categoryPreferences);
  if (o.categoryPreferences !== undefined && !prefs) return undefined;
  const choices = Object.entries(prefs ?? {});
  if (o.analytics !== undefined) choices.push(["analytics", o.analytics]);
  if (o.marketing !== undefined) choices.push(["marketing", o.marketing]);
  if (choices.some(([, v]) => typeof v !== "boolean")) return undefined;
  const preference = (...names: string[]) => {
    const matches = choices.filter(([key]) => names.includes(key.trim().toLowerCase()));
    return matches.length ? matches.every(([, value]) => value === true) : undefined;
  };
  const marketing = preference("marketing", "advertising", "targeting", "c0004");
  const analytics = preference("analytics", "performance", "c0002");
  if (analytics === false) return { scope: "denied", analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied", ...gpcField } as ConsentBlock;
  if (marketing === true) {
    return {
      scope: "marketing", analytics_storage: analytics === true ? "granted" : undefined, ad_storage: "granted",
      ad_user_data: "granted", ...extraFallbackFields, ...(saleOptOut && { ad_user_data: "denied" }),
    } as ConsentBlock;
  }
  if (analytics === true) return { scope: "analytics", analytics_storage: "granted", ...extraFallbackFields, ad_storage: "denied", ad_user_data: "denied" } as ConsentBlock;
  if (marketing === false) return { scope: "denied", analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ...gpcField } as ConsentBlock;
  return { scope: "unknown", ...extraFallbackFields } as ConsentBlock;
}

/**
 * A consent block as `consentStatement` and the check of the Pixel's ad fields read it. `consentFromCategories` copies a block that states its scope with `{ ...o }`, which holds the own enumerable members only,
 * so a scope that the block inherits or holds as a member that is not enumerable is read (`o.scope`) but not copied, and the copy states nothing. These readers keep the scope that the block states, as they did
 * before that copy. This is the only place that restores it: `toCanonicalInput` and every other caller of `consentFromCategories` read the copy, so the consent of the stored event stays as main has it.
 */
function statedConsent(raw: unknown): ConsentBlock | undefined {
  const block = consentFromCategories(raw);
  // Every other result of `consentFromCategories` holds a scope: the copy of a block that states one is the only result without it.
  if (block && block.scope === undefined) {
    const sent = obj(raw)!;
    return { ...block, scope: (sent.scope !== undefined ? sent.scope : sent.consent_scope) as ConsentBlock["scope"] };
  }
  return block;
}

/** The consent block that the Pixel nests in `context.archway.consent`, as it is read from the raw context (`statedConsent`). It may be undecided or invalid. */
function archwayNestedConsent(ctx: unknown): ConsentBlock | undefined {
  const raw = obj(obj(ctx)?.archway)?.consent;
  return raw === undefined ? undefined : statedConsent(raw);
}

/**
 * A consent block that has decided: it is valid and it is not an undecided placeholder (`isUndecidedConsent`). Its scope is `effectiveScope` of the block, so a block that vetoes one purpose
 * (`ad_storage: "denied"`) under a scope that says nothing states what `effectiveScope` gives: `denied` when every purpose that it names is denied, else `unknown`. Either way it is below `analytics`,
 * and a refusal that follows from it is explicit.
 */
function decidedConsent(block: ConsentBlock | undefined): { block: ConsentBlock; scope: ConsentScope } | undefined {
  const parsed = ConsentBlock.safeParse(block);
  return block && parsed.success && !isUndecidedConsent(block) ? { block, scope: effectiveScope(parsed.data) } : undefined;
}

/**
 * True when the block, as the sender wrote it, holds only members that a consent has, and one of the two members that the parse removes (`sale_of_data`, `functionality_storage`) has a value that decides:
 * `sale_of_data` as `"denied"`, `false` or `"granted"`, `functionality_storage` as `"denied"` or `"granted"`. The Pixel sends `sale_of_data: "denied"` as a veto. The parse removes the member, so the stored block
 * looks undecided, but the sender decided, and the decision takes effect at the time of its event. A block with a member that no consent has is not read so: it cannot be read.
 */
function decidedByRemovedMember(o: Obj): boolean {
  if (!Object.keys(o).every((key) => key === "consent_scope" || UNDECIDED_CONSENT_KEYS.has(key))) return false;
  const sale = o.sale_of_data;
  const functionality = o.functionality_storage;
  return sale === "denied" || sale === "granted" || sale === false || functionality === "denied" || functionality === "granted";
}

/**
 * True when the consent block that a sender wrote is an object that the normalizer reads as an undecided placeholder although it is none: it holds no member that a consent has, or only members that no
 * consent has (`{ "a": 1 }`), or a placeholder with such a member (`{ "scope": "unknown", "note": "x" }`), or a Segment shape that names no category that a consent has. The normalizer rebuilds such a block as `{ scope: "unknown" }`, so it passes the parse, and it is a consent that
 * cannot be read. Nothing else is: not the empty block `{}` and not a placeholder in either spelling (they state nothing), not a block that decided as it was sent (`{ "scope": "marketing", "a": 1 }` decided
 * marketing and its extra member is ignored; `{ "scope": "unknown", "sale_of_data": "denied" }` decided by a member that the parse removes, see `decidedByRemovedMember`), not a value that is no object. It is the one test for the
 * consent of an event, the consent that the Pixel nests in `context.archway.consent`, and the consent of a batch. (The Segment place, `context.consent`, is read for the scope and the categories that it
 * names, and a block there that names none has decided nothing: it is not asked this.)
 */
export function isUnreadableConsent(sent: unknown): boolean {
  const o = obj(sent);
  if (!o) return false;
  // As the event is stored: rebuilt by the normalizer, then parsed (the parse removes the members that no consent has).
  const stored = ConsentBlock.safeParse(consentFromCategories(o));
  return stored.success && isUndecidedConsent(stored.data) && !isUndecidedConsent(o as ConsentBlock) && !isSentPlaceholder(o) && !decidedByRemovedMember(o);
}

/**
 * The consent that the stored event states for itself, when it has decided. An event whose consent is a placeholder states nothing, but only when the sender sent a placeholder (in either spelling of its
 * scope, see `isSentPlaceholder`) or no consent block of its own:
 * a block that the sender sent with members that no consent has (`{ "a": 1 }`) is stripped to a placeholder by the parse, and it is a consent that cannot be read (`isUnreadableConsent`), which states `unknown` and refuses.
 */
function ownConsent(raw: unknown, block: ConsentBlock | undefined): { block: ConsentBlock; scope: ConsentScope } | undefined {
  const parsed = ConsentBlock.safeParse(block);
  if (!block || !parsed.success) return undefined;
  if (isUndecidedConsent(block) && !isUnreadableConsent(obj(raw)?.consent)) return undefined;
  return { block, scope: effectiveScope(parsed.data) };
}

/** True when the raw payload explicitly stated consent (top-level `consent` or Segment `context.consent`), as opposed to relying on source defaults. */
export function hasStatedConsent(raw: unknown): boolean {
  const r = obj(raw);
  if (!r) return false;
  if (r.consent !== undefined) return true;
  const ctx = obj(r.context);
  return ctx?.consent !== undefined;
}

const SCOPE_RANK: Record<ConsentScope, number> = { denied: 0, unknown: 1, analytics: 2, marketing: 3 };

/**
 * What a message states about consent, for order attribution only. It is never the consent of the stored event: the event keeps its own consent, as before, and this reading can be stricter.
 * `scope` is the strictest of: the consent that the stored event states (its own, or the batch's when the batch has decided and the event has none or an undecided placeholder), a decided consent that the Pixel nests in
 * `context.archway.consent`, a decided consent in the Segment place (`context.consent`), which is read on its own and not only through the consent of the stored event (an own placeholder beside it would hide it when the event is sent
 * alone), and a decided batch consent, which also lowers an event whose own consent is higher. A consent has decided when it is valid and is not an undecided placeholder (`isUndecidedConsent`):
 * a veto of one purpose with no scope (`ad_storage: "denied"` under `scope: "unknown"`) is a decision, and it states `unknown`. An undecided placeholder states nothing, wherever it sits: the event's own consent, the
 * Pixel's nested block and the batch's. (An own placeholder in a batch that has decided is replaced by the batch's consent before this function reads the event, as it is in the stored event.) Global Privacy Control
 * (the event's, the nested one's, the Segment block's or the batch's) lowers the statement to `analytics`, also when no scope was stated and also on a placeholder. A consent that nothing stated is `marketing` (nothing to refuse).
 * `stated` is true when any consent that has decided was stated. A consent that is present and cannot be read is no placeholder: the caller refuses what the message names.
 */
export function consentStatement(raw: unknown, event: Pick<ArchwayEvent, "consent">, batch?: ConsentBlock): { stated: boolean; scope: ConsentScope } {
  const nested = decidedConsent(archwayNestedConsent(obj(obj(raw)?.context)));
  const nestedGpc = obj(obj(obj(obj(raw)?.context)?.archway)?.consent)?.gpc === true;
  // The Segment place of a consent, read as received: the stored event holds it only through its own consent, which an own placeholder replaces.
  const segmentBlock = statedConsent(obj(obj(raw)?.context)?.consent);
  const segment = decidedConsent(segmentBlock);
  const decidedBatch = decidedConsent(batch);
  // A batch that decided nothing states nothing: an undecided placeholder is what a Pixel sends before the shopper chooses, and it must not refuse the orders of a visitor who decided before.
  // The event's own consent counts only when it has decided, by the same test as the nested and the batch consent: a placeholder that the Pixel buffers before the shopper answers states nothing.
  const own = hasStatedConsent(raw) || decidedBatch !== undefined ? ownConsent(raw, event.consent) : undefined;
  // The own block as the sender wrote it, read on its own, as the nested block and the Segment block are: the stored consent can have lost its decision (an empty Segment block beside `{ scope: "analytics" }` lowers
  // it to a placeholder, and the parse removes `sale_of_data`). It only adds a scope, so it can make the statement stricter and never more generous.
  const sentOwn = decidedConsent(statedConsent(obj(raw)?.consent));
  const stated = own !== undefined || sentOwn !== undefined || nested !== undefined || segment !== undefined || decidedBatch !== undefined;
  const scopes: ConsentScope[] = [
    ...(own ? [own.scope] : []),
    ...(sentOwn ? [sentOwn.scope] : []),
    ...(nested ? [nested.scope] : []),
    ...(segment ? [segment.scope] : []),
    ...(decidedBatch ? [decidedBatch.scope] : []),
  ];
  const strictest = scopes.reduce<ConsentScope>((a, b) => (SCOPE_RANK[b] < SCOPE_RANK[a] ? b : a), "marketing");
  const gpc = event.consent?.gpc === true || batch?.gpc === true || nestedGpc || segmentBlock?.gpc === true;
  return { stated, scope: gpc && SCOPE_RANK[strictest] > SCOPE_RANK.analytics ? "analytics" : strictest };
}

const TRAIT_KNOWN_KEYS = new Set(["email", "phone", "first_name", "last_name", "city", "region", "postal_code", "country", "birthdate", "gender", "extra"]);

function normalizeTraits(rawTraits: Obj): Obj {
  const out: Obj = {};
  const rawExtra = obj(rawTraits.extra) as Record<string, string | number | boolean | null> | undefined;
  let extra: Record<string, string | number | boolean | null> | undefined = rawExtra ? { ...rawExtra } : undefined;
  const addr = obj(rawTraits.address);
  if (addr) {
    const city = str(addr.city);
    if (city) out.city = city;
    const region = str(addr.region) ?? str(addr.state);
    if (region) out.region = region;
    const postal = str(addr.postal_code) ?? str(addr.postalCode) ?? str(addr.zip);
    if (postal) out.postal_code = postal;
    const country = str(addr.country);
    if (country) out.country = country;
  }
  for (const k in rawTraits) {
    if (!Object.hasOwn(rawTraits, k)) continue;
    const v = rawTraits[k];
    if (k === "extra" || k === "address" || v === undefined) continue;
    const mapped = Object.hasOwn(TRAIT_ALIASES, k) ? TRAIT_ALIASES[k]! : k;
    if (TRAIT_KNOWN_KEYS.has(mapped)) {
      out[mapped] = v;
    } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      extra ??= {};
      if (extra[k] == null) setProp(extra, k, v);
    }
  }
  if (extra && Object.keys(extra).length > 0) out.extra = extra;
  return out;
}

function inferSource(ctx: Obj, fallback: EventSource): EventSource {
  const lib = str(obj(ctx.library)?.name)?.toLowerCase() ?? "";
  const os = str(obj(ctx.os)?.name)?.toLowerCase() ?? "";
  if (lib.includes("swift") || lib.includes("ios") || os === "ios" || os === "ipados" || os === "tvos" || os === "watchos" || os === "visionos") return "ios";
  if (lib.includes("kotlin") || lib.includes("android") || os === "android") return "android";
  if (lib.includes("analytics-node") || lib.includes("analytics-python") || lib.includes("analytics-go") || lib.includes("analytics-ruby") || lib.includes("analytics-java") || lib.includes("analytics-php") || lib.includes("analytics-dotnet") || lib.includes("analytics-rust")) return "server";
  return fallback;
}

// Null intentionally fails the canonical minor-unit schema. Never choose between conflicting
// spellings of the same amount or put raw values into a validation message.
function reconcileMinor(current: unknown, incoming: unknown): unknown {
  if (incoming === undefined || (current !== undefined && current !== incoming)) return null;
  return incoming;
}

function normalizeAmounts(properties: Obj, event: string | undefined, currency: string) {
  let fallbackValue: number | undefined;
  for (const { key, aliases, events } of COMMERCE_AMOUNTS) {
    if (!events.some((name) => name === event)) continue;
    for (const alias of aliases) {
      const input = properties[alias];
      if (input === undefined) continue;
      const minor = typeof input === "number" || typeof input === "string" ? toMinor(input, currency) : undefined;
      properties[key] = reconcileMinor(properties[key], minor);
    }
    if (properties[key] === undefined) continue;
    properties.currency = currency;
    if (key === "revenue_minor") fallbackValue = num(properties[key]);
    if (key === "order_total_minor" || key === "refund_minor") fallbackValue ??= num(properties[key]);
  }

  // Preserve the v1 value for every existing spelling, including legacy revenue on refunds.
  if (properties.value_minor !== undefined) return;
  const decimal = num(properties.revenue) ?? num(properties.total) ?? num(properties.value);
  if (decimal !== undefined) {
    properties.currency = currency;
    properties.value_minor = toMinor(decimal, currency);
  } else if (fallbackValue !== undefined) {
    properties.value_minor = fallbackValue;
  }
}

function normalizeProductItem(raw: unknown, currency: string | undefined): Obj | undefined {
  const p = obj(raw);
  if (!p) return undefined;
  const itemId = str(p.item_id) ?? str(p.product_id) ?? str(p.sku);
  if (!itemId) return undefined;
  const price = num(p.price);
  let priceMinor = p.price_minor;
  if (p.unit_price_minor !== undefined) priceMinor = reconcileMinor(priceMinor, p.unit_price_minor);
  if (price !== undefined && (priceMinor === undefined || currency)) {
    priceMinor = reconcileMinor(priceMinor, toMinor(price, currency ?? "USD"));
  }
  const out: Obj = { item_id: itemId };
  if (str(p.variant_id)) out.variant_id = str(p.variant_id);
  if (str(p.sku)) out.sku = str(p.sku);
  if (str(p.name)) out.name = str(p.name);
  if (str(p.brand)) out.brand = str(p.brand);
  if (str(p.category)) out.category = str(p.category);
  if (str(p.variant)) out.variant = str(p.variant);
  if (priceMinor !== undefined) out.price_minor = priceMinor;
  if (num(p.quantity) !== undefined) out.quantity = Math.max(1, Math.round(num(p.quantity)!));
  return out;
}

export type NormalizeDefaults = {
  source?: EventSource;
  /** Fallback default consent applied ONLY when an event omits consent (never overrides explicit per-event `unknown`). */
  consent?: ConsentBlock;
  /**
   * Explicit batch-level release-time consent (e.g. `{ consent, events }`). Applied when an event omits consent OR
   * carries a schema-valid undecided capture-time placeholder (`isUndecidedConsent`), preserving any capture-time
   * `gpc: true` marketing cap and never overriding explicit `denied`, `analytics`, or `marketing` per-event decisions.
   */
  batchConsent?: ConsentBlock;
  environment?: "test" | "preview" | "production";
  now?: Date;
  /** Optional batch-level client flush time (`sentAt`/`sent_at`), inherited when the event omits `sent_at`. */
  sentAt?: string;
  /** Request metadata from the server, never from the body. */
  ip?: string;
  userAgent?: string;
  /** HTTP `Origin` header from the request; used to build a clean absolute `page_url` when a pixel sends only `page_path`. */
  origin?: string;
};

/** A place in a raw message, as the names of the members from the message down to the value. */
export type RawPath = readonly string[];

/**
 * The places in the message itself (its own members, and the members of `identity`, `properties`, `traits` and `context.archway`) from which the normalizer reads an instance id, a user id, a previous id, an event id,
 * an order id, a conversion key, an email and a phone, in the order in which it reads them. The normalizer keeps the first one that holds a text, so another alias (or a value that is no text) is dropped from the
 * canonical event. A reader that must know every id that a message names (order attribution) reads all of these itself, with the reading of an id of its own.
 * The list is not every place that the normalizer reads. It holds no place inside `data` and it holds no session id or checkout id. The normalizer reads `data` (the Shopify checkout of `data.checkout`, and, when a message
 * has `data` and no `properties`, the generic aliases of `data`) in `convertShopifyData` and in `toCanonicalInput`, and the server reads those places itself, in `rawNamesOf` and `dataPlaceNamesOf`
 * (`packages/server/src/attribution-names.ts`). A test ties the instance id and the user id of this list to the chain that the normalizer reads (`aliases.test.ts`); the other lists are tied one place at a time.
 */
export const ALIAS_PATHS = {
  instance_id: [["identity", "instance_id"], ["clientId"], ["client_id"], ["anonymous_id"], ["anonymousId"], ["instance_id"], ["identity", "anonymous_id"], ["identity", "anonymousId"]],
  user_id: [["identity", "user_id"], ["userId"], ["user_id"], ["context", "archway", "user_id"]],
  previous_id: [["properties", "previous_id"], ["previousId"], ["previous_id"]],
  event_id: [["event_id"], ["id"], ["messageId"]],
  order_id: [["properties", "order_id"], ["properties", "orderId"]],
  /** A text `order:<id>` names the order `<id>`. */
  conversion_key: [["properties", "conversion_key"]],
  email: [["traits", "email"], ["properties", "traits", "email"]],
  phone: [["traits", "phone"], ["properties", "traits", "phone"]],
} as const satisfies Record<string, readonly RawPath[]>;

/** The value that a raw message holds at a path, or undefined. */
export function valueAtPath(raw: unknown, path: RawPath): unknown {
  let node: unknown = raw;
  for (const name of path) {
    if (!node || typeof node !== "object" || Array.isArray(node) || !Object.hasOwn(node, name)) return undefined;
    node = (node as Obj)[name];
  }
  return node;
}

/** Every value that a raw message holds at any of the paths, in the order of the paths. A value that is absent or null is left out. */
export function valuesAtPaths(raw: unknown, paths: readonly RawPath[]): unknown[] {
  return paths.flatMap((path) => { const v = valueAtPath(raw, path); return v === undefined || v === null ? [] : [v]; });
}

const STRIPPED_CTX_KEYS = new Set([
  "document", "navigator", "window", "archway", "page", "page_title", "userAgent", "consent", "os", "app",
]);

const STRIPPED_TOP_KEYS = new Set([
  "segment_event", "name", "event", "timestamp", "originalTimestamp", "sentAt", "writeKey",
  "instance_id", "clientId", "client_id", "anonymous_id", "anonymousId", "sessionId", "session_id", "userId", "user_id",
  "category", "groupId", "group_id", "previousId", "previous_id", "tenant_id", "id",
]);

const GROUP_TOP_KEYS = new Set(["account_id", "organization_id", "household_id", "domain"]);

const ownAlias = (map: Readonly<Record<string, string>>, key: string): string | undefined =>
  Object.hasOwn(map, key) ? map[key] : undefined;

const SNAKE_NAME_RE = /^[a-z][a-z0-9_]*$/;

/** Rewrites one raw object to the canonical envelope shape (no validation). */
export function toCanonicalInput(raw: unknown, defaults: NormalizeDefaults = {}): Obj {
  const r = obj(raw) ?? {};
  const rawType = str(r.type);
  const stripData = obj(r.data) !== undefined && !r.properties;
  const isGroup = rawType === "group";
  const out: Obj = {};
  for (const k in r) {
    if (!Object.hasOwn(r, k) || STRIPPED_TOP_KEYS.has(k)) continue;
    if (stripData && k === "data") continue;
    if (isGroup && GROUP_TOP_KEYS.has(k)) continue;
    setProp(out, k, r[k]);
  }

  // Protocol version: accept legacy `measurement.v1-draft.1` seamlessly alongside canonical `archway.event.v1`.
  if (typeof r.protocol_version === "string" && LEGACY_PROTOCOLS.has(r.protocol_version)) out.protocol_version = PROTOCOL_VERSION;

  // Context (Shopify web-pixel context, @archwayai/pixel context, Segment context).
  const rawCtx = obj(r.context) ?? {};
  const rawDevice = obj(rawCtx.device);
  const rawOs = obj(rawCtx.os);
  const rawApp = obj(rawCtx.app);
  const hasDeviceSource = rawDevice !== undefined || rawOs !== undefined || rawApp !== undefined;
  const ctx: Obj = {};
  for (const k in rawCtx) {
    if (!Object.hasOwn(rawCtx, k) || STRIPPED_CTX_KEYS.has(k)) continue;
    if (hasDeviceSource && k === "device") continue;
    setProp(ctx, k, rawCtx[k]);
  }
  const resolvedSource = (str(r.source) as EventSource | undefined) ?? inferSource(rawCtx, defaults.source ?? "web");
  out.source = resolvedSource;

  const doc = obj(rawCtx.document);
  const loc = obj(doc?.location);
  const segPage = obj(rawCtx.page);
  const fillCtx = (key: string, fallback: string | undefined) => {
    if (fallback !== undefined) ctx[key] = fallback;
    else if (ctx[key] === null) ctx[key] = undefined;
  };
  if (ctx.page_url == null) fillCtx("page_url", str(loc?.href) ?? str(segPage?.url));
  if (ctx.page_path == null) fillCtx("page_path", str(loc?.pathname) ?? str(segPage?.path));
  if (ctx.referrer == null) fillCtx("referrer", str(doc?.referrer) ?? str(segPage?.referrer));
  if (ctx.title == null) fillCtx("title", str(rawCtx.page_title) ?? str(doc?.title) ?? str(segPage?.title));
  const nav = obj(rawCtx.navigator);
  if (ctx.user_agent == null) fillCtx("user_agent", str(rawCtx.userAgent) ?? str(nav?.userAgent));
  if (ctx.locale == null) fillCtx("locale", str(nav?.language));
  const archway = obj(rawCtx.archway);
  if (archway) {
    const existingClickIds = obj(ctx.click_ids);
    const hasOwnClickIds = ctx.click_ids !== undefined && (!existingClickIds || Object.keys(existingClickIds).length > 0);
    const archwaySnakeClickIds = archway.click_ids;
    const archwaySnakeEmptyObj = obj(archwaySnakeClickIds) !== undefined && Object.keys(obj(archwaySnakeClickIds)!).length === 0;
    // Preserve malformed raw values so ClickIds schema rejects them; only fall through from an empty `{}` snake_case object to camelCase.
    const archwayRawClickIds =
      archwaySnakeClickIds !== undefined && !archwaySnakeEmptyObj
        ? archwaySnakeClickIds
        : archway.clickIds !== undefined
          ? archway.clickIds
          : archwaySnakeClickIds;
    if (archwayRawClickIds !== undefined && !hasOwnClickIds) ctx.click_ids = archwayRawClickIds;
    const existingCampaign = obj(ctx.campaign);
    const hasOwnCampaign = ctx.campaign !== undefined && (!existingCampaign || Object.keys(existingCampaign).length > 0);
    if (archway.campaign !== undefined && !hasOwnCampaign) {
      const archwayCampaign = obj(archway.campaign);
      if (!archwayCampaign) {
        ctx.campaign = archway.campaign;
      } else {
        const camp: Obj = {};
        if (str(archwayCampaign.source)) camp.source = str(archwayCampaign.source);
        if (str(archwayCampaign.medium)) camp.medium = str(archwayCampaign.medium);
        if (str(archwayCampaign.name) ?? str(archwayCampaign.campaign)) camp.name = str(archwayCampaign.name) ?? str(archwayCampaign.campaign);
        if (str(archwayCampaign.term)) camp.term = str(archwayCampaign.term);
        if (str(archwayCampaign.content)) camp.content = str(archwayCampaign.content);
        if (Object.keys(camp).length > 0) ctx.campaign = camp;
      }
    }
    // The Pixel's ad fields and touch need analytics. They are not read when the Pixel's nested consent has decided below analytics (`denied`, or `unknown` by a veto of one purpose), so they never reach the stored
    // event under a default that allows them. A placeholder, or a block that cannot be read, has decided nothing and does not stop them. Only these fields read the nested consent: the consent of the stored event does not.
    // A nested block that cannot be examined (a value inside it nested so deep that the walk of it throws) is not read as one that allows them: the ad fields and the touch are not read, and the request goes on as it
    // did before this reading existed.
    // These fields come only from an `archway` that the context holds as its own enumerable member, as they did when this function read a copy of the context. `archway` above is a plain read, as main reads it for the
    // click ids and the campaign, so an `archway` that the context inherits (or holds as a member that is not enumerable) is read for those two and never for the ad fields and the touch.
    if (Object.prototype.propertyIsEnumerable.call(rawCtx, "archway")) {
      let nestedConsent: ReturnType<typeof decidedConsent> = undefined;
      let nestedExamined = true;
      try { nestedConsent = decidedConsent(archwayNestedConsent(rawCtx)); } catch { nestedExamined = false; }
      if (nestedExamined && (!nestedConsent || SCOPE_RANK[nestedConsent.scope] >= SCOPE_RANK.analytics)) mergeArchwayAd(ctx, archway, hasOwnCampaign);
    }
  }
  if (hasDeviceSource) {
    const dev: Obj = {};
    const devId = str(rawDevice?.id);
    if (devId) dev.id = devId;
    const rawPlatform = (str(rawDevice?.platform) ?? str(rawDevice?.type) ?? str(rawOs?.name))?.toLowerCase();
    if (rawPlatform) {
      if (rawPlatform.includes("ios") || rawPlatform.includes("ipados")) dev.platform = "ios";
      else if (rawPlatform.includes("android")) dev.platform = "android";
      else if (rawPlatform === "web" || rawPlatform === "browser") dev.platform = "web";
      else if (rawDevice?.platform === "other") dev.platform = "other";
    }
    const osVersion = str(rawDevice?.os_version) ?? str(rawOs?.version);
    if (osVersion) dev.os_version = osVersion;
    const appVersion = str(rawDevice?.app_version) ?? str(rawApp?.version);
    if (appVersion) dev.app_version = appVersion;
    const pushToken = str(rawDevice?.push_token) ?? str(rawDevice?.token);
    if (pushToken) dev.push_token = pushToken;
    const pushPerm = str(rawDevice?.push_permission);
    if (pushPerm === "granted" || pushPerm === "denied" || pushPerm === "provisional" || pushPerm === "not_determined") dev.push_permission = pushPerm;
    if (Object.keys(dev).length > 0) ctx.device = dev;
  }
  // The server's view of the request wins over anything the body says.
  if (defaults.ip) ctx.ip = defaults.ip;
  if (defaults.userAgent) ctx.user_agent = defaults.userAgent;
  const rawPagePath = str(ctx.page_path);
  if (!ctx.page_url && rawPagePath?.startsWith("/") && !rawPagePath.startsWith("//") && defaults.origin && /^https?:\/\//i.test(defaults.origin)) {
    try {
      const baseOrigin = new URL(defaults.origin).origin;
      const resolved = new URL(rawPagePath, baseOrigin);
      if (baseOrigin && baseOrigin !== "null" && resolved.origin === baseOrigin) {
        ctx.page_url = `${resolved.origin}${resolved.pathname}`;
      }
    } catch { /* ignore malformed origin or path */ }
  }
  out.context = ctx;

  // Type & event name.
  const rawEventName = str(r.event_name) ?? str(r.event);
  const rawName = rawEventName ?? (rawType === "page" || rawType === "screen" ? undefined : str(r.name));
  const shopifyName = rawName && ownAlias(SHOPIFY_EVENT_ALIASES, rawName) ? rawName : undefined;
  const canonicalizeName = (name: string): string => {
    const shopifyAlias = ownAlias(SHOPIFY_EVENT_ALIASES, name);
    if (shopifyAlias) return shopifyAlias;
    const pixelAlias = ownAlias(PIXEL_EVENT_ALIASES, name);
    if (pixelAlias) return pixelAlias;
    const seg = ownAlias(SEGMENT_EVENT_ALIASES, name.toLowerCase());
    if (seg) return seg === "purchase_observed" && resolvedSource === "server" ? "purchase" : seg;
    if (SNAKE_NAME_RE.test(name)) return name;
    const snake = toSnakeEventName(name);
    return SNAKE_NAME_RE.test(snake) ? snake : name;
  };
  let canonical: string | undefined;
  if (rawEventName) canonical = canonicalizeName(rawEventName);
  else if (rawType === "page") canonical = "page_view";
  else if (rawType === "screen") canonical = "screen_view";
  else if (rawType === "identify") canonical = "identify";
  else if (rawType === "group") canonical = "group";
  else if (rawType === "alias") canonical = "alias";
  else if (rawType === "consent") canonical = "consent_updated";
  else if (rawName) canonical = canonicalizeName(rawName);
  out.event_name = canonical;
  if ((!rawType || rawType === "track") && !r.event_name && str(r.event) && str(r.messageId)) {
    out.segment_event = r.event;
  }

  // Time.
  out.occurred_at = str(r.occurred_at) ?? str(r.timestamp) ?? str(r.originalTimestamp) ?? (defaults.now ?? new Date()).toISOString();
  const resolvedSentAt = str(r.sent_at) ?? str(r.sentAt) ?? str(defaults.sentAt);
  if (resolvedSentAt) out.sent_at = resolvedSentAt;
  if (r.integrations !== undefined) out.integrations = normalizeIntegrations(r.integrations);

  // Identity (poison-ID string sentinels coerced to null; non-string canonical types preserved so EventEnvelope rejects them).
  const rawIdentity = obj(r.identity);
  const identity: Obj = rawIdentity ? { ...rawIdentity } : {};
  const resolveCanonicalId = (canonicalVal: unknown): { done: true; value: unknown } | { done: false } => {
    if (canonicalVal !== undefined && canonicalVal !== null && typeof canonicalVal !== "string") {
      return { done: true, value: canonicalVal };
    }
    const s = str(canonicalVal);
    return s !== undefined ? { done: true, value: sanitizeIdentityId(s) } : { done: false };
  };
  const instRes = resolveCanonicalId(identity.instance_id);
  identity.instance_id = instRes.done
    ? instRes.value
    : sanitizeIdentityId(str(r.clientId) ?? str(r.client_id) ?? str(r.anonymous_id) ?? str(r.anonymousId) ?? str(r.instance_id) ?? str(identity.anonymous_id) ?? str(identity.anonymousId));
  const sessRes = resolveCanonicalId(identity.session_id);
  identity.session_id = sessRes.done
    ? sessRes.value
    : sanitizeIdentityId(str(r.sessionId) ?? str(r.session_id));
  const userRes = resolveCanonicalId(identity.user_id);
  identity.user_id = userRes.done
    ? userRes.value
    : sanitizeIdentityId(str(r.userId) ?? str(r.user_id) ?? str(archway?.user_id));
  out.identity = identity;

  // Consent: explicit decided per-event consent wins; explicit malformed consent is preserved for schema rejection;
  // schema-valid undecided capture-time `unknown` placeholders (explicit `scope`/`consent_scope: "unknown"`, e.g. Pixel
  // held pre-consent events) inherit explicit release-time `batchConsent` while preserving any `gpc: true` marketing cap.
  // Fallback `defaults.consent` never overrides explicit per-event consent.
  const rawEventConsent = r.consent !== undefined ? r.consent : rawCtx.consent;
  if (rawEventConsent !== undefined) {
    const eventConsent = consentFromCategories(rawEventConsent);
    const rawConsentObj = obj(rawEventConsent);
    if (!eventConsent) {
      out.consent = rawConsentObj ? { ...rawConsentObj, scope: null } : rawEventConsent;
    } else if (isSentPlaceholder(rawEventConsent) && defaults.batchConsent) {
      const promoted: ConsentBlock = eventConsent.gpc === true ? { ...defaults.batchConsent, gpc: true } : defaults.batchConsent;
      const parsedPromoted = ConsentBlock.safeParse(promoted);
      out.consent = parsedPromoted.success && effectiveScope(parsedPromoted.data) !== "unknown" ? promoted : eventConsent;
    } else {
      out.consent = eventConsent;
    }
  } else {
    out.consent = defaults.batchConsent ?? defaults.consent ?? { scope: "unknown" };
  }

  if (r.consent !== undefined && rawCtx.consent !== undefined) {
    out.consent = narrowConsent(out.consent as ConsentBlock, consentFromCategories(rawCtx.consent)) ?? { scope: null };
  }

  // Properties and traits.
  const rawTraits: Obj = { ...(obj(r.traits) ?? {}) };
  let properties: Obj = { ...(obj(r.properties) ?? {}) };
  if (stripData) {
    if (shopifyName && canonical) {
      const converted = convertShopifyData(shopifyName, canonical, r.data);
      properties = { ...converted.properties };
      for (const [k, v] of Object.entries(converted.traits)) rawTraits[k] ??= v;
    } else properties = { ...(obj(r.data) ?? {}) };
  }
  // @archwayai/pixel sends identify and group traits inside `properties.traits`. Moving them into canonical `traits` ensures `applyConsentGate` strips them below `analytics`.
  if ((rawType === "identify" || rawType === "group") && obj(properties.traits)) {
    for (const [k, v] of Object.entries(obj(properties.traits)!)) rawTraits[k] ??= v;
    delete properties.traits;
  }
  // Segment page/screen top-level `name` & `category`, group `groupId`, alias `previousId`.
  if ((rawType === "page" || rawType === "screen") && str(r.name)) properties.name ??= str(r.name);
  if ((rawType === "page" || rawType === "screen") && str(r.category)) properties.category ??= str(r.category);
  if (isGroup) {
    for (const key of GROUP_TOP_KEYS) {
      const value = str(r[key]);
      if (value) properties[key] ??= value;
    }
  }
  const resolvedGroupId = str(r.groupId) ?? str(r.group_id);
  if (resolvedGroupId) properties.group_id ??= resolvedGroupId;
  const rawPrev = properties.previous_id !== undefined ? properties.previous_id : (r.previousId ?? r.previous_id);
  if (typeof rawPrev === "string") {
    const cleanPrev = sanitizeIdentityId(rawPrev);
    if (cleanPrev) properties.previous_id = cleanPrev;
    else delete properties.previous_id;
  } else if (rawPrev !== undefined && rawPrev !== null) {
    properties.previous_id = rawPrev;
  }

  // Segment & @archwayai/pixel commerce property normalization (`orderId`, Shopify GIDs, `conversion_key`, decimal `revenue`/`total`, `product`/`products` -> `items`).
  if (str(properties.orderId)?.trim() && !str(properties.order_id)?.trim()) {
    properties.order_id = str(properties.orderId)!.trim();
  }
  // Remove the alternate spelling even when a canonical order_id already won.
  if (str(properties.orderId)?.trim()) delete properties.orderId;
  const convKey = str(properties.conversion_key);
  if (!str(properties.order_id)?.trim() && convKey?.startsWith("order:")) {
    const tail = convKey.slice("order:".length).trim();
    if (tail) properties.order_id = tail;
  }
  if (str(properties.order_id)) {
    properties.order_id = bareShopifyId(str(properties.order_id)!);
  }
  const rawCurrency = str(properties.currency);
  const currency = rawCurrency && /^[A-Za-z]{3}$/.test(rawCurrency) ? rawCurrency.toUpperCase() : undefined;
  if (currency) normalizeAmounts(properties, canonical, currency);
  if (Array.isArray(properties.items)) {
    if (canonical && familyOf(canonical) === "commerce") {
      let needsRewrite = false;
      for (let i = 0; i < properties.items.length; i++) {
        if (obj(properties.items[i])?.unit_price_minor !== undefined) { needsRewrite = true; break; }
      }
      if (needsRewrite) {
        properties.items = properties.items.map((rawItem) => {
          const item = obj(rawItem);
          if (item?.unit_price_minor === undefined) return rawItem;
          return { ...item, price_minor: reconcileMinor(item.price_minor, item.unit_price_minor) };
        });
      }
    }
  } else {
    const productList = Array.isArray(properties.products) ? properties.products : obj(properties.product) ? [properties.product] : undefined;
    if (productList) {
      const items = productList.map((p) => normalizeProductItem(p, currency)).filter((i): i is Obj => i !== undefined);
      if (items.length > 0) properties.items = items;
    } else if (
      canonical === "product_view" ||
      canonical === "product_added" ||
      canonical === "product_removed" ||
      canonical === "product_list_item_selected" ||
      canonical === "product_added_to_wishlist"
    ) {
      // Segment eCommerce v2 puts product_id, price, quantity directly on top-level properties for single-product events.
      const flat = normalizeProductItem(properties, currency);
      if (flat) properties.items = [flat];
    }
  }

  // Segment eCommerce v2 (`coupon_id` -> `coupon`) and A/B Testing (`variation_id` -> `variant_id`) property aliases.
  if ((canonical === "coupon_applied" || canonical === "coupon_removed") && !str(properties.coupon) && str(properties.coupon_id)) {
    properties.coupon = str(properties.coupon_id);
  }
  if (canonical === "experiment_exposed" && !str(properties.variant_id) && str(properties.variation_id)) {
    properties.variant_id = str(properties.variation_id);
  }

  out.properties = properties;
  out.traits = normalizeTraits(rawTraits);
  if (defaults.environment) out.environment ??= defaults.environment;

  // Never trusted from a producer (`tenant_id` and `id` were skipped while constructing `out`).
  if (r.id && !r.event_id) out.event_id = r.id;
  if (r.messageId && !r.event_id) out.event_id = r.messageId;

  // Paid-order dedup for `@archwayai/pixel` `encode: "archway"` browser `purchase_observed` events:
  // when a consented client (`trust < 2`) UUID event carries `conversion_key: "order:..."` and an already-safe,
  // untruncated `order_id`, derive `purchase_<bareOrderId>` so browser observations share the exact same `event_id`
  // as `encode: "engine"` and Commerce server `orders/paid` without risking character-replacement or truncation collisions.
  // Gated on `allowsIdentityLinking` so `denied`/`unknown` events never leak `order_id` into `event_id`.
  if (
    canonical === "purchase_observed" &&
    sourceTrust(resolvedSource) < 2 &&
    convKey?.startsWith("order:") &&
    typeof out.event_id === "string" &&
    UUID_RE.test(out.event_id)
  ) {
    const normalizedOrderId = str(properties.order_id);
    if (normalizedOrderId && SAFE_ORDER_ID_RE.test(normalizedOrderId) && /[A-Za-z0-9]/.test(normalizedOrderId)) {
      const parsedConsent = ConsentBlock.safeParse(out.consent);
      const resolvedScope = parsedConsent.success ? effectiveScope(parsedConsent.data) : "unknown";
      if (allowsIdentityLinking(resolvedScope)) {
        out.event_id = `purchase_${normalizedOrderId}`;
      }
    }
  }
  return out;
}

export type ParseResult = { ok: true; event: ArchwayEvent } | { ok: false; issues: { path: string; message: string }[] };

export function parseEvent(raw: unknown, defaults: NormalizeDefaults = {}): ParseResult {
  const result = EventEnvelope.safeParse(toCanonicalInput(raw, defaults));
  if (result.success) {
    // Every path (track, batch, identify, page, screen, group, alias, consent, the engine, the pixel) ends here, so one event with a value Postgres refuses is rejected here, by itself.
    const bad = firstUnstorable(result.data);
    return bad ? { ok: false, issues: [{ path: bad.path, message: bad.message }] } : { ok: true, event: result.data };
  }
  return { ok: false, issues: result.error.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: i.message })) };
}

/**
 * The body of a batch: `{events: [...]}` (Archway Pixel & Connections) or `{batch: [...]}` (Segment analytics-next/swift/kotlin/server SDKs),
 * with an optional batch-level consent. Always resolves to `{ events, consent?, sentAt? }`.
 */
export const BatchBody = z
  .object({
    events: z.array(z.unknown()).min(1).max(100).optional(),
    batch: z.array(z.unknown()).min(1).max(100).optional(),
    integrations: z.unknown().optional(),
    consent: z.unknown().optional(),
    sentAt: z.string().optional(),
    sent_at: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    const list = data.events ?? data.batch;
    if (!list) ctx.addIssue({ code: "custom", path: ["events"], message: "provide events (or Segment batch) as an array of 1 to 100 items" });
  })
  .transform((data) => ({
    events: applyBatchIntegrations((data.events ?? data.batch)!, data.integrations),
    consent: data.consent,
    sentAt: data.sentAt ?? data.sent_at,
  }));
