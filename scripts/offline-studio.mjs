import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const engine = process.env.STUDIO_BROWSER ?? "chromium";
assert.ok(["chromium", "firefox"].includes(engine));
const tools = createRequire(resolve(process.env.PLAYWRIGHT_DIR ?? ".", "package.json"));
const browser = tools("playwright-core")[engine];
const dist = resolve(process.env.WEB_DIST ?? "packages/web/dist");
const prior = process.env.PREVIOUS_WEB_DIST && resolve(process.env.PREVIOUS_WEB_DIST);
const shop = `<!doctype html><title>Offline shop</title><link rel="icon" href="data:,">
<script type="module">
import { createOfflineWebClient, LIBRARY_VERSION } from "/index.js";
window.libraryVersion = LIBRARY_VERSION;
window.openClient = currentUserId => createOfflineWebClient({
  currentUserId, endpoint: "/collect", writeKey: "wk_restart_fixture", maxRetries: 0, flushIntervalMs: 60000,
}).then(client => { window.client = client; });
</script>`;

test("offline journal survives a browser restart, same-schema library upgrade and a shared device", async t => {
  const receipts = [];
  const errors = [];
  let previousBuild = true;
  const loaded = new Set();
  if (prior) {
    assert.notEqual(await readFile(join(prior, "offline.js"), "utf8"), await readFile(join(dist, "offline.js"), "utf8"),
      "Use distinct SDK builds for upgrade testing");
  }
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    if (request.url === "/") {
      response.setHeader("Content-Type", "text/html");
      return response.end(shop);
    }
    if (request.url === "/collect/v1/batch") {
      let body = "";
      for await (const chunk of request) body += chunk;
      if (request.headers["x-write-key"] !== "wk_restart_fixture" || body.includes("wk_restart_fixture")) {
        errors.push("credential placement");
        return response.writeHead(400).end();
      }
      receipts.push(...JSON.parse(body).batch);
      return response.writeHead(202).end();
    }
    if (/^\/[a-z-]+\.js$/.test(request.url)) {
      const root = previousBuild && prior ? prior : dist;
      let source = await readFile(join(root, request.url.slice(1)), "utf8");
      if (request.url === "/offline.js") loaded.add(root);
      response.setHeader("Cache-Control", "no-store");
      // Simulate an older build with the same persisted schema. This is not a published release.
      if (!prior && previousBuild && request.url === "/client.js") {
        source = source.replace(/export const LIBRARY_VERSION = "[^"]+";/, 'export const LIBRARY_VERSION = "prior-fixture";');
      }
      response.setHeader("Content-Type", "text/javascript");
      return response.end(source);
    }
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const cleanup = new globalThis.AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const profile = cleanup.use(await mkdtempDisposable(join(tmpdir(), "connections-offline-")));
  async function restart(user) {
    const context = await browser.launchPersistentContext(profile.path, { headless: true });
    cleanup.defer(() => context.close());
    const page = await context.newPage();
    page.on("pageerror", e => errors.push(e.name));
    await page.goto(origin);
    await page.waitForFunction(() => !!globalThis.openClient);
    await page.evaluate(user => globalThis.openClient(user), user);
    return page;
  }
  const first = await restart(null);
  assert.equal(await first.evaluate(() => globalThis.localStorage.length), 0);
  await first.context().setOffline(true);
  const before = await first.evaluate(async () => {
    const c = globalThis.client;
    c.setConsent("analytics");
    const ids = [c.track("before_login"), c.identify("a"), c.track("cart")];
    await c.flush();
    return { ids, instance: c.getAnonymousId(), queued: c.stats().queued, version: globalThis.libraryVersion,
      leaked: JSON.stringify(globalThis.localStorage).includes("wk_restart_fixture"),
      cookieContainsQueue: globalThis.document.cookie.includes("before_login") };
  });
  assert.equal(before.queued, 3);
  assert.equal(before.leaked, false);
  assert.equal(before.cookieContainsQueue, false);
  await first.context().close();
  previousBuild = false;
  const second = await restart("a");
  const restored = await second.evaluate(async () => {
    const c = globalThis.client;
    const fresh = c.track("after_restart");
    await c.flush();
    return { fresh, instance: c.getAnonymousId(), version: globalThis.libraryVersion };
  });
  assert.equal(receipts.length, 0);
  assert.equal(restored.instance, before.instance);
  assert.notEqual(restored.version, "prior-fixture");
  await second.evaluate(async () => { globalThis.client.setConsent("analytics"); await globalThis.client.flush(); });
  assert.deepEqual(receipts.map(e => e.event_id), [...before.ids, restored.fresh]);
  assert.deepEqual(receipts.map(e => e.identity.user_id), [undefined, "a", "a", "a"]);
  if (!prior) assert.equal(before.version, "prior-fixture");
  else assert.deepEqual([...loaded], [prior, dist]);
  assert.deepEqual(receipts.map(e => e.context.library.version), [...Array(3).fill(before.version), restored.version]);
  t.diagnostic(engine + " preserved all three original IDs, capture order and login across browser processes. " +
    (prior ? "Two distinct local SDK builds loaded." : "Simulated a same-schema library version change.") +
    " No request before fresh consent.");

  await second.context().setOffline(true);
  await second.evaluate(() => {
    const c = globalThis.client;
    c.track("stale");
    c.reset();
    c.identify("b", { email: "private@example.test" });
  });
  await second.context().close();
  const third = await restart("c");
  const switched = await third.evaluate(async () => {
    const c = globalThis.client;
    c.setConsent("analytics");
    const id = c.track("new_session");
    await c.flush();
    return { id, instance: c.getAnonymousId(), snapshot: JSON.stringify(globalThis.localStorage) };
  });
  assert.notEqual(switched.instance, before.instance);
  assert.doesNotMatch(switched.snapshot, /stale|private@example/);
  assert.deepEqual(receipts.slice(4).map(e => [e.event_id, e.identity.user_id]), [[switched.id, "c"]]);
  await third.context().setOffline(true);
  await third.evaluate(() => {
    const c = globalThis.client;
    c.track("withdrawn");
    c.setConsent("denied");
  });
  await third.context().close();
  const fourth = await restart(null);
  await fourth.evaluate(async () => { globalThis.client.setConsent("marketing"); await globalThis.client.flush(); });
  assert.equal(receipts.length, 5);
  const sibling = await fourth.context().newPage();
  await sibling.goto(origin);
  await sibling.waitForFunction(() => !!globalThis.openClient);
  await fourth.evaluate(() => globalThis.client.track("other_tab_pending"));
  await sibling.evaluate(async () => { await globalThis.openClient(null); globalThis.client.reset(); });
  await fourth.waitForFunction(() => globalThis.client.stats().queued === 0);
  await fourth.evaluate(() => globalThis.client.flush());
  assert.equal(receipts.length, 5);
  t.diagnostic("Logout in a sibling tab stopped the older writer before it could retry.");
  t.diagnostic("Reset, replacement by a different customer and withdrawal left no stale receipt. The loopback collector received exactly five permitted events.");

  for (const loginFirst of [true, false]) {
    const previous = await sibling.evaluate(() => {
      const c = globalThis.client;
      c.reset();
      c.setConsent("marketing");
      const id = c.track("first_session");
      c.destroy();
      return id;
    });
    await sibling.reload();
    await sibling.waitForFunction(() => !!globalThis.openClient);
    const count = receipts.length;
    const login = await sibling.evaluate(async loginFirst => {
      await globalThis.openClient(null);
      const c = globalThis.client;
      if (!loginFirst) c.setConsent("marketing");
      const id = c.identify("u", { email: "demo@example.test" });
      if (loginFirst) await c.flush();
      return id;
    }, loginFirst);
    assert.equal(receipts.length, count);
    await sibling.evaluate(async () => { globalThis.client.setConsent("marketing"); await globalThis.client.flush(); });
    assert.deepEqual(receipts.slice(count).map(e => [e.event_id, e.identity.user_id]), [[previous, undefined], [login, "u"]]);
  }
  t.diagnostic("Across page reloads, login before or after the consent callback preserved the original anonymous event and its ID.");
  assert.deepEqual(errors, []);
});
