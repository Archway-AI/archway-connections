// The Archway event envelope (`archway.event.v1`):
// protocol_version, event_id, occurred_at, sent_at?, tenant_id, source, environment, build, event_name, identity {instance_id, session_id, user_id}, context, consent, properties.
// Key envelope conventions:
//   * event_id allows bare UUIDs and `<kind>_<id>`-style ids such as `purchase_<orderId>` (A-Za-z0-9_.:-, 8 to 128), so browser and server share one id.
//   * consent carries the four-value `scope` next to the four Google Consent Mode purposes.
//   * `traits` holds raw identity data (email, phone, name, address) for destinations that need it. The router hashes it per vendor.
//   * `context` also carries ip, user agent, click ids, and optional mobile/push device metadata; `type` names track, page, screen, identify, alias, group or consent.
import { z } from "zod";
import { Integrations } from "./integrations.ts";
import { ConsentBlock } from "./consent.ts";
import { PROPERTY_SCHEMAS } from "./names.ts";
import { sanitizeIdentityId } from "./taxonomy.ts";

export const PROTOCOL_VERSION = "archway.event.v1" as const;
/** Legacy draft protocol versions accepted at the normalization boundary and rewritten to `PROTOCOL_VERSION`. */
export const LEGACY_PROTOCOL_VERSIONS = ["measurement.v1-draft.1"] as const;

/**
 * Two forms are valid and both stay valid: a bare lowercase UUID (the pixel's own spec asks for this) and a derived
 * `<kind>_<id>` string such as `purchase_<order id>` (what the pixel's Shopify encoder, the commerce engine and this service share, so Meta and Google
 * deduplicate a browser send against a server send). One pattern covers both: 8 to 128 characters of A-Za-z0-9_.:-, starting with a letter or digit.
 */
export const EventId = z.string().min(8).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/).describe("A bare lowercase UUID, or a derived id such as purchase_<order id>. 8 to 128 characters of A-Za-z0-9_.:-.");
const nullableId = z.string().max(128).nullish().transform((v) => sanitizeIdentityId(v));

export const EventSource = z.enum(["web", "ios", "android", "server", "shopify_checkout"]);
export type EventSource = z.infer<typeof EventSource>;
export const EventType = z.enum(["track", "page", "screen", "identify", "alias", "group", "consent"]);
export const Environment = z.enum(["test", "preview", "production"]);

/** Server-side sources are authoritative for money. A browser observation never overrides one. */
export const sourceTrust = (source: EventSource): number => (source === "server" || source === "shopify_checkout" ? 2 : 1);

const short = (n = 256) => z.string().max(n);
export const Traits = z.object({
  email: short(320).optional(),
  phone: short(40).optional(),
  first_name: short(100).optional(),
  last_name: short(100).optional(),
  city: short(100).optional(),
  region: short(100).optional(),
  postal_code: short(32).optional(),
  country: short(64).optional(),
  birthdate: short(32).optional(),
  gender: short(16).optional(),
  /** Free profile attributes for destinations with profiles (Klaviyo). */
  extra: z.record(z.string().max(64), z.union([z.string().max(1024), z.number(), z.boolean(), z.null()])).optional(),
});
export type Traits = z.infer<typeof Traits>;

export const CLICK_ID_KEYS = ["gclid", "gbraid", "wbraid", "fbclid", "fbp", "fbc", "ttclid", "msclkid", "gcl_aw", "ga", "ttp", "sclid", "epik", "rdt_cid", "twclid", "kx", "sccid", "aleid", "alart"] as const;
export const ClickIds = z.object(Object.fromEntries(CLICK_ID_KEYS.map((k) => [k, short(512).optional()]))).strict();
export type ClickIds = z.infer<typeof ClickIds>;

export const DeviceContext = z.object({
  id: short(128).optional(),
  platform: z.enum(["web", "ios", "android", "other"]).optional(),
  os_version: short(64).optional(),
  app_version: short(64).optional(),
  push_token: short(512).optional(),
  push_permission: z.enum(["granted", "denied", "provisional", "not_determined"]).optional(),
});
export type DeviceContext = z.infer<typeof DeviceContext>;

/** Ad-platform ids (ad, ad set, campaign). A value outside this pattern, such as an unexpanded `{{ad.id}}` macro, is dropped and never rejects the event. */
export const AD_PLATFORM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// Postgres refuses a NUL and jsonb refuses a lone surrogate, so a value with either would reject the whole event. These fields drop it instead.
const storable = (s: string): boolean => !s.includes("\u0000") && s.isWellFormed();
const adPlatformId = z.string().regex(AD_PLATFORM_ID_PATTERN).optional().catch(undefined);
const lenient = (n = 256) => z.string().max(n).refine(storable).optional().catch(undefined);

/**
 * One touch (a visit or a new campaign URL). A bad `id` or `at` drops the touch and never rejects the event. A bad or null `landing_path` or `referrer_origin` drops that field only.
 * `landing_path` has no query string or fragment. `referrer_origin` is an origin: http or https, a host and an optional port, and no path.
 */
export const Touch = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  at: z.iso.datetime({ offset: true }),
  landing_path: z.string().max(256).regex(/^[^?#]*$/).refine(storable).optional().catch(undefined),
  referrer_origin: z.string().max(255).regex(/^https?:\/\/[^\s/?#@]+$/).refine(storable).optional().catch(undefined),
});
export type Touch = z.infer<typeof Touch>;

export const Context = z.object({
  page_url: short(2048).nullish(),
  page_path: short(256).nullish(),
  title: short(512).nullish(),
  referrer: short(2048).nullish(),
  referrer_origin: short(255).nullish(),
  user_agent: short(512).nullish(),
  /** Kept server-side only. Never sent by the browser. */
  ip: short(64).nullish(),
  locale: short(35).nullish(),
  timezone: short(64).nullish(),
  campaign: z.object({
    source: short().optional(), medium: short().optional(), name: short().optional(), term: short().optional(), content: short().optional(),
    utm_id: lenient(), ad_id: adPlatformId, adset_id: adPlatformId, campaign_id: adPlatformId, placement: lenient(),
  }).optional(),
  touch: Touch.optional().catch(undefined),
  click_ids: ClickIds.default({}),
  device: DeviceContext.optional(),
  library: z.object({ name: short(64), version: short(32) }).optional(),
}).default({ click_ids: {} });
export type Context = z.infer<typeof Context>;

export const Identity = z.object({ instance_id: nullableId, session_id: nullableId, user_id: nullableId }).default({ instance_id: null, session_id: null, user_id: null });
export type Identity = z.infer<typeof Identity>;

export const EventName = z.string().min(1).max(128).regex(/^[a-z][a-z0-9_]*$/);

export const EventEnvelope = z.object({
  protocol_version: z.literal(PROTOCOL_VERSION).default(PROTOCOL_VERSION),
  event_id: EventId,
  type: EventType.default("track"),
  event_name: EventName,
  segment_event: z.string().min(1).max(256).optional(),
  occurred_at: z.iso.datetime({ offset: true }),
  /** Optional client flush time (`sentAt`), used alongside `occurred_at` and collector `received_at` for 4-clock skew reconciliation. */
  sent_at: z.iso.datetime({ offset: true }).optional(),
  /** Assigned by the router from the authenticated source. Whatever a producer sends here is ignored. */
  tenant_id: z.string().max(128).optional(),
  source: EventSource.default("web"),
  environment: Environment.default("production"),
  build: z.string().max(128).default("unknown"),
  identity: Identity,
  traits: Traits.default({}),
  context: Context,
  integrations: Integrations.optional(),
  consent: ConsentBlock.default({ scope: "unknown" }),
  properties: z.record(z.string(), z.unknown()).default({}),
}).transform((event, ctx) => {
  // Known events get their properties parsed (defaults applied, e.g. item quantity 1); custom events pass unchecked.
  const schema = Object.hasOwn(PROPERTY_SCHEMAS, event.event_name) ? PROPERTY_SCHEMAS[event.event_name] : undefined;
  if (!schema) return event;
  const result = schema.safeParse(event.properties);
  if (result.success) return { ...event, properties: result.data as Record<string, unknown> };
  for (const issue of result.error.issues) ctx.addIssue({ code: "custom", path: ["properties", ...issue.path], message: issue.message });
  return z.NEVER;
});
export type ArchwayEvent = z.infer<typeof EventEnvelope>;

/** The id of the thing a vendor deduplicates on: the event id itself. */
export const dedupeId = (event: Pick<ArchwayEvent, "event_id">): string => event.event_id;
