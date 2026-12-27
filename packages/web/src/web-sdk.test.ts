import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import ts from "typescript";
import { parseEvent } from "@archwayai/connections-spec";
import {
  captureTouch,
  ConnectionsWebClient,
  createCookiebotAdapter,
  createGoogleConsentModeAdapter,
  createOneTrustAdapter,
  createShopifyPrivacyAdapter,
  createStaticConsentAdapter,
  mergeTouches,
} from "./index.ts";
import type { BrowserLikeWindow, ConnectionsWebOptions, ConsentAdapter, ConsentState, WireEvent } from "./index.ts";

const KEY = "wk_live_browser_key";
const LANDING = "https://shop.example.com/spring?gclid=G-1&fbclid=F-1&li_fat_id=L-1&utm_source=google&utm_medium=cpc&utm_campaign=spring&utm_term=shoes&utm_content=hero";

type Listener = (event?: unknown) => void;

class Target {
  private readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, fn: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }
  emit(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

class FakeDocument extends Target {
  title = "Spring sale";
  referrer = "";
  visibilityState = "visible";
  readonly jar = new Map<string, string>();
  readonly writes: string[] = [];
  get cookie(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  set cookie(raw: string) {
    this.writes.push(raw);
    const [pair = "", ...attrs] = raw.split(";");
    const i = pair.indexOf("=");
    const name = pair.slice(0, i).trim();
    if (attrs.some((a) => /^max-age=0$/i.test(a.trim()))) this.jar.delete(name);
    else this.jar.set(name, pair.slice(i + 1).trim());
  }
}

type FakeWindow = BrowserLikeWindow & Target & { document: FakeDocument; store: Map<string, string>; navigator: { sendBeacon?: (url: string, data?: unknown) => boolean; globalPrivacyControl?: boolean } };

function makeWindow(href = LANDING, extra: Record<string, unknown> = {}): FakeWindow {
  const store = new Map<string, string>();
  const u = new URL(href);
  const location = { href, hostname: u.hostname, protocol: u.protocol };
  const go = (url: unknown) => {
    if (url) location.href = new URL(String(url), location.href).href;
  };
  return Object.assign(new Target(), {
    location,
    document: new FakeDocument(),
    history: { pushState: (_s: unknown, _t: unknown, url?: unknown) => go(url), replaceState: (_s: unknown, _t: unknown, url?: unknown) => go(url) },
    navigator: {},
    store,
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    ...extra,
  }) as unknown as FakeWindow;
}

interface Call {
  url: string;
  init: RequestInit;
  body: { batch: WireEvent[]; sent_at: string };
}
type Reply = number | Error | (() => Response);

function fakeFetch(replies: Reply[] = []) {
  const calls: Call[] = [];
  const fn = async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init, body: JSON.parse(String(init.body)) });
    const r = replies.shift() ?? 202;
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r() : new Response("{}", { status: r });
  };
  return Object.assign(fn as typeof fetch, { calls });
}

const clients: ConnectionsWebClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.destroy();
});

function setup(opts: Partial<ConnectionsWebOptions> = {}, win: FakeWindow = makeWindow(), f = fakeFetch()) {
  const c = new ConnectionsWebClient({ writeKey: KEY, endpoint: "https://collect.example.com", window: win, fetch: f, retryBaseMs: 1, flushIntervalMs: 60_000, ...opts });
  clients.push(c);
  return { c, win, f, sent: () => f.calls.flatMap((x) => x.body.batch) };
}

/** Parses the event with the collector's own schema, so the wire format cannot drift from the server. */
function accepted(ev: WireEvent) {
  const r = parseEvent(ev);
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

describe("wire protocol", () => {
  it("posts a batch to /v1/batch with the write key in a header only, and the collector schema accepts every event", async () => {
    const { c, f, sent } = setup({ consent: createStaticConsentAdapter("marketing") });
    c.page();
    c.track("add_to_cart", { sku: "S-1" });
    await c.flush();
    assert.equal(f.calls.length, 1);
    const [call] = f.calls;
    assert.equal(call!.url, "https://collect.example.com/v1/batch");
    assert.ok(!call!.url.includes(KEY));
    assert.deepEqual(call!.init.headers, { "Content-Type": "application/json", "X-Write-Key": KEY });
    assert.equal(call!.init.credentials, "omit");
    const [page, track] = sent();
    const parsed = accepted(page!);
    assert.equal(page!.source, "web");
    assert.equal(parsed.event_name, "page_view");
    assert.equal(parsed.type, "page");
    assert.equal(parsed.identity.instance_id, c.getAnonymousId());
    assert.equal(parsed.context.page_path, "/spring");
    assert.equal(parsed.context.title, "Spring sale");
    assert.deepEqual(parsed.context.click_ids, { gclid: "G-1", fbclid: "F-1" });
    assert.deepEqual(parsed.context.campaign, { source: "google", medium: "cpc", name: "spring", term: "shoes", content: "hero" });
    assert.deepEqual(parsed.context.library, { name: "@archwayai/connections-web", version: "0.1.0" });
    assert.equal(parsed.consent.scope, "marketing");
    assert.equal(page!.consent?.source, "static");
    assert.equal(page!.properties?.li_fat_id, "L-1", "li_fat_id is not a spec click id, so it rides in properties");
    assert.equal(accepted(track!).properties.sku, "S-1");
    assert.match(page!.event_id, /^[0-9a-f-]{36}$/);
  });

  it("resolves a same-origin proxy path and refuses insecure or credentialed endpoints", async () => {
    const { c, f } = setup({ endpoint: "/collect/", consent: createStaticConsentAdapter("analytics") });
    c.track("signup");
    await c.flush();
    assert.equal(f.calls[0]!.url, "https://shop.example.com/collect/v1/batch");
    for (const endpoint of ["http://collect.example.com", "https://u:p@collect.example.com", "https://collect.example.com/?key=1"]) {
      assert.throws(() => setup({ endpoint }), TypeError);
    }
    assert.doesNotThrow(() => setup({ endpoint: "http://localhost:8787" }));
  });

  it("identify sets user_id on later events and maps traits to the spec shape", async () => {
    const { c, sent } = setup({ consent: createStaticConsentAdapter("analytics") });
    c.identify("user-7", { email: "a@example.com", plan: "pro", seats: 3 });
    c.track("report_viewed");
    await c.flush();
    const [identify, track] = sent();
    const parsed = accepted(identify!);
    assert.equal(parsed.identity.user_id, "user-7");
    assert.equal(parsed.traits.email, "a@example.com");
    assert.deepEqual(parsed.traits.extra, { plan: "pro", seats: 3 });
    assert.equal(track!.identity.user_id, "user-7");
    assert.equal(track!.traits, undefined, "traits ride only on identify");
  });

  it("order validates integer minor units and currency, and derives the server SDK's purchase id", async () => {
    const errors: string[] = [];
    const { c, sent } = setup({ consent: createStaticConsentAdapter("marketing"), onError: (e) => errors.push(e.message) });
    assert.equal(c.order({ orderId: "1001", currency: "usd", valueMinor: 12.5 }), undefined);
    assert.equal(c.order({ orderId: "1001", currency: "US", valueMinor: 1250 }), undefined);
    assert.equal(c.order({ orderId: "1001", currency: "USD", valueMinor: 1250, items: [{ item_id: "A", quantity: 0 }] }), undefined);
    assert.equal(c.order({ orderId: "", currency: "USD", valueMinor: 1250 }), undefined);
    assert.equal(errors.length, 4);
    const id = c.order({ orderId: "1001", currency: "usd", valueMinor: 1250, taxMinor: 100, items: [{ item_id: "A", quantity: 2, price_minor: 625 }] });
    assert.equal(id, "purchase_1001");
    await c.flush();
    const parsed = accepted(sent()[0]!);
    assert.equal(parsed.event_name, "purchase");
    assert.equal(parsed.properties.currency, "USD");
    assert.equal(parsed.properties.value_minor, 1250);
    assert.equal(parsed.properties.tax_minor, 100);
  });
});

describe("fail-closed consent", () => {
  it("keeps events off the network while consent is unknown, then releases them stamped with the resolved scope", async () => {
    const { c, f, sent } = setup({ emitConsentEvent: true });
    c.page();
    c.track("viewed_item");
    await c.flush();
    assert.equal(f.calls.length, 0);
    assert.equal(c.stats().pendingConsent, 2);
    c.setConsent("analytics", "banner");
    await c.flush();
    const events = sent();
    assert.deepEqual(events.map((e) => e.event_name), ["page_view", "viewed_item", "consent_updated"]);
    for (const e of events) {
      assert.deepEqual(e.consent, { scope: "analytics", source: "banner" });
      assert.deepEqual(e.context.click_ids, {}, "analytics consent carries no marketing click ids");
      assert.equal(e.properties?.li_fat_id, undefined);
      accepted(e);
    }
  });

  it("analytics consent keeps the _ga client id and drops ad cookies", async () => {
    const win = makeWindow();
    win.document.jar.set("_ga", "GA1.1.111.222");
    win.document.jar.set("_fbp", "fb.1.1.999");
    const { c, sent } = setup({ consent: createStaticConsentAdapter("analytics") }, win);
    c.page();
    await c.flush();
    assert.deepEqual(sent()[0]!.context.click_ids, { ga: "GA1.1.111.222" });
    assert.deepEqual(c.getAttribution().cookies, { ga: "GA1.1.111.222", fbp: "fb.1.1.999" });
  });

  it("denied clears pending events, drops later ones, and removes stored identifiers", async () => {
    const { c, f, win } = setup({ consent: createStaticConsentAdapter("analytics") });
    assert.ok(win.store.has("_awc"));
    c.setConsent("unknown");
    c.track("a");
    c.track("b");
    c.setConsent("denied", "banner");
    assert.equal(c.track("c"), undefined);
    await c.flush();
    assert.equal(f.calls.length, 0);
    assert.equal(c.stats().droppedByConsent, 3);
    assert.equal(c.stats().pendingConsent, 0);
    assert.equal(win.store.has("_awc"), false);
    assert.equal(win.document.jar.has("_awc"), false);
  });

  it("bounds the pending-consent buffer, dropping the oldest", () => {
    const { c } = setup({ maxPendingConsent: 3 });
    for (const n of ["e1", "e2", "e3", "e4", "e5"]) c.track(n);
    assert.equal(c.stats().pendingConsent, 3);
    assert.equal(c.stats().droppedOverflow, 2);
  });

  it("requireConsent: false sends at scope unknown with no identifiers", async () => {
    const { c, sent } = setup({ requireConsent: false });
    c.page();
    await c.flush();
    const [e] = sent();
    assert.equal(e!.consent?.scope, "unknown");
    assert.deepEqual(e!.context.click_ids, {});
  });

  it("Global Privacy Control caps marketing at analytics", async () => {
    const win = makeWindow();
    win.navigator.globalPrivacyControl = true;
    const { c, sent } = setup({ consent: createStaticConsentAdapter("marketing") }, win);
    c.page();
    await c.flush();
    assert.deepEqual(sent()[0]!.consent, { scope: "analytics", source: "static", gpc: true });
  });

  it("rechecks Global Privacy Control when flushing queued marketing events", async () => {
    const win = makeWindow();
    const { c, sent } = setup({ consent: createStaticConsentAdapter("marketing") }, win);
    c.page();
    win.navigator.globalPrivacyControl = true;
    await c.flush();
    assert.deepEqual(sent()[0]!.consent, { scope: "analytics", source: "static", gpc: true });
    assert.doesNotMatch(JSON.stringify(sent()[0]!.context), /gclid|fbclid/);
  });

  it("writes nothing to cookies or localStorage before consent", () => {
    const { c, win } = setup();
    c.page();
    c.identify("u1");
    assert.equal(win.store.size, 0);
    assert.equal(win.document.writes.length, 0);
  });
});

describe("first-party storage", () => {
  it("writes a SameSite=Lax Secure first-party cookie mirrored to localStorage", () => {
    const { c, win } = setup({ consent: createStaticConsentAdapter("analytics"), cookieDomain: ".example.com" });
    const write = win.document.writes.at(-1)!;
    assert.match(write, /^_awc=[^;]+; Path=\/; Max-Age=31536000; SameSite=Lax; Domain=\.example\.com; Secure$/);
    assert.equal(JSON.parse(win.store.get("_awc")!).id, c.getAnonymousId());
  });

  it("omits Secure on plain-http pages", () => {
    const { win } = setup({ consent: createStaticConsentAdapter("analytics"), endpoint: "http://localhost:8787" }, makeWindow("http://localhost:3000/"));
    assert.doesNotMatch(win.document.writes.at(-1)!, /Secure/);
  });

  it("recovers the anonymous id from localStorage when ITP expires the cookie, and from the cookie when storage is cleared", () => {
    const win = makeWindow();
    const first = setup({ consent: createStaticConsentAdapter("analytics") }, win).c.getAnonymousId();
    win.document.jar.clear();
    assert.equal(setup({ consent: createStaticConsentAdapter("analytics") }, win).c.getAnonymousId(), first);
    assert.ok(win.document.jar.has("_awc"), "the cookie is restored from localStorage");
    win.store.clear();
    assert.equal(setup({ consent: createStaticConsentAdapter("analytics") }, win).c.getAnonymousId(), first);
    assert.ok(win.store.has("_awc"), "localStorage is restored from the cookie");
  });

  it("falls back to memory when cookies and localStorage both throw", async () => {
    const win = makeWindow();
    const broken = () => {
      throw new Error("SecurityError");
    };
    Object.defineProperty(win.document, "cookie", { get: broken, set: broken });
    Object.defineProperty(win, "localStorage", { get: broken });
    const { c, sent } = setup({ consent: createStaticConsentAdapter("analytics") }, win);
    const id = c.getAnonymousId();
    c.track("works");
    await c.flush();
    assert.equal(sent()[0]!.identity.instance_id, id);
  });

  it("survives a malformed stored value and never sends an unknown click id", async () => {
    const win = makeWindow("https://shop.example.com/");
    const now = new Date().toISOString();
    win.store.set("_awc", JSON.stringify({ id: "abcdefgh-1234", first: { at: now, click_ids: { gclid: "ok", foo: "x" }, utm: {} }, last: { at: now, click_ids: "gclid", utm: 1 } }));
    const { c, sent } = setup({ consent: createStaticConsentAdapter("marketing") }, win);
    assert.equal(c.getAnonymousId(), "abcdefgh-1234");
    c.page();
    await c.flush();
    assert.deepEqual(accepted(sent()[0]!).context.click_ids, { gclid: "ok" });
    win.store.set("_awc", "{not json");
    assert.match(setup({}, win).c.getAnonymousId(), /^[0-9a-f-]{36}$/);
  });

  it("reset rotates the anonymous id, clears the user, and keeps a denial", async () => {
    const { c, f } = setup({ consent: createStaticConsentAdapter("analytics") });
    const before = c.getAnonymousId();
    c.identify("u1");
    c.setConsent("denied");
    c.reset();
    assert.notEqual(c.getAnonymousId(), before);
    c.track("after_reset");
    await c.flush();
    assert.equal(f.calls.filter((x) => x.body.batch.some((e) => e.event_name === "after_reset")).length, 0);
    c.setConsent("analytics");
    c.track("after_grant");
    await c.flush();
    const last = f.calls.at(-1)!.body.batch.at(-1)!;
    assert.equal(last.identity.user_id, undefined);
    assert.equal(last.identity.instance_id, c.getAnonymousId());
  });
});

describe("attribution", () => {
  const day = 86_400_000;

  it("captures click ids, UTMs and the external referrer origin, and sanitizes values", () => {
    const t = captureTouch("https://shop.example.com/p?gclid=%00abc%1F&utm_source=" + "x".repeat(400), "https://www.google.com/search?q=shoes", "shop.example.com", "2026-01-01T00:00:00.000Z");
    assert.deepEqual(t?.click_ids, { gclid: "abc" });
    assert.equal(t?.utm.source?.length, 256);
    assert.equal(t?.referrer_origin, "https://www.google.com");
    assert.equal(t?.landing_path, "/p");
  });

  it("ignores direct and internal visits", () => {
    assert.equal(captureTouch("https://shop.example.com/a", "", "shop.example.com", "2026-01-01T00:00:00Z"), undefined);
    assert.equal(captureTouch("https://www.shop.example.com/a", "https://shop.example.com/b", "www.shop.example.com", "2026-01-01T00:00:00Z"), undefined);
  });

  it("keeps first touch for the window and moves last touch on each new touch", () => {
    const t0 = { at: new Date(0).toISOString(), click_ids: { gclid: "old" }, utm: {} };
    const t1 = { at: new Date(10 * day).toISOString(), click_ids: { fbclid: "new" }, utm: {} };
    assert.deepEqual(mergeTouches({ first: t0, last: t0 }, t1, 10 * day, 90), { first: t0, last: t1 });
    assert.deepEqual(mergeTouches({ first: t0, last: t0 }, undefined, 10 * day, 90), { first: t0, last: t0 });
    assert.deepEqual(mergeTouches({ first: t0, last: t0 }, t1, 91 * day, 90), { first: t1, last: t1 });
    assert.deepEqual(mergeTouches({ first: t0, last: t0 }, undefined, 91 * day, 90), { first: undefined, last: undefined });
  });

  it("persists attribution across page loads and merges first- and last-touch click ids on the wire", async () => {
    const win = makeWindow("https://shop.example.com/?gclid=first");
    setup({ consent: createStaticConsentAdapter("marketing") }, win);
    win.location.href = "https://shop.example.com/?fbclid=second";
    const { c, sent } = setup({ consent: createStaticConsentAdapter("marketing") }, win);
    assert.equal(c.getAttribution().first?.click_ids.gclid, "first");
    assert.equal(c.getAttribution().last?.click_ids.fbclid, "second");
    c.page();
    await c.flush();
    assert.deepEqual(sent()[0]!.context.click_ids, { gclid: "first", fbclid: "second" });
  });
});

describe("delivery", () => {
  it("flushes on its own at maxBatchSize and splits large queues into batches", async () => {
    const { c, f } = setup({ consent: createStaticConsentAdapter("analytics") });
    for (let i = 0; i < 20; i++) c.track("e");
    await new Promise((r) => setImmediate(r));
    assert.equal(f.calls.length, 1);
    for (let i = 0; i < 25; i++) c.track("e");
    await c.flush();
    assert.deepEqual(f.calls.map((x) => x.body.batch.length), [20, 20, 5]);
    assert.equal(c.stats().sent, 45);
  });

  it("bounds the queue and drops the oldest events", () => {
    const { c } = setup({ consent: createStaticConsentAdapter("analytics"), maxQueueSize: 5, maxBatchSize: 100 });
    const ids = ["a", "b", "c", "d", "e", "f", "g"].map((n) => c.track(n));
    assert.equal(c.stats().queued, 5);
    assert.equal(c.stats().droppedOverflow, 2);
    assert.ok(ids.every(Boolean));
  });

  it("retries 5xx, 429 and network errors with backoff, honoring Retry-After", async () => {
    const f = fakeFetch([503, new TypeError("offline"), () => new Response("", { status: 429, headers: { "Retry-After": "0" } }), 202]);
    const { c } = setup({ consent: createStaticConsentAdapter("analytics") }, makeWindow(), f);
    c.track("e");
    await c.flush();
    assert.equal(f.calls.length, 4);
    assert.equal(c.stats().retries, 3);
    assert.equal(c.stats().sent, 1);
    assert.equal(new Set(f.calls.map((x) => x.body.batch[0]!.event_id)).size, 1, "a retry resends the same event ids");
  });

  it("does not retry 4xx refusals", async () => {
    for (const status of [400, 401, 403, 413]) {
      const f = fakeFetch([status]);
      const { c } = setup({ consent: createStaticConsentAdapter("analytics") }, makeWindow(), f);
      c.track("e");
      await c.flush();
      assert.equal(f.calls.length, 1, `status ${status}`);
      assert.equal(c.stats().rejected, 1);
    }
  });

  it("keeps a batch for a later flush after maxRetries", async () => {
    const f = fakeFetch([500, 500, 500, 500, 202]);
    const { c } = setup({ consent: createStaticConsentAdapter("analytics") }, makeWindow(), f);
    c.track("e");
    await c.flush();
    assert.equal(f.calls.length, 4);
    assert.deepEqual({ queued: c.stats().queued, failed: c.stats().failedBatches }, { queued: 1, failed: 1 });
    await c.flush();
    assert.equal(c.stats().sent, 1);
  });

  it("delivers on pagehide and hidden visibility with keepalive fetch and the header, never sendBeacon by default", async () => {
    const beacons: unknown[] = [];
    const win = makeWindow();
    win.navigator.sendBeacon = (url, data) => beacons.push({ url, data }) > 0;
    const { c, f } = setup({ consent: createStaticConsentAdapter("analytics") }, win);
    c.track("before_hide");
    win.document.visibilityState = "hidden";
    win.document.emit("visibilitychange");
    c.track("before_pagehide");
    win.emit("pagehide");
    await new Promise((r) => setImmediate(r));
    assert.equal(f.calls.length, 2);
    for (const call of f.calls) {
      assert.equal(call.init.keepalive, true);
      assert.deepEqual(call.init.headers, { "Content-Type": "application/json", "X-Write-Key": KEY });
    }
    assert.equal(beacons.length, 0);
    assert.equal(c.stats().sent, 2);
  });

  it("uses sendBeacon only when allowed, with the key in the body and never in the URL", async () => {
    const beacons: { url: string; data: Blob }[] = [];
    const win = makeWindow();
    win.navigator.sendBeacon = (url, data) => beacons.push({ url, data: data as Blob }) > 0;
    const { c } = setup({ consent: createStaticConsentAdapter("analytics"), allowBeaconFallback: true }, win);
    Object.assign(c, { fetchImpl: undefined }); // a browser without fetch
    c.track("e");
    await c.flush({ useBeacon: true });
    assert.equal(beacons.length, 1);
    assert.equal(beacons[0]!.url, "https://collect.example.com/v1/batch");
    assert.equal(beacons[0]!.data.type, "text/plain");
    const body = JSON.parse(await beacons[0]!.data.text());
    assert.equal(body.writeKey, KEY);
    assert.equal(body.batch[0].event_name, "e");
  });

  it("without a beacon fallback, unsent unload events stay queued", async () => {
    const win = makeWindow();
    win.navigator.sendBeacon = () => assert.fail("sendBeacon must stay off");
    const { c } = setup({ consent: createStaticConsentAdapter("analytics") }, win);
    Object.assign(c, { fetchImpl: undefined });
    c.track("e");
    await c.flush({ useBeacon: true });
    assert.equal(c.stats().queued, 1);
  });
});

describe("auto page views", () => {
  it("tracks the current page and each history change, then restores history on destroy", async () => {
    const win = makeWindow("https://shop.example.com/");
    const original = win.history!.pushState;
    const { c, sent } = setup({ consent: createStaticConsentAdapter("analytics") }, win);
    c.enableAutoPageViews();
    win.history!.pushState({}, "", "/products");
    win.history!.replaceState({}, "", "/products");
    win.history!.replaceState({}, "", "/products?page=2");
    win.location.href = "https://shop.example.com/";
    win.emit("popstate");
    await c.flush();
    assert.deepEqual(sent().map((e) => e.context.page_path), ["/", "/products", "/products", "/"]);
    assert.deepEqual(sent().map((e) => e.context.page_url), ["https://shop.example.com/", "https://shop.example.com/products", "https://shop.example.com/products?page=2", "https://shop.example.com/"]);
    c.destroy();
    assert.equal(win.history!.pushState, original);
    assert.equal(win.count("popstate"), 0);
    assert.equal(win.count("pagehide"), 0);
    assert.equal(win.document.count("visibilitychange"), 0);
  });
});

describe("CMP adapters", () => {
  function run(adapter: ConsentAdapter, win: FakeWindow) {
    const seen: ConsentState[] = [];
    const stop = adapter.start(win, (s) => seen.push(s));
    return { seen, stop, last: () => seen.at(-1) };
  }

  it("OneTrust maps categories, treats an open banner as unknown, and follows OptanonWrapper", () => {
    let prior = 0;
    const win = makeWindow(LANDING, { OnetrustActiveGroups: ",C0001,", OptanonWrapper: () => prior++ });
    const { last, stop } = run(createOneTrustAdapter(), win);
    assert.equal(last()?.scope, "unknown");
    win.OnetrustActiveGroups = ",C0001,C0002,";
    (win.OptanonWrapper as () => void)();
    assert.deepEqual(last(), {
      scope: "analytics",
      source: "onetrust",
      analytics_storage: "granted",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
    assert.equal(prior, 1, "the site's own OptanonWrapper still runs");
    win.OnetrustActiveGroups = ",C0001,C0004,";
    win.emit("OneTrustGroupsUpdated");
    assert.equal(last()?.scope, "denied", "explicit analytics refusal overrides marketing grant");
    win.OnetrustActiveGroups = ",C0001,C0002,C0004,";
    win.emit("OneTrustGroupsUpdated");
    assert.equal(last()?.scope, "marketing");
    win.OnetrustActiveGroups = ",C0001,";
    win.document.jar.set("OptanonAlertBoxClosed", "2026-01-01");
    win.emit("OneTrustGroupsUpdated");
    assert.equal(last()?.scope, "denied");
    stop();
    assert.equal(typeof win.OptanonWrapper, "function");
    assert.equal(win.count("OneTrustGroupsUpdated"), 0);
  });

  it("OneTrust honors custom category ids", () => {
    const win = makeWindow(LANDING, { OnetrustActiveGroups: "C0001,STATS" });
    assert.equal(run(createOneTrustAdapter({ analyticsCategory: "STATS" }), win).last()?.scope, "analytics");
  });

  it("Cookiebot maps statistics and marketing and waits for a response before denying", () => {
    const cookiebot = { consent: { statistics: false, marketing: false }, hasResponse: false };
    const win = makeWindow(LANDING, { Cookiebot: cookiebot });
    const { last } = run(createCookiebotAdapter(), win);
    assert.equal(last()?.scope, "unknown");
    cookiebot.consent.statistics = true;
    win.emit("CookiebotOnAccept");
    assert.equal(last()?.scope, "analytics");
    cookiebot.consent = { statistics: false, marketing: true };
    win.emit("CookiebotOnAccept");
    assert.equal(last()?.scope, "denied", "explicit statistics refusal overrides marketing grant");
    cookiebot.consent = { statistics: true, marketing: true };
    win.emit("CookiebotOnAccept");
    assert.equal(last()?.scope, "marketing");
    cookiebot.consent = { statistics: false, marketing: false };
    cookiebot.hasResponse = true;
    win.emit("CookiebotOnDecline");
    assert.deepEqual(last(), {
      scope: "denied",
      source: "cookiebot",
      analytics_storage: "denied",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
  });

  it("Google Consent Mode enforces regional specificity and partial updates without leaking global grants", () => {
    // Row 1 & 2 (no region option): global grant + EU denial; partial update only resolves purposes it names.
    const winPartialAnalytics = makeWindow(LANDING, {
      dataLayer: [
        ["consent", "default", { analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" }],
        ["consent", "default", { region: ["DE", "FR"], analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" }],
        ["consent", "update", { analytics_storage: "granted" }],
      ],
    });
    assert.equal(run(createGoogleConsentModeAdapter(), winPartialAnalytics).last()?.scope, "analytics", "partial analytics update must not unlock regionally denied ads");

    const winPartialAds = makeWindow(LANDING, {
      dataLayer: [
        ["consent", "default", { analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" }],
        ["consent", "default", { region: ["DE", "FR"], analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" }],
        ["consent", "update", { ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" }],
      ],
    });
    assert.equal(run(createGoogleConsentModeAdapter(), winPartialAds).last()?.scope, "denied", "partial ads update must not override regionally denied analytics");

    // Row 3 (with region): EU denial followed by global grant -> DE stays unknown (more specific wins), US gets marketing.
    const winEu = makeWindow(LANDING, {
      dataLayer: [
        ["consent", "default", { region: ["DE", "FR"], analytics_storage: "denied", ad_storage: "denied" }],
        ["consent", "default", { analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" }],
      ],
    });
    assert.equal(run(createGoogleConsentModeAdapter(), winEu).last()?.scope, "unknown", "without visitor region, regional denials stay unknown");
    assert.equal(run(createGoogleConsentModeAdapter({ region: "DE" }), winEu).last()?.scope, "unknown", "EU regional denial beats later global grant for DE");
    assert.equal(run(createGoogleConsentModeAdapter({ region: "US" }), winEu).last()?.scope, "marketing");

    // Row 4 (subregion vs country): US-CA denial followed by US grant -> US-CA AND country-only US stay unknown, US-NY gets marketing.
    const winCa = makeWindow(LANDING, {
      dataLayer: [
        ["consent", "default", { region: ["US-CA"], analytics_storage: "denied", ad_storage: "denied" }],
        ["consent", "default", { region: ["US"], analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" }],
      ],
    });
    assert.equal(run(createGoogleConsentModeAdapter(), winCa).last()?.scope, "unknown");
    assert.equal(run(createGoogleConsentModeAdapter({ region: "US" }), winCa).last()?.scope, "unknown", "country-only US must fail closed on US-CA state denial");
    assert.equal(run(createGoogleConsentModeAdapter({ region: "US-CA" }), winCa).last()?.scope, "unknown", "US-CA subregion denial beats later US country grant");
    assert.equal(run(createGoogleConsentModeAdapter({ region: "US-NY" }), winCa).last()?.scope, "marketing");
    // Country-only US with global grant + US-CA denial also fails closed until update.
    const winCaGlobal = makeWindow(LANDING, {
      dataLayer: [
        ["consent", "default", { region: ["US-CA"], analytics_storage: "denied", ad_storage: "denied" }],
        ["consent", "default", { analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" }],
      ],
    });
    assert.equal(run(createGoogleConsentModeAdapter({ region: "US" }), winCaGlobal).last()?.scope, "unknown", "country-only US must not ignore US-CA denial over global grant");
    assert.equal(run(createGoogleConsentModeAdapter({ region: "CA" }), winCaGlobal).last()?.scope, "marketing");
    // Malformed region strings, string region commands, and empty updates fail closed.
    assert.equal(run(createGoogleConsentModeAdapter({ region: "US_CA" }), winCaGlobal).last()?.scope, "unknown");
    assert.equal(run(createGoogleConsentModeAdapter({ region: "  " }), winCaGlobal).last()?.scope, "unknown");
    const winStringReg = makeWindow(LANDING, {
      dataLayer: [
        ["consent", "default", { region: "DE", analytics_storage: "denied", ad_storage: "denied" }],
        ["consent", "default", { analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" }],
        ["consent", "update", {}],
      ],
    });
    assert.equal(run(createGoogleConsentModeAdapter(), winStringReg).last()?.scope, "unknown");
    // Malformed region strings inside dataLayer commands must not falsely match valid visitor regions (including country-only US vs US-INVALID).
    const winBadDataLayerReg = makeWindow(LANDING, {
      dataLayer: [
        ["consent", "default", { region: ["US-INVALID", "US-1234", ""], analytics_storage: "denied", ad_storage: "denied" }],
        ["consent", "default", { region: ["US"], analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" }],
      ],
    });
    assert.equal(run(createGoogleConsentModeAdapter({ region: "US" }), winBadDataLayerReg).last()?.scope, "marketing");
    assert.equal(run(createGoogleConsentModeAdapter({ region: "US-CA" }), winBadDataLayerReg).last()?.scope, "marketing");

    // Global denial + US regional grant -> unknown without region or in DE, marketing in US-CA; update resolves.
    const winUs = makeWindow(LANDING, {
      dataLayer: [
        ["consent", "default", { analytics_storage: "denied", ad_storage: "denied" }],
        ["consent", "default", { region: ["US"], analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" }],
      ],
    });
    assert.equal(run(createGoogleConsentModeAdapter(), winUs).last()?.scope, "unknown");
    assert.equal(run(createGoogleConsentModeAdapter({ region: "DE" }), winUs).last()?.scope, "unknown");
    assert.equal(run(createGoogleConsentModeAdapter({ region: "US-CA" }), winUs).last()?.scope, "marketing");
    (winUs.dataLayer as unknown[]).push(["consent", "update", { analytics_storage: "granted", ad_storage: "denied" }]);
    assert.equal(run(createGoogleConsentModeAdapter(), winUs).last()?.scope, "analytics", "explicit update resolves regional ambiguity");
  });

  it("Google Consent Mode reads default and update commands from dataLayer", () => {
    const win = makeWindow();
    const gtag = (...args: unknown[]) => (win.dataLayer as unknown[]).push(args);
    win.dataLayer = [];
    const { last, seen, stop } = run(createGoogleConsentModeAdapter(), win);
    assert.equal(seen.length, 0, "no consent command yet means no decision");
    gtag("consent", "default", { analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" });
    assert.equal(last()?.scope, "unknown", "a default-only denial is the pre-banner state");
    gtag("consent", "update", { analytics_storage: "granted" });
    assert.equal(last()?.scope, "analytics");
    gtag("consent", "update", { ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" });
    assert.deepEqual(last(), { scope: "marketing", source: "google_consent_mode", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" });
    gtag("consent", "update", { analytics_storage: "denied" });
    assert.equal(last()?.scope, "denied");
    stop();
    assert.equal((win.dataLayer as unknown[]).push, Array.prototype.push);
  });

  it("Google Consent Mode purposes reach the wire, and the collector derives the same scope", async () => {
    const win = makeWindow(LANDING, { dataLayer: [["consent", "update", { analytics_storage: "granted", ad_storage: "denied" }]] });
    const { c, sent } = setup({ consent: createGoogleConsentModeAdapter() }, win);
    c.page();
    await c.flush();
    const parsed = accepted(sent()[0]!);
    assert.equal(parsed.consent.scope, "analytics");
    assert.equal(parsed.consent.ad_storage, "denied");
  });

  it("Shopify Customer Privacy maps marketing and analytics and follows visitorConsentCollected", () => {
    const state = { marketing: false, analytics: false, answered: "" };
    const customerPrivacy = {
      marketingAllowed: () => state.marketing,
      analyticsProcessingAllowed: () => state.analytics,
      currentVisitorConsent: () => ({ analytics: state.answered }),
    };
    const win = makeWindow(LANDING, { Shopify: { customerPrivacy } });
    const { last } = run(createShopifyPrivacyAdapter(), win);
    assert.equal(last()?.scope, "unknown");
    state.analytics = true;
    win.document.emit("visitorConsentCollected");
    assert.equal(last()?.scope, "analytics");
    state.marketing = true;
    win.document.emit("visitorConsentCollected");
    assert.equal(last()?.scope, "marketing");
    Object.assign(state, { marketing: true, analytics: false, answered: "no" });
    win.document.emit("visitorConsentCollected");
    assert.equal(last()?.scope, "denied", "Shopify analytics refusal overrides marketingAllowed");
    Object.assign(state, { marketing: false, analytics: false, answered: "no" });
    win.document.emit("visitorConsentCollected");
    assert.deepEqual(last(), {
      scope: "denied",
      source: "shopify",
      analytics_storage: "denied",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
  });

  it("purges queued events and aborts retries on denial, re-trims URL click IDs on downgrade, and isolates identify across users", async () => {
    const landing = "https://shop.example/p?gclid=g1&li_fat_id=li1&keep=1";
    const win = makeWindow(landing);
    win.document.referrer = "https://ads.example/click?fbclid=fb1&li_fat_id=li2&ref=ok";

    // 1. Queued identify event is purged when visitor denies consent before flush.
    const s1 = setup({ consent: createStaticConsentAdapter("marketing"), flushIntervalMs: 60_000 }, win);
    s1.c.identify("user_a", { email: "a@example.com", phone: "+15550001111" });
    assert.equal(s1.c.stats().queued, 1);
    s1.c.setConsent("denied");
    assert.equal(s1.c.stats().queued, 0);
    await s1.c.flush();
    assert.equal(s1.sent().length, 0, "denied must purge already-queued events");

    // 2. In-flight 503 retry aborts after visitor denies consent during backoff (even if later re-granted).
    let attempts = 0;
    const ref: { c?: ConnectionsWebClient } = {};
    const retryFetch = (async () => {
      attempts++;
      if (attempts === 1) {
        queueMicrotask(() => {
          ref.c?.setConsent("denied");
          ref.c?.setConsent("marketing");
        });
        return new Response("busy", { status: 503 });
      }
      return new Response('{"accepted":1}', { status: 202 });
    }) as typeof fetch;
    const s2 = setup({ consent: createStaticConsentAdapter("marketing"), retryBaseMs: 5, retryMaxMs: 10, fetch: retryFetch }, win);
    ref.c = s2.c;
    s2.c.track("checkout_started");
    await s2.c.flush();
    assert.equal(attempts, 1, "retry loop must stay aborted after denial even if consent is later re-granted");
    assert.equal(s2.c.stats().queued, 0);

    // 2b. Moving from granted back to unknown holds queued events in pending instead of dropping them.
    const s2b = setup({ consent: createStaticConsentAdapter("marketing"), flushIntervalMs: 60_000 }, win);
    s2b.c.track("held_on_unknown");
    s2b.c.setConsent("unknown");
    assert.equal(s2b.c.stats().queued, 0);
    assert.equal(s2b.c.stats().pendingConsent, 1);
    s2b.c.setConsent("analytics");
    await s2b.c.flush();
    assert.equal(s2b.sent().length, 1);
    assert.equal(accepted(s2b.sent()[0]!).consent.scope, "analytics");

    // 3. Downgrade from marketing to analytics strips click_ids, li_fat_id, and URL click-ID query params from page_url and referrer.
    const s3 = setup({ consent: createStaticConsentAdapter("marketing"), flushIntervalMs: 60_000 }, win);
    s3.c.page();
    s3.c.setConsent("analytics");
    await s3.c.flush();
    const downgraded = accepted(s3.sent()[0]!);
    assert.equal(downgraded.consent.scope, "analytics");
    assert.deepEqual(downgraded.context.click_ids ?? {}, {});
    assert.equal(downgraded.context.page_url, "https://shop.example/p?keep=1");
    assert.equal(downgraded.context.referrer, "https://ads.example/click?ref=ok");
    assert.equal((downgraded.properties as Record<string, unknown> | undefined)?.li_fat_id, undefined);

    // 4. Switching identify("B") without reset() clears User A's cached traits.
    const s4 = setup({ consent: createStaticConsentAdapter("marketing") }, win);
    s4.c.identify("user_a", { email: "a@example.com", phone: "+15550001111" });
    s4.c.identify("user_b", { first_name: "Bea" });
    await s4.c.flush();
    const userB = accepted(s4.sent()[1]!);
    assert.equal(userB.identity.user_id, "user_b");
    assert.equal(userB.traits?.email, undefined, "User A's email must never leak into User B");
    assert.equal(userB.traits?.phone, undefined, "User A's phone must never leak into User B");
    assert.equal(userB.traits?.first_name, "Bea");
  });

  it("a later grant cannot release a previous customer's pending events or attribution", async () => {
    for (const explicit of [true, false]) {
      const win = makeWindow();
      const { c, sent } = setup({}, win);
      c.identify("first");
      c.track("private_cart");
      const first = c.getAnonymousId();
      if (explicit) c.reset();
      win.location.href = "https://shop.example.com/";
      c.identify("second");
      c.setConsent("marketing");
      await c.flush();
      assert.notEqual(c.getAnonymousId(), first);
      assert.deepEqual(sent().map(e => e.identity.user_id), ["second"]);
      assert.doesNotMatch(JSON.stringify(sent()), /private_cart|G-1/);
      assert.equal(c.stats().droppedByConsent, 2);
    }
  });

  it("a page observed during denial cannot leave attribution for a later visitor", async () => {
    const win = makeWindow();
    const { c, sent } = setup({}, win);
    c.setConsent("denied");
    c.page();
    win.location.href = "https://shop.example.com/";
    c.setConsent("marketing");
    c.identify("new");
    await c.flush();
    assert.doesNotMatch(JSON.stringify(sent()), /G-1|spring/);
    c.setConsent("unknown");
    c.reset();
    const next = setup({}, win);
    next.c.setConsent("marketing");
    next.c.track("new_session");
    await next.c.flush();
    assert.equal(next.sent()[0]!.identity.user_id, undefined);
  });

  it("an adapter that throws leaves consent unknown", () => {
    const win = makeWindow();
    Object.defineProperty(win, "Cookiebot", { get: () => assert.fail("boom") });
    const { c } = setup({ consent: createCookiebotAdapter() }, win);
    c.track("e");
    assert.equal(c.stats().pendingConsent, 1);
  });
});

describe("bundle size", () => {
  it("keeps the minified core browser SDK well under 8 KB gzipped", () => {
    // Core browser modules (excluding edge-proxy and barrel index) transpiled to ESM (matching package.json
    // type=module and dist/*.js), with comments and leading indentation removed (unmangled, so real bundlers are smaller).
    const files = ["client", "storage", "attribution", "consent"];
    const js = files
      .map((name) => ts.transpileModule(readFileSync(new URL(`./${name}.ts`, import.meta.url), "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, removeComments: true, rewriteRelativeImportExtensions: true, verbatimModuleSyntax: true },
      }).outputText)
      .join("\n")
      .replace(/^\s+/gm, "")
      .replace(/\n{2,}/g, "\n");
    const bytes = gzipSync(js, { level: 9 }).length;
    console.log(`core browser SDK ESM (comment+indent stripped, unmangled): ${js.length} bytes, ${bytes} bytes gzipped (budget 8192)`);
    assert.ok(bytes < 8192, `${bytes} bytes gzipped`);
  });
});
