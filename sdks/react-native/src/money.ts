export const MAX_SAFE_MINOR_UNITS = 9_007_199_254_740_991;

const ZERO_DECIMAL = new Set([
  "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG",
  "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF",
]);

const THREE_DECIMAL = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);
const DECIMAL_RE = /^(-?)([0-9]+)(?:\.([0-9]+))?$/;
const MAX_SAFE_BIGINT = BigInt(MAX_SAFE_MINOR_UNITS);

export function currencyExponent(currency: string): 0 | 2 | 3 {
  const upper = currency.trim().toUpperCase();
  if (ZERO_DECIMAL.has(upper)) return 0;
  if (THREE_DECIMAL.has(upper)) return 3;
  return 2;
}

export function toMinor(
  amount: string | number | bigint | null | undefined,
  currency: string,
): number | null {
  if (amount === null || amount === undefined) return null;
  const exp = currencyExponent(currency);
  if (typeof amount === "bigint") {
    if (amount > MAX_SAFE_BIGINT || amount < -MAX_SAFE_BIGINT) return null;
    const scaled = amount * (10n ** BigInt(exp));
    if (scaled > MAX_SAFE_BIGINT || scaled < -MAX_SAFE_BIGINT) return null;
    return Number(scaled);
  }
  let text: string;
  if (typeof amount === "number") {
    if (!Number.isFinite(amount)) return null;
    if (amount === 0) return 0;
    if (Math.abs(amount) > MAX_SAFE_MINOR_UNITS) return null;
    if (Math.abs(amount) < 1e-6) return 0;
    text = String(amount);
  } else if (typeof amount === "string") {
    text = amount.trim();
  } else {
    return null;
  }
  const match = DECIMAL_RE.exec(text);
  if (!match) return null;
  const sign = match[1]!;
  const whole = match[2]!;
  const frac = match[3] ?? "";
  const trimmedWhole = whole.replace(/^0+/, "") || "0";
  if (trimmedWhole !== "0" && trimmedWhole.length + exp > 17) return null;
  const fraction = (frac + "0".repeat(exp)).slice(0, exp);
  const roundUp = frac.length > exp && frac.charCodeAt(exp) >= 53 ? 1n : 0n;
  const magnitude = BigInt(trimmedWhole + fraction) + roundUp;
  if (magnitude > MAX_SAFE_BIGINT) return null;
  if (magnitude === 0n) return 0;
  return sign === "-" ? -Number(magnitude) : Number(magnitude);
}

export function toMajor(minor: number, currency: string): string {
  if (!Number.isSafeInteger(minor)) {
    throw new RangeError("minor units must be a safe integer");
  }
  const exp = currencyExponent(currency);
  if (exp === 0) return String(minor);
  const negative = minor < 0;
  const abs = BigInt(Math.abs(minor));
  const scale = 10n ** BigInt(exp);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(exp, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}
