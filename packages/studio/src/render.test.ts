import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { buildClientBundle, generatedSource } from "./bundle.ts";
import { CLIENT_BUNDLE } from "./client-bundle.generated.ts";
import { createStudioRouter, renderStudioHtml, studioResponse } from "./render.ts";
import { STUDIO_TABS } from "./tabs.ts";

const SRC = fileURLToPath(new URL(".", import.meta.url));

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
    assert.deepEqual([...csp.keys()], ["default-src", "connect-src", "frame-ancestors", "base-uri", "form-action", "script-src", "style-src"]);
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
      [`${W}/analytics/overview`]: { consent: [{ scope: "marketing", events: 4 }], destinations: [] },
      [`${W}/destinations/d1/health`]: { destination_id: "d1", type: "meta", enabled: true, test_mode: false, window_hours: 24, needs_reauth: false, paused: true, paused_reason: hostile, counts: { delivered: 3 }, success_rate: 1, queue: { pending: 0, in_flight: 0 }, last_error: null, last_success_at: null, match_inputs: { events: 3, present: { em: 3 } } },
      [`${W}/tracking-plans`]: { tracking_plans: [] },
      [`${W}/tracking-plans/violations`]: { violations: [] },
      [`${W}/log`]: { entries: [], next_before_id: null },
      [`${W}/erasures`]: [],
      [`${W}/cdp/data-graph`]: { graph: { parentModel: "customers", models: { customers: { name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id", columns: { country: { name: "country", valueType: "string", privacy: "sync_blocked", sensitivity: "internal" } } } } }, version: 1, isDefault: false },
      [`${W}/cdp/audiences`]: { audiences: [] },
      [`${W}/cdp/lists`]: { lists: [] },
      [`${W}/cdp/audience-syncs`]: [],
      [`${W}/cdp/cohort-outbox`]: { counts: { pending: 0, leased: 0, delivered: 0, dead_letter: 0 }, rows: [] },
      [`${W}/cdp/journeys`]: { journeys: [] },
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
        const known = Object.hasOwn(answers, path) && (cdpOn || !path.includes("/cdp/"));
        return new Response(JSON.stringify(known ? answers[path] : { error: "not_found" }), { status: known ? 200 : 404, headers: { "content-type": "application/json" } });
      },
    };
    const context = vm.createContext(sandbox);
    vm.runInContext("globalThis.window = globalThis; globalThis.parent = globalThis;", context);
    vm.runInContext(script, context);

    const text = () => root.textContent;
    assert.match(text(), /Connect a workspace/);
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
    assert.deepEqual(tabs.map((b) => b.getAttribute("data-tab")), [...STUDIO_TABS]);

    // Every surface renders against the API without an error, and API text stays text everywhere.
    const statusLine = all(root, (e) => e.getAttribute("role") === "status")[0]!;
    const expectations: Record<string, RegExp> = {
      inspector: /Live events[\s\S]*Order trace/,
      destinations: /Ads[\s\S]*circuit open[\s\S]*Reconciliation and signal quality/,
      governance: /Tracking plan[\s\S]*Contract violations[\s\S]*Consent audit[\s\S]*Erasure requests/,
      audiences: /Audience builder[\s\S]*audience-ir\/1[\s\S]*sync blocked[\s\S]*Static lists[\s\S]*Cohort sync outbox/,
      journeys: /Journey canvas[\s\S]*30-day virtual clock/,
    };
    for (const tab of tabs) {
      tab.fire("click");
      await settle();
      const name = tab.getAttribute("data-tab")!;
      assert.match(text(), expectations[name]!, name);
      assert.equal(statusLine.textContent, "", `${name}: ${statusLine.textContent}`);
      assert.equal(tab.getAttribute("aria-selected"), "true");
      assert.equal(all(root, (e) => e.tagName === "IMG").length, 0);
    }
    assert.equal(all(root, (e) => e.tagName === "G" && e.className.startsWith("tile")).length, 13, "the sample journey draws 13 tiles");

    cdpOn = false;
    tabs.find((t) => t.getAttribute("data-tab") === "audiences")!.fire("click");
    await settle();
    assert.match(text(), /Optional CDP disabled/);
    assert.equal(statusLine.textContent, "");
    tabs[0]!.fire("click");
    await settle();

    const disconnect = all(root, (e) => e.tagName === "BUTTON" && e.textContent === "Disconnect")[0]!;
    disconnect.fire("click");
    const before = requests.length;
    await settle();
    assert.match(text(), /Connect a workspace/);
    assert.equal(nav.hidden, true);
    assert.equal(requests.length, before, "no request after disconnect");
    assert.ok(windowListeners.has("pagehide"), "the page forgets the credential on pagehide");
  });
});
