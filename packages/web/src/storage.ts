import type { BrowserLikeWindow, StorageLike } from "./types.ts";

export function uuid(): string {
  const c = globalThis.crypto;
  if (typeof c.randomUUID === "function") return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 15) | 64;
  b[8] = (b[8]! & 63) | 128;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Runs `fn` and swallows the throw. Safari private mode, sandboxed iframes and blocked storage all throw on access. */
export function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/** A browser may disallow removal while still permitting a non-replayable empty value. */
export function clearStored(storage: StorageLike | undefined, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    attempt(() => storage?.setItem(key, ""));
  }
}

export function readCookie(cookie: string, name: string): string | undefined {
  for (const part of cookie.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return attempt(() => decodeURIComponent(part.slice(i + 1).trim()));
  }
  return undefined;
}

export interface StoreOptions {
  key?: string;
  cookieDomain?: string;
  cookieMaxAgeDays?: number;
}

export interface FirstPartyStore {
  read(): string | undefined;
  /** Writes the value to localStorage and the cookie. `cookieValue` replaces it in the cookie when the value is too large for one. */
  write(value: string, cookieValue?: string): void;
  clear(): void;
}

const MAX_COOKIE_CHARS = 3800;

/**
 * One value in a first-party cookie, mirrored to localStorage, with memory as the last resort.
 * Safari ITP caps script-set cookies at 7 days. Reading either copy and writing both lets each copy restore the other.
 */
export function createFirstPartyStore(win: BrowserLikeWindow, opts: StoreOptions = {}): FirstPartyStore {
  const key = opts.key ?? "_awc";
  const doc = win.document;
  const ls = attempt(() => win.localStorage);
  const tail = (maxAge: number) =>
    `; Path=/; Max-Age=${maxAge}; SameSite=Lax${opts.cookieDomain ? `; Domain=${opts.cookieDomain}` : ""}${win.location.protocol === "https:" ? "; Secure" : ""}`;
  const setCookie = (v: string, maxAge: number) => attempt(() => doc && (doc.cookie = `${key}=${v}${tail(maxAge)}`));
  let mem: string | undefined;
  return {
    read: () => attempt(() => ls?.getItem(key) ?? undefined) ?? attempt(() => doc && readCookie(doc.cookie, key)) ?? mem,
    write(value, cookieValue = value) {
      mem = value;
      attempt(() => ls?.setItem(key, value));
      const v = encodeURIComponent(value);
      setCookie(v.length <= MAX_COOKIE_CHARS ? v : encodeURIComponent(cookieValue), Math.round((opts.cookieMaxAgeDays ?? 365) * 86400));
    },
    clear() {
      mem = undefined;
      clearStored(ls, key);
      setCookie("", 0);
    },
  };
}
