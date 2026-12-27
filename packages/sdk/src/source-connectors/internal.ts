import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { toMinor } from "@archwayai/connections-spec";
import type { ConnectorHeaders, ConnectorPropertyValue, ConsentState } from "./types.ts";

export type Obj = Record<string, unknown>;

export const object = (v: unknown): Obj | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Obj : undefined;
export const text = (v: unknown, max = 256): string | undefined =>
  typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : undefined;
/** Provider ids arrive as strings or safe integers. Anything else is not an id. */
export const id = (v: unknown): string | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : text(v, 128);
export const currency = (v: unknown): string | undefined => {
  const code = text(v)?.toUpperCase();
  return code && /^[A-Z]{3}$/.test(code) ? code : undefined;
};
export const minor = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function header(headers: ConnectorHeaders, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === lower) return value;
  return undefined;
}

export const bytes = (raw: Uint8Array | string): Buffer => typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw);

/** Constant-time over the encoded text. Comparing the text, not decoded bytes, also rejects encodings Node's decoder would silently repair. */
export function sameText(expected: string, supplied: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const fresh = (atMs: number, now: Date, toleranceSec: number): boolean =>
  Number.isFinite(atMs) && Math.abs(now.getTime() - atMs) <= toleranceSec * 1000;

/** Unix seconds as a provider sends them, bounded to years 1970..9999. */
export function isoFromSeconds(v: unknown): string | undefined {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > 253402300799) return undefined;
  return new Date(v * 1000).toISOString();
}

export function isoFromMillis(v: unknown): string | undefined {
  const n = typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > 253402300799999) return undefined;
  return new Date(n).toISOString();
}

/** ISO 8601 with or without an offset. Without one it is read as UTC, as Recharge documents. */
export function isoFromText(v: unknown): string | undefined {
  const s = text(v, 64);
  if (!s || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:?\d{2})?$/.test(s)) return undefined;
  const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(s) ? s : s + "Z");
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function parseJson(raw: Uint8Array | string): unknown {
  try {
    return JSON.parse(typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return undefined;
  }
}

export const consentFromFlag = (v: unknown): ConsentState =>
  v === true || v === "true" ? "subscribed" : v === false || v === "false" ? "unsubscribed" : "unknown";

/** Drops undefined values so a property bag holds only what the payload stated. */
export function props(entries: Record<string, ConnectorPropertyValue | undefined>): Record<string, ConnectorPropertyValue> {
  const out: Record<string, ConnectorPropertyValue> = {};
  for (const [k, v] of Object.entries(entries)) if (v !== undefined) out[k] = v;
  return out;
}

export function traits(entries: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(entries)) if (v !== undefined) out[k] = v;
  return out;
}

/** The first value present (not undefined, not null) under any of the names. Vendors mix snake_case and camelCase, so callers list both. */
export function pick(o: Obj | undefined, ...names: string[]): unknown {
  if (!o) return undefined;
  for (const name of names) if (o[name] !== undefined && o[name] !== null) return o[name];
  return undefined;
}

/** Digits at or above 1e11 are milliseconds (1973 as ms, year 5138 as seconds). Below that they are seconds. Text is ISO 8601. */
export function looseTime(v: unknown): string | undefined {
  const n = typeof v === "string" && /^\d{1,15}$/.test(v.trim()) ? Number(v.trim()) : v;
  if (typeof n === "number") return n >= 1e11 ? isoFromMillis(n) : isoFromSeconds(n);
  return isoFromText(v);
}

export type SignatureEncoding = "hex" | "base64";
const SIGNATURE_SHAPE: Record<SignatureEncoding, RegExp> = { hex: /^[0-9a-fA-F]{64}$/, base64: /^[A-Za-z0-9+/]{43}=$/ };

export const isSignatureShaped = (encoding: SignatureEncoding, value: string): boolean => SIGNATURE_SHAPE[encoding].test(value);

export const hmacDigest = (secret: string, parts: readonly (string | Uint8Array)[], encoding: SignatureEncoding): string => {
  const mac = createHmac("sha256", secret);
  for (const part of parts) mac.update(part);
  return mac.digest(encoding);
};

/** Constant-time. Hex is case-insensitive, base64 is not. */
export const sameSignature = (encoding: SignatureEncoding, expected: string, supplied: string): boolean =>
  sameText(expected, encoding === "hex" ? supplied.toLowerCase() : supplied);

/** Constant-time over SHA-256 of both sides, so neither the content nor the length of a configured token shows in the timing. */
export const sameSecret = (a: string, b: string): boolean =>
  sameText(createHash("sha256").update(a, "utf8").digest("hex"), createHash("sha256").update(b, "utf8").digest("hex"));

/** A decimal amount to minor units through the spec's string arithmetic. Numbers are read by their shortest decimal form. */
export function minorOf(v: unknown, code: string | undefined): number | undefined {
  if (!code) return undefined;
  const amount = toMinor(typeof v === "number" ? String(v) : text(v, 32), code);
  return minor(amount) ? amount : undefined;
}

/** Money from an integer minor-unit field if the payload has one, else a decimal field in `code`. */
export function moneyFrom(o: Obj | undefined, code: string | undefined, decimal: readonly string[], cents: readonly string[]): number | undefined {
  const exact = pick(o, ...cents);
  if (minor(exact)) return exact;
  const dec = pick(o, ...decimal);
  return dec === undefined ? undefined : minorOf(dec, code);
}

export const count = (v: unknown): number | undefined =>
  Array.isArray(v) ? v.length : object(v) ? Object.keys(v as Obj).length : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

export const flag = (v: unknown): boolean | undefined => v === true || v === "true" ? true : v === false || v === "false" ? false : undefined;

export const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const email = (v: unknown): string | undefined => {
  const s = text(v, 320);
  return s && EMAIL_SHAPE.test(s) ? s : undefined;
};

export type Identity = { userId?: string; traits: { email?: string; phone?: string; first_name?: string; last_name?: string } };

/** Raw identity data for `traits` only. `person` is the customer or member object, `flat` the record that may carry the same fields at its top level. */
export function identityOf(person: Obj | undefined, flat?: Obj): Identity {
  const read = (...names: string[]) => pick(person, ...names) ?? pick(flat, ...names);
  return {
    userId: id(pick(person, "external_id", "externalId", "id", "customer_id", "customerId")) ?? id(pick(flat, "customer_id", "customerId", "external_id", "externalId")),
    traits: traits({
      email: email(read("email", "email_address", "emailAddress")),
      phone: text(read("phone", "phone_number", "phoneNumber"), 40),
      first_name: text(read("first_name", "firstName"), 100),
      last_name: text(read("last_name", "lastName"), 100),
    }),
  };
}
