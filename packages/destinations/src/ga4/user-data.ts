// GA4 Measurement Protocol user-provided data (`user_data`). Normalisation and hashing follow
// https://developers.google.com/analytics/devguides/collection/ga4/uid-data (read 2026-12-06, page last updated 2026-11-12):
// SHA-256, lower-case hex; email, phone, first name, last name and street are hashed; city, region, postal code and country are sent normalised but unhashed.
import { sha256Hex, toE164 } from "@archwayai/connections-sdk";
import type { Traits } from "@archwayai/connections-spec";

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/**
 * Lower-case, remove all spaces, remove periods before the @ for gmail.com and googlemail.com. That is the whole list on the GA4 page (read 6 Dec 2026): it names no plus-suffix rule, so none is applied here.
 * Google Ads and the Data Manager API DO list one ("remove the plus sign and the characters that follow it" for gmail.com and googlemail.com); each adapter follows its own page.
 */
export function normalizeEmail(raw: string): string | undefined {
  const email = raw.toLowerCase().replace(/\s+/g, "");
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return undefined;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  return `${GMAIL_DOMAINS.has(domain) ? local.replaceAll(".", "") : local}@${domain}`;
}

/** E.164 with the + prefix ("remove all non digit characters, add + prefix" on the page, after "format phone numbers according to the E164 standard"). A national number is completed with `region`
 * (the event's country, else the shop's); with no region it is left out, never hashed as written. */
export const normalizePhone = (raw: string, region?: string): string | undefined => toE164(raw, { region });

/** First name, last name, city, region: remove digits and symbol characters, lower-case, trim. "Symbol characters" read as anything that is not a letter or a space. */
export function normalizeNamePart(raw: string): string | undefined {
  const value = raw.replace(/[^\p{L}\s]/gu, "").toLowerCase().trim();
  return value || undefined;
}

/** Postal code: remove `.` and `~`, trim. */
export function normalizePostalCode(raw: string): string | undefined {
  const value = raw.replace(/[.~]/g, "").trim();
  return value || undefined;
}

/** Country: ISO 3166-1 alpha-2. Anything else is left out rather than guessed. */
export const normalizeCountry = (raw: string): string | undefined => (/^[A-Za-z]{2}$/.test(raw.trim()) ? raw.trim().toUpperCase() : undefined);

export type Ga4Address = { sha256_first_name?: string; sha256_last_name?: string; city?: string; region?: string; postal_code?: string; country?: string };
export type Ga4UserData = { sha256_email_address?: string[]; sha256_phone_number?: string[]; address?: Ga4Address[] };

const hashed = (value: string | undefined): string | undefined => (value ? sha256Hex(value) : undefined);
const opt = <T>(raw: string | undefined, f: (s: string) => T | undefined): T | undefined => (raw ? f(raw) : undefined);

/** The `user_data` input names without computing SHA-256 hashes (for routing). */
export function userDataInputs(traits: Traits, region?: string): string[] {
  const inputs: string[] = [];
  if (opt(traits.email, normalizeEmail)) inputs.push("sha256_email_address");
  if (opt(traits.phone, (p) => normalizePhone(p, region))) inputs.push("sha256_phone_number");
  if (
    opt(traits.first_name, normalizeNamePart) ||
    opt(traits.last_name, normalizeNamePart) ||
    opt(traits.city, normalizeNamePart) ||
    opt(traits.region, normalizeNamePart) ||
    opt(traits.postal_code, normalizePostalCode) ||
    opt(traits.country, normalizeCountry)
  ) {
    inputs.push("address");
  }
  return inputs;
}

/** The `user_data` block and the names of the inputs it holds. Undefined when the traits give nothing usable. */
export function buildUserData(traits: Traits, region?: string): { userData: Ga4UserData; inputs: string[] } | undefined {
  const email = hashed(opt(traits.email, normalizeEmail));
  const phone = hashed(opt(traits.phone, (p) => normalizePhone(p, region)));
  const address: Ga4Address = {
    sha256_first_name: hashed(opt(traits.first_name, normalizeNamePart)),
    sha256_last_name: hashed(opt(traits.last_name, normalizeNamePart)),
    city: opt(traits.city, normalizeNamePart),
    region: opt(traits.region, normalizeNamePart),
    postal_code: opt(traits.postal_code, normalizePostalCode),
    country: opt(traits.country, normalizeCountry),
  };
  const hasAddress = Object.values(address).some((v) => v !== undefined);
  if (!email && !phone && !hasAddress) return undefined;
  const userData: Ga4UserData = {
    ...(email ? { sha256_email_address: [email] } : {}),
    ...(phone ? { sha256_phone_number: [phone] } : {}),
    ...(hasAddress ? { address: [Object.fromEntries(Object.entries(address).filter(([, v]) => v !== undefined)) as Ga4Address] } : {}),
  };
  return { userData, inputs: Object.keys(userData) };
}
