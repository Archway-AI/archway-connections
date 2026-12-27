import { attempt } from "./storage.ts";
import type { BrowserLikeWindow, ConsentPurposes, ConsentScope, ConsentState, PurposeState } from "./types.ts";

/**
 * A CMP bridge. `start` emits the current state if the CMP has one, emits again on every change, and returns a stop function.
 * An adapter that cannot read a decision emits nothing, so the client stays at `unknown` and keeps events off the network.
 */
export interface ConsentAdapter {
  readonly name: string;
  start(win: BrowserLikeWindow, emit: (state: ConsentState) => void): () => void;
}

export interface AdapterOptions {
  /** Overrides the `consent.source` label on the wire. */
  source?: string;
}

type Reading = Omit<ConsentState, "source"> | undefined;
type Hook = (win: BrowserLikeWindow, run: () => void) => () => void;

function adapter(name: string, opts: AdapterOptions, events: string[], read: (win: BrowserLikeWindow) => Reading, hook?: Hook): ConsentAdapter {
  const source = opts.source ?? name;
  return {
    name,
    start(win, emit) {
      let live = true;
      const run = () => {
        const r = live ? attempt(() => read(win)) : undefined;
        if (r) emit({ ...r, source });
      };
      const targets = [win, win.document];
      for (const e of events) for (const t of targets) t?.addEventListener?.(e, run);
      const unhook = attempt(() => hook?.(win, run));
      run();
      return () => {
        live = false;
        for (const e of events) for (const t of targets) t?.removeEventListener?.(e, run);
        unhook?.();
      };
    },
  };
}

/** Wraps `obj[key]` so `run` follows every call. Unwrapping restores the original only if nobody wrapped it after us. */
function wrap(obj: Record<string, unknown>, key: string, run: () => void): () => void {
  const prev = obj[key];
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const out = typeof prev === "function" ? prev.apply(this, args) : undefined;
    run();
    return out;
  };
  obj[key] = wrapped;
  return () => {
    if (obj[key] === wrapped) obj[key] = prev;
  };
}

/** Mirrors `scopeFromPurposes` in `@archwayai/connections-spec`, so the client and the collector agree. */
export function scopeFromPurposes(p: ConsentPurposes): ConsentScope {
  if (p.analytics_storage === "denied") return "denied";
  if (p.ad_storage === "granted" && p.ad_user_data === "granted" && p.analytics_storage !== "unknown" && (p.ad_personalization ?? "granted") === "granted") return "marketing";
  if (p.analytics_storage === "granted") return "analytics";
  const states = Object.values(p);
  return states.length && states.every((s) => s === "denied") ? "denied" : "unknown";
}

export interface OneTrustOptions extends AdapterOptions {
  analyticsCategory?: string;
  marketingCategory?: string;
}

function pairToState(analyticsOn: boolean, marketingOn: boolean, answered: boolean): Reading {
  if (!analyticsOn && !marketingOn && !answered) return { scope: "unknown" };
  const a: PurposeState = analyticsOn ? "granted" : "denied";
  const m: PurposeState = marketingOn ? "granted" : "denied";
  const p: ConsentPurposes = { analytics_storage: a, ad_storage: m, ad_user_data: m, ad_personalization: m };
  return { ...p, scope: scopeFromPurposes(p) };
}

/** OneTrust: reads `OnetrustActiveGroups`. Missing categories mean `denied` only after the banner was closed. */
export function createOneTrustAdapter(opts: OneTrustOptions = {}): ConsentAdapter {
  const analytics = opts.analyticsCategory ?? "C0002";
  const marketing = opts.marketingCategory ?? "C0004";
  return adapter(
    "onetrust",
    opts,
    ["OneTrustGroupsUpdated"],
    (w) => {
      const groups = w.OnetrustActiveGroups;
      if (typeof groups !== "string") return undefined;
      const has = groups.split(",").map((g) => g.trim());
      const ot = w.OneTrust as { IsAlertBoxClosed?: () => boolean } | undefined;
      const closed = ot?.IsAlertBoxClosed?.() ?? /(^|;\s*)OptanonAlertBoxClosed=/.test(w.document?.cookie ?? "");
      return pairToState(has.includes(analytics), has.includes(marketing), closed);
    },
    (w, run) => {
      (w.OneTrust as { OnConsentChanged?: (cb: () => void) => void } | undefined)?.OnConsentChanged?.(run);
      return wrap(w, "OptanonWrapper", run);
    },
  );
}

/** Cookiebot: reads `Cookiebot.consent.statistics` and `.marketing`. No grant means `denied` only after the visitor answered. */
export function createCookiebotAdapter(opts: AdapterOptions = {}): ConsentAdapter {
  return adapter("cookiebot", opts, ["CookiebotOnAccept", "CookiebotOnDecline", "CookiebotOnConsentReady"], (w) => {
    const cb = w.Cookiebot as { consent?: { statistics?: boolean; marketing?: boolean }; hasResponse?: boolean } | undefined;
    const c = cb?.consent;
    if (!c) return undefined;
    return pairToState(Boolean(c.statistics), Boolean(c.marketing), Boolean(cb.hasResponse));
  });
}

const PURPOSES = ["analytics_storage", "ad_storage", "ad_user_data", "ad_personalization"] as const;

export interface GoogleConsentModeOptions extends AdapterOptions {
  /** Visitor ISO-3166 region code (for example `US` or `US-CA`) used to evaluate regional `default` commands. */
  region?: string;
}

const REGION_CODE = /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/;

function regionRank(regions: readonly unknown[], visitor: string, isDeny: boolean): number {
  const hasSub = visitor.includes("-");
  const c = visitor.split("-", 1)[0]!;
  let best = -1;
  for (const r of regions) {
    if (typeof r !== "string") continue;
    const code = r.trim().toUpperCase();
    if (!REGION_CODE.test(code)) continue;
    if (code === visitor) best = Math.max(best, code.includes("-") ? 2 : 1);
    else if (code === c) best = Math.max(best, 1);
    else if (!hasSub && isDeny && code.startsWith(`${c}-`)) best = Math.max(best, 2);
  }
  return best;
}

/**
 * Google Consent Mode v2: replays `gtag("consent", "default" | "update", {...})` commands from `dataLayer` and follows new pushes.
 * A denial that only a `default` command states is the pre-banner state, so it reads as `unknown`, not `denied`.
 * With a valid `opts.region` (`XX` or `XX-YY`), more specific regional `default` matches (subregion > country > global) win regardless of order;
 * a country-only code still fails closed on `<country>-*` denials while ignoring `<country>-*` grants.
 * Without a valid `opts.region`, regional denials fail closed over global grants while regional grants are ignored; `update` resolves only the purposes it names.
 */
export function createGoogleConsentModeAdapter(opts: GoogleConsentModeOptions = {}): ConsentAdapter {
  const rawVisitor = opts.region?.trim().toUpperCase();
  const visitor = rawVisitor && REGION_CODE.test(rawVisitor) ? rawVisitor : undefined;
  return adapter(
    "google_consent_mode",
    opts,
    [],
    (w) => {
      const def: ConsentPurposes = {};
      const rank: Partial<Record<(typeof PURPOSES)[number], number>> = {};
      const upd: ConsentPurposes = {};
      let updated = false;
      let sawRegional = false;
      for (const entry of Array.isArray(w.dataLayer) ? (w.dataLayer as unknown[]) : []) {
        const e = entry as ArrayLike<unknown> | null;
        const cmd = e?.[1];
        const v = e?.[2] as Record<string, unknown> | undefined;
        if (e?.[0] !== "consent" || (cmd !== "default" && cmd !== "update") || !v || typeof v !== "object") continue;
        if (cmd === "update") {
          for (const k of PURPOSES) {
            if (v[k] === "granted" || v[k] === "denied") {
              upd[k] = v[k] as PurposeState;
              updated = true;
            }
          }
          continue;
        }
        const regions = Array.isArray(v.region) ? v.region : typeof v.region === "string" ? [v.region] : undefined;
        if (regions) sawRegional = true;
        for (const k of PURPOSES) {
          const val = v[k];
          if (val !== "granted" && val !== "denied") continue;
          const isDeny = val === "denied";
          const r = !regions ? 0 : visitor ? regionRank(regions, visitor, isDeny) : isDeny ? 1 : -1;
          if (r >= (rank[k] ?? -1) && r >= 0) {
            def[k] = val;
            rank[k] = r;
          }
        }
      }
      const p: ConsentPurposes = { ...def, ...upd };
      if (!Object.keys(p).length) return sawRegional ? { scope: "unknown" } : undefined;
      const scope = scopeFromPurposes(p);
      return { ...p, scope: scope === "denied" && !updated ? "unknown" : scope };
    },
    (w, run) => {
      if (!Array.isArray(w.dataLayer)) w.dataLayer = [];
      return wrap(w.dataLayer as unknown as Record<string, unknown>, "push", run);
    },
  );
}

/** Shopify Customer Privacy API: `marketingAllowed()` and `analyticsProcessingAllowed()`, refreshed on `visitorConsentCollected`. */
export function createShopifyPrivacyAdapter(opts: AdapterOptions = {}): ConsentAdapter {
  return adapter("shopify", opts, ["visitorConsentCollected"], (w) => {
    const cp = (w.Shopify as { customerPrivacy?: Record<string, (() => unknown) | undefined> } | undefined)?.customerPrivacy;
    if (!cp) return undefined;
    const answered = cp.currentVisitorConsent?.() as { analytics?: string; marketing?: string } | undefined;
    const analyticsOn = cp.analyticsProcessingAllowed?.() === true;
    const marketingOn = cp.marketingAllowed?.() === true;
    const declined = answered?.analytics === "no" || answered?.marketing === "no";
    return pairToState(analyticsOn, marketingOn, declined);
  });
}

/** A fixed decision, for sites that resolve consent server-side or need no banner. */
export function createStaticConsentAdapter(scope: ConsentScope, opts: AdapterOptions = {}): ConsentAdapter {
  return adapter("static", opts, [], () => ({ scope }));
}
