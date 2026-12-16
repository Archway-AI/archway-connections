// Money is minor units (integers) plus an ISO 4217 currency, everywhere in the spec.
// Vendors that want major units (Meta, GA4, Google Ads, Klaviyo) convert at the edge with `toMajor`.

/** Currencies whose minor unit is not 1/100. Everything else is 2 (ISO 4217 exponents). */
const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF"]);
const THREE_DECIMAL = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

export const currencyExponent = (currency: string): number => {
  const c = currency.toUpperCase();
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
};

/** A decimal string such as "12.34" to minor units, without floating point. Returns undefined when it is not a decimal amount. */
export function toMinor(amount: string | number | null | undefined, currency: string): number | undefined {
  if (amount === null || amount === undefined) return undefined;
  const text = typeof amount === "number" ? String(amount) : amount.trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) return undefined;
  const exp = currencyExponent(currency);
  const [, sign, whole, frac = ""] = m;
  const fraction = (frac + "0".repeat(exp)).slice(0, exp);
  // Round half up on the first dropped digit.
  const roundUp = frac.length > exp && Number(frac[exp]) >= 5 ? 1 : 0;
  const minor = Number(whole! + fraction) + roundUp;
  return Number.isSafeInteger(minor) ? (sign === "-" ? -minor : minor) : undefined;
}

/** Minor units to a major-unit number (12.34), for vendors that take decimals. Exact for amounts under 2^53 minor units. */
export function toMajor(minor: number, currency: string): number {
  const exp = currencyExponent(currency);
  return Number((minor / 10 ** exp).toFixed(exp));
}

/** Decimal places used by this protocol, including the historical fallback for other three-letter codes. */
export const CURRENCY_SCALES = { default: 2, zero: [...ZERO_DECIMAL], three: [...THREE_DECIMAL] } as const;

/** An exact display decimal, even when dividing a safe integer would lose its last digit. */
export function formatMinor(minor: number, currency: string): string {
  if (!Number.isSafeInteger(minor)) throw new RangeError("Expected a safe integer amount");
  if (!/^[a-z]{3}$/i.test(currency)) throw new RangeError("Expected a three-letter currency code");
  const places = currencyExponent(currency);
  if (!places) return String(minor);
  const digits = String(Math.abs(minor)).padStart(places + 1, "0");
  return (minor < 0 ? "-" : "") + digits.slice(0, -places) + "." + digits.slice(-places);
}
