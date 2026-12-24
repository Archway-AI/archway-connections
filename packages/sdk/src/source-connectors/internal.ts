import { timingSafeEqual } from "node:crypto";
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
