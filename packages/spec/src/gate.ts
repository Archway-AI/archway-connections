import { allowsAnalyticsIdentifiers, allowsIdentityLinking, allowsMarketingIdentifiers, ANALYTICS_IDENTIFIER_FIELDS, effectiveScope, IDENTITY_LINK_PROPERTY_KEYS, withoutClickIdParams } from "./consent.ts";
import { withoutAdFields } from "./ad-fields.ts";
import type { ConsentScope } from "./consent.ts";
import type { ArchwayEvent } from "./event.ts";

/**
 * The consent gate, applied to every event before storage and again before any destination mapping.
 * Below `marketing`, every marketing identifier and click-id URL parameter is stripped;
 * below `analytics` (unknown, denied), identity links are stripped too: user id, traits (email, phone, name, address) and order, customer and checkout ids.
 * Below `analytics` the ad ids, the touch and the ad-id query parameters of the page URL and referrer go too (see ad-fields.ts); the other UTM fields do not change.
 * `click_ids.ga` (the `_ga` client id) is an analytics identifier and stays at `analytics`. It is an allowlist:
 * every other `click_ids` key needs `marketing`, so a key added later is removed by default.
 * Pure: returns the same object when nothing has to change.
 */
export function applyConsentGate(event: ArchwayEvent, scope: ConsentScope = effectiveScope(event.consent)): ArchwayEvent {
  const marketing = allowsMarketingIdentifiers(scope);
  const linking = allowsIdentityLinking(scope);
  if (marketing && linking) return event;
  const properties = { ...event.properties };
  if (!linking) for (const key of IDENTITY_LINK_PROPERTY_KEYS) delete properties[key];
  const gated: ArchwayEvent = {
    ...event,
    identity: linking ? event.identity : { ...event.identity, user_id: null },
    traits: linking ? event.traits : {},
    context: {
      ...event.context,
      page_url: withoutClickIdParams(event.context.page_url),
      referrer: withoutClickIdParams(event.context.referrer),
      click_ids: allowsAnalyticsIdentifiers(scope) ? keepAnalyticsIdentifiers(event.context.click_ids) : {},
      device: linking ? event.context.device : stripDeviceIdentifiers(event.context.device),
    },
    properties,
  };
  return linking ? gated : withoutAdFields(gated);
}

function stripDeviceIdentifiers(device: ArchwayEvent["context"]["device"]): ArchwayEvent["context"]["device"] {
  if (!device) return undefined;
  const out = { ...device };
  delete out.id;
  delete out.push_token;
  return Object.keys(out).length > 0 ? out : undefined;
}

function keepAnalyticsIdentifiers(clickIds: ArchwayEvent["context"]["click_ids"]): ArchwayEvent["context"]["click_ids"] {
  return Object.fromEntries(ANALYTICS_IDENTIFIER_FIELDS.flatMap((key) => (clickIds[key] === undefined ? [] : [[key, clickIds[key]]])));
}
