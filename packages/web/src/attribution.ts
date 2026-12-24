import { attempt, readCookie } from "./storage.ts";
import type { AdCookieKey, Attribution, ClickIdKey, Touch, UtmKey } from "./types.ts";

export const CLICK_ID_KEYS: readonly ClickIdKey[] = ["gclid", "gbraid", "wbraid", "fbclid", "ttclid", "msclkid", "li_fat_id", "rdt_cid", "twclid"];
const UTM_KEYS: readonly UtmKey[] = ["source", "medium", "campaign", "term", "content"];
const AD_COOKIES: readonly [AdCookieKey, string][] = [["fbp", "_fbp"], ["fbc", "_fbc"], ["ga", "_ga"]];

/** Strips control characters and lone surrogates, trims, and caps the length. Empty results become undefined. */
export function clean(value: unknown, max = 256): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/[\p{Cc}\p{Cs}]/gu, "").trim().slice(0, max) || undefined;
}

export const parseUrl = (s: string, base?: string): URL | undefined => attempt(() => new URL(s, base));
const bareHost = (host: string) => host.toLowerCase().replace(/^www\./, "");

function externalOrigin(referrer: string | undefined, hostname: string): string | undefined {
  const u = referrer ? parseUrl(referrer) : undefined;
  return u && /^https?:$/.test(u.protocol) && bareHost(u.hostname) !== bareHost(hostname) ? u.origin : undefined;
}

/** The touch this page view carries, or undefined for a direct or internal visit. */
export function captureTouch(href: string, referrer: string | undefined, hostname: string, at: string): Touch | undefined {
  const url = parseUrl(href);
  if (!url) return undefined;
  const click_ids: Touch["click_ids"] = {};
  const utm: Touch["utm"] = {};
  for (const k of CLICK_ID_KEYS) {
    const v = clean(url.searchParams.get(k), 512);
    if (v) click_ids[k] = v;
  }
  for (const k of UTM_KEYS) {
    const v = clean(url.searchParams.get(`utm_${k}`));
    if (v) utm[k] = v;
  }
  const referrer_origin = externalOrigin(referrer, hostname);
  if (!referrer_origin && !Object.keys(click_ids).length && !Object.keys(utm).length) return undefined;
  return { at, click_ids, utm, landing_path: clean(url.pathname), ...(referrer_origin ? { referrer_origin } : {}) };
}

/** First touch holds until it ages out of the window. Last touch is the newest touch inside the window. */
export function mergeTouches(prev: Pick<Attribution, "first" | "last">, touch: Touch | undefined, nowMs: number, windowDays: number): Pick<Attribution, "first" | "last"> {
  // Stored touches come from a cookie, so a malformed one is dropped rather than trusted.
  const live = (t?: Touch) => (t?.click_ids && typeof t.click_ids === "object" && t.utm && typeof t.utm === "object" && nowMs - Date.parse(t.at) < windowDays * 86_400_000 ? t : undefined);
  return { first: live(prev.first) ?? touch, last: touch ?? live(prev.last) };
}

export function readAdCookies(cookie: string): Attribution["cookies"] {
  const out: Attribution["cookies"] = {};
  for (const [k, name] of AD_COOKIES) {
    const v = clean(readCookie(cookie, name), 512);
    if (v) out[k] = v;
  }
  return out;
}
