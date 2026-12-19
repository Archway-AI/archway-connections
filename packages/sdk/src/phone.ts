// One place that turns a phone number into E.164. Every vendor wants it in its own spelling, so adapters ask for E.164 here and only format the answer:
//   Meta                 digits with the country code, no "+"        (customer-information-parameters, read 6 Dec 2026)
//   GA4 user_data        "+" then digits                              (ga4/uid-data, read 6 Dec 2026)
//   Google Data Manager  E.164, "+" then digits                       (data-manager/api/devguides/concepts/formatting, read 6 Dec 2026)
//   Klaviyo              E.164, "+" then country code then number     (Klaviyo "Accepted phone number formats", read 6 Dec 2026)
// The parsing is libphonenumber-js, a maintained port of Google's libphonenumber, so trunk prefixes ("(0)" in UK numbers, the leading 0 of a national number),
// Italian numbers that keep their 0, and a national number that happens to start with the country's calling code are all handled by its metadata and not by guesswork.
import { parsePhoneNumberFromString } from "libphonenumber-js";
import type { CountryCode } from "libphonenumber-js";

/** An ISO 3166-1 alpha-2 code in any case, or undefined. Anything else (a country name, an empty string) is not a region. */
export const regionOf = (...candidates: (string | null | undefined)[]): string | undefined => {
  for (const c of candidates) {
    const t = c?.trim();
    if (t && /^[A-Za-z]{2}$/.test(t)) return t.toUpperCase();
  }
  return undefined;
};

export type PhoneDefaults = {
  /** Where a number written without a country code is assumed to be: the event's country, else the shop's. ISO 3166-1 alpha-2. */
  region?: string | null;
  /** The country calling code ("1", "44") for a destination configured with one and no region. */
  callingCode?: string | null;
};

const E164_NANP_RE = /^\+1\d{10}$/;

/**
 * E.164 ("+" and up to 15 digits), or undefined when the number cannot be completed or cannot be a real number.
 * A number with "+" or "00" carries its own country and ignores the defaults. Without either, the default region is needed; with none, the number is left out: a guess puts the wrong
 * person's number in an ad platform.
 * The gate is `isPossible` (a length that exists for the country), not `isValid`: libphonenumber's validity data lags newly assigned ranges, and a possible number the vendor does not know simply does not match.
 */
export function toE164(raw: string | null | undefined, defaults: PhoneDefaults = {}): string | undefined {
  let text = raw?.trim();
  if (!text) return undefined;
  if (text.startsWith("00")) text = `+${text.slice(2)}`;
  // Every 10-digit NANP (+1) number is possible under libphonenumber metadata; avoid full metadata parsing on clean E.164 inputs.
  if (E164_NANP_RE.test(text)) return text;
  const region = regionOf(defaults.region);
  const callingCode = defaults.callingCode && /^[1-9]\d{0,2}$/.test(defaults.callingCode) ? defaults.callingCode : undefined;
  let parsed;
  try {
    parsed = text.startsWith("+") ? parsePhoneNumberFromString(text)
      : region ? parsePhoneNumberFromString(text, region as CountryCode)
      : callingCode ? parsePhoneNumberFromString(text, { defaultCallingCode: callingCode })
      : undefined;
  } catch { return undefined; }
  return parsed?.isPossible() ? parsed.number : undefined;
}

/** The digits of the E.164 number without the "+" (Meta's form). */
export const toDigits = (raw: string | null | undefined, defaults: PhoneDefaults = {}): string | undefined => toE164(raw, defaults)?.slice(1);
