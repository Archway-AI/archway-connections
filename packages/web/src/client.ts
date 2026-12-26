import { captureTouch, clean, CLICK_ID_KEYS, mergeTouches, parseUrl, readAdCookies, stripClickIdParams } from "./attribution.ts";
import type { ConsentAdapter } from "./consent.ts";
import { attempt, createFirstPartyStore, uuid } from "./storage.ts";
import type { FirstPartyStore } from "./storage.ts";
import type { Attribution, BrowserLikeWindow, ClientStats, ConsentScope, ConsentState, Touch, WireEvent } from "./types.ts";

export const LIBRARY_NAME = "@archwayai/connections-web";
export const LIBRARY_VERSION = "0.1.0";

export interface ConnectionsWebOptions {
  writeKey: string;
  /** Collector base URL: `https://collect.example.com`, or a same-origin edge proxy path such as `/collect`. */
  endpoint: string;
  batchPath?: string;
  window?: BrowserLikeWindow;
  fetch?: typeof fetch;
  /** Fail closed: while consent is `unknown`, events wait in memory and never reach the network. Default true. */
  requireConsent?: boolean;
  consent?: ConsentAdapter;
  /** Send a `consent_updated` event each time consent resolves to `analytics` or `marketing`. */
  emitConsentEvent?: boolean;
  storageKey?: string;
  cookieDomain?: string;
  cookieMaxAgeDays?: number;
  attributionWindowDays?: number;
  maxBatchSize?: number;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  maxPendingConsent?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  /** Upper bound for one retry wait, including a server `Retry-After`. */
  retryMaxMs?: number;
  /**
   * `sendBeacon` cannot set headers, so a beacon carries the write key in its JSON body (never the URL).
   * Off by default. Unload delivery then uses `fetch` with `keepalive` and the `X-Write-Key` header only.
   */
  allowBeaconFallback?: boolean;
  /** Beacon target. Setting it turns the beacon fallback on. */
  beaconUrl?: string;
  autoPageViews?: boolean;
  onError?: (error: { code: "rejected" | "failed" | "invalid"; status?: number; message: string }) => void;
  now?: () => Date;
}

export interface PageInput {
  name?: string;
  category?: string;
  properties?: Record<string, unknown>;
}

export interface EventOptions {
  eventId?: string;
  occurredAt?: Date | string;
}

export interface OrderItem {
  item_id: string;
  quantity?: number;
  price_minor?: number;
  name?: string;
  sku?: string;
  variant_id?: string;
  category?: string;
  brand?: string;
}

export interface OrderInput {
  orderId: string;
  /** ISO 4217 code such as `USD`. */
  currency: string;
  /** Integer minor units: cents for USD, yen for JPY. */
  valueMinor: number;
  items?: OrderItem[];
  coupon?: string;
  shippingMinor?: number;
  taxMinor?: number;
  properties?: Record<string, unknown>;
}

interface Persisted {
  id: string;
  uid?: string;
  first?: Touch;
  last?: Touch;
}

const TRAIT_KEYS = "email,phone,first_name,last_name,city,region,postal_code,country,birthdate,gender".split(",");
const KEEPALIVE_BUDGET = 60_000;
const isMinor = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;

/** `Retry-After` in delta-seconds or as an HTTP date. */
function retryAfterMs(header: string | null | undefined, nowMs: number): number | undefined {
  if (!header) return undefined;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - nowMs;
  return ms >= 0 ? ms : undefined;
}

function resolveEndpoint(endpoint: string, path: string, base: string): string {
  const u = parseUrl(endpoint, base);
  if (!u || u.username || u.password || u.search || !(u.protocol === "https:" || (u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)))) {
    throw new TypeError("invalid endpoint");
  }
  return u.origin + u.pathname.replace(/\/+$/, "") + path;
}

/** Only known click ids reach the wire: the collector refuses an event with an unknown `click_ids` key. */
function pickClickIds(ids: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of CLICK_ID_KEYS) {
    const v = clean(ids[k], 512);
    if (v) out[k] = v;
  }
  return out;
}

function mapTraits(traits: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(traits)) {
    if (TRAIT_KEYS.includes(k)) {
      const s = clean(v, 320);
      if (s) out[k] = s;
    } else if (v === null || typeof v === "number" || typeof v === "boolean") extra[k.slice(0, 64)] = v;
    else if (typeof v === "string") extra[k.slice(0, 64)] = v.slice(0, 1024);
  }
  if (Object.keys(extra).length) out.extra = extra;
  return out;
}

export class ConnectionsWebClient {
  protected readonly win: BrowserLikeWindow;
  private readonly url: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly store: FirstPartyStore;
  private readonly cfg: { batch: number; flushMs: number; maxQ: number; maxP: number; retries: number; baseMs: number; maxMs: number; winDays: number };
  private state: Persisted;
  private traits: Record<string, unknown> = {};
  protected consent: ConsentState = { scope: "unknown", source: "default" };
  private consentGen = 0;
  private queue: WireEvent[] = [];
  private pending: WireEvent[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private inflight?: Promise<void>;
  private lastPage?: string;
  private cleanups: (() => void)[] = [];
  private destroyed = false;
  private readonly counts = { sent: 0, rejected: 0, failedBatches: 0, retries: 0, droppedByConsent: 0, droppedOverflow: 0 };

  private readonly opts: ConnectionsWebOptions;
  protected endDeviceSession?(): void;
  protected onCapture?(event: WireEvent): void;

  constructor(opts: ConnectionsWebOptions) {
    this.opts = opts;
    const win = (this.win = opts.window ?? (globalThis as unknown as BrowserLikeWindow));
    if (!win.location) throw new TypeError("window required");
    if (!opts.writeKey?.trim()) throw new TypeError("writeKey required");
    this.url = resolveEndpoint(opts.endpoint, opts.batchPath ?? "/v1/batch", win.location.href);
    this.fetchImpl = opts.fetch ?? (typeof fetch === "function" ? fetch.bind(globalThis) : undefined);
    this.cfg = {
      batch: Math.min(Math.max(opts.maxBatchSize ?? 20, 1), 100),
      flushMs: opts.flushIntervalMs ?? 5000,
      maxQ: opts.maxQueueSize ?? 200,
      maxP: opts.maxPendingConsent ?? 100,
      retries: opts.maxRetries ?? 3,
      baseMs: opts.retryBaseMs ?? 500,
      maxMs: opts.retryMaxMs ?? 30_000,
      winDays: opts.attributionWindowDays ?? 90,
    };
    this.store = createFirstPartyStore(win, { key: opts.storageKey, cookieDomain: opts.cookieDomain, cookieMaxAgeDays: opts.cookieMaxAgeDays });
    const saved = attempt(() => JSON.parse(this.store.read() ?? "") as Persisted);
    this.state = saved && typeof saved.id === "string" && /^[\w-]{8,64}$/.test(saved.id) ? saved : { id: uuid() };
    this.captureAttribution();

    const doc = win.document;
    const onHide = () => void this.flush({ useBeacon: true });
    const onVisibility = () => doc?.visibilityState === "hidden" && onHide();
    doc?.addEventListener?.("visibilitychange", onVisibility);
    win.addEventListener?.("pagehide", onHide);
    this.cleanups.push(() => {
      doc?.removeEventListener?.("visibilitychange", onVisibility);
      win.removeEventListener?.("pagehide", onHide);
    });
    if (opts.requireConsent === false) this.persist();
    if (opts.consent) this.cleanups.push(opts.consent.start(win, (s) => this.applyConsent(s)));
    if (opts.autoPageViews) this.enableAutoPageViews();
  }

  page(input: PageInput = {}): string | undefined {
    this.captureAttribution();
    this.lastPage = this.win.location.href;
    const props = { ...input.properties, ...(input.name ? { name: input.name } : {}), ...(input.category ? { category: input.category } : {}) };
    return this.capture("page", "page_view", props);
  }

  track(eventName: string, properties?: Record<string, unknown>, opts?: EventOptions): string | undefined {
    const name = clean(eventName, 128);
    return name ? this.capture("track", name, properties, opts) : this.invalid("eventName required");
  }

  identify(userId: string, traits: Record<string, unknown> = {}): string | undefined {
    const uid = clean(userId, 128);
    if (!uid) return this.invalid("userId required");
    if (this.consent.scope === "denied") return this.capture("identify", "identify");
    if (this.state.uid && this.state.uid !== uid) {
      this.endDeviceSession?.();
      this.traits = {};
    }
    this.state.uid = uid;
    this.traits = { ...this.traits, ...traits };
    this.persist();
    return this.capture("identify", "identify", undefined, undefined, mapTraits(this.traits));
  }

  order(input: OrderInput): string | undefined {
    const orderId = clean(input.orderId, 128);
    const currency = input.currency?.trim().toUpperCase();
    if (!orderId || !/^[A-Z]{3}$/.test(currency ?? "") || !isMinor(input.valueMinor) || !isMinor(input.shippingMinor ?? 0) || !isMinor(input.taxMinor ?? 0)) {
      return this.invalid("invalid order");
    }
    for (const item of input.items ?? []) {
      if (!clean(item?.item_id, 128) || (item.price_minor !== undefined && !isMinor(item.price_minor)) || (item.quantity !== undefined && !(isMinor(item.quantity) && item.quantity > 0))) {
        return this.invalid("invalid order item");
      }
    }
    const props: Record<string, unknown> = { ...input.properties, order_id: orderId, currency, value_minor: input.valueMinor };
    if (input.items) props.items = input.items;
    if (input.coupon) props.coupon = input.coupon;
    if (input.shippingMinor !== undefined) props.shipping_minor = input.shippingMinor;
    if (input.taxMinor !== undefined) props.tax_minor = input.taxMinor;
    // The server SDK derives the same id, so a browser purchase and a server purchase deduplicate.
    const eventId = /^[A-Za-z0-9_.:-]{1,119}$/.test(orderId) ? `purchase_${orderId}` : undefined;
    return this.capture("track", "purchase", props, { eventId });
  }

  setConsent(scope: ConsentScope, source = "manual"): void {
    this.applyConsent({ scope, source });
  }

  getAnonymousId(): string {
    return this.state.id;
  }

  getAttribution(): Attribution {
    return { first: this.state.first, last: this.state.last, cookies: readAdCookies(attempt(() => this.win.document?.cookie) ?? "") };
  }

  /** Tracks the current page, then one `page_view` per `pushState`, `replaceState` or `popstate` that changes the URL. */
  enableAutoPageViews(): () => void {
    const h = this.win.history;
    let live = true;
    const onNav = () => live && !this.destroyed && this.win.location.href !== this.lastPage && this.page();
    const restore: (() => void)[] = [];
    if (h) {
      for (const key of ["pushState", "replaceState"] as const) {
        const orig = h[key];
        const wrapped = function (this: unknown, ...args: unknown[]) {
          const out = orig.apply(this, args);
          onNav();
          return out;
        };
        h[key] = wrapped;
        restore.push(() => h[key] === wrapped && (h[key] = orig));
      }
    }
    this.win.addEventListener?.("popstate", onNav);
    const stop = () => {
      live = false;
      for (const r of restore) r();
      this.win.removeEventListener?.("popstate", onNav);
    };
    this.cleanups.push(stop);
    onNav();
    return stop;
  }

  /** Logout: a new anonymous id, no user id, no traits. Consent stays as it is, so a denial survives. */
  reset(): void {
    this.endDeviceSession?.();
    this.state = { id: uuid(), first: this.state.first, last: this.state.last };
    this.traits = {};
    this.persist();
  }

  /**
   * Sends every queued event. `useBeacon` is the unload path: `fetch` with `keepalive` and the `X-Write-Key` header,
   * then `sendBeacon` only when `allowBeaconFallback` or `beaconUrl` is set. Events still waiting for consent never leave.
   */
  flush(opts: { useBeacon?: boolean } = {}): Promise<void> {
    this.clearTimer();
    if (opts.useBeacon) {
      this.unload();
      return Promise.resolve();
    }
    this.inflight ??= this.drain().finally(() => {
      this.inflight = undefined;
      this.schedule();
    });
    return this.inflight;
  }

  stats(): ClientStats {
    return { queued: this.queue.length, pendingConsent: this.pending.length, ...this.counts };
  }

  /** Stops timers, listeners, the CMP adapter and auto page views. Queued events are not sent; call `flush` first. */
  destroy(): void {
    this.destroyed = true;
    this.endDeviceSession?.();
    this.clearTimer();
    for (const c of this.cleanups.splice(0)) c();
  }

  private invalid(message: string): undefined {
    this.opts.onError?.({ code: "invalid", message });
    return undefined;
  }

  private captureAttribution(): void {
    const loc = this.win.location;
    const touch = captureTouch(loc.href, this.win.document?.referrer, loc.hostname, this.now().toISOString());
    Object.assign(this.state, mergeTouches(this.state, touch, this.now().getTime(), this.cfg.winDays));
    if (touch) this.persist();
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  private persist(): void {
    const s = this.consent.scope;
    if (s === "analytics" || s === "marketing" || (s === "unknown" && this.opts.requireConsent === false)) {
      const { id, uid } = this.state;
      this.store.write(JSON.stringify(this.state), JSON.stringify({ id, uid }));
    }
  }

  private clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private trimCap(list: WireEvent[], max: number): void {
    const over = list.length - max;
    if (over > 0) {
      list.splice(0, over);
      this.counts.droppedOverflow += over;
    }
  }

  protected applyConsent(next: ConsentState): void {
    if (this.destroyed) return;
    const gpc = this.win.navigator?.globalPrivacyControl === true;
    const prev = this.consent.scope;
    const scope = gpc && next.scope === "marketing" ? "analytics" : next.scope;
    this.consent = { ...next, scope };
    if (scope === "denied") {
      this.consentGen++;
      this.clearTimer();
      this.counts.droppedByConsent += this.pending.length + this.queue.length;
      this.pending = [];
      this.queue = [];
      this.store.clear();
      this.traits = {};
      this.state = { id: uuid() };
      return;
    }
    if (scope === "unknown" && this.opts.requireConsent !== false) {
      this.clearTimer();
      if (this.queue.length) {
        this.pending.push(...this.queue.splice(0));
        this.trimCap(this.pending, this.cfg.maxP);
      }
      return;
    }
    this.persist();
    if (this.queue.length) this.queue = this.filterForSend(this.queue);
    for (const ev of this.pending.splice(0)) this.enqueue(ev);
    if (this.opts.emitConsentEvent && scope !== prev && scope !== "unknown") this.capture("consent", "consent_updated");
  }

  private capture(type: WireEvent["type"], name: string, properties?: Record<string, unknown>, opts: EventOptions = {}, traits?: Record<string, unknown>): string | undefined {
    if (this.destroyed) return undefined;
    if (this.consent.scope === "denied") return void this.counts.droppedByConsent++;
    const props = attempt(() => JSON.parse(JSON.stringify(properties ?? {})) as Record<string, unknown>);
    if (!props) return this.invalid("invalid properties");
    const win = this.win;
    const doc = win.document;
    const href = win.location.href;
    const at = opts.occurredAt instanceof Date ? opts.occurredAt.toISOString() : (clean(opts.occurredAt, 64) ?? this.now().toISOString());
    const { first, last, cookies } = this.getAttribution();
    const utm = last?.utm ?? first?.utm ?? {};
    const ev: WireEvent = {
      event_id: (opts.eventId && /^[A-Za-z0-9][\w.:-]{7,127}$/.test(opts.eventId) && opts.eventId) || uuid(),
      type,
      event_name: name,
      occurred_at: at,
      source: "web",
      identity: { instance_id: this.state.id, ...(this.state.uid ? { user_id: this.state.uid } : {}) },
      ...(traits ? { traits } : {}),
      context: {
        page_url: clean(href, 2048),
        page_path: clean(parseUrl(href)?.pathname),
        title: clean(doc?.title, 512),
        referrer: clean(doc?.referrer, 2048),
        click_ids: { ...pickClickIds({ ...first?.click_ids, ...last?.click_ids }), ...cookies },
        ...(Object.keys(utm).length
          ? { campaign: { source: utm.source, medium: utm.medium, name: utm.campaign, term: utm.term, content: utm.content } }
          : {}),
        library: { name: LIBRARY_NAME, version: LIBRARY_VERSION },
      },
      ...(Object.keys(props).length ? { properties: props } : {}),
    };
    const scope = this.consent.scope;
    if (scope === "unknown" && this.opts.requireConsent !== false) {
      this.pending.push(ev);
      this.trimCap(this.pending, this.cfg.maxP);
    } else {
      if (scope === "marketing") this.onCapture?.(ev);
      this.enqueue(ev);
    }
    return ev.event_id;
  }

  /** Stamps active consent and trims identifiers and URL click-id parameters it forbids. Returns null on denial. */
  private stampAndTrim(ev: WireEvent): WireEvent | null {
    const { scope, source, ...purposes } = this.consent;
    if (scope === "denied" || (scope === "unknown" && this.opts.requireConsent !== false)) return null;
    const { li_fat_id, ...ids } = ev.context.click_ids as Record<string, string>;
    ev.consent = { ...purposes, scope, source, ...(this.win.navigator?.globalPrivacyControl ? { gpc: true } : {}) };
    ev.context.click_ids = scope === "marketing" ? ids : scope === "analytics" && ids.ga ? { ga: ids.ga } : {};
    if (scope === "marketing") {
      if (li_fat_id) ev.properties = { li_fat_id, ...ev.properties };
    } else {
      for (const k of ["page_url", "referrer"] as const) if (typeof ev.context[k] === "string") ev.context[k] = stripClickIdParams(ev.context[k]);
      if (ev.properties && "li_fat_id" in ev.properties) {
        const { li_fat_id: _, ...rest } = ev.properties;
        ev.properties = Object.keys(rest).length ? rest : undefined;
      }
    }
    return ev;
  }

  private filterForSend(batch: WireEvent[]): WireEvent[] {
    const kept: WireEvent[] = [];
    for (const ev of batch) {
      const trimmed = this.stampAndTrim(ev);
      if (trimmed) kept.push(trimmed);
      else this.counts.droppedByConsent++;
    }
    return kept;
  }

  private enqueue(ev: WireEvent): void {
    const ready = this.stampAndTrim(ev);
    if (!ready) return void this.counts.droppedByConsent++;
    this.queue.push(ready);
    this.trimCap(this.queue, this.cfg.maxQ);
    if (this.queue.length >= this.cfg.batch) void this.flush();
    else this.schedule();
  }

  private schedule(): void {
    if (!this.timer && this.queue.length && !this.destroyed && !this.inflight) {
      this.timer = setTimeout(() => void this.flush(), this.cfg.flushMs);
    }
  }

  private requeue(batch: WireEvent[], gen?: number): void {
    if (gen !== undefined && this.consentGen !== gen) return void (this.counts.droppedByConsent += batch.length);
    const allowed = this.filterForSend(batch);
    if (!allowed.length) return;
    this.queue.unshift(...allowed);
    this.trimCap(this.queue, this.cfg.maxQ);
    this.schedule();
  }

  private body(batch: WireEvent[], withKey = false): string {
    return JSON.stringify({ batch, sent_at: this.now().toISOString(), ...(withKey ? { writeKey: this.opts.writeKey } : {}) });
  }

  private request(body: string, keepalive = false): Promise<Response> {
    if (!this.fetchImpl) return Promise.reject(new Error("fetch is unavailable"));
    return this.fetchImpl(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Write-Key": this.opts.writeKey },
      body,
      keepalive,
      credentials: "omit",
    });
  }

  /** True when the batch is done (accepted or refused for good). False when it should go back on the queue. */
  private settle(batch: WireEvent[], res: Response | undefined): boolean {
    if (res?.ok) {
      this.counts.sent += batch.length;
      return true;
    }
    if (res && res.status !== 408 && res.status !== 429 && res.status < 500) {
      this.counts.rejected += batch.length;
      this.opts.onError?.({ code: "rejected", status: res.status, message: `batch refused (${batch.length})` });
      return true;
    }
    return false;
  }

  private async drain(): Promise<void> {
    while (this.queue.length && !this.destroyed) {
      const gen = this.consentGen;
      let batch = this.filterForSend(this.queue.splice(0, this.cfg.batch));
      if (!batch.length) continue;
      const aborted = () => {
        if (this.consentGen === gen) return false;
        this.counts.droppedByConsent += batch.length;
        return true;
      };
      for (let attempt = 0; ; attempt++) {
        if (attempt > 0) {
          if (aborted()) break;
          batch = this.filterForSend(batch);
          if (!batch.length || this.destroyed) break;
        }
        const res = await this.request(this.body(batch)).catch(() => undefined);
        if (this.settle(batch, res) || aborted()) break;
        if (attempt >= this.cfg.retries) {
          this.counts.failedBatches++;
          this.requeue(batch, gen);
          this.opts.onError?.({ code: "failed", status: res?.status, message: `batch failed (${batch.length})` });
          return;
        }
        this.counts.retries++;
        const wait = retryAfterMs(res?.headers.get("retry-after"), this.now().getTime()) ?? this.cfg.baseMs * 2 ** attempt * (0.5 + Math.random() / 2);
        await new Promise((r) => setTimeout(r, Math.min(wait, this.cfg.maxMs)));
      }
    }
  }

  private unload(): void {
    const nav = this.win.navigator;
    const beaconUrl = this.opts.beaconUrl ?? (this.opts.allowBeaconFallback ? this.url : undefined);
    let budget = KEEPALIVE_BUDGET;
    while (this.queue.length) {
      const gen = this.consentGen;
      const batch = this.filterForSend(this.queue.splice(0, this.cfg.batch));
      if (!batch.length) continue;
      const body = this.body(batch);
      const size = new TextEncoder().encode(body).length;
      if (this.fetchImpl && size <= budget) {
        budget -= size;
        this.request(body, true).then(
          (res) => this.settle(batch, res) || this.requeue(batch, gen),
          () => this.requeue(batch, gen),
        );
      } else if (beaconUrl && attempt(() => nav?.sendBeacon?.(beaconUrl, new Blob([this.body(batch, true)], { type: "text/plain" })))) {
        this.counts.sent += batch.length;
      } else {
        this.requeue(batch, gen);
        return;
      }
    }
  }
}

export function createConnectionsWebClient(opts: ConnectionsWebOptions): ConnectionsWebClient {
  return new ConnectionsWebClient(opts);
}
