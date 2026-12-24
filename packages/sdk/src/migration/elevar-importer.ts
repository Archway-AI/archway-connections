// Elevar Shopify server-side container export -> archway.connections.config.v1 for a paired shop:
// a browser pixel source (trust=1) and a Shopify engine source (trust=2) whose paid orders carry the money.
import { z } from "zod";
import {
  canonicalEventName, collectSecretPaths, compareCodePoints, directConfig, failure, isRecord, MigrationDraft,
  moneyFromIncumbentSetting, pick, str,
} from "./types.ts";
import type { ArchwayDestinationType, MigrationImportOptions, MigrationImportResult } from "./types.ts";

export type ElevarImportInput = MigrationImportOptions & {
  /** Elevar server-side container export: `{ shop, consent, destinations: [{ type, name, enabled, settings }] }`. */
  readonly container?: unknown;
};

const ElevarDestination = z.looseObject({
  type: z.string().min(1),
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  settings: z.record(z.string(), z.unknown()).default({}),
});
const ElevarContainer = z.looseObject({
  shop: z.looseObject({ domain: z.string().optional(), name: z.string().optional() }).default({}),
  consent: z.looseObject({ enabled: z.boolean().optional() }).optional(),
  destinations: z.array(ElevarDestination).default([]),
});

/** Elevar destination types with a direct Archway adapter. `null` marks a vendor Archway cannot carry yet. */
const ELEVAR_DIRECT: Readonly<Record<string, Exclude<ArchwayDestinationType, "segment"> | null>> = {
  facebook: "meta",
  facebook_capi: "meta",
  meta: "meta",
  ga4: "ga4",
  google_analytics_4: "ga4",
  google_ads: "google_ads",
  google_ads_conversions: "google_ads",
  klaviyo: "klaviyo",
  tiktok: null,
  tiktok_events_api: null,
};

/** Elevar data layer and destination event keys to canonical names. Purchases resolve to the server `purchase`. */
const ELEVAR_EVENT_ALIASES: Readonly<Record<string, string>> = {
  dl_purchase: "purchase",
  purchase: "purchase",
  refund: "refund",
  dl_add_to_cart: "product_added",
  add_to_cart: "product_added",
  dl_remove_from_cart: "product_removed",
  remove_from_cart: "product_removed",
  dl_view_item: "product_view",
  view_item: "product_view",
  dl_view_item_list: "collection_view",
  view_item_list: "collection_view",
  dl_select_item: "product_list_item_selected",
  dl_view_cart: "cart_view",
  view_cart: "cart_view",
  dl_begin_checkout: "checkout_started",
  begin_checkout: "checkout_started",
  dl_add_shipping_info: "checkout_step",
  add_shipping_info: "checkout_step",
  dl_add_payment_info: "checkout_step",
  add_payment_info: "checkout_step",
  dl_search_results: "search",
  search: "search",
  dl_sign_up: "sign_up",
  sign_up: "sign_up",
  dl_login: "user_logged_in",
  login: "user_logged_in",
  dl_subscribe: "lead",
  subscribe: "lead",
  page_view: "page_view",
  dl_user_data: "page_view",
};

function elevarEvent(raw: string): string | null {
  const key = raw.trim().toLowerCase();
  return Object.hasOwn(ELEVAR_EVENT_ALIASES, key) ? ELEVAR_EVENT_ALIASES[key]! : canonicalEventName(raw, { server: true });
}

/** Enabled Elevar event keys, from `{ purchase: true }` or `["purchase"]`. */
function enabledEvents(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((e): e is string => typeof e === "string");
  if (isRecord(raw)) return Object.entries(raw).filter(([, on]) => on === true || (isRecord(on) && on.enabled === true)).map(([k]) => k);
  return [];
}

/**
 * Imports an Elevar server-side container. The browser pixel (trust=1) and the Shopify engine source (trust=2)
 * form a paired shop: Archway delivers the engine's paid order as the sale and never fires one from the browser.
 * Meta, GA4, Google Ads and Klaviyo become disabled test-mode destinations with money rules. TikTok is reported
 * as a gap with its money rule kept, so the choice survives until a direct adapter exists.
 */
export function importElevarConfig(input: ElevarImportInput): MigrationImportResult {
  if (input.container === undefined) return failure("elevar", "input", "Supply container.");
  const parsed = ElevarContainer.safeParse(input.container);
  if (!parsed.success) {
    return { ok: false, incumbent: "elevar", issues: parsed.error.issues.map((i) => ({ path: ["container", ...i.path].join("."), code: "invalid_export", message: i.message })) };
  }
  const container = parsed.data;
  const draft = new MigrationDraft("elevar", input);
  draft.strippedSecrets.push(...collectSecretPaths(input.container, "container"));

  const shop = str(container.shop.name) ?? str(container.shop.domain)?.replace(/\.myshopify\.com$/i, "") ?? "Shop";
  const pixel = draft.addSource("pixel", `${shop} storefront`);
  const engine = draft.addSource("engine", `${shop} orders`);
  draft.checklist.push(
    {
      id: "paired_shop:engine",
      title: `Point Shopify order webhooks at "${engine}" (trust=2)`,
      detail: "Paid orders and refunds from the engine source are authoritative. They carry the revenue every destination receives.",
    },
    {
      id: "paired_shop:pixel",
      title: `Install the Archway pixel for "${pixel}" (trust=1)`,
      detail: "Browser events add click IDs and consent. A browser purchase never fires a sale in a paired shop; it only enriches the engine order.",
    },
  );
  if (container.consent?.enabled === false) {
    draft.warnings.push("Elevar consent mode was off. Archway keeps unknown consent fail-closed, so expect intentional consent blocks in the parity report.");
  }

  const destinations = [...container.destinations].sort((a, b) => compareCodePoints(`${a.type}\u0000${a.name ?? ""}`, `${b.type}\u0000${b.name ?? ""}`));
  for (const dest of destinations) {
    const label = dest.name ?? dest.type;
    if (dest.enabled === false) {
      draft.warnings.push(`Elevar destination "${label}" is disabled and was not imported.`);
      continue;
    }
    const settings = dest.settings;
    const include = [...new Set(enabledEvents(settings.events).map((e) => {
      const name = elevarEvent(e);
      if (name) draft.mapEvent(e, name);
      return name;
    }).filter((n): n is string => n !== null))].sort(compareCodePoints);
    const { money, basis } = moneyFromIncumbentSetting(pick(settings, "conversion_value", "conversionValue", "revenue_type", "value_type"));
    const typeKey = dest.type.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    const type = Object.hasOwn(ELEVAR_DIRECT, typeKey) ? ELEVAR_DIRECT[typeKey] : undefined;

    if (!type) {
      draft.gaps.push({
        kind: "destination", incumbent_name: label, incumbent_type: dest.type, reason: "no_direct_adapter",
        recommendation: "keep_incumbent", money,
        detail: "Archway has no direct adapter for it yet. Keep it on Elevar; the money rule is recorded for later.",
      });
      draft.cutover.push({ incumbent_destination: label, mode: "keep_incumbent", archway_destination: null, archway_type: null, relay_destination: null, segment_target: null });
      continue;
    }
    const actions = isRecord(settings.conversion_actions) ? settings.conversion_actions : isRecord(settings.conversionActions) ? settings.conversionActions : {};
    const built = directConfig(type, {
      pixelId: pick(settings, "pixel_id", "pixelId", "dataset_id"),
      measurementId: pick(settings, "measurement_id", "measurementId"),
      customerId: pick(settings, "customer_id", "customerId"),
      conversionActions: Object.fromEntries(Object.entries(actions).filter((e): e is [string, string] => typeof e[1] === "string")),
    });
    if (!("config" in built)) {
      draft.gaps.push({
        kind: "destination", incumbent_name: label, incumbent_type: dest.type, reason: `missing_setting:${built.missing}`,
        recommendation: "manual_review", money, detail: `The container has no usable ${built.missing}. Add it, then import again.`,
      });
      draft.cutover.push({ incumbent_destination: label, mode: "keep_incumbent", archway_destination: null, archway_type: type, relay_destination: null, segment_target: null });
      continue;
    }
    const name = draft.addDestination({
      name: label, type, config: built.config, sourceNames: [engine, pixel], include, money, moneyBasis: basis,
    });
    draft.cutover.push({ incumbent_destination: label, mode: "direct_enable", archway_destination: name, archway_type: type, relay_destination: null, segment_target: null });
  }
  return draft.finish();
}
