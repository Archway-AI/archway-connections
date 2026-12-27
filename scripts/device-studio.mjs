import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";

const tools = createRequire(resolve(process.env.PLAYWRIGHT_DIR ?? ".", "package.json"));
const { chromium, firefox } = tools("playwright-core");
const engine = process.env.STUDIO_BROWSER ?? "chromium";
assert.ok(engine === "chromium" || engine === "firefox");

const html = `<!doctype html><title>Device SDK test shop</title>
<link rel="icon" href="data:,">
<script type="module">
import { DeviceWebClient } from "/index.js";
window.disabledLoads = 0;
window.deviceErrors = [];
window.client = new DeviceWebClient({
  endpoint: "/collect", writeKey: "wk_browser_test", maxRetries: 0, flushIntervalMs: 60000,
  devicePlugins: [
    { name: "disabled", enabled: false, events: ["purchase"], load() { window.disabledLoads++; } },
    { name: "test", enabled: true, events: ["purchase", "held"], properties: ["currency","value_minor"],
      async load(signal) {
        const { start } = await import("/test-vendor.js");
        if (signal.aborted) return;
        return start(signal);
      }
    }
  ],
  onDeviceError: (name, stage) => window.deviceErrors.push([name, stage])
});
</script>`;

const vendor = `
export function start(signal) {
  document.cookie = "device=active; Path=/; SameSite=Lax";
  signal.addEventListener("abort", () => { document.cookie = "device=; Max-Age=0; Path=/"; });
  return event => fetch("/device", { method: "POST", signal, body: JSON.stringify(event) });
}`;

test("mixed-mode purchase, consent revocation, offline recovery and shared browser", async t => {
  const cloud = [];
  const device = [];
  const purchases = new Set();
  let loads = 0;
  const dist = resolve(process.env.WEB_DIST ?? "packages/web/dist");
  const server = createServer(async (req, res) => {
    if (req.url === "/") {
      res.setHeader("Content-Type", "text/html");
      return res.end(html);
    }
    if (req.url === "/device" || req.url === "/collect/v1/batch") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const events = req.url === "/device" ? [JSON.parse(body)] : JSON.parse(body).batch;
      (req.url === "/device" ? device : cloud).push(...events);
      for (const event of events) if (event.event_name === "purchase") purchases.add(event.event_id);
      return res.writeHead(202).end();
    }
    res.setHeader("Content-Type", "text/javascript");
    if (req.url === "/test-vendor.js") {
      loads++;
      return res.end(vendor);
    }
    if (/^\/[a-z-]+\.js$/.test(req.url)) {
      const js = await readFile(resolve(dist, req.url.slice(1))).catch(() => null);
      if (js) return res.end(js);
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await (engine === "chromium" ? chromium : firefox).launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.name));
  const requests = [];
  page.on("request", r => requests.push(r.url()));
  await page.goto(origin);
  await page.waitForFunction(() => Boolean(globalThis.client));
  t.diagnostic(engine + " " + browser.version() + ", loopback collector and test device");
  const snapshot = () => page.evaluate(() => ({
    cookie: globalThis.document.cookie, storage: globalThis.localStorage.length, disabled: globalThis.disabledLoads,
    errors: globalThis.deviceErrors,
  }));
  const empty = { cookie: "", storage: 0, disabled: 0, errors: [] };
  const loaded = requests.length;
  await page.evaluate(async () => {
    const c = globalThis.client;
    c.track("held");
    await c.flush();
  });
  assert.equal(requests.length, loaded);
  assert.deepEqual(await snapshot(), empty);
  await page.evaluate(async () => {
    const c = globalThis.client;
    c.setConsent("marketing");
    await c.flush();
  });
  assert.equal(cloud.length, 1);
  assert.equal(loads, 0);
  assert.equal(device.length, 0);
  t.diagnostic("Unknown consent issued zero requests and wrote zero cookies. Held event resumed only on the collector.");

  const sent = page.waitForResponse(r => r.url() === origin + "/device" && r.status() === 202);
  const joint = await page.evaluate(async () => {
    const c = globalThis.client;
    c.identify("a", { email: "a@example.test" });
    const id = c.order({ orderId: "42", valueMinor: 499, currency: "USD", properties: { note: "excluded" } });
    await c.flush();
    return id;
  });
  await sent;
  assert.equal(loads, 1);
  assert.equal(device.length, 1);
  assert.equal(joint, "purchase_42");
  assert.equal(cloud.at(-1).event_id, joint);
  assert.deepEqual(device[0], {
    event_id: joint, event_name: "purchase", occurred_at: cloud.at(-1).occurred_at, properties: { currency: "USD", value_minor: 499 },
  });
  assert.deepEqual([...purchases], [joint]);
  assert.match((await snapshot()).cookie, /device=active/);
  assert.equal((await snapshot()).disabled, 0);
  t.diagnostic("Two receipts for purchase_42 shared one key at the mock. No identity, traits or custom note reached the device.");

  const beforeDenial = requests.length;
  await page.evaluate(async () => {
    const c = globalThis.client;
    c.setConsent("denied");
    c.identify("forbidden");
    c.order({ orderId: "43", valueMinor: 500, currency: "USD" });
    await c.flush();
  });
  assert.deepEqual(await snapshot(), empty);
  assert.equal(requests.length, beforeDenial);
  t.diagnostic("Withdrawal cleared both cookies and blocked new device and cloud writes.");

  await page.context().setOffline(true);
  const state = await page.evaluate(async () => {
    const c = globalThis.client;
    c.setConsent("analytics");
    const ids = [c.track("before_login"), c.identify("b"), c.track("after_login")];
    await c.flush();
    return { ids, stats: c.stats(), id: c.getAnonymousId() };
  });
  assert.equal(state.stats.queued, 3);
  assert.equal(state.stats.failedBatches, 1);
  await page.context().setOffline(false);
  await page.evaluate(() => globalThis.client.flush());
  assert.deepEqual(cloud.slice(-3).map(e => e.event_id), state.ids);
  assert.deepEqual(cloud.slice(-3).map(e => e.identity.user_id), [undefined, "b", "b"]);
  await page.reload();
  await page.waitForFunction(() => Boolean(globalThis.client));
  assert.equal(await page.evaluate(() => globalThis.client.getAnonymousId()), state.id);
  const afterReset = await page.evaluate(async () => {
    const c = globalThis.client;
    c.setConsent("analytics");
    c.track("returning");
    c.reset();
    c.track("logged_out");
    c.identify("c");
    await c.flush();
    return c.getAnonymousId();
  });
  assert.notEqual(afterReset, state.id);
  assert.deepEqual(cloud.slice(-3).map(e => e.identity.user_id), ["b", undefined, "c"]);
  assert.deepEqual(cloud.slice(-3).map(e => e.identity.instance_id), [state.id, afterReset, afterReset]);
  assert.equal(device.length, 1);
  assert.deepEqual(errors, []);
  assert.ok(requests.every(url => url.startsWith(origin + "/")));
  t.diagnostic("Offline retry preserved the three IDs in order. Reload restored the login, logout rotated identity, next login stayed separate.");
});
