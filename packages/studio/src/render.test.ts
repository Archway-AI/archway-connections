import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { buildClientBundle, generatedSource } from "./bundle.ts";
import { CLIENT_BUNDLE } from "./client-bundle.generated.ts";
import { createStudioRouter, renderStudioHtml, studioResponse } from "./render.ts";

const SRC = fileURLToPath(new URL(".", import.meta.url));

const JOURNEY = "6d1f7a2e-0000-4000-8000-0000000000aa";
const LIFT_WITH_SRM = {
  journey_id: JOURNEY, split_node_id: "split", currency: "USD", window_days: 30, as_of: "2026-02-01T00:00:00Z", engine: "wasm",
  primary_metric: "net_revenue_per_user", min_profiles_per_arm: 100,
  arms: {
    treatment: { profiles: 1900, converters: 190, conversion_rate: 0.1, gross_revenue_minor: 400_000, refunds_minor: 20_000, net_revenue_minor: 380_000, net_revenue_per_user_minor: 200 },
    holdout: { profiles: 100, converters: 8, conversion_rate: 0.08, gross_revenue_minor: 15_000, refunds_minor: 0, net_revenue_minor: 15_000, net_revenue_per_user_minor: 150 },
  },
  conversion: { absolute_lift: 0.02, relative_lift_pct: 25, ci95: [0.001, 0.04], z: 2.1, p_value: 0.03, statistically_significant: false },
  net_revenue_per_user: { absolute_lift_minor: 50, relative_lift_pct: 33.3, ci95_minor: [5, 95], t: 2.2, df: 140, p_value: 0.03, statistically_significant: false },
  incremental_net_revenue_minor: 95_000, incremental_net_revenue_ci95_minor: [9_500, 180_500],
  statistically_significant: false, insufficient_sample: false, warnings: ["srm_detected"], excluded_profiles: { suppressed: 2, erased: 1 },
  srm: { expected_holdout_share: 0.1, observed_holdout_share: 0.05, chi_squared: 55.6, p_value: 0.00001, detected: true },
  cuped: {
    lookback_days: 30, theta: 0.61, variance_reduction_pct: 38, adjusted_lift_minor: 48, adjusted_relative_lift_pct: 31.8, adjusted_ci95_minor: [12, 84],
    t: 2.6, df: 150, p_value: 0.01, statistically_significant: false, incremental_net_revenue_minor: 91_200, incremental_net_revenue_ci95_minor: [22_800, 159_600],
  },
  sequential: { method: "msprt", alpha: 0.05, revenue_basis: "cuped", conversion: null, net_revenue_per_user: { mixing_variance: 900, always_valid_p_value: 0.02, confidence_sequence_minor: [3, 93], statistically_significant: true } },
};

function cspOf(headers: Record<string, string> | Headers): Map<string, string> {
  const policy = headers instanceof Headers ? headers.get("content-security-policy") : headers["Content-Security-Policy"];
  return new Map(policy!.split(";").map((d) => d.trim()).map((d) => {
    const [name, ...rest] = d.split(" ");
    return [name!, rest.join(" ")] as const;
  }));
}

describe("renderStudioHtml", () => {
  it("puts one fresh nonce on every script and style tag and in the CSP", () => {
    const a = renderStudioHtml();
    const b = renderStudioHtml();
    assert.notEqual(a.nonce, b.nonce);
    assert.equal(Buffer.from(a.nonce, "base64").length, 18);
    const tags = [...a.html.matchAll(/<(script|style)\b([^>]*)>/g)];
    assert.ok(tags.length >= 3);
    for (const [, , attrs] of tags) assert.match(attrs!, new RegExp(` nonce="${a.nonce.replace(/[+/]/g, "\\$&")}"`));
    const csp = cspOf(a.headers);
    assert.equal(csp.get("script-src"), `'nonce-${a.nonce}'`);
    assert.equal(csp.get("style-src"), `'nonce-${a.nonce}'`);
    assert.doesNotMatch(a.html, /\sstyle=|\son[a-z]+=/i, "no inline style or handler attributes");
  });

  it("sends the strict security headers", () => {
    const { headers } = renderStudioHtml();
    const csp = cspOf(headers);
    assert.deepEqual([...csp.keys()], ["default-src", "connect-src", "frame-ancestors", "base-uri", "form-action", "script-src", "style-src", "font-src"]);
    assert.equal(csp.get("font-src"), "data:");
    assert.equal(csp.get("default-src"), "'none'");
    assert.equal(csp.get("connect-src"), "'self'");
    assert.equal(csp.get("frame-ancestors"), "'none'");
    assert.equal(csp.get("base-uri"), "'none'");
    assert.equal(csp.get("form-action"), "'none'");
    assert.equal(headers["Cache-Control"], "private, no-store");
    assert.equal(headers["X-Content-Type-Options"], "nosniff");
    assert.equal(headers["X-Frame-Options"], "DENY");
    assert.equal(headers["Referrer-Policy"], "no-referrer");
    assert.equal(headers["Content-Type"], "text/html; charset=utf-8");
  });

  it("suppresses the standalone chrome in embed mode and stays unframeable without an allowlist", () => {
    const plain = renderStudioHtml();
    assert.match(plain.html, /<body>/);
    const embed = renderStudioHtml({ embed: true });
    assert.match(embed.html, /<body class="embed">/);
    assert.match(embed.html, /\.embed header\.chrome \{ display: none \}/);
    assert.match(embed.html, /"embed":true/);
    assert.equal(cspOf(embed.headers).get("frame-ancestors"), "'none'");
    assert.equal(embed.headers["X-Frame-Options"], "DENY");
    const framed = renderStudioHtml({ embed: true, frameAncestors: ["https://console.example.com"] });
    assert.equal(cspOf(framed.headers).get("frame-ancestors"), "https://console.example.com");
    assert.equal(framed.headers["X-Frame-Options"], undefined);
    assert.equal(renderStudioHtml({ frameAncestors: ["https://console.example.com"] }).headers["X-Frame-Options"], "DENY", "only embed mode can be framed");
    assert.throws(() => renderStudioHtml({ embed: true, frameAncestors: ["http://console.example.com"] }), TypeError);
    assert.throws(() => renderStudioHtml({ embed: true, frameAncestors: ["https://a.example.com 'unsafe-inline'"] }), TypeError);
  });

  it("only accepts safe configuration into the page", () => {
    const hostile = renderStudioHtml({ defaultWorkspace: "</script><script>alert(1)</script>" });
    assert.doesNotMatch(hostile.html, /alert\(1\)/);
    assert.match(renderStudioHtml({ defaultWorkspace: "acme-shop", initialTab: "journeys" }).html, /"defaultWorkspace":"acme-shop","frameOrigins":\[\]/);
    assert.throws(() => renderStudioHtml({ apiBase: "//evil.example/admin" }), TypeError);
    assert.throws(() => renderStudioHtml({ apiBase: "https://evil.example/admin" }), TypeError);
    assert.equal(renderStudioHtml().html.split("</script>").length - 1, 2, "the bundle never closes its own script tag");
  });

  it("serves the page through studioResponse and the router", async () => {
    const res = studioResponse({ initialTab: "governance" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.match(await res.text(), /"initialTab":"governance"/);
    const router = createStudioRouter({ frameAncestors: ["https://console.example.com"] });
    const page = router.fetch(new Request("https://connections.example.com/studio/journeys?embed=1&workspace=acme"));
    const html = await page.text();
    assert.match(html, /"initialTab":"journeys"/);
    assert.match(html, /"embed":true/);
    assert.match(html, /"defaultWorkspace":"acme"/);
    assert.equal(cspOf(page.headers).get("frame-ancestors"), "https://console.example.com");
    const tabbed = await router.fetch(new Request("https://c.example.com/studio?tab=audiences")).text();
    assert.match(tabbed, /"initialTab":"audiences"/);
    assert.match(await router.fetch(new Request("https://c.example.com/studio/nope")).text(), /"initialTab":"inspector"/);
    const head = router.fetch(new Request("https://c.example.com/studio", { method: "HEAD" }));
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.ok(head.headers.get("content-security-policy"));
    const post = router.fetch(new Request("https://c.example.com/studio", { method: "POST" }));
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD");
  });
});

describe("client code hygiene", () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
  // Built from pieces so this file does not contain the tokens it forbids.
  const forbidden = [
    ["inner", "HTML"], ["outer", "HTML"], ["insertAdjacent", "HTML"], ["document.", "write"], ["local", "Storage"], ["session", "Storage"],
    ["document.", "cookie"], ["indexed", "DB"], ["ev", "al("], ["new ", "Function("], ["set", "HTMLUnsafe"],
  ].map(([a, b]) => a! + b!);

  it("never uses markup sinks, browser storage or dynamic code anywhere in packages/studio/src", () => {
    const all = files(SRC);
    assert.ok(all.length > 15);
    for (const file of all) {
      const text = readFileSync(file, "utf8");
      for (const token of forbidden) assert.equal(text.includes(token), false, `${file} contains ${token}`);
    }
  });

  it("ships a bundle that matches the typed sources", () => {
    const fresh = buildClientBundle();
    assert.equal(CLIENT_BUNDLE, fresh, "run: node packages/studio/src/bundle.ts --write");
    assert.equal(readFileSync(join(SRC, "client-bundle.generated.ts"), "utf8"), generatedSource(fresh));
    assert.doesNotThrow(() => new vm.Script(CLIENT_BUNDLE));
  });
});

// ---- A minimal DOM, enough to boot the real page script. It throws on any markup sink. -------------------------------

type Listener = (ev: FakeEvent) => void;
interface FakeEvent { readonly type: string; readonly target: FakeNode; defaultPrevented: boolean; preventDefault(): void; readonly [k: string]: unknown }

class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  readonly listeners = new Map<string, Listener[]>();
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null; }
  appendChild(n: FakeNode) {
    n.parentNode?.removeChild(n);
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  append(...nodes: (FakeNode | string)[]) {
    for (const n of nodes) this.appendChild(typeof n === "string" ? new FakeText(n) : n);
  }
  removeChild(n: FakeNode) {
    this.childNodes = this.childNodes.filter((c) => c !== n);
    n.parentNode = null;
    return n;
  }
  remove() { this.parentNode?.removeChild(this); }
  addEventListener(type: string, fn: Listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
  removeEventListener() {}
  fire(type: string, extra: Record<string, unknown> = {}) {
    const ev: FakeEvent = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
    return ev;
  }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(String(v)));
  }
}
class FakeText extends FakeNode {
  data: string;
  constructor(data: string) {
    super();
    this.data = data;
  }
  override get textContent() { return this.data; }
}
class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  hidden = false;
  disabled = false;
  value = "";
  selected = false;
  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === "hidden") this.hidden = true;
    if (name === "disabled") this.disabled = true;
    if (name === "value") this.value = String(value);
    if (name === "selected") this.selected = true;
  }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  get id() { return this.attributes.get("id") ?? ""; }
  get className() { return this.attributes.get("class") ?? ""; }
  set className(v: string) { this.attributes.set("class", v); }
  get classList() {
    const read = () => new Set(this.className.split(/\s+/).filter(Boolean));
    return {
      add: (c: string) => { this.className = [...read().add(c)].join(" "); },
      remove: (c: string) => { const s = read(); s.delete(c); this.className = [...s].join(" "); },
      contains: (c: string) => read().has(c),
    };
  }
  get children() { return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement); }
  override get textContent(): string { return super.textContent; }
  override set textContent(v: string) { super.textContent = v; }
  focus() {}
  showModal() {}
  close() {}
}
for (const sink of ["inner" + "HTML", "outer" + "HTML"]) {
  Object.defineProperty(FakeElement.prototype, sink, { get() { throw new Error(`${sink} read`); }, set() { throw new Error(`${sink} written`); } });
}

function all(root: FakeNode, pred: (e: FakeElement) => boolean): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (n: FakeNode) => {
    if (n instanceof FakeElement && pred(n)) out.push(n);
    n.childNodes.forEach(walk);
  };
  walk(root);
  return out;
}
const settle = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 5));
};

describe("the page script in a browser-like DOM", () => {
  it("boots, connects with an in-memory credential, renders hostile API text as text, and forgets on disconnect", async () => {
    const page = renderStudioHtml({ defaultWorkspace: "acme" });
    const configJson = /<script type="application\/json" id="studio-config"[^>]*>(.*?)<\/script>/s.exec(page.html)![1]!;
    const script = /<script nonce="[^"]+">(.*)<\/script>\s*<\/body>/s.exec(page.html)![1]!;

    const html = new FakeElement("html");
    const body = new FakeElement("body");
    html.appendChild(body);
    const root = new FakeElement("div");
    root.setAttribute("id", "studio-root");
    const config = new FakeElement("script");
    config.setAttribute("id", "studio-config");
    config.textContent = configJson;
    body.append(root, config);
    const hostile = "<img src=x onerror=alert(1)>";
    const requests: { url: string; init: RequestInit }[] = [];
    const W = "/admin/v1/workspaces/acme";
    const answers: Record<string, unknown> = {
      [`${W}/destinations`]: [{ id: "d1", name: "Ads", type: "meta", enabled: true, event_filter: {} }],
      [`${W}/sources`]: [{ id: "s1", name: "Pixel", kind: "pixel" }],
      [`${W}/events`]: [{ id: 1, event_id: "e1", event_name: hostile, source_id: "s1", occurred_at: "2026-01-01T00:00:00Z", received_at: "2026-01-01T00:00:00Z", consent_scope: "marketing", payload: {}, deliveries: [{ destination_id: "d1", status: "delivered", attempts: 1, last_error: null }] }],
      [`${W}/destination-money`]: { destinations: [] },
      [`${W}/analytics/overview`]: { consent: [{ scope: "marketing", events: 4 }], destinations: [{ name: "Ads", delivered: 1, failed: 3, blocked_consent: 0, pending: 0, success_rate: 0.25 }] },
      [`${W}/destinations/d1/health`]: { destination_id: "d1", type: "meta", enabled: true, test_mode: false, window_hours: 24, needs_reauth: false, paused: true, paused_reason: hostile, counts: { delivered: 3 }, success_rate: 1, queue: { pending: 0, in_flight: 0 }, last_error: null, last_success_at: null, match_inputs: { events: 3, present: { em: 3 } } },
      [`${W}/tracking-plans`]: { tracking_plans: [] },
      [`${W}/tracking-plans/violations`]: { violations: [] },
      [`${W}/log`]: { entries: [], next_before_id: null },
      [`${W}/engine-rejections`]: [],
      [`${W}/erasures`]: [],
      [`${W}/cdp/data-graph`]: { graph: { parentModel: "customers", models: { customers: { name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id", columns: { country: { name: "country", valueType: "string", privacy: "sync_blocked", sensitivity: "internal" } } } } }, version: 1, isDefault: false },
      [`${W}/cdp/audiences`]: { audiences: [] },
      [`${W}/cdp/lists`]: { lists: [] },
      [`${W}/cdp/audience-syncs`]: [],
      [`${W}/cdp/cohort-outbox`]: { counts: { pending: 0, leased: 0, delivered: 0, dead_letter: 0 }, rows: [] },
      [`${W}/cdp/objects/types`]: { types: [] },
      [`${W}/cdp/suppressions`]: { suppressions: [], next_cursor: null },
      [`${W}/studio/overview`]: { top_event_names: [] },
      [`${W}/cdp/journeys`]: { journeys: [{ journey_id: JOURNEY, name: "Winback", status: "active", updated_at: "2026-01-01T00:00:00Z", latest_version_num: 2, active_runs: 4 }] },
      [`${W}/cdp/journeys/${JOURNEY}`]: { journey_id: JOURNEY, name: "Winback", version_num: 2,
        graph: { entryNodeId: "saved-entry", nodes: [{ id: "saved-entry", type: "end" }] }, node_statuses: { "saved-entry": "manual" } },
      [`${W}/cdp/journeys/${JOURNEY}/runs`]: { journey_id: JOURNEY, runs: [] },
      [`${W}/cdp/journeys/${JOURNEY}/lift`]: LIFT_WITH_SRM,
      [`${W}/cdp/profiles/decision`]: {
        status: "resolved", as_of: "2026-01-02T00:00:00Z", profile_id: "9f0c0c3e-0000-4000-8000-000000000001",
        matched_by: { id_type: "email_hash", id_value_norm: "ab".repeat(32) }, traits: { tier: hostile }, scores: { p_alive: 0.42 },
        audiences: [{ audience_id: "a1", name: "VIP" }],
        holdouts: [{ journey_id: JOURNEY, split_node_id: "split", arm: "control", is_holdout: true, assigned_at: "2026-01-01T00:00:00Z" }],
        consent: { email: "suppressed", sms: "subscribed" }, cache: { hit: true },
      },
      "/admin/v1/sources/connectors": { connectors: [{ provider: "stripe", label: "Stripe", version: 1, signature: { scheme: "stripe_v1", headers: ["stripe-signature"], encoding: "hex", timestamp: "header", toleranceSec: 300 }, events: [{ topic: "invoice.paid", eventName: "invoice_paid", type: "track", description: hostile }], consent: [] }] },
      [`${W}/sources/connectors/stripe/preview`]: { provider: "stripe", mapped: { ok: true, events: [{ event_name: "invoice_paid", type: "track", occurred_at: "2026-01-01T00:00:00Z", idempotency_key: null, properties: {}, trait_keys: ["email"], consent: null, canonical_issues: [] }], ignored: [] }, signature: { checked: false }, writes: 0 },
      [`${W}/sources/connectors/stripe/replay-plan`]: { mode: "dry_run", provider: "stripe", source_id: "s1", plan: { emit: [{ idempotency_key: "c".repeat(64), event_name: "invoice_paid", position: { timestamp: "2026-01-01T00:00:00Z", id: "c".repeat(64) } }], suppressed: [], deferred: 0, unmapped: [] }, checkpoint: { version: 1 }, checkpoint_digest: "d".repeat(64), ingest: null },
    };
    let cdpOn = true;
    const windowListeners = new Map<string, Listener[]>();
    const sandbox: Record<string, unknown> = {
      document: {
        documentElement: html, body,
        getElementById: (id: string) => all(html, (e) => e.id === id)[0] ?? null,
        createElement: (tag: string) => new FakeElement(tag),
        createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
        createTextNode: (text: string) => new FakeText(text),
      },
      location: { hash: "" },
      history: { replaceState: (_s: unknown, _t: string, url: string) => { (sandbox.location as { hash: string }).hash = url; } },
      isSecureContext: true,
      addEventListener: (type: string, fn: Listener) => windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn]),
      setTimeout, clearTimeout, AbortController, URLSearchParams,
      fetch: async (url: string, init: RequestInit) => {
        requests.push({ url, init });
        const path = url.split("?")[0]!;
        // A method-specific answer ("PUT /path") wins over the path's answer.
        const key = Object.hasOwn(answers, `${init.method} ${path}`) ? `${init.method} ${path}` : path;
        const known = Object.hasOwn(answers, key) && (cdpOn || !path.includes("/cdp/"));
        return new Response(JSON.stringify(known ? answers[key] : { error: "not_found" }), { status: known ? 200 : 404, headers: { "content-type": "application/json" } });
      },
    };
    const context = vm.createContext(sandbox);
    vm.runInContext("globalThis.window = globalThis; globalThis.parent = globalThis;", context);
    vm.runInContext(script, context);

    const text = () => root.textContent;
    assert.match(text(), /Sign in to Connections/);
    const nav = all(root, (e) => e.tagName === "NAV")[0]!;
    assert.equal(nav.hidden, true);
    const form = all(root, (e) => e.tagName === "FORM")[0]!;
    const [workspace, token] = all(form, (e) => e.tagName === "INPUT");
    assert.equal(workspace!.value, "acme", "the default workspace prefills the form");
    token!.value = "test-admin-key";
    form.fire("submit");
    await settle();

    assert.equal(token!.value, "", "the key leaves the form as soon as it is read");
    assert.equal(nav.hidden, false);
    assert.equal(requests[0]?.url, "/admin/v1/workspaces/acme/destinations");
    for (const r of requests) {
      assert.equal((r.init.headers as Record<string, string>).Authorization, "Bearer test-admin-key");
      assert.equal(r.init.mode, "same-origin");
      assert.equal(r.init.credentials, "omit");
      assert.equal(r.url.includes("test-admin-key"), false, "no credential in any URL");
    }
    assert.ok(requests.some((r) => r.url.startsWith("/admin/v1/workspaces/acme/events")), "the live inspector polls events");
    assert.ok(text().includes(hostile), "hostile text is shown verbatim");
    assert.equal(all(root, (e) => e.tagName === "IMG").length, 0, "and never becomes markup");
    const tabs = all(nav, (e) => e.tagName === "BUTTON");
    assert.deepEqual(tabs.map((b) => b.getAttribute("data-tab")), ["destinations", "audiences", "metrics", "suppressions", "objects", "inspector", "governance"]);

    // Every surface renders against the API without an error, and API text stays text everywhere.
    const statusLine = all(root, (e) => e.getAttribute("role") === "status")[0]!;
    const expectations: Record<string, RegExp> = {
      inspector: /Live[\s\S]*Order trace[\s\S]*Source connectors[\s\S]*Event data[\s\S]*invoice_paid[\s\S]*Profile decision/,
      destinations: /Destination[\s\S]*Success, 24 h[\s\S]*Failed, 24 h[\s\S]*Ads[\s\S]*circuit open[\s\S]*More numbers/,
      governance: /Events 1[\s\S]*Rule sets[\s\S]*Did not match[\s\S]*Rejected 0[\s\S]*Deletion requests[\s\S]*Consent history/,
      audiences: /Edit group[\s\S]*audience-ir\/1[\s\S]*sync blocked[\s\S]*No static lists[\s\S]*Import profiles from CSV[\s\S]*Cohort syncs[\s\S]*No cohort syncs/,
      objects: /Record types[\s\S]*No record types yet/,
      suppressions: /Do not contact[\s\S]*Add contacts[\s\S]*No contact blocks match/,
      metrics: /Event metrics[\s\S]*lower bound[\s\S]*Build segment/,
      journeys: /Steps[\s\S]*Simulate journey[\s\S]*Compare outcomes[\s\S]*Sending limits[\s\S]*does not serve frequency caps yet/,
    };
    for (const tab of tabs) {
      tab.fire("click");
      if (tab.getAttribute("data-tab") === "audiences") assert.match(text(), /New list/, "create a list while reads are pending");
      await settle();
      const name = tab.getAttribute("data-tab")!;
      assert.match(text(), expectations[name]!, name);
      if (name === "destinations") {
        assert.match(text(), /success rate 25\.0%/i);
        assert.equal(all(root, e => e.tagName === "DETAILS" && /success rate 25\.0%/i.test(e.textContent)).length, 0);
      }
      assert.equal(statusLine.textContent, "", `${name}: ${statusLine.textContent}`);
      assert.equal(tab.getAttribute("aria-selected"), "true");
      assert.equal(all(root, (e) => e.tagName === "IMG").length, 0);
    }
    const openJourneys = async () => {
      tabs.find((t) => t.getAttribute("data-tab") === "audiences")!.fire("click");
      await settle();
      const journeys = all(root, (e) => e.getAttribute("role") === "tab" && e.textContent.startsWith("Journeys"))[0]!;
      journeys.fire("click");
      await settle();
      assert.equal(journeys.getAttribute("aria-selected"), "true");
    };
    await openJourneys();
    await settle();
    assert.match(text(), expectations.journeys!);
    assert.equal(all(root, (e) => e.tagName === "G" && e.className.startsWith("tile")).length, 13, "the sample journey draws 13 tiles");

    const buttonNamed = (label: string, scope: FakeNode = body) => all(scope, (e) => e.tagName === "BUTTON" && e.textContent === label)[0]!;
    const labelled = (label: string) => all(root, (e) => e.getAttribute("aria-label") === label)[0]!;
    const sent = (suffix: string) => requests.filter((r) => r.url.split("?")[0]!.endsWith(suffix));
    const openTab = async (name: string) => {
      tabs.find((t) => t.getAttribute("data-tab") === name)!.fire("click");
      await settle();
    };

    const checkTime = labelled("Check at");
    assert.match(checkTime.parentNode!.textContent, /15 Jan.*12:00 UTC/);
    checkTime.value = "2026-01-15T09:00:00-05:00";
    checkTime.fire("input");
    assert.match(checkTime.parentNode!.textContent, /15 Jan.*14:00 UTC/);
    checkTime.value = "2026-01-15T12:00:00Z";
    checkTime.fire("input");

    const count = labelled("Number of sample profiles");
    count.value = "5";
    count.fire("input");
    const profiles = JSON.parse(labelled("Simulation profiles JSON").value) as { profileId: string }[];
    assert.equal(new Set(profiles.map(p => p.profileId)).size, 5);
    const custom = labelled("Simulation profiles JSON");
    custom.value = '[{"profileId":"custom"}]';
    custom.fire("input");
    assert.equal(count.disabled, true, "do not overwrite custom profiles");

    // Frequency caps on a server without the routes: the editor still validates, and the server buttons are off.
    assert.match(labelled("Frequency cap policy JSON").value, /"all-daily"/, "the starter draft fills the editor");
    assert.equal(buttonNamed("Save policy").disabled, true);
    const editor = labelled("Frequency cap policy JSON");
    editor.value = JSON.stringify({ rules: [{ id: "a", scope: "fax", maxSends: 0, windowSec: 60 }], quietHours: { startHour: 5, endHour: 5, timezone: "Mars/Base" } });
    editor.fire("input");
    assert.equal(all(root, (node) => node.tagName === "LABEL" && node.textContent === "Time zone").length, 0,
      "invalid policy JSON cannot leave a stale time zone editor");
    assert.match(text(), /scope is one of[\s\S]*maxSends is a whole number[\s\S]*distinct start and end hours[\s\S]*IANA timezone/);

    // Holdout lift for the selected saved journey, with the SRM alarm raised.
    labelled("Open Winback").fire("click");
    await settle();
    assert.match(labelled("Journey graph JSON").value, /saved-entry/);
    assert.match(labelled("Steps").textContent, /Manual/);
    buttonNamed("Compare outcomes").fire("click");
    await settle();
    const [lift] = sent("/lift");
    assert.equal(new URL(lift!.url, "https://x").search, "?currency=USD&windowDays=30&sequentialAlpha=0.05&cupedLookbackDays=30");
    assert.match(text(), /Sample ratio mismatch: holdout is 5\.0% of profiles, expected 10\.0%/);
    const ratioAlert = all(root, (e) => e.getAttribute("role") === "alert" && e.textContent.includes("Sample ratio mismatch"));
    assert.equal(ratioAlert.length, 1, "SRM is announced as an alert");
    assert.match(text(), /Sample share differs from expected/);
    assert.match(text(), /mSPRT significant at α=0\.05, but SRM voids it[\s\S]*void \(SRM\)[\s\S]*Variance reduction38\.0%/);
    assert.doesNotMatch(statusLine.textContent, /Could not/);

    // The same view against a server that serves frequency caps: load, save, dry-run and a confirmed delete.
    const caps = `${W}/cdp/frequency-caps`;
    const saved = { workspaceId: "ws", rules: [{ id: "email-daily", scope: "email", maxSends: 1, windowSec: 86_400 }] };
    answers[caps] = { policy: saved };
    answers[`PUT ${caps}`] = { policy: saved };
    answers[`DELETE ${caps}`] = { deleted: true };
    answers[`${caps}/evaluate`] = { verdict: { allowed: false, reason: "channel_cap", retryAfterSec: 3_600, matchedRuleId: "email-daily" }, policy_applied: true, prior_send_count: 2, at: "2026-01-15T12:00:00Z" };
    await openJourneys();
    assert.match(text(), /The saved workspace policy[\s\S]*Most emails a day/);
    assert.doesNotMatch(text(), /Most emails a day1 a day1 a day/, "unchanged limits stay out of the comparison");
    buttonNamed("Save policy").fire("click");
    await settle();
    assert.deepEqual(JSON.parse(String(sent("/frequency-caps").find((r) => r.init.method === "PUT")!.init.body)), saved);
    const maximum = all(root, (node) => node.tagName === "LABEL" && node.textContent === "Most emails a day")[0]!;
    const sends = all(maximum, (node) => node.tagName === "INPUT")[0]!;
    assert.equal(String(sends.value), "1");
    sends.value = "3";
    sends.fire("input");
    assert.match(text(), /Most emails a day1 a day3 a day/);
    buttonNamed("Check limits").fire("click");
    await settle();
    const evaluation = JSON.parse(String(sent("/frequency-caps/evaluate")[0]!.init.body)) as { policy: unknown; channel: string; at: string; prior_sends: unknown[] };
    assert.deepEqual(evaluation.policy, { ...saved, rules: [{ ...saved.rules[0], maxSends: 3 }] }, "the dry run tests the draft in the editor");
    assert.equal(evaluation.channel, "email");
    assert.equal(evaluation.at, "2026-01-15T12:00:00Z");
    assert.equal(evaluation.prior_sends.length, 2);
    assert.match(text(), /Blocked[\s\S]*Channel cap[\s\S]*Rule email-daily/);
    buttonNamed("Delete policy").fire("click");
    assert.equal(sent("/frequency-caps").some((r) => r.init.method === "DELETE"), false, "nothing is deleted before the operator confirms");
    buttonNamed("Delete policy", all(body, node => node.tagName === "DIALOG").at(-1)!).fire("click");
    await settle();
    assert.equal(sent("/frequency-caps").filter((r) => r.init.method === "DELETE").length, 1);
    assert.equal(statusLine.textContent, "Frequency caps deleted.");

    // Profile Decision API: the identifier goes only into the POST body and is cleared from the form.
    await openTab("inspector");
    const lookup = all(root, (e) => e.tagName === "SELECT" && e.children.some((o) => o.getAttribute("value") === "user_id"))[0]!;
    lookup.value = "email";
    lookup.fire("change");
    const identifier = labelled("Identifier");
    identifier.value = "ada@example.com";
    buttonNamed("Check profile").fire("click");
    await settle();
    const [decision] = sent("/cdp/profiles/decision");
    assert.equal(decision!.init.method, "POST");
    assert.deepEqual(JSON.parse(String(decision!.init.body)), { email: "ada@example.com" });
    assert.equal(identifier.value, "");
    assert.equal(requests.some((r) => r.url.includes("ada@example")), false, "no identifier in any URL");
    assert.equal(text().includes("ada@example.com"), false, "the identifier is not echoed on the page");
    assert.match(text(), /suppressed[\s\S]*cache HIT[\s\S]*Resolved, but suppressed on email[\s\S]*email_hash[\s\S]*VIP[\s\S]*holdout · control[\s\S]*email: suppressed/);
    assert.ok(text().includes(hostile), "trait values stay text");

    // Source connectors: preview and a dry-run plan, never a live replay.
    buttonNamed("Preview mapping").fire("click");
    await settle();
    const [preview] = sent("/sources/connectors/stripe/preview");
    assert.equal((JSON.parse(String(preview!.init.body)) as { payload: { type: string } }).payload.type, "invoice.paid");
    assert.match(text(), /writes 0[\s\S]*1 event\(s\)/);
    const replaySource = all(root, (e) => e.tagName === "SELECT" && e.children.some(o => o.textContent === "Choose a source"))[0]!;
    replaySource.value = "s1";
    replaySource.fire("change");
    assert.equal(buttonNamed("Use this checkpoint").disabled, true);
    buttonNamed("Plan replay").fire("click");
    await settle();
    const plan = JSON.parse(String(sent("/replay-plan")[0]!.init.body)) as { mode: string; source_id: string; deliveries: unknown[] };
    assert.equal(buttonNamed("Use this checkpoint").disabled, false);
    buttonNamed("Use this checkpoint").fire("click");
    assert.equal(labelled("Replay checkpoint JSON").value, '{"version":1}');
    assert.equal(plan.mode, "dry_run");
    assert.equal(plan.source_id, "s1");
    assert.equal(plan.deliveries.length, 1);
    assert.match(text(), /Would emit1[\s\S]*nothing ingested|nothing ingested[\s\S]*Would emit1/);
    assert.equal(statusLine.textContent, "");
    assert.equal(all(root, (e) => e.tagName === "IMG").length, 0);

    // Cohort sync create: the form is driven by the adapter table, the body is exactly the strict one, and the secret leaves the DOM.
    const AUDIENCE = "7a1f0c9e-0000-4000-8000-0000000000aa";
    answers[`${W}/cdp/audiences`] = { audiences: [{ audience_id: AUDIENCE, name: "VIP", portability_tier: "portable", ir_json: {}, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", graph_usable: true }] };
    answers[`POST ${W}/cdp/audience-syncs`] = { sync_id: "s1", audience_id: AUDIENCE, name: "Weekly VIP", destination_type: "klaviyo_list", enabled: true, schedule_minutes: 60, last_synced_at: null, last_generation: 0 };
    await openTab("audiences");
    buttonNamed("New cohort sync").fire("click");
    const card = all(root, (e) => e.tagName === "H3" && e.textContent === "New cohort sync")[0]!.parentNode as FakeElement;
    const selectWith = (value: string) => all(card, (e) => e.tagName === "SELECT" && all(e, (o) => o.tagName === "OPTION" && o.getAttribute("value") === value).length > 0)[0]!;
    const inputIn = (label: string) => all(card, (e) => e.tagName === "LABEL" && e.textContent.startsWith(label))[0]!.childNodes.find((n): n is FakeElement => n instanceof FakeElement && n.tagName === "INPUT")!;
    selectWith(AUDIENCE).value = AUDIENCE;
    selectWith(AUDIENCE).fire("change");
    selectWith("klaviyo_list").value = "klaviyo_list";
    selectWith("klaviyo_list").fire("change");
    const typeInto = (control: FakeElement, value: string) => {
      control.value = value;
      control.fire("input");
    };
    typeInto(inputIn("Name"), "Weekly VIP");
    typeInto(inputIn("List ID"), "L1");
    typeInto(inputIn("External ID column"), "email");
    const secret = inputIn("Private API key");
    assert.equal(secret.getAttribute("type"), "password");
    assert.equal(secret.getAttribute("autocomplete"), "off");
    typeInto(secret, "sekret-value");
    buttonNamed("Create sync").fire("click");
    await settle();
    const [created] = sent("/cdp/audience-syncs").filter((r) => r.init.method === "POST");
    assert.deepEqual(JSON.parse(String(created!.init.body)), {
      audience_id: AUDIENCE, name: "Weekly VIP", destination_type: "klaviyo_list", config: { list_id: "L1", external_id_field: "email" }, credentials: { token: "sekret-value" }, enabled: true, schedule_minutes: 60,
    });
    assert.equal(secret.value, "", "the credential is cleared from the DOM after submit");
    assert.equal(requests.some((r) => r.url.includes("sekret-value")), false, "no credential in any URL");
    assert.equal(text().includes("sekret-value"), false);
    assert.equal(statusLine.textContent, "Created “Weekly VIP”.");

    cdpOn = false;
    tabs.find((t) => t.getAttribute("data-tab") === "audiences")!.fire("click");
    await settle();
    assert.match(text(), /Optional CDP disabled/);
    assert.equal(statusLine.textContent, "");
    tabs[0]!.fire("click");
    await settle();

    const disconnect = all(root, (e) => e.tagName === "BUTTON" && e.textContent === "Sign out")[0]!;
    disconnect.fire("click");
    const before = requests.length;
    await settle();
    assert.match(text(), /Sign in to Connections/);
    assert.equal(nav.hidden, true);
    assert.equal(requests.length, before, "no request after disconnect");
    assert.ok(windowListeners.has("pagehide"), "the page forgets the credential on pagehide");
  });
});
