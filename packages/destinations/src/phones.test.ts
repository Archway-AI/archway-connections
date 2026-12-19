// Review 6 Dec 2026, H3: one phone number, each vendor's documented spelling, completed from the event's country or the shop's country.
//   Meta: digits with country code, no "+", hashed.   GA4 user_data: "+" and digits, hashed.   Google Ads and Data Manager: E.164, hashed.   Klaviyo: E.164, sent raw.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256Hex } from "@archwayai/connections-sdk";
import { EventEnvelope } from "@archwayai/connections-spec";
import { ga4Adapter, ga4ConfigSchema } from "./ga4/index.ts";
import { googleAdsAdapter } from "./google-ads/index.ts";
import { googleAdsDataManagerAdapter } from "./google-ads-data-manager/index.ts";
import { klaviyoAdapter, klaviyoConfig } from "./klaviyo/index.ts";
import { metaAdapter, MetaConfig } from "./meta/index.ts";
import { redditAdsAdapter, RedditAdsConfig } from "./reddit-ads/index.ts";
import { xAdsAdapter, XAdsConfig } from "./x-ads/index.ts";

const now = new Date("2026-12-06T12:00:00Z");
const ev = (traits: Record<string, unknown>) => EventEnvelope.parse({
  event_id: "evt_phone_0001", event_name: "purchase", occurred_at: "2026-12-06T11:59:00Z", source: "server",
  consent: { scope: "marketing", ad_user_data: "granted", ad_personalization: "granted" },
  identity: { instance_id: "cid_1", user_id: "u1" },
  context: { click_ids: { ga: "GA1.1.424242.171717", gclid: "g1" }, user_agent: "UA", page_url: "https://shop.example/x" },
  traits, properties: { order_id: "1001", currency: "GBP", value_minor: 1000 },
});
const ctx = <C>(config: C) => ({ config, testMode: false, now });

type Maps = { name: string; phone: (traits: Record<string, unknown>, defaultCountry?: string) => string | undefined };
const vendors: Maps[] = [
  { name: "meta (digits, no +)", phone: (t, c) => {
    const m = metaAdapter.map(ev(t), ctx(MetaConfig.parse({ pixelId: "1234567890", defaultCountry: c })));
    if (m.kind !== "item") return undefined;
    const ph = (m.item as { user_data: { ph?: string[] } }).user_data.ph?.[0];
    return ph ? candidates(ph, "") : undefined;
  } },
  { name: "ga4 user_data (+ and digits)", phone: (t, c) => {
    const m = ga4Adapter.map(ev(t), ctx(ga4ConfigSchema.parse({ measurementId: "G-TEST123", includeUserData: true, defaultCountry: c })));
    if (m.kind !== "item") return undefined;
    const ph = (m.item as { request: { user_data?: { sha256_phone_number?: string[] } } }).request.user_data?.sha256_phone_number?.[0];
    return ph ? candidates(ph, "+") : undefined;
  } },
  { name: "google ads (+ and digits)", phone: (t, c) => {
    const m = googleAdsAdapter.map(ev(t), ctx(googleAdsAdapter.configSchema.parse({ customerId: "1234567890", conversionActions: { purchase: "111" }, defaultCountry: c })));
    if (m.kind !== "item") return undefined;
    const ids = (m.item as { userIdentifiers?: { hashedPhoneNumber?: string }[] }).userIdentifiers ?? [];
    const ph = ids.find((i) => i.hashedPhoneNumber)?.hashedPhoneNumber;
    return ph ? candidates(ph, "+") : undefined;
  } },
  { name: "google ads data manager (+ and digits)", phone: (t, c) => {
    const m = googleAdsDataManagerAdapter.map(ev(t), ctx(googleAdsDataManagerAdapter.configSchema.parse({ customerId: "1234567890", conversionActions: { purchase: "111" }, defaultCountry: c })));
    if (m.kind !== "item") return undefined;
    const ids = (m.item as { event: { userData?: { userIdentifiers?: { phoneNumber?: string }[] } } }).event.userData?.userIdentifiers ?? [];
    const ph = ids.find((i) => i.phoneNumber)?.phoneNumber;
    return ph ? candidates(ph, "+") : undefined;
  } },
  { name: "klaviyo (E.164, raw)", phone: (t, c) => {
    const m = klaviyoAdapter.map(ev(t), ctx(klaviyoConfig.parse({ defaultCountry: c })));
    if (m.kind !== "item") return undefined;
    return JSON.stringify(m.item).match(/"phone_number":"([^"]+)"/)?.[1];
  } },
  { name: "reddit_ads (E.164 + and digits, hashed)", phone: (t, c) => {
    const m = redditAdsAdapter.map(ev(t), ctx(RedditAdsConfig.parse({ pixelId: "a2_archway123", defaultCountry: c })));
    if (m.kind !== "item") return undefined;
    const ph = (m.item as { user?: { phone_number?: string } }).user?.phone_number;
    return ph ? candidates(ph, "+") : undefined;
  } },
  { name: "x_ads (E.164 + and digits, hashed)", phone: (t, c) => {
    const m = xAdsAdapter.map(ev(t), ctx(XAdsConfig.parse({ pixelId: "o72ky", eventIds: { purchase: "tw-o72ky-p" }, defaultCountry: c })));
    if (m.kind !== "item") return undefined;
    const ids = (m.item as { identifiers?: Array<{ hashed_phone_number?: string }> }).identifiers ?? [];
    const ph = ids.find((i) => i.hashed_phone_number)?.hashed_phone_number;
    return ph ? candidates(ph, "+") : undefined;
  } },
];
// The adapters send a hash. To read it back, hash every number the probe could mean and say which one matched.
const KNOWN = ["442079460958", "390669882209", "393931234567", "16505551212", "447911123456"];
function candidates(hash: string, prefix: string): string | undefined {
  const hit = KNOWN.find((d) => sha256Hex(prefix + d) === hash);
  return hit ? prefix + hit : `unmatched:${hash.slice(0, 8)}`;
}
const expected = (vendor: string, digits: string) => vendor.startsWith("meta") ? digits : `+${digits}`;

const CASES: { label: string; traits: Record<string, unknown>; country?: string; digits: string }[] = [
  { label: "UK number written with the trunk zero in brackets, country on the event", traits: { phone: "+44 (0)20 7946 0958", country: "GB" }, digits: "442079460958" },
  { label: "UK national number, completed from the event country", traits: { phone: "020 7946 0958", country: "GB" }, digits: "442079460958" },
  { label: "UK national number with (0), completed from the shop country", traits: { phone: "(0)20 7946 0958" }, country: "GB", digits: "442079460958" },
  { label: "Italian number keeps its 0", traits: { phone: "06 6988 2209", country: "IT" }, digits: "390669882209" },
  { label: "Italian mobile that starts with the digits 39", traits: { phone: "393 123 4567", country: "IT" }, digits: "393931234567" },
  { label: "US number, shop country", traits: { phone: "(650) 555-1212" }, country: "US", digits: "16505551212" },
  { label: "US number with a leading 1", traits: { phone: "1-650-555-1212", country: "US" }, digits: "16505551212" },
  { label: "number with 00 prefix ignores the shop country", traits: { phone: "0044 20 7946 0958" }, country: "US", digits: "442079460958" },
];

describe("a phone number reaches every vendor in the vendor's documented spelling", () => {
  for (const v of vendors) {
    describe(v.name, () => {
      for (const c of CASES) it(c.label, () => assert.equal(v.phone(c.traits, c.country), expected(v.name, c.digits)));
      it("a national number with no country anywhere is left out, not guessed", () => assert.equal(v.phone({ phone: "020 7946 0958" }), undefined));
    });
  }
});
