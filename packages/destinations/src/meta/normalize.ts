// Meta's normalisation for each hashed customer-information field, applied before SHA-256 (lower-case hex).
// Source: https://developers.facebook.com/documentation/ads-commerce/conversions-api/parameters/customer-information-parameters (read 2026-12-06).
// Text fields are NFC-normalised first: Meta's published hashes for "정" and "Valéry" match the NFC form and not the decomposed one.
// A value that cannot reach Meta's documented form returns undefined, and the field is left out.
import { isSha256Hex, sha256Hex, toDigits, trimLower } from "@archwayai/connections-sdk";

const text = (v: string): string => v.normalize("NFC").trim().toLowerCase();

/** em: trim, lower-case. */
export const email = (v: string): string | undefined => {
  const n = trimLower(v);
  return n.includes("@") ? n : undefined;
};

/** ph: "Remove symbols, letters, and any leading zeros", with the country code (16505551212 for (650)555-1212). A national number is completed with `region` (the event's country, else the shop's); with none it is left out. */
export const phone = (v: string, region?: string): string | undefined => toDigits(v, { region });

/** fn, ln: lower-case, no punctuation, UTF-8 letters kept. (Meta's Business SDK only trims and lower-cases; the docs win.) */
export const name = (v: string): string | undefined => text(v).replace(/\p{P}/gu, "").trim() || undefined;

/** ct, and st outside the US: lower-case, no punctuation, no special characters, no spaces. A US state code ("CA") becomes "ca". */
export const place = (v: string): string | undefined => text(v).replace(/[^\p{L}\p{M}]/gu, "") || undefined;

const US_STATES: Record<string, string> = {
  alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca", colorado: "co", connecticut: "ct", delaware: "de", "district of columbia": "dc", florida: "fl", georgia: "ga", hawaii: "hi", idaho: "id",
  illinois: "il", indiana: "in", iowa: "ia", kansas: "ks", kentucky: "ky", louisiana: "la", maine: "me", maryland: "md", massachusetts: "ma", michigan: "mi", minnesota: "mn", mississippi: "ms", missouri: "mo",
  montana: "mt", nebraska: "ne", nevada: "nv", "new hampshire": "nh", "new jersey": "nj", "new mexico": "nm", "new york": "ny", "north carolina": "nc", "north dakota": "nd", ohio: "oh", oklahoma: "ok", oregon: "or",
  pennsylvania: "pa", "rhode island": "ri", "south carolina": "sc", "south dakota": "sd", tennessee: "tn", texas: "tx", utah: "ut", vermont: "vt", virginia: "va", washington: "wa", "west virginia": "wv",
  wisconsin: "wi", wyoming: "wy", "puerto rico": "pr", guam: "gu", "american samoa": "as", "u.s. virgin islands": "vi", "us virgin islands": "vi", "northern mariana islands": "mp",
};
const US_STATE_CODES = new Set(Object.values(US_STATES));

/** st: "the 2-character ANSI abbreviation code in lowercase" for the US (a full name such as "California" becomes "ca"); outside the US lower-case with no punctuation, no special characters and no spaces. */
export const state = (v: string, countryCode?: string): string | undefined => {
  const n = text(v).replace(/[.,]/g, "").replace(/\s+/g, " ");
  const compact = place(n);
  if (!compact) return undefined;
  if (countryCode === "us" || (countryCode === undefined && US_STATE_CODES.has(compact))) return US_STATES[n] ?? compact;
  return compact;
};

/** country: ISO 3166-1 alpha-2, lower-case. Names ("United States") are not converted. */
export const country = (v: string): string | undefined => {
  const n = trimLower(v);
  return /^[a-z]{2}$/.test(n) ? n : undefined;
};

/** zp: lower-case, no spaces, no dash; US zip codes keep only the first 5 digits (a ZIP+4 in any spelling: 12345-6789, 12345 6789, 123456789 for a US address). */
export const zip = (v: string, countryCode: string | undefined): string | undefined => {
  const raw = v.trim();
  const us = countryCode === "us" || /^\d{5}[\s-]\d{4}$/.test(raw);
  const n = raw.toLowerCase().replace(/[\s-]/g, "");
  return (us ? n.slice(0, 5) : n) || undefined;
};

/** db: YYYYMMDD, year 1900 to the current year. Accepts YYYY-MM-DD, YYYYMMDD and Meta's own M/D/YYYY example. */
export const birthdate = (v: string, now: Date): string | undefined => {
  const t = v.trim();
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(t) ?? /^(\d{4})-(\d{2})-(\d{2})T/.exec(t);
  const us = m ? undefined : /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  const [y, mo, d] = m ? [m[1]!, m[2]!, m[3]!] : us ? [us[3]!, us[1]!, us[2]!] : [];
  if (!y || !mo || !d) return undefined;
  const year = Number(y), month = Number(mo), day = Number(d);
  if (year < 1900 || year > now.getUTCFullYear() || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  return `${y}${mo.padStart(2, "0")}${d.padStart(2, "0")}`;
};

/** ge: the lower-case initial, f or m. Anything else is left out. */
export const gender = (v: string): string | undefined => {
  const n = trimLower(v);
  return n === "f" || n === "female" ? "f" : n === "m" || n === "male" ? "m" : undefined;
};

/** external_id: Meta documents no normalisation ("hashing recommended"); trim and lower-case as Meta's Business SDK does. UNVERIFIED against the Pixel side. */
export const externalId = (v: string): string | undefined => trimLower(v) || undefined;

/** Normalise then SHA-256, or undefined. A value that is already a SHA-256 hex digest passes through (as Meta's Business SDK does). */
export function hashed(raw: string | null | undefined, normalise: (v: string) => string | undefined): string | undefined {
  if (!raw) return undefined;
  if (isSha256Hex(raw.trim())) return raw.trim().toLowerCase();
  const n = normalise(raw);
  return n === undefined ? undefined : sha256Hex(n);
}

/** True when `hashed(raw, normalise)` would produce a non-empty digest, without computing SHA-256. */
export function canHash(raw: string | null | undefined, normalise: (v: string) => string | undefined): boolean {
  if (!raw) return false;
  if (isSha256Hex(raw.trim())) return true;
  return normalise(raw) !== undefined;
}
