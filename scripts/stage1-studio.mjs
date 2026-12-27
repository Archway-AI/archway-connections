import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { redactKlaviyoBody } from "@archwayai/connections-destinations";
import { createStorefront } from "./stage1-pixel.mjs";
import { runRetlSync } from "../packages/server/src/retl/runner.ts";
import { runDueRetlSyncs } from "../packages/server/src/retl/scheduler.ts";
import { startFixture } from "./stage1-fixtures.mjs";
import { verifyConnectRuns } from "./stage1-connect.mjs";
import { verifyDebugger } from "./stage1-debugger.mjs";
import { compareTrigger, exportSyncChange, promoteSchedule, queueTrigger, restoreFirstName, restoreSchedule, verifyConfigAccess, verifyDeletion, verifyDiagnosis, verifyQueryApproval, verifyQueryDraft, verifyRunHistory, verifySyncDrafts, verifySurfaces, verifyWithdrawals } from "./stage1-surfaces.mjs";
import { completeRehearsal } from "./stage1-proof.mjs";

const tools = createRequire(resolve(process.env.PLAYWRIGHT_DIR ?? ".", "package.json"));
const { chromium, firefox } = tools("playwright-core");
const engine = process.env.STUDIO_BROWSER ?? "chromium";
assert.ok(engine === "chromium" || engine === "firefox", "Choose chromium or firefox for STUDIO_BROWSER");
const output = process.env.STUDIO_EVIDENCE_DIR;
const desktop = { width: 1440, height: 1000 };
const mobile = { width: 390, height: 844 };
const button = (page, name) => page.getByRole("button", { name, exact: true }).first();
const click = async (page, name) => button(page, name).click();
const visible = (page, text) => page.getByText(text).first().waitFor();

async function screenshot(page, name) {
  await page.evaluate(() => globalThis.document.fonts.ready);
  assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1), name + " horizontal overflow");
  if (output) {
    await mkdir(output, { recursive: true });
    // Keep the fixed mobile navigation at the bottom of the full-height capture.
    const original = page.viewportSize();
    if (original.width === mobile.width) {
      const height = await page.evaluate(() => globalThis.document.documentElement.scrollHeight);
      await page.setViewportSize({ width: original.width, height });
    }
    await page.screenshot({
      path: resolve(output, name + ".png"), fullPage: true, animations: "disabled",
      mask: [page.getByText(/^key:/)], maskColor: "#dedcd8",
    });
    if (original.width === mobile.width) await page.setViewportSize(original);
  }
}

async function createWebsite(page, appOrigin) {
  // The first signed-in navigation also compiles the Studio shell on the dev server.
  await page.goto(appOrigin + "/sources", { timeout: 120_000 });
  await click(page, "Add source");
  await page.getByRole("button", { name: /Web Pixel/ }).first().click();
  await page.getByLabel("Source name").fill("Storefront pixel");
  const environment = page.locator("#add-source-env");
  if (await environment.evaluate(el => el.tagName) === "SELECT") await environment.selectOption("test");
  else {
    await environment.click();
    await page.getByRole("option", { name: "Test", exact: true }).click();
  }
  const created = page.waitForResponse(r => r.url().endsWith("/api/studio/sources") && r.request().method() === "POST");
  await click(page, "Create source");
  const response = await created;
  assert.equal(response.status(), 201);
  const source = await response.json();
  assert.equal(response.request().postDataJSON().environment, "test");
  assert.equal(source.default_consent_scope, "unknown");
  assert.ok(source.write_key);
  await click(page, "Done");
  await page.reload();
  await visible(page, "Storefront pixel");
  return source;
}

async function withWebsite(t, run, options = {}) {
  const cleanup = new globalThis.AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const fixture = await startFixture(cleanup, { secondWorkspace: true, ...options });
  const browser = await (engine === "firefox" ? firefox : chromium).launch({ headless: true });
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ viewport: desktop, reducedMotion: "reduce" });
  page.setDefaultTimeout(45_000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.name));
  page.on("response", r => {
    const path = new URL(r.url()).pathname;
    if (r.status() >= 400 && path.startsWith("/api/")) t.diagnostic(r.request().method() + " " + path + " " + r.status());
  });
  t.diagnostic(browser.browserType().name() + " " + browser.version() + ", Studio + Connections on loopback, simulated vendors");
  try {
    const source = await createWebsite(page, fixture.appOrigin);
    t.diagnostic("OIDC login, test Pixel creation and reopen passed");
    await run(page, browser, source, fixture);
    assert.deepEqual(errors, []);
  } catch (err) {
    const path = new URL(page.url()).pathname;
    const headings = await page.locator("h1,h2,[role=alert]").allTextContents();
    t.diagnostic("Stopped on " + path + ", page errors " + errors.join(",") + ", headings " + headings.join(" ").slice(0, 220));
    // Playwright diagnostic URLs can contain a one-use Console callback code.
    if (err?.name === "AssertionError") throw err;
    assert.fail(String(err?.message ?? err).replace(/\?[^\s"']+/g, "?[redacted]"));
  }
}

test("Stage 1 in Studio", { timeout: 600_000 }, t => withWebsite(t, async (page, browser, source, fixture) => {
  await screenshot(page, "01-source");
  const { websiteProfile, retryEventId, storefront } = await website(t, page, browser, source, fixture);
  await warehouse(t, page, fixture, websiteProfile);
  await verifySurfaces(fixture, "paused");
  assert.ok(completeRehearsal(fixture.vendor.checkpoints), "The receiver checks must match the qualification command");
  t.diagnostic("Owner API, built CLI and MCP stdio agreed with Studio on both paused syncs and their schedules.");
  await verifyDebugger(t, page, fixture, source, retryEventId, screenshot);
  await verifyUncertainSummary(t, page, fixture, storefront);
  if (output) await writeReceipts(fixture.vendor);
}));

test("Explicit checkout and order mappings in Studio", { timeout: 240_000 }, t => withWebsite(t, async (page, browser, source, fixture) => {
  const { vendor, drain, db, apiBaseUrl, readbackKey } = fixture;
  const shop = await createStorefront({ browser, apiBaseUrl, writeKey: source.write_key });
  fixture.cleanup.defer(shop.close);
  const migrate = (name, action) => post(page, name, "/api/studio/migration", action);
  const input = JSON.parse(await readFile(new URL("../docs/examples/segment-klaviyo-subscriptions.json", import.meta.url), "utf8"));
  const checkout = input.data.subscriptions.find(row => row.trigger.includes("Checkout Started"));
  checkout.enabled = true;
  input.data.subscriptions.push({ ...checkout, id: "DemoSubscription5", name: "Order Completed",
    trigger: 'type = "track" and event = "Order Completed"' });
  await page.locator('a[href="/migration"]:visible').first().click();
  const exportPage = (rows, pagination) => ({
    name: pagination.current + ".json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ data: { subscriptions: rows, pagination: { ...pagination, totalEntries: 5 } } })),
  });
  await page.getByLabel("Import Segment JSON").setInputFiles([
    exportPage(input.data.subscriptions.slice(3), { current: "second", previous: "first" }),
    exportPage(input.data.subscriptions.slice(0, 3), { current: "first", next: "second" }),
  ]);
  await visible(page, "5 subscriptions loaded.");
  const review = await migrate("Review mappings", "review");
  assert.deepEqual(review.mappings.filter(m => m.enabled).map(m => m.event),
    ["identify", "product_added", "product_view", "checkout_started", "purchase_observed"]);
  await visible(page, "Order Completed records a browser observation");
  await screenshot(page, "15-commerce-review");
  await page.getByRole("checkbox", { name: "Use Archway field mappings" }).check();
  await migrate("Set up test routes", "setup");
  await page.reload();
  await visible(page, "Segment owns test delivery");
  const original = await verifyConfigAccess(apiBaseUrl, readbackKey);
  for (const route of original.config.resources.destinations) {
    assert.equal(route.testMode, true);
    assert.equal(route.config.eventMap.checkout_started, "Checkout Started");
    assert.equal(route.config.eventMap.purchase_observed, "Order Completed");
  }
  await shop.consent("marketing");
  await shop.identify("web-1", "shopper@example.test");
  await shop.track("checkout_started");
  await shop.track("purchase_observed");
  await drain();
  const { requests } = vendor;
  assert.ok(requests.every(r => r.path === "segment"));
  assert.deepEqual(requests.flatMap(r => r.body.batch.map(item => item.event ?? item.type)).sort(),
    ["Checkout Started", "Order Completed", "identify"]);
  const before = requests.length;
  await migrate("Preview switch", "preview");
  await migrate("Switch to Klaviyo", "apply");
  await drain();
  assert.equal(requests.length, before);
  await shop.track("checkout_started");
  const order = { order_id: "order-18", conversion_key: "order:order-18" };
  await shop.track("purchase_observed", order);
  const duplicate = await shop.track("purchase_observed", order);
  assert.equal(duplicate.results[0].status, "duplicate");
  await drain();
  const delivered = requests.slice(before);
  assert.equal(delivered.length, 2);
  const events = [];
  for (const { path, status, body } of delivered) {
    assert.equal(path, "event");
    assert.equal(status, 202);
    const attributes = body.data.attributes;
    const { rows: [row] } = await db.pool.query(
      "select occurred_at, event_name, trust from events where event_id = $1", [attributes.unique_id]);
    const purchase = row.event_name === "purchase_observed";
    assert.equal(row.trust, 1);
    if (purchase) assert.equal(attributes.unique_id, "purchase_order-18");
    assert.equal(attributes.value, 24);
    assert.equal(attributes.value_currency, "USD");
    assert.deepEqual(attributes.properties.Items, [
      { ProductID: "sku-17", ProductName: "Canvas tote", Quantity: 1, ItemPrice: 24, RowTotal: 24 },
    ]);
    events.push({ timestamp: Math.floor(row.occurred_at.getTime() / 1000),
      metric: purchase ? "Order Completed" : "Checkout Started",
      properties: { ItemNames: ["Canvas tote"], ...(purchase && { OrderId: "order-18" }) } });
  }
  assert.deepEqual(events.map(e => e.metric).sort(), ["Checkout Started", "Order Completed"]);
  await vendor.check("Two commerce metrics", [{ externalId: "web-1", events }], ["web-2"]);
  const queued = await shop.track("checkout_started");
  const queuedStatus = async () => (await db.pool.query(
    "select status from deliveries where event_id = $1", [queued.eventId],
  )).rows.map(row => row.status);
  assert.deepEqual(await queuedStatus(), ["pending"]);
  const withdrawal = await shop.consent("denied");
  assert.deepEqual(withdrawal.results.map(row => row.status), ["accepted"]);
  await drain();
  assert.deepEqual(await queuedStatus(), ["blocked_consent"]);
  assert.equal(requests.length, before + 2);
  await migrate("Preview rollback", "preview");
  await migrate("Return to Segment", "apply");
  await visible(page, "Segment owns test delivery");
  assert.equal((await verifyConfigAccess(apiBaseUrl, readbackKey)).revision, original.revision);
  if (output) await writeReceipts(vendor, "commerce-");
  t.diagnostic("Two out-of-order pages loaded five opt-in mappings. Two commerce metrics confirmed by GET. One order duplicate and one withdrawn checkout stopped. Original config restored.");
}));

async function post(page, name, endpoint, action, expected = 200) {
  const result = page.waitForResponse(r => r.request().method() === "POST" &&
    new URL(r.url()).pathname.endsWith(endpoint) && (!action || r.request().postDataJSON()?.action === action));
  const [response] = await Promise.all([result, click(page, name)]);
  assert.equal(response.status(), expected, name + " status " + response.status());
  return response.json();
}

// Exercise the public response shape with synthetic data. No live workspace or API key.
async function importSubscriptions(t, page, source, migrate) {
  const raw = await readFile(new URL("../docs/examples/segment-klaviyo-subscriptions.json", import.meta.url), "utf8");
  const observed = [];
  const leaks = [];
  const watch = request => {
    const url = new URL(request.url());
    const body = request.postData() ?? "";
    if (/DemoKlaviyoDestination|DemoSubscription|DemoEventAction|do-not-transmit|local-export\.json/.test(url.href + body)) {
      leaks.push(request.method());
    }
    if (request.method() === "POST" && url.pathname === "/api/studio/migration") observed.push(request.postDataJSON());
  };
  page.on("request", watch);
  const file = page.getByLabel("Import Segment JSON", { exact: true });
  const upload = data => file.setInputFiles({
    name: "local-export.json", mimeType: "application/json", buffer: Buffer.from(data),
  });
  const review = button(page, "Review mappings");
  const setup = button(page, "Set up test routes");
  const ack = page.getByRole("checkbox", { name: "Use Archway field mappings", exact: true });
  const text = page.getByLabel("Segment mappings", { exact: true });
  const manifest = {
    schema_version: "1", destination: "Klaviyo",
    subscriptions: ["Identify", "Product Added", "Product Viewed", "Checkout Started", "Order Completed"]
      .map((trigger, index) => ({ trigger, enabled: index < 3 })),
  };
  await page.setViewportSize(mobile);
  const incomplete = JSON.parse(raw);
  incomplete.data.pagination.next = "more";
  await upload(JSON.stringify(incomplete));
  await page.getByRole("alert").filter({ hasText: /complete/i }).waitFor();
  assert.ok(await review.isDisabled());
  await screenshot(page, "01b-incomplete-mobile");

  const custom = JSON.parse(raw);
  custom.data.subscriptions[0].settings.metric_name = "do-not-transmit";
  await text.fill(JSON.stringify(custom));
  await review.click();
  await page.getByRole("alert").filter({ hasText: /settings/i }).waitFor();
  assert.equal(observed.length, 0);
  assert.equal(leaks.length, 0);
  t.diagnostic("Incomplete file and custom metric rejected locally with zero migration requests.");

  const pasted = JSON.parse(raw);
  pasted.data.subscriptions[0].enabled = false;
  await text.fill(JSON.stringify(pasted));
  const first = await migrate("Review mappings", "review");
  assert.deepEqual(first.mappings.filter(m => m.enabled).map(m => m.trigger), ["Identify", "Product Added"]);
  await ack.waitFor();
  assert.ok(await setup.isDisabled());
  await ack.check();
  assert.ok(await setup.isEnabled());
  await click(page, "Edit mappings");
  await upload(" ".repeat(262_145));
  await page.getByRole("alert").filter({ hasText: /256 KiB/ }).waitFor();
  assert.ok(await review.isDisabled());
  assert.equal(observed.length, 1);
  await upload(raw);
  await visible(page, "4 subscriptions loaded.");
  // File selection must replace the earlier paste and require a fresh review.
  const latest = await migrate("Review mappings", "review");
  assert.notEqual(latest.revision, first.revision);
  assert.deepEqual(latest.mappings.filter(m => m.enabled).map(m => m.trigger), ["Identify", "Product Added", "Product Viewed"]);
  await ack.waitFor();
  const missing = page.getByRole("listitem").filter({ hasText: "Missing from export" });
  assert.equal(await missing.count(), 1);
  assert.match(await missing.innerText(), /Order Completed/);
  assert.match(await missing.innerText(), /Disabled/);
  assert.ok(!await ack.isChecked());
  assert.ok(await setup.isDisabled());
  await screenshot(page, "02a-import-mobile");
  await page.setViewportSize(desktop);
  await screenshot(page, "02-mapping-review");
  await ack.check();
  const saved = await migrate("Set up test routes", "setup");
  assert.equal(saved.owner, "segment");
  page.off("request", watch);
  assert.equal(leaks.length, 0);
  const original = structuredClone(manifest);
  original.subscriptions[2].enabled = false;
  assert.match(latest.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(observed, [
    { source_id: source.id, action: "review", manifest: original },
    { source_id: source.id, action: "review", manifest },
    { source_id: source.id, action: "setup", manifest, revision: latest.revision },
  ]);
  t.diagnostic("Paste enabled two triggers. Oversized replacement cleared the draft. File upload enabled three with a new review and fresh acknowledgement. Setup used only the latest revision. No export metadata or settings in migration requests.");
}

async function website(t, page, browser, source, fixture) {
  const { appOrigin, apiBaseUrl, db, vendor, drain, advance } = fixture;
  const { requests } = vendor;
  const migrate = (name, action, status) => post(page, name, "/api/studio/migration", action, status);
  const shop = await createStorefront({ browser, apiBaseUrl, writeKey: source.write_key });
  fixture.cleanup.defer(shop.close);
  await page.locator('a[href="/migration"]:visible').first().click();
  await click(page, "Load example");
  const manifest = page.getByLabel("Segment mappings");
  const example = JSON.parse(await manifest.inputValue());
  example.subscriptions[4].trigger = "Identify";
  await manifest.fill(JSON.stringify(example));
  await migrate("Review mappings", "review", 400);
  await visible(page, "Unsupported mappings.");
  await click(page, "Load example");
  const reviewed = await migrate("Review mappings", "review");
  assert.deepEqual(reviewed.mappings.filter(m => m.enabled).map(m => m.trigger), ["Identify", "Product Added", "Product Viewed"]);
  assert.deepEqual(reviewed.mappings.filter(m => !m.enabled).map(m => m.trigger), ["Checkout Started", "Order Completed"]);
  await visible(page, "Set up test routes");
  await click(page, "Edit mappings");
  await importSubscriptions(t, page, source, migrate);
  assert.equal(requests.length, 0);
  await page.reload();
  await visible(page, "Segment owns test delivery");
  assert.equal(await page.getByText("Disabled", { exact: true }).count(), 2);
  const initialConfig = await verifySurfaces(fixture, "setup");
  assert.equal((await shop.track("product_view")).results.length, 0);
  await shop.consent("marketing");
  await shop.identify("web-1", "shopper@example.test");
  const first = await shop.track("product_added");
  const retry = await shop.track("product_added", {}, { id: first.eventId });
  assert.equal(retry.results[0].status, "duplicate");
  await shop.track("product_view");
  await shop.track("checkout_started");
  await shop.track("purchase_observed");
  const busy = await migrate("Preview switch", "preview");
  assert.equal(busy.result.unsettled, 3);
  assert.ok(await button(page, "Switch to Klaviyo").isDisabled());
  await drain();
  assert.ok(requests.every(r => r.path === "segment"));
  const forwarded = requests.flatMap(r => r.body.batch);
  assert.deepEqual(forwarded.map(item => item.event ?? item.type).sort(), ["Product Added", "Product Viewed", "identify"]);
  for (const item of forwarded) assert.deepEqual(item.integrations, { All: false, "Klaviyo (Actions)": true });
  const preview = await migrate("Preview switch", "preview");
  assert.equal(preview.result.unsettled, 0);
  assert.equal(preview.result.comparison.both, 3);
  const beforeSwitch = requests.length;
  await screenshot(page, "02b-switch-ready");
  await migrate("Switch to Klaviyo", "apply");
  await visible(page, "Klaviyo owns test delivery");
  await page.reload();
  await visible(page, "Klaviyo owns test delivery");
  assert.notEqual(await verifySurfaces(fixture, "direct"), initialConfig);
  await drain();
  assert.equal(requests.length, beforeSwitch);
  await vendor.check("Switch without backfill", [], ["web-1", "web-2"]);
  t.diagnostic("5 mappings reopened, 3 enabled, 2 disabled, 1 duplicate, 3 pending prevented cutover. Segment alone accepted 3 before the switch.");
  await shop.identify("web-1", "shopper@example.test");
  await drain();
  assert.equal(requests.at(-1).path, "profile");
  const profile = requests.at(-1).body.data;
  assert.equal(profile.type, "profile");
  assert.equal(profile.attributes.external_id, "web-1");
  assert.equal(profile.attributes.email, "shopper@example.test");
  assert.ok(!("subscriptions" in profile.attributes));

  // Compare receipt timestamps to the source ledger, independent of the wire encoder.
  async function expectedEvent(eventId, metric, properties) {
    const { rows } = await db.pool.query("select occurred_at from events where event_id = $1", [eventId]);
    assert.equal(rows.length, 1);
    return { metric, properties, timestamp: Math.floor(new Date(rows[0].occurred_at).getTime() / 1000) };
  }
  const web = { externalId: "web-1", events: [] };
  await vendor.check("Identify", [web], ["web-2"]);
  const added = await shop.track("product_added");
  vendor.failOnce("after");
  await drain();
  const failure = requests.at(-1);
  assert.equal(failure.status, 503);
  assert.equal(failure.body.data.attributes.unique_id, added.eventId);
  web.events.push(await expectedEvent(added.eventId, "Product Added", {
    AddedItemProductID: "sku-17", AddedItemProductName: "Canvas tote", AddedItemPrice: 24,
  }));
  await vendor.check("Stored before 503", [web], ["web-2"]);
  const open = await migrate("Preview rollback", "preview");
  assert.equal(open.result.unsettled, 1);
  await visible(page, "Return to Segment");
  assert.ok(await button(page, "Return to Segment").isDisabled());
  await screenshot(page, "03-retry-open");
  advance();
  await drain();
  assert.equal(requests.at(-1).status, 202);
  assert.deepEqual(requests.at(-1).body, failure.body);
  await vendor.check("Retry without a duplicate", [web], ["web-2"]);
  const tester = await browser.newPage({ viewport: desktop, reducedMotion: "reduce" });
  tester.setDefaultTimeout(45_000);
  try {
    const { rows: [match] } = await db.pool.query(`SELECT e.id, d.destination_id FROM events e
      JOIN deliveries d ON e.id=d.event_row_id WHERE e.event_id=$1 AND e.source_id=$2 AND d.attempts=2`,
    [added.eventId, source.id]);
    assert.ok(match);
    const beforePreview = requests.length;
    await tester.goto(appOrigin + "/sources");
    await visible(tester, "Storefront pixel");
    await tester.goto(appOrigin + "/destinations/" + match.destination_id + "?tab=tester&event=" + match.id);
    const response = tester.waitForResponse(r => r.url().endsWith("/test-send") && r.request().method() === "POST");
    await click(tester, "Preview Klaviyo request");
    const receipt = await response;
    assert.equal(receipt.status(), 200);
    const input = receipt.request().postDataJSON();
    assert.equal(input.event.event_id, added.eventId);
    assert.equal(input.source_id, source.id);
    assert.equal(input.preview, true);
    assert.ok(!input.live);
    const result = await receipt.json();
    assert.equal(result.preview?.revision, failure.revision, result.decision?.reason);
    assert.equal(result.preview.url, "https://a.klaviyo.com/api/events");
    assert.deepEqual(result.preview.body, redactKlaviyoBody(failure.body));
    assert.ok(!JSON.stringify(result).includes(added.eventId));
    assert.equal(requests.length, beforePreview);
    await visible(tester, "Klaviyo request preview");
    await screenshot(tester, "03b-destination-preview");
    t.diagnostic("Klaviyo preview used the exact source row. Its redacted request matched the captured event at " + failure.revision + ". No preview send.");
  } finally {
    await tester.close();
  }
  const viewed = await shop.track("product_view");
  web.events.push(await expectedEvent(viewed.eventId, "Product Viewed", {
    ProductID: "sku-17", ProductName: "Canvas tote", Price: 24,
  }));
  await shop.track("checkout_started");
  await shop.track("purchase_observed");
  await drain();
  const direct = requests.slice(beforeSwitch);
  assert.deepEqual(direct.map(r => r.path), ["profile", "event", "event", "event"]);
  for (const r of direct) {
    assert.equal(r.contentType, "application/vnd.api+json");
    assert.ok(r.revision);
    if (r.path === "event") {
      const { metric, profile, unique_id } = r.body.data.attributes;
      assert.equal(metric.data.type, "metric");
      assert.equal(profile.data.type, "profile");
      assert.equal(profile.data.attributes.external_id, "web-1");
      assert.ok(unique_id);
    }
  }
  assert.deepEqual(direct.filter(r => r.status === 202).map(r => r.body.data.attributes.metric.data.attributes.name),
    ["Product Added", "Product Viewed"]);
  await vendor.check("Two enabled metrics", [web], ["web-2"]);
  t.diagnostic("Loopback GET confirmed one stored event before and after a 503 retry. Both metrics matched the source time, item and price.");

  const revoked = await shop.track("product_view");
  vendor.failOnce("before");
  await drain();
  assert.equal(requests.at(-1).status, 503);
  const beforeWithdrawal = requests.length;
  const queued = await shop.track("product_added");
  await shop.reload();
  assert.equal((await shop.track("product_view")).results.length, 0, "Reload cannot restore permission");
  const withdrawal = await shop.consent("denied");
  t.diagnostic("Withdrawal receipts after page reload: " + withdrawal.results.length);
  assert.equal((await shop.track("product_added")).results.length, 0);
  advance();
  await drain();
  const { rows } = await db.pool.query(
    "select destination_id, status from deliveries where event_id = any($1::text[])", [[revoked.eventId, queued.eventId]],
  );
  assert.deepEqual(rows.map(r => r.status), ["blocked_consent", "blocked_consent"]);
  assert.deepEqual(withdrawal.results.map(r => r.status), ["accepted"]);
  t.diagnostic("After reload and opt-out, both earlier deliveries were blocked_consent.");

  // A separate grant creates fresh pending work. Removing just marketing must
  // stop those sends even if the shopper never produces another track event.
  await shop.reload();
  assert.equal((await shop.consent("denied")).results.length, 0);
  await shop.consent("marketing");
  const identity = await shop.identify("web-1", "shopper@example.test");
  const item = await shop.track("product_added");
  const statuses = async () => (await db.pool.query(
    "select status from deliveries where event_id = any($1::text[])", [[identity.eventId, item.eventId]],
  )).rows.map(r => r.status);
  assert.deepEqual(await statuses(), ["pending", "pending"]);
  await shop.reload();
  const downgrade = await shop.consent("gpc");
  assert.ok(downgrade.results.length > 0);
  const decisions = await db.pool.query(
    `select consent_scope, ('uid:web-1' = any(person_keys)) as identified
       from events where event_id = any($1::text[]) and event_name = 'consent_updated'
       order by identified desc`,
    [downgrade.results.map(r => r.event_id)],
  );
  // The bridge covers the known shopper. Pixel's own consent_changed event
  // covers the newly loaded page with its anonymous browser identity.
  assert.deepEqual(decisions.rows, [
    { consent_scope: "analytics", identified: true },
    { consent_scope: "analytics", identified: false },
  ]);
  await drain();
  assert.deepEqual(await statuses(), ["blocked_consent", "blocked_consent"]);
  assert.equal(requests.length, beforeWithdrawal);
  t.diagnostic("The Pixel capped marketing at analytics for a GPC signal. Both new marketing deliveries stopped without another track event.");

  // Simulate a lost response *after* the collector has committed a full opt-out.
  // The fixture retains the two upstream receipts until a page call succeeds.
  await shop.reload();
  shop.loseNextResponse();
  await assert.rejects(shop.consent("denied"), /Connections declined the consent update/);
  await shop.reload();
  const retried = await shop.consent("denied");
  assert.deepEqual(retried.results.map(r => r.status), ["accepted", "duplicate"]);
  assert.ok(retried.results[0].event_id);
  assert.equal(retried.results[0].event_id, retried.results[1].event_id);
  const lastDecision = await db.pool.query(
    `select w.scope from consent_withdrawals w join events e on w.workspace_id = e.workspace_id
     where e.event_id = $1 and w.person_key = 'uid:web-1' and w.effective_at = e.occurred_at`,
    [retried.results[0].event_id],
  );
  assert.deepEqual(lastDecision.rows, [{ scope: "denied" }]);
  await shop.reload();
  assert.equal((await shop.consent("denied")).results.length, 0);
  t.diagnostic("Lost consent response recovered across reload. The same shopper's denial persisted with one accepted update, one duplicate and no further sends.");
  assert.equal(requests.length, beforeWithdrawal);
  await page.goto(appOrigin + "/destinations/" + rows[0].destination_id);
  await click(page, "Replay deliveries");
  await page.locator("#replay-to").fill(new Date().toISOString());
  const replay = await post(page, "Replay failed", "/replay");
  assert.equal(replay.requeued, 0);
  assert.ok(replay.blocked_consent >= 4);
  await visible(page, "Replay receipt");
  await screenshot(page, "04-replay");
  await drain();
  assert.equal(requests.length, beforeWithdrawal);
  await vendor.check("Withdrawal and failed-only replay", [web], ["web-2"]);
  t.diagnostic("Unknown and denied never tracked. Withdrawal stopped one pending event and one retry. Failed-only replay requeued zero.");

  await page.goto(appOrigin + "/migration");
  const rollback = await migrate("Preview rollback", "preview");
  assert.equal(rollback.result.unsettled, 0);
  await page.setViewportSize(mobile);
  await visible(page, "Return to Segment");
  await screenshot(page, "05-rollback-mobile");
  await migrate("Return to Segment", "apply");
  await visible(page, "Segment owns test delivery");
  await page.reload();
  await visible(page, "Segment owns test delivery");
  await page.setViewportSize(desktop);
  assert.equal(await verifySurfaces(fixture, "rollback"), initialConfig);
  t.diagnostic("Studio, owner API, built CLI and MCP stdio agreed on all five switches. Rollback restored the original configuration digest.");
  await drain();
  assert.equal(requests.length, beforeWithdrawal);
  const fresh = await createStorefront({ browser, apiBaseUrl, writeKey: source.write_key });
  fixture.cleanup.defer(fresh.close);
  await fresh.consent("marketing");
  await fresh.identify("web-2", "other@example.test");
  await drain();
  assert.equal(requests.length, beforeWithdrawal + 1);
  assert.equal(requests.at(-1).path, "segment");
  assert.equal(requests.at(-1).body.batch.length, 1);
  await fresh.track("product_view");
  await drain();
  assert.equal(requests.length, beforeWithdrawal + 2);
  assert.equal(requests.at(-1).path, "segment");
  const [returned] = requests.at(-1).body.batch;
  assert.equal(returned.event, "Product Viewed");
  assert.deepEqual(returned.integrations, { All: false, "Klaviyo (Actions)": true });
  await vendor.check("Return to Segment", [web], ["web-2"]);
  t.diagnostic("Mobile rollback restored Segment alone. The next Identify and Product Viewed matched the imported Actions rules without replay.");
  return { websiteProfile: web, retryEventId: added.eventId, storefront: fresh };
}

async function verifyUncertainSummary(t, page, { appOrigin, db, vendor }, storefront) {
  const writes = vendor.requests.length;
  const path = "/admin/v1/workspaces/studio";
  const counts = async () => (await db.call("GET", path + "/studio/overview", { admin: true })).json.counts;
  const before = await counts();
  assert.equal(before.deliveries_uncertain_24h, 0);
  const rehearsal = await storefront.track("product_view");
  const simulated = await db.pool.query(`
    UPDATE deliveries d SET status = 'delivered', last_error_class = 'dry_run', delivered_at = now(), attempts = 1
    FROM destinations dst WHERE d.destination_id = dst.id AND dst.test_mode AND dst.type = 'segment'
    AND d.event_id = $1 AND d.status = 'pending'`, [rehearsal.eventId]);
  assert.equal(simulated.rowCount, 1);
  const { eventId } = await storefront.track("product_view");
  // Seed the visible state here. recovery-proof.mjs exercises the actual lost HTTP response.
  const { rows } = await db.pool.query(`
    UPDATE deliveries d SET status = 'maybe_delivered', attempts = 1
    FROM destinations dst WHERE d.destination_id = dst.id AND dst.test_mode AND dst.type = 'segment'
    AND d.event_id = $1 AND d.status = 'pending' RETURNING d.id, d.destination_id`, [eventId]);
  assert.equal(rows.length, 1);
  const summary = await counts();
  assert.equal(summary.deliveries_delivered_24h, before.deliveries_delivered_24h);
  assert.equal(summary.deliveries_uncertain_24h, 1);
  await page.setViewportSize(desktop);
  await page.goto(appOrigin + "/");
  await visible(page, "Accepted (24h)");
  await visible(page, "1 uncertain");
  await screenshot(page, "13-uncertain-overview");
  await page.goto(appOrigin + "/destinations");
  await visible(page, "24h Accepted / Failed");
  await visible(page, /1 uncertain/);
  await screenshot(page, "14-uncertain-destinations");
  await page.goto(appOrigin + "/debugger?event=product_view", { waitUntil: "domcontentloaded" });
  const filters = page.getByRole("group", { name: "Filter by delivery status" });
  const inspect = id => page.getByRole("button", { name: "Inspect " + id, exact: true });
  await inspect(rehearsal.eventId).waitFor();
  await filters.getByRole("button", { name: /Dry run/ }).click();
  await inspect(rehearsal.eventId).getByText("1 dry run").waitFor();
  await filters.getByRole("button", { name: /Uncertain/ }).click();
  await inspect(eventId).getByText("1 uncertain").waitFor();
  await filters.getByRole("button", { name: /Accepted/ }).click();
  await inspect(rehearsal.eventId).waitFor({ state: "hidden" });
  await inspect(eventId).waitFor({ state: "hidden" });
  t.diagnostic("Dry run and Uncertain filters isolated the two seeded Segment deliveries. Neither appeared as accepted.");
  const settled = await db.call("POST", path + "/destinations/" + rows[0].destination_id + "/settle-ambiguous", {
    admin: true, body: { resolution: "dropped", delivery_ids: [rows[0].id], reason: "No request in the test receiver" },
  });
  assert.equal(settled.json.settled, 1);
  await page.goto(appOrigin + "/");
  await visible(page, "Accepted (24h)");
  assert.equal(await page.getByText(/1 uncertain/).count(), 0);
  assert.equal((await counts()).deliveries_delivered_24h, before.deliveries_delivered_24h);
  assert.equal(vendor.requests.length, writes);
  t.diagnostic("A seeded uncertain outcome appeared on Overview and Destinations. Reconciliation cleared it without changing accepted counts or sending.");
}


async function warehouse(t, page, fixture, web) {
  const { db, vendor, drain, advance, deps } = fixture;
  const { db: warehouse, bigqueryRows } = fixture.warehouse;
  const { requests } = vendor;
  const sync = (name, action, status) => post(page, name, "/api/studio/syncs", action, status);
  const change = query => warehouse.runtimePool.query(query);
  const before = requests.length;
  await page.clock.install({ time: deps.now() });
  await page.locator('a[href="/syncs"]:visible').first().click();
  await click(page, "New Klaviyo sync");
  await page.getByRole("combobox", { name: "Schedule" }).selectOption("15");
  await page.getByLabel("Model SQL").fill(
    "SELECT row_id, user_id, email, first_name, surname, town, state_code, postcode, nation, tier, is_vip, balance, consent_scope FROM warehouse_profiles");
  await page.getByLabel("Primary key", { exact: true }).fill("row_id");
  await page.getByLabel("Klaviyo external ID column").fill("user_id");
  await page.getByLabel("Last name column").fill("surname");
  await page.getByLabel("City column").fill("town");
  await page.getByLabel("Region column").fill("state_code");
  await page.getByLabel("Country column").fill("nation");
  await sync("Preview profiles", "preview");
  await visible(page, "Start with silent baseline");
  await page.getByLabel("Postal code column").fill("postcode");
  assert.equal(await button(page, "Start with silent baseline").count(), 0);
  for (const [n, column, property] of [[1, "tier", "Loyalty tier"], [2, "is_vip", "VIP"], [3, "balance", "vip"]]) {
    await click(page, "Add property");
    await page.getByLabel("Warehouse column " + n, { exact: true }).fill(column);
    await page.getByLabel("Klaviyo property " + n, { exact: true }).fill(property);
  }
  await click(page, "Preview profiles");
  await visible(page, "Use a different name for each Klaviyo property.");
  await page.getByLabel("Klaviyo property 3").fill("Points");
  await sync("Preview profiles", "preview");
  await visible(page, "Start with silent baseline");
  await click(page, "Add property");
  assert.equal(await button(page, "Start with silent baseline").count(), 0);
  await click(page, "Remove property 4");
  await sync("Preview profiles", "preview");
  await visible(page, "100 rows · 100 marketing · 0 held by consent");
  await screenshot(page, "06-warehouse-preview");
  await page.setViewportSize(mobile);
  await page.getByLabel("Postal code column").scrollIntoViewIfNeeded();
  await screenshot(page, "06-warehouse-columns-mobile");
  await page.getByLabel("Warehouse column 2").scrollIntoViewIfNeeded();
  await screenshot(page, "06-warehouse-properties-mobile");
  await page.setViewportSize(desktop);
  await change("update warehouse_profiles set postcode = '02109' where user_id = 'wh-1'");
  await sync("Start with silent baseline", "start", 409);
  await visible(page, "Preview profiles");
  await sync("Preview profiles", "preview");
  const started = await sync("Start with silent baseline", "start");
  await visible(page, "Silent baseline saved.");
  await page.reload();
  await visible(page, "PK row_id · Klaviyo external ID user_id");
  await page.getByText("Profile mappings", { exact: true }).click();
  for (const name of ["surname", "town", "state_code", "postcode", "nation", "Loyalty tier", "tier", "VIP", "is_vip", "Points", "balance"]) {
    await page.getByText(name, { exact: true }).first().waitFor();
  }
  const stateCount = async () => Number((await db.pool.query(
    "select count(*) from retl_sync_state where sync_id = $1", [started.id],
  )).rows[0].count);
  assert.equal(await stateCount(), 100);
  const keys = await db.pool.query("select row_key from retl_sync_state where sync_id = $1", [started.id]);
  assert.ok(keys.rows.every(row => /^\d+$/.test(row.row_key)));
  t.diagnostic("Studio reopened the row_id checkpoint key and user_id customer match. All 100 baseline keys were numeric.");
  const same = await sync("Run changes", "run");
  assert.equal(same.unchanged, 100);
  assert.equal(same.events_emitted, 0);
  await drain();
  assert.equal(requests.length, before);
  const silent = Array.from({ length: 99 }, (_, index) => "wh-" + (index + 2));
  await vendor.check("Silent warehouse baseline", [], ["wh-1", ...silent]);
  t.diagnostic("PostgreSQL changed after preview. Stale start refused. Re-reviewed 100 rows, 100 durable keys, repeat emitted zero.");

  await change("update warehouse_profiles set postcode = '02108' where user_id = 'wh-1'");
  await change(`insert into warehouse_profiles (user_id, email, first_name, consent_scope, surname, town, state_code, postcode, nation)
    values ('wh-101', 'new@example.test', 'New', 'marketing', 'Rivera', 'Boston', 'MA', '02109', 'US')`);
  const delta = await sync("Run changes", "run");
  assert.deepEqual([delta.added, delta.updated, delta.unchanged, delta.events_accepted], [1, 1, 99, 2]);
  await compareRuns(page, { "Rows scanned": ["100", "101", "+1"], "Events accepted": ["0", "2", "+2"] });
  await verifyDiagnosis(fixture, started.id);
  t.diagnostic("Viewer received a dated finding and optional field removal diff. MCP confirmation returned HTTP 403. Owner re-read the unchanged revision.");
  t.diagnostic("Read-only CLI and MCP agreed on 100 to 101 rows and two additional accepted events, without model SQL or source values.");
  await click(page, "Pause sync");
  await sync("Confirm pause", "pause", 409);
  await drain();
  const changed = requests.slice(before);
  assert.equal(changed.length, 2);
  assert.ok(changed.every(r => r.path === "profile" && r.status === 201 && !("subscriptions" in r.body.data.attributes)));
  assert.deepEqual(changed.map(r => r.body.data.attributes.external_id).sort(), ["wh-1", "wh-101"]);
  const updated = { externalId: "wh-1", firstName: "Initial", location: { zip: "02108" },
    properties: { VIP: false, Points: 0 }, events: [] };
  const added = { externalId: "wh-101", firstName: "New", lastName: "Rivera",
    location: { city: "Boston", region: "MA", zip: "02109", country: "US" },
    properties: { VIP: false, Points: 0 }, events: [] };
  for (const row of changed) assert.deepEqual(row.body.data.attributes.properties, { VIP: false, Points: 0 });
  await vendor.check("Warehouse delta", [updated, added], ["wh-2", "wh-3"]);
  t.diagnostic("A postal-code-only edit queued one update. Independent GET confirmed leading zeros, surname and all four location fields.");
  assert.equal(await stateCount(), 101);
  t.diagnostic("Pause refused while pending. One new and one changed profile yielded exactly two profile requests, with zero subscription writes.");

  await change("update warehouse_profiles set tier = 'Gold', is_vip = true, balance = 350 where user_id = 'wh-101'");
  await change("alter table warehouse_profiles rename to unavailable");
  await sync("Run changes", "run", 502);
  await visible(page, "Retry changes");
  await page.reload();
  await visible(page, "Retry changes");
  await visible(page, "Last completed run");
  await visible(page, "101 rows scanned · 2 queued for test · 0 held by consent");
  assert.equal(await page.getByText("Latest changes").count(), 0);
  assert.equal(await page.getByText("Compare last two runs").count(), 0);
  assert.equal(await stateCount(), 101);
  await vendor.check("Unchanged after query failure", [updated, added], ["wh-2", "wh-3"]);
  await click(page, "Run history");
  const attempts = page.getByRole("region", { name: /^Run history for / }).getByRole("listitem");
  await visible(attempts.first(), "Failed");
  await click(attempts.first(), "View details");
  await visible(attempts.first(), /The run failed/);
  assert.doesNotMatch(await attempts.first().innerText(), /scanned|queued for test/);
  await visible(attempts.nth(1), "Completed");
  await screenshot(page, "07-query-failure");
  await click(page, "Run history");
  await change("alter table unavailable rename to warehouse_profiles");
  const recovered = await sync("Retry changes", "run");
  assert.equal(recovered.events_accepted, 1);
  await drain();
  assert.equal(requests.length, before + 3);
  assert.equal(requests.at(-1).status, 200);
  added.properties = { "Loyalty tier": "Gold", VIP: true, Points: 350 };
  assert.deepEqual(requests.at(-1).body.data.attributes.properties, added.properties);
  assert.equal((await sync("Run changes", "run")).events_emitted, 0);
  await vendor.check("Warehouse recovery and repeat", [updated, added], ["wh-2", "wh-3"]);
  t.diagnostic("Query failure retained the checkpoint. Repair sent a properties-only change once. GET confirmed text, boolean and numeric values.");

  await change("update warehouse_profiles set first_name = 'Revoke before delivery' where user_id = 'wh-1'");
  const queued = await sync("Run changes", "run");
  assert.equal(queued.queued_for_test, 1);
  await change(`update warehouse_profiles set first_name = repeat('x', 101),
    consent_scope = case user_id when 'wh-1' then 'denied' when 'wh-2' then 'analytics' else null end
    where user_id in ('wh-1','wh-2','wh-3')`);
  advance(16);
  await page.clock.setSystemTime(deps.now());
  const scheduled = await runDueRetlSyncs(deps);
  assert.equal(scheduled.executed, 1);
  await drain();
  assert.equal(requests.length, before + 3, "An invalid optional name must not undo a consent withdrawal");
  const holds = await db.pool.query(
    "select count(*) from deliveries d join destinations dst on dst.id = d.destination_id where d.status = 'blocked_consent' and dst.credential_ref = 'test_klaviyo'",
  );
  assert.equal(Number(holds.rows[0].count), 4);
  assert.equal(scheduled.results[0].held_by_consent, 3);
  assert.equal(scheduled.results[0].events_rejected, 0);
  t.diagnostic("All three non-marketing decisions applied despite invalid names. No pending profile reached the receiver.");

  await change("update warehouse_profiles set first_name = 'Queued' where user_id = 'wh-4'");
  assert.equal((await sync("Run changes", "run")).queued_for_test, 1);
  await change("alter table warehouse_profiles alter column row_id set generated by default");
  await change("update warehouse_profiles set row_id = 204, consent_scope = 'denied' where user_id = 'wh-4'");
  await sync("Run changes", "run", 409);
  await page.reload();
  await visible(page, "Retry changes");
  await drain();
  assert.equal(requests.length, before + 3, "Withdrawal must follow the customer even after the key changes");
  assert.equal(await stateCount(), 101);
  await vendor.check("Withdrawal after a key change", [updated, added], ["wh-4"]);
  await change("update warehouse_profiles set row_id = 4 where user_id = 'wh-4'");
  const repaired = await sync("Retry changes", "run");
  assert.equal(repaired.unchanged, 101);
  assert.equal(repaired.queued_for_test, 0);
  t.diagnostic("A moved key failed review. Its withdrawal blocked the queued profile, and retry after repair left all 101 rows unchanged.");

  const until = new Date(deps.now().getTime() + 5 * 60_000);
  await db.pool.query("update retl_syncs set running_token = $1, running_until = $2 where id = $3",
    [randomUUID(), until, started.id]);
  await page.reload();
  await click(page, "Pause sync");
  await sync("Confirm pause", "pause", 409);
  advance(5);
  await page.clock.setSystemTime(deps.now());
  await page.reload();
  await click(page, "Pause sync");
  await sync("Confirm pause", "pause");
  await visible(page, "Paused. Production routing is unchanged.");
  t.diagnostic("An active worker lease blocked pause. After expiry Studio paused the sync without an extra run.");
  await change("update warehouse_profiles set first_name = 'After pause' where user_id = 'wh-101'");
  advance(16);
  await page.clock.setSystemTime(deps.now());
  assert.equal((await runDueRetlSyncs(deps)).checked, 0);
  await drain();
  assert.equal(requests.length, before + 3);
  await page.reload();
  await visible(page, "Paused. Production routing is unchanged.");
  await screenshot(page, "08-warehouse-paused");
  await vendor.check("Withdrawal and pause", [updated, added], ["wh-2", "wh-3"]);
  t.diagnostic("15-minute schedule ran once. Denied, analytics-only and unknown held. Withdrawal also stopped a previously queued profile. Pause survived reload and the next schedule did no work.");

  await click(page, "New Klaviyo sync");
  await page.getByRole("combobox", { name: "Warehouse driver" }).selectOption("bigquery");
  await page.getByLabel("Sync name").fill("BigQuery profiles");
  await page.getByLabel("Model SQL").fill(
    "SELECT user_id, email, first_name, consent_scope, is_vip, balance FROM warehouse_profiles");
  await click(page, "Add property");
  await page.getByLabel("Warehouse column 1").fill("is_vip");
  await page.getByLabel("Klaviyo property 1").fill("VIP");
  await click(page, "Add property");
  await page.getByLabel("Warehouse column 2").fill("balance");
  await page.getByLabel("Klaviyo property 2").fill("Points");
  await sync("Preview profiles", "preview");
  await page.setViewportSize(mobile);
  await visible(page, "Start with silent baseline");
  await screenshot(page, "09-bigquery-mobile");
  await sync("Start with silent baseline", "start");
  await drain();
  assert.equal(requests.length, before + 3);
  bigqueryRows[0][2] = "Changed";
  bigqueryRows[0][5] = "42";
  assert.equal((await sync("Run changes", "run")).events_accepted, 1);
  await drain();
  assert.equal(requests.length, before + 4);
  assert.equal(requests.at(-1).body.data.attributes.external_id, "bq-1");
  assert.equal(requests.at(-1).body.data.attributes.first_name, "Changed");
  const bigqueryProperties = { VIP: false, Points: 42 };
  assert.deepEqual(requests.at(-1).body.data.attributes.properties, bigqueryProperties);
  await click(page, "Pause sync");
  await sync("Confirm pause", "pause");
  await page.reload();
  await visible(page, "BigQuery profiles");
  await page.getByText("Paused. Production routing is unchanged.").nth(1).waitFor();
  await screenshot(page, "10-both-paused");
  assert.equal((await db.pool.query("select count(*) from destinations where enabled and type != 'segment'")).rows[0].count, "0");
  assert.equal((await db.pool.query("select count(*) from destinations where not test_mode")).rows[0].count, "0");
  assert.equal((await db.pool.query("select count(*) from sources where environment != 'test'")).rows[0].count, "0");
  assert.equal((await db.pool.query("select count(*) from destinations where enabled and type = 'segment'")).rows[0].count, "1");
  await vendor.check("Both warehouse schedules paused", [
    web, updated, added, { externalId: "bq-1", firstName: "Changed", properties: bigqueryProperties, events: [] },
  ], ["web-2", "wh-2", "wh-3"]);
  await vendor.check("Other baseline rows still absent", [], silent);
  t.diagnostic("Independent loopback readback matched four profiles, two events and all excluded identities.");
  t.diagnostic("BigQuery fixture saved a silent baseline, decoded BOOLEAN and INTEGER cells on one profile update and paused. GET confirmed both property types.");
}


async function compareRuns(page, expected) {
  const toggle = page.getByText("Compare last two runs", { exact: true });
  await toggle.click();
  const table = page.getByRole("table", { name: "Completed sync runs" });
  for (const [label, counts] of Object.entries(expected)) {
    const row = table.getByRole("row").filter({ has: page.getByRole("rowheader", { name: label, exact: true }) });
    assert.deepEqual(await row.getByRole("cell").allTextContents(), counts, label);
  }
}

for (const driver of ["postgres", "bigquery"]) {
  test("Review and resume " + driver + " in Studio", { timeout: 240_000 }, t =>
    withWebsite(t, (page, _browser, _source, fixture) => resumeWarehouse(t, page, fixture, driver)));
}

async function resumeWarehouse(t, page, fixture, driver) {
  const { db, warehouse, deps, advance, drain, vendor, apiBaseUrl, readbackKey } = fixture;
  const postgres = driver === "postgres";
  const schedule = postgres ? 15 : null;
  const sync = (name, action, status) => post(page, name, "/api/studio/syncs", action, status);
  const pause = async () => {
    await click(page, "Pause sync");
    await sync("Confirm pause", "pause");
    await page.reload();
    await visible(page, "Paused. Production routing is unchanged.");
  };
  const verifySettings = async (enabled, minutes) => {
    const { config } = await verifyConfigAccess(apiBaseUrl, readbackKey);
    const { retlSyncs, destinations } = config.resources;
    assert.equal(retlSyncs.length, 1);
    const [saved] = retlSyncs;
    assert.deepEqual([saved.driver, saved.enabled, saved.scheduleMinutes], [driver, enabled, minutes]);
    const routes = destinations.filter(d => d.eventFilter.sourceNames?.includes("retl:" + saved.name));
    assert.equal(routes.length, 1);
    assert.deepEqual([routes[0].type, routes[0].enabled, routes[0].testMode], ["klaviyo", enabled, true]);
  };
  await page.clock.install({ time: deps.now() });
  await page.locator('a[href="/syncs"]:visible').first().click();
  await click(page, "New Klaviyo sync");
  await page.getByLabel("Warehouse driver").selectOption(driver);
  await page.getByRole("combobox", { name: "Schedule", exact: true }).selectOption("60");
  await sync("Preview profiles", "preview");
  const { id } = await sync("Start with silent baseline", "start");
  await visible(page, "Silent baseline saved.");
  const checkpoint = async () => (await db.pool.query(
    "select row_key, row_hash, version from retl_sync_state where sync_id = $1 order by row_key", [id],
  )).rows;
  const baseline = await checkpoint();
  assert.equal(baseline.length, postgres ? 100 : 1);
  const initial = await sync("Preview changes", "preview_changes");
  assert.deepEqual([initial.unchanged, initial.marketing, initial.held], [baseline.length, 0, 0]);
  await pause();

  const sql = query => warehouse.db.runtimePool.query(query);
  if (postgres) {
    await sql("update warehouse_profiles set first_name = 'Draft' where user_id = 'wh-1'");
    await sql("update warehouse_profiles set consent_scope = 'denied' where user_id = 'wh-2'");
    await sql("insert into warehouse_profiles (user_id, email, first_name, consent_scope) values ('wh-101', 'new@example.test', 'New', 'marketing')");
  } else {
    warehouse.bigqueryRows[0][2] = "Draft";
  }
  const selector = page.getByLabel("Resume schedule");
  assert.equal(await selector.inputValue(), "60");
  await sync("Review resume", "preview_changes");
  await button(page, "Confirm resume").waitFor();
  await selector.selectOption(String(schedule ?? ""));
  assert.equal(await button(page, "Confirm resume").count(), 0);
  await sync("Review resume", "preview_changes");
  if (postgres) await sql("update warehouse_profiles set first_name = 'Reviewed' where user_id = 'wh-1'");
  else warehouse.bigqueryRows[0][2] = "Reviewed";
  await sync("Confirm resume", "resume", 409);
  await page.getByRole("alert").first().waitFor();
  await verifySettings(false, 60);
  await page.reload();
  await selector.selectOption(String(schedule ?? ""));
  const preview = await sync("Review resume", "preview_changes");
  assert.deepEqual(Object.keys(preview).sort(), ["added", "held", "marketing", "revision", "rows", "unchanged", "updated"]);
  await visible(page, postgres ? "101 rows · 1 added · 2 updated · 98 unchanged" : "1 row · 0 added · 1 updated · 0 unchanged");
  await visible(page, postgres ? "2 eligible for marketing · 1 held by consent" : "1 eligible for marketing · 0 held by consent");
  if (postgres) await visible(page, "Confirming applies these consent holds immediately");
  await screenshot(page, "resume-" + driver);
  await page.setViewportSize(mobile);
  await button(page, "Confirm resume").scrollIntoViewIfNeeded();
  await screenshot(page, "resume-" + driver + "-mobile");
  await sync("Confirm resume", "resume");
  await page.reload();
  await button(page, "Run changes").waitFor();
  await verifySettings(true, schedule);
  assert.deepEqual(await checkpoint(), baseline);
  await drain();
  assert.equal(vendor.requests.length, 0);
  advance(16);
  await page.clock.setSystemTime(deps.now());
  const scheduled = await runDueRetlSyncs(deps);
  assert.equal(scheduled.executed, postgres ? 1 : 0);
  const result = postgres ? scheduled.results[0] : await sync("Run changes", "run");
  assert.deepEqual([result.added, result.updated, result.unchanged, result.queued_for_test, result.held_by_consent],
    postgres ? [1, 2, 98, 2, 1] : [0, 1, 0, 1, 0]);
  await drain();
  await page.reload();
  await visible(page, "Latest changes");
  assert.equal(await page.getByText("Compare last two runs").count(), 0, "Do not compare a run with a silent baseline");
  advance(1);
  await page.clock.setSystemTime(deps.now());
  const repeated = await sync("Run changes", "run");
  assert.deepEqual([repeated.unchanged, repeated.events_emitted], [preview.rows, 0]);
  await page.reload();
  await button(page, "Run changes").waitFor();
  assert.equal(await page.getByText("Compare last two runs", { exact: true }).count(), 1);
  await compareRuns(page, {
    "Queued for test": postgres ? ["2", "0", "-2"] : ["1", "0", "-1"],
    "Held by consent": postgres ? ["1", "0", "-1"] : ["0", "0", "0"],
  });
  await screenshot(page, "comparison-" + driver + "-mobile");
  await pause();
  await verifySettings(false, schedule);
  advance(16);
  assert.equal((await runDueRetlSyncs(deps)).checked, 0);
  await drain();
  const profiles = [{ externalId: postgres ? "wh-1" : "bq-1", firstName: "Reviewed", events: [] }];
  if (postgres) profiles.push({ externalId: "wh-101", firstName: "New", events: [] });
  assert.equal(vendor.requests.length, profiles.length);
  await vendor.check("Resumed changes and second pause", profiles, postgres ? ["wh-2", "wh-3"] : []);
  if (!postgres) {
    // Withdraw after the completed update. Replay that very update before the next manual run.
    warehouse.bigqueryRows[0][3] = "denied";
    await page.clock.setSystemTime(deps.now());
    const saved = await checkpoint();
    const holds = await sync("Review resume", "preview_changes");
    assert.equal(holds.held, 1);
    await visible(page, "Confirming applies these consent holds immediately");
    await sync("Confirm resume", "resume");
    await button(page, "Run changes").waitFor();
    assert.deepEqual(await checkpoint(), saved);
    const delivered = await db.pool.query("select destination_id from deliveries where status = 'delivered'");
    assert.equal(delivered.rows.length, 1);
    await page.setViewportSize(desktop);
    await page.goto(fixture.appOrigin + "/destinations/" + delivered.rows[0].destination_id);
    await click(page, "Replay deliveries");
    await page.getByRole("radio", { name: /All events/ }).click();
    await page.locator("#replay-confirm").fill("REPLAY ALL");
    const replay = await post(page, "Replay all events", "/replay");
    assert.deepEqual([replay.examined, replay.blocked_consent, replay.requeued], [1, 1, 0]);
    await visible(page, "Replay receipt");
    await screenshot(page, "resume-withdrawal-replay");
    await drain();
    assert.equal(vendor.requests.length, 1);
    await vendor.check("Consent blocked replay before the next run", profiles, []);
    await page.goto(fixture.appOrigin + "/syncs");
    await pause();
    await verifySettings(false, null);
    t.diagnostic("The reviewed withdrawal blocked replay of the delivered profile before any new run.");
  }
  t.diagnostic(driver + " rejected stale review, resumed the same checkpoint, sent only eligible changes and paused again. API, CLI and MCP agreed.");
  if (output) await writeReceipts(vendor, "resume-" + driver + "-");
}

test("Cancel a warehouse read owned by a separate PostgreSQL worker", { timeout: 120_000 }, t =>
  withWebsite(t, async (page, _browser, _source, fixture) => {
    const { db, workspaceId, warehouse, vendor, drain } = fixture;
    const sync = (name, action) => post(page, name, "/api/studio/syncs", action);
    await page.locator('a[href="/syncs"]:visible').first().click();
    await click(page, "New Klaviyo sync");
    await page.getByLabel("Warehouse driver").selectOption("postgres");
    await sync("Preview profiles", "preview");
    const { id } = await sync("Start with silent baseline", "start");
    await visible(page, "Silent baseline saved.");
    const checkpoint = async () => (await db.pool.query(
      "select row_key, row_hash, version from retl_sync_state where sync_id = $1 order by row_key", [id],
    )).rows;
    const before = await checkpoint();
    assert.equal(before.length, 100);
    await warehouse.db.runtimePool.query("update warehouse_profiles set first_name = 'Ada' where user_id = 'wh-1'");
    const history = page.getByRole("region", { name: /^Run history for / });
    await click(page, "Run history");
    await visible(history, "No recorded runs yet.");

    const blocker = await warehouse.db.runtimePool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE warehouse_profiles IN ACCESS EXCLUSIVE MODE");
      const { pid } = (await blocker.query("select pg_backend_pid() as pid")).rows[0];
      const blocked = async () => (await warehouse.db.pool.query(
        "select pid from pg_stat_activity where datname=current_database() and $1=ANY(pg_blocking_pids(pid))", [pid],
      )).rowCount;
      const reader = fork(new URL("./stage1-warehouse-worker.mjs", import.meta.url), [], {
        stdio: ["ignore", "ignore", "ignore", "ipc"], env: {}, execArgv: [], timeout: 30_000,
      });
      const closed = once(reader, "close");
      fixture.cleanup.defer(async () => {
        if (reader.exitCode === null && reader.signalCode === null) reader.kill();
        await closed;
      });
      reader.send({ runtime: db.runtimeUrl, warehouse: warehouse.db.runtimeUrl, workspaceId, syncId: id });
      for (let i = 0; i < 200 && reader.exitCode === null && !await blocked(); i++) await delay(25);
      assert.equal(await blocked(), 1, "Expected the separate worker to be waiting on the warehouse lock");
      await click(history, "Refresh history");
      await click(history, "Cancel run");
      const receipt = await post(page, "Confirm cancellation", "/cancel");
      assert.equal(receipt.warehouse_stop, "unconfirmed");
      assert.deepEqual(await closed, [0, null], "The reader must exit with a cancelled attempt");
      assert.equal(await blocked(), 0, "The query must stop while the lock is still held");
      await click(history, "Refresh history");
      await visible(history, "The warehouse confirmed the query stopped.");
      await screenshot(page, "postgres-cancelled");
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    assert.deepEqual(await checkpoint(), before);
    await drain();
    assert.equal(vendor.requests.length, 0);
    await vendor.check("PostgreSQL query stopped", [], ["wh-1"]);
    await page.reload();
    const retry = await sync("Retry changes", "run");
    assert.deepEqual([retry.updated, retry.queued_for_test], [1, 1]);
    await drain();
    assert.equal(vendor.requests.length, 1);
    await vendor.check("Retry after PostgreSQL stop", [{ externalId: "wh-1", firstName: "Ada", events: [] }], []);
    if (output) await writeReceipts(vendor, "postgres-stop-");
    t.diagnostic("A separate worker stopped a real PostgreSQL read before the lock was released. All 100 checkpoints survived and one changed row reached the test receiver on retry.");
  }));

test("Cancel a warehouse read, retry once and page through run history", { timeout: 240_000 }, t =>
  withWebsite(t, async (page, _browser, _source, fixture) => {
    const { db, deps, warehouse, advance, vendor, drain } = fixture;
    const sync = (name, action) => post(page, name, "/api/studio/syncs", action);
    await page.clock.install({ time: deps.now() });
    await page.locator('a[href="/syncs"]:visible').first().click();
    await click(page, "New Klaviyo sync");
    await page.getByLabel("Warehouse driver").selectOption("bigquery");
    await page.getByRole("combobox", { name: "Schedule", exact: true }).selectOption("15");
    await sync("Preview profiles", "preview");
    const { id } = await sync("Start with silent baseline", "start");
    await sync("Preview changes", "preview_changes");
    const history = page.getByRole("region", { name: /^Run history for / });
    await click(page, "Run history");
    await visible(history, "No recorded runs yet.");
    const checkpoint = async () => (await db.pool.query(
      "select row_hash, version from retl_sync_state where sync_id = $1", [id],
    )).rows;
    const before = await checkpoint();
    assert.equal(before.length, 1);

    warehouse.config.timeoutMs = 30_000;
    warehouse.bigqueryRows[0][2] = "Reviewed";
    const gate = warehouse.holdNextRead({ job: true });
    const pending = page.waitForResponse(r => r.url().endsWith("/api/studio/syncs") && r.request().method() === "POST");
    let cancelled;
    try {
      await click(page, "Run changes");
      await Promise.race([gate.started, pending.then(() => assert.fail("Run ended before the model was read"))]);
      await click(history, "Refresh history");
      await visible(history, "Reading");
      await click(history, "Cancel run");
      await click(history, "Keep running");
      await click(history, "Cancel run");
      await screenshot(page, "history-confirm");
      assert.deepEqual(gate.steps, ["reading"]);
      cancelled = await post(page, "Confirm cancellation", "/cancel");
      assert.deepEqual([cancelled.status, cancelled.can_cancel, cancelled.summary], ["cancelled", false, null]);
      assert.equal(cancelled.warehouse_stop, "unconfirmed");
      assert.equal(cancelled.sync_id, id);
      await Promise.race([gate.verifying, pending.then(() => assert.fail("Run ended before the job stopped"))]);
      assert.deepEqual(gate.steps, ["reading", "requested", "running"]);
      await visible(history, "Warehouse stop unconfirmed. The query may still be running.");
      assert.equal(await history.getByText("The warehouse confirmed the query stopped.").count(), 0);
      gate.finishJob();
      assert.equal((await pending).status(), 409, "The stale worker must lose its lease");
      assert.deepEqual(gate.steps, ["reading", "requested", "running", "stopped"]);
      await click(history, "Refresh history");
      await visible(history, "The warehouse confirmed the query stopped.");
      await visible(history, "Cancelled");
      await button(page, "Retry changes").waitFor();
      assert.deepEqual(await checkpoint(), before);
      await drain();
      assert.equal(vendor.requests.length, 0);
      await vendor.check("Cancelled while reading", [], ["bq-1"]);
    } finally {
      gate.release();
    }
    assert.deepEqual(await checkpoint(), before);
    await page.reload();
    await visible(page, "Run cancelled. The saved checkpoint and schedule are unchanged.");
    assert.equal(await page.getByText(/Check the model and warehouse connection/).count(), 0);
    const { config } = await verifyConfigAccess(fixture.apiBaseUrl, fixture.readbackKey);
    assert.equal("observedLastRunStatus" in config.resources.retlSyncs[0], false, "Runtime status is not portable configuration");
    await visible(page, "1 row scanned · 0 queued for test · 0 held by consent");
    await screenshot(page, "history-stopped");
    const recovered = await sync("Retry changes", "run");
    assert.deepEqual([recovered.updated, recovered.queued_for_test], [1, 1]);
    await drain();
    await vendor.check("Retried the cancelled read", [{ externalId: "bq-1", firstName: "Reviewed", events: [] }], []);
    for (let i = 0; i < 8; i++) {
      const repeat = await sync("Run changes", "run");
      assert.equal(repeat.events_emitted, 0);
    }
    advance(16);
    await page.clock.setSystemTime(deps.now());
    const scheduled = await runDueRetlSyncs(deps);
    assert.equal(scheduled.executed, 1);
    assert.equal(scheduled.results[0].events_emitted, 0);
    await page.reload();
    await click(page, "Run history");
    await visible(history, "Scheduled");
    const rows = history.getByRole("listitem");
    assert.equal(await rows.count(), 10);
    await click(rows.last(), "View details");
    await visible(rows.last(), /1 queued for test/);
    assert.equal(await button(history, "Cancel run").count(), 0);
    await screenshot(page, "history-completed");
    await page.setViewportSize(mobile);
    await click(history, "Older runs");
    await visible(history, "Cancelled");
    await visible(history, "The warehouse confirmed the query stopped.");
    assert.equal(await rows.count(), 1);
    await click(history, "View details");
    await visible(history, cancelled.id);
    await visible(history, /Stopped before applying changes/);
    await screenshot(page, "history-cancelled-mobile");
    await click(history, "Newer runs");
    await visible(history, "Scheduled");
    assert.equal(await rows.count(), 10);
    const stopped = { ...cancelled, warehouse_stop: "stopped" };
    const attempts = await verifyRunHistory(fixture, id, stopped, recovered);
    if (process.env.ARCHWAY_CONNECT_MODULES) {
      await verifyConnectRuns(fixture, id, attempts);
      t.diagnostic("Connect admitted four read tools. Eleven runs, cancellation and diagnosis matched. Another workspace was refused.");
    }
    assert.deepEqual(gate.steps, ["reading", "requested", "running", "stopped"]);
    await drain();
    assert.equal(vendor.requests.length, 1);
    await vendor.check("No repeats after paging", [{ externalId: "bq-1", firstName: "Reviewed", events: [] }], []);
    t.diagnostic("Cancel during read saved no change. Late worker returned 409. One retry, eight manual repeats and one scheduled run produced one profile.");
    t.diagnostic("Eleven attempts across two pages matched the API, CLI and MCP. The viewer could not cancel.");
    t.diagnostic("The BigQuery fixture accepted one stop request. RUNNING then DONE with reason stopped confirmed cancellation.");
    if (output) await writeReceipts(vendor, "history-");
  }));

// No URLs, provider headers, raw identifiers, tokens or event properties in retained evidence.
async function writeReceipts({ requests, checkpoints }, prefix = "") {
  const effects = new Map();
  const receipts = requests.flatMap(({ path, body, status, revision }) => {
    const items = path === "segment" ? body.batch : [body.data.attributes];
    return items.map(item => {
      const key = item.messageId ?? item.unique_id;
      if (key && !effects.has(key)) effects.set(key, effects.size + 1);
      return {
        transport: path === "segment" ? "in-memory" : "loopback-http", path, status, revision,
        action: path === "segment" ? item.event ?? item.type : item.metric?.data.attributes.name ?? "Update profile",
        ...(key && { occurrence: effects.get(key) }),
      };
    });
  });
  await writeFile(resolve(output, prefix + "receipts.json"), JSON.stringify(receipts, null, 2) + "\n");
  // This synthetic namespace keeps a separate account check tied to one completed rehearsal.
  const readback = { transport: "loopback-http", liveProvider: false, run: Date.now() + "-" + randomUUID(), checkpoints };
  await writeFile(resolve(output, prefix + "readback.json"), JSON.stringify(readback, null, 2) + "\n");
}

test("Review model SQL in Studio, reject projection drift and restore the prior query", { timeout: 300_000 }, t =>
  withWebsite(t, async (author, browser, _source, fixture) => {
    const { apiBaseUrl, appOrigin, db, drain, readbackKey, vendor, warehouse } = fixture;
    const sync = (name, action) => post(author, name, "/api/studio/syncs", action);
    const original = "SELECT user_id, email, first_name, consent_scope FROM warehouse_profiles WHERE user_id IN ('wh-1', 'wh-2')";
    const proposed = original.replace("first_name", "surname AS first_name");
    const revise = value => warehouse.db.runtimePool.query(
      "UPDATE warehouse_profiles SET surname = $1, consent_scope = CASE WHEN user_id = 'wh-1' THEN 'marketing' ELSE 'denied' END", [value]);
    await revise("Revised");
    await author.locator('a[href="/syncs"]:visible').first().click();
    await click(author, "New Klaviyo sync");
    await author.getByLabel("Warehouse driver").selectOption("postgres");
    await author.getByLabel("Model SQL").fill(original);
    await sync("Preview profiles", "preview");
    const { id } = await sync("Start with silent baseline", "start");
    await visible(author, "Silent baseline saved.");
    const config = async () => (await verifyConfigAccess(apiBaseUrl, readbackKey)).config;
    const baseline = await config();
    const checkpoint = async () => {
      await drain();
      const rows = await db.pool.query("SELECT row_key, row_hash, version FROM retl_sync_state WHERE sync_id = $1 ORDER BY row_key", [id]);
      const runs = await db.pool.query("SELECT id FROM retl_sync_runs WHERE sync_id = $1 ORDER BY id", [id]);
      return { rows: rows.rows, runs: runs.rows, sent: vendor.requests.length };
    };
    const initial = await checkpoint();
    assert.equal(initial.rows.length, 2);
    assert.equal(initial.sent, 0);

    const reviewer = await browser.newPage({ viewport: mobile, reducedMotion: "reduce" });
    reviewer.setDefaultTimeout(45_000);
    const errors = [];
    reviewer.on("pageerror", error => errors.push(error.name));
    fixture.nextReviewerLogin();
    await reviewer.goto(appOrigin + "/syncs");
    await button(reviewer, "Sync drafts").waitFor();

    async function submit(rollback, invalid = false) {
      await author.reload();
      await click(author, "Draft history");
      const input = author.getByRole("textbox", { name: "Proposed SQL", exact: true });
      if (rollback) {
        await author.getByRole("combobox", { name: "Draft status" }).selectOption("approved");
        await click(author, "View draft");
        await click(author, "Review SQL");
        await click(author, "Propose previous SQL");
        assert.equal(await input.inputValue(), original);
      } else {
        const type = author.getByRole("combobox", { name: "Draft type" });
        await type.waitFor();
        assert.ok((await type.locator("option").allTextContents()).includes("Model SQL"), "Model SQL draft type is unavailable");
        await type.selectOption("query");
        if (invalid) {
          await input.fill(proposed.replace("consent_scope", "'marketing' AS consent_scope"));
          await post(author, "Submit draft", "/drafts", undefined, 400);
          await visible(author, "Check the SQL, row keys, customer matches and consent");
          await screenshot(author, "query-consent");
        }
        await input.fill(proposed);
      }
      const request = author.waitForRequest(r => r.method() === "POST" && new URL(r.url()).pathname.endsWith("/drafts"));
      const draft = await post(author, "Submit draft", "/drafts");
      await visible(author, "SQL submitted for review.");
      assert.deepEqual([draft.sync_id, draft.status, draft.can_approve], [id, "pending", false]);
      const { rows, changed, held } = draft.query_change;
      assert.deepEqual({ rows, changed, held }, { rows: 2, changed: 2, held: 1 });
      assert.ok(!JSON.stringify(draft).includes("warehouse_profiles"));
      if (invalid) await verifyQueryDraft(fixture, draft, (await request).postDataJSON().revision, original, proposed);
      return draft;
    }
    async function approve(draft, before, after, drift = false) {
      await reviewer.reload();
      await click(reviewer, "Sync drafts");
      await click(reviewer, "Review draft");
      await button(reviewer, "Review SQL").waitFor();
      assert.equal(await reviewer.getByRole("button", { name: "Approve change", disabled: false }).count(), 0);
      await click(reviewer, "Review SQL");
      await reviewer.getByText(before, { exact: true }).first().waitFor();
      await reviewer.getByText(after, { exact: true }).first().waitFor();
      await click(reviewer, "Approve change");
      if (drift) {
        await screenshot(reviewer, "query-review-mobile");
        await revise("After review");
      }
      const result = await post(reviewer, "Confirm approval", "/" + draft.id + "/approve", undefined, drift ? 409 : 200);
      assert.ok(!JSON.stringify(result).includes("warehouse_profiles"));
      if (drift) {
        await revise("Revised");
        await author.reload();
        await click(author, "Draft history");
        await click(author, "Review draft");
        await click(author, "Withdraw draft");
        const cancelled = await post(author, "Confirm withdrawal", "/" + draft.id + "/withdraw");
        assert.equal(cancelled.status, "withdrawn");
      } else {
        await visible(reviewer, "SQL change approved.");
        assert.equal(result.status, "approved");
        assert.deepEqual(result.query_change, draft.query_change);
        await verifyQueryApproval(fixture, draft, result);
      }
    }
    async function run(label, count, firstName) {
      await author.reload();
      await sync("Run changes", "run");
      await drain();
      assert.equal(vendor.requests.length, count);
      await vendor.check(label, [{ externalId: "wh-1", firstName, events: [] }], ["wh-2"]);
    }

    await approve(await submit(false, true), original, proposed, true);
    assert.equal((await config()).content_sha256, baseline.content_sha256);
    assert.deepEqual(await checkpoint(), initial);
    t.diagnostic("Consent rewrite refused. CLI and MCP recovered the proposal. Changed rows stopped approval. Author withdrew without sending.");
    await approve(await submit(false), original, proposed);
    assert.deepEqual((await config()).resources.retlSyncs[0], { ...baseline.resources.retlSyncs[0], querySql: proposed });
    assert.deepEqual(await checkpoint(), initial);
    await run("Approved SQL", 1, "Revised");
    const updated = await checkpoint();
    await approve(await submit(true), proposed, original);
    assert.equal((await config()).content_sha256, baseline.content_sha256);
    assert.deepEqual(await checkpoint(), updated);
    await run("Prior SQL restored", 2, "Initial");
    await run("Repeat after rollback", 2, "Initial");
    assert.ok(vendor.requests.every(r => r.path === "profile" && r.body.data.attributes.external_id === "wh-1"));
    assert.deepEqual(errors, []);
    t.diagnostic("Two independent SQL approvals retained checkpoints. Original configuration restored. No denied or repeated sends.");
    if (output) await writeReceipts(vendor, "query-");
  }, { retlDraftReviewers: "owners" }));

test("Review a profile mapping, deliver changes and roll back independently", { timeout: 300_000 }, t =>
  withWebsite(t, async (author, browser, _source, fixture) => {
    const { appOrigin, apiBaseUrl, db, drain, readbackKey, vendor, warehouse } = fixture;
    const sync = (name, action) => post(author, name, "/api/studio/syncs", action);
    await warehouse.db.runtimePool.query(`UPDATE warehouse_profiles SET surname = 'Revised',
      consent_scope = CASE WHEN user_id = 'wh-1' THEN 'marketing' ELSE 'denied' END`);
    await author.locator('a[href="/syncs"]:visible').first().click();
    await click(author, "New Klaviyo sync");
    await author.getByLabel("Warehouse driver").selectOption("postgres");
    await author.getByLabel("Model SQL").fill(
      "SELECT user_id, email, first_name, surname AS given_name, consent_scope FROM warehouse_profiles WHERE user_id IN ('wh-1', 'wh-2')");
    await sync("Preview profiles", "preview");
    const { id } = await sync("Start with silent baseline", "start");
    await visible(author, "Silent baseline saved.");
    const config = async () => (await verifyConfigAccess(apiBaseUrl, readbackKey)).config;
    const original = await config();
    const baseline = original.resources.retlSyncs[0];
    assert.equal(baseline.columnMapping.first_name, "first_name");
    const snapshot = async () => {
      await drain();
      const rows = await db.pool.query(
        "SELECT row_key, row_hash, version FROM retl_sync_state WHERE sync_id = $1 ORDER BY row_key", [id]);
      const runs = await db.pool.query("SELECT id FROM retl_sync_runs WHERE sync_id = $1 ORDER BY id", [id]);
      return { rows: rows.rows, runs: runs.rows, sent: vendor.requests.length };
    };
    const initial = await snapshot();
    assert.equal(initial.rows.length, 2);
    assert.equal(initial.sent, 0);
    const reviewer = await browser.newPage({ viewport: mobile, reducedMotion: "reduce" });
    reviewer.setDefaultTimeout(45_000);
    const errors = [];
    reviewer.on("pageerror", error => errors.push(error.name));
    fixture.nextReviewerLogin();
    await reviewer.goto(appOrigin + "/syncs");
    await button(reviewer, "Sync drafts").waitFor();

    async function submit(column, correctMissing = false) {
      await author.reload();
      await click(author, "Draft history");
      await author.getByRole("combobox", { name: "Draft type" }).selectOption("mapping");
      await author.getByRole("combobox", { name: "Profile field" }).selectOption("first_name");
      const input = author.getByRole("textbox", { name: "Warehouse column", exact: true });
      if (correctMissing) {
        await input.fill("missing_column");
        await post(author, "Submit for review", "/drafts", undefined, 400);
        await visible(author, "Check that the saved query returns the column");
        assert.equal(await input.inputValue(), "missing_column");
        await screenshot(author, "mapping-correction");
      }
      if (column === null) await author.getByRole("checkbox", { name: "Remove mapping" }).check();
      else await input.fill(column);
      const draft = await post(author, "Submit for review", "/drafts");
      await visible(author, "Mapping submitted for review.");
      assert.deepEqual([draft.sync_id, draft.status, draft.is_author, draft.can_approve], [id, "pending", true, false]);
      assert.equal(draft.mapping_change.after, column);
      return draft;
    }
    async function decide(draft, approve) {
      await reviewer.reload();
      await button(reviewer, "Draft history").waitFor();
      await click(reviewer, "Sync drafts");
      const response = reviewer.waitForResponse(r => new URL(r.url()).pathname.endsWith("/drafts/" + draft.id));
      await click(reviewer, "Review draft");
      const review = await (await response).json();
      assert.ok(review.can_approve && !review.is_author);
      assert.deepEqual(review.mapping_change, draft.mapping_change);
      await click(reviewer, approve ? "Approve change" : "Reject change");
      if (approve) await screenshot(reviewer, draft.mapping_change.after ? "mapping-review-mobile" : "mapping-remove-mobile");
      const action = approve ? "approve" : "reject";
      const result = await post(reviewer, approve ? "Confirm approval" : "Confirm rejection", "/" + draft.id + "/" + action);
      await visible(reviewer, approve ? "Mapping change approved." : "Mapping change rejected.");
      assert.equal(result.status, approve ? "approved" : "rejected");
      return result;
    }
    async function run(label, sent, name, saved) {
      await author.reload();
      await sync("Run changes", "run");
      await drain();
      assert.equal(vendor.requests.length, sent);
      const { path, body } = vendor.requests.at(-1);
      assert.equal(path, "profile");
      const attrs = body.data.attributes;
      assert.equal(attrs.external_id, "wh-1");
      assert.equal(attrs.first_name, name);
      assert.ok(!("subscriptions" in attrs));
      await vendor.check(label, [{ externalId: "wh-1", firstName: saved, events: [] }], ["wh-2"]);
    }

    const first = await submit("given_name", true);
    await author.reload();
    await click(author, "Draft history");
    await click(author, "Review draft");
    await visible(author, "Another operator must review your draft.");
    assert.equal(await button(author, "Approve change").count(), 0);
    await screenshot(author, "mapping-pending");
    const rejected = await decide(first, false);
    assert.equal((await config()).content_sha256, original.content_sha256);
    const changed = await decide(await submit("given_name"), true);
    const next = (await config()).resources.retlSyncs[0];
    assert.deepEqual(next, { ...baseline, columnMapping: { ...baseline.columnMapping, first_name: "given_name" } });
    assert.deepEqual(await snapshot(), initial);
    await run("Replacement", 1, "Revised", "Revised");
    const applied = await snapshot();
    const removed = await decide(await submit(null), true);
    assert.deepEqual(await snapshot(), applied);
    assert.ok(!("first_name" in (await config()).resources.retlSyncs[0].columnMapping));
    await run("Omission keeps the previous value", 2, undefined, "Revised");
    const omitted = await snapshot();
    const restored = await restoreFirstName(fixture, id);
    assert.equal((await config()).content_sha256, original.content_sha256);
    assert.deepEqual(await snapshot(), omitted);
    await run("Rollback", 3, "Initial", "Initial");
    await sync("Run changes", "run");
    await drain();
    assert.equal(vendor.requests.length, 3);
    await verifySyncDrafts(fixture, id, [restored, removed, changed, rejected]);
    assert.deepEqual(errors, []);
    t.diagnostic("Missing source rejected. Independent review changed only first_name. CLI and MCP restored the baseline configuration digest.");
    t.diagnostic("Three eligible writes. Omitting first_name kept the existing receiver value. Denied profile and repeat produced no writes.");
    if (output) await writeReceipts(vendor, "mapping-");
  }));

async function promotionSync(page, browser, fixture, alias) {
  await fixture.warehouse.db.runtimePool.query(`UPDATE warehouse_profiles SET surname = 'Local',
    consent_scope = CASE WHEN user_id = 'wh-1' THEN 'marketing' ELSE 'denied' END`);
  await page.locator('a[href="/syncs"]:visible').first().click();
  await click(page, "New Klaviyo sync");
  await page.getByLabel("Warehouse driver").selectOption("postgres");
  await page.getByRole("combobox", { name: "Schedule", exact: true }).selectOption("60");
  await page.getByLabel("Model SQL").fill(
    `SELECT user_id, email, first_name, surname AS ${alias}, consent_scope FROM warehouse_profiles WHERE user_id IN ('wh-1', 'wh-2')`);
  await post(page, "Preview profiles", "/api/studio/syncs", "preview");
  const { id } = await post(page, "Start with silent baseline", "/api/studio/syncs", "start");
  await visible(page, "Silent baseline saved.");
  assert.equal(fixture.vendor.requests.length, 0);
  const reviewer = await browser.newPage({ viewport: mobile, reducedMotion: "reduce" });
  const errors = [];
  reviewer.on("pageerror", error => errors.push(error.name));
  fixture.nextReviewerLogin();
  await reviewer.goto(fixture.appOrigin + "/syncs");
  await button(reviewer, "Draft history").waitFor();
  async function approve(draft) {
    assert.deepEqual([draft.sync_id, draft.status, draft.can_approve], [id, "pending", false]);
    await reviewer.reload();
    await button(reviewer, "Draft history").waitFor();
    await click(reviewer, "Sync drafts");
    const [detail] = await Promise.all([
      reviewer.waitForResponse(r => new URL(r.url()).pathname.endsWith("/drafts/" + draft.id)),
      click(reviewer, "Review draft"),
    ]);
    const review = await detail.json();
    assert.ok(review.can_approve && !review.is_author && !review.stale);
    assert.equal(review.draft_version, draft.draft_version);
    assert.equal(review.resource_version, draft.resource_version);
    await click(reviewer, "Approve change");
    const saved = await post(reviewer, "Confirm approval", "/" + draft.id + "/approve");
    assert.equal(saved.status, "approved");
    assert.deepEqual(errors, []);
    return saved;
  }
  return { id, approve };
}

test("Promote warehouse changes between independent Studio environments", { timeout: 420_000 }, async t => {
  const schema = "archway.connections.sync-change/v1";
  let source;
  await t.test("Export only the approved change", child => withWebsite(child, async (page, browser, _pixel, fixture) => {
    const { id, approve } = await promotionSync(page, browser, fixture, "source_name");
    await click(page, "Draft history");
    await page.getByRole("combobox", { name: "Draft type" }).selectOption("mapping");
    await page.getByRole("combobox", { name: "Profile field" }).selectOption("first_name");
    await page.getByRole("textbox", { name: "Warehouse column", exact: true }).fill("source_name");
    const mapping = await approve(await post(page, "Submit for review", "/drafts"));
    await page.reload();
    await click(page, "Draft history");
    await page.getByLabel("Draft status").selectOption("approved");
    await click(page, "View draft");
    await button(page, "Export change").waitFor({ timeout: 8000 });
    const [download] = await Promise.all([page.waitForEvent("download"), click(page, "Export change")]);
    assert.equal(await download.failure(), null);
    const data = await readFile(await download.path());
    const change = JSON.parse(data.toString());
    assert.deepEqual(change, { schema, mapping_change: { field: "first_name", operation: "set" } });
    assert.deepEqual(await exportSyncChange(fixture, mapping), change);
    await page.reload();
    await click(page, "Draft history");
    await page.getByRole("combobox", { name: "Proposed schedule", exact: true }).selectOption("15");
    const schedule = await exportSyncChange(fixture, await approve(await post(page, "Submit for review", "/drafts")));
    assert.deepEqual(schedule, { schema, schedule_minutes: 15 });
    assert.equal(fixture.vendor.requests.length, 0);
    source = { data, schedule, id, workspace: fixture.workspaceId, warehouse: new URL(fixture.warehouse.db.runtimeUrl).pathname };
    child.diagnostic("Studio, CLI and MCP exported only the change. No source SQL, IDs, versions, column or credentials.");
  }));
  if (!source) return;
  await t.test("Rebind, review and roll back at the target", child => withWebsite(child, async (page, browser, _pixel, fixture) => {
    const { db, workspaceId, apiBaseUrl, readbackKey, vendor } = fixture;
    assert.notEqual(workspaceId, source.workspace);
    assert.notEqual(new URL(fixture.warehouse.db.runtimeUrl).pathname, source.warehouse);
    const { id, approve } = await promotionSync(page, browser, fixture, "local_name");
    assert.notEqual(id, source.id);
    const config = async () => (await verifyConfigAccess(apiBaseUrl, readbackKey)).config;
    const checkpoint = async () => (await db.pool.query(
      "SELECT row_key, row_hash, version FROM retl_sync_state WHERE sync_id = $1 ORDER BY row_key", [id])).rows;
    const original = await config();
    const initial = await checkpoint();
    assert.equal(initial.length, 2);
    await click(page, "Draft history");
    await page.getByRole("combobox", { name: "Draft type" }).selectOption("promotion");
    await page.getByLabel("Change file").setInputFiles({ name: "change.json", mimeType: "application/json", buffer: source.data });
    const column = page.getByLabel("Target warehouse column");
    await column.fill("local_name");
    const preview = () => post(page, "Preview change", "/drafts/preview");
    const diff = await preview();
    assert.equal(diff.sync_id, id);
    assert.deepEqual(diff.mapping_change, { field: "first_name", before: "first_name", after: "local_name" });
    await visible(page, "Proposed here");
    await screenshot(page, "promotion-target-diff");
    await column.fill("source_name");
    await button(page, "Submit for review").waitFor({ state: "hidden" });
    await preview();
    await post(page, "Submit for review", "/drafts", undefined, 400);
    await column.fill("local_name");
    assert.deepEqual(await preview(), diff);
    const proposed = await post(page, "Submit for review", "/drafts");
    await visible(page, "Imported change submitted for review.");
    assert.equal((await config()).content_sha256, original.content_sha256);
    await approve(proposed);
    const changed = await config();
    assert.equal(changed.resources.retlSyncs[0].columnMapping.first_name, "local_name");
    const schedule = await promoteSchedule(fixture, id, source.schedule);
    assert.equal((await config()).content_sha256, changed.content_sha256);
    await approve(schedule);
    const current = (await config()).resources.retlSyncs[0];
    const [base] = original.resources.retlSyncs;
    assert.deepEqual(current, { ...base, scheduleMinutes: 15, columnMapping: { ...base.columnMapping, first_name: "local_name" } });
    assert.deepEqual(await checkpoint(), initial);
    assert.equal(vendor.requests.length, 0);
    async function run(step, value, count) {
      await page.reload();
      await post(page, "Run changes", "/api/studio/syncs", "run");
      await fixture.drain();
      assert.equal(vendor.requests.length, count);
      await vendor.check(step, [{ externalId: "wh-1", firstName: value, events: [] }], ["wh-2"]);
    }
    await run("Local binding", "Local", 1);
    await restoreSchedule(fixture, id);
    await restoreFirstName(fixture, id, "local_name");
    assert.equal((await config()).content_sha256, original.content_sha256);
    await run("Original binding", "Initial", 2);
    await run("Repeat", "Initial", 2);
    if (output) await writeReceipts(vendor, "promotion-");
    child.diagnostic("A missing target column failed. Two new approvals preserved the checkpoint. Two eligible writes, no denied or duplicate writes. Original target digest restored.");
  }));
});

test("Withdraw a warehouse draft and require an independent owner in Studio", { timeout: 300_000 }, t =>
  withWebsite(t, async (owner, browser, _source, fixture) => {
    const { db, vendor, readbackKey, apiBaseUrl } = fixture;
    const { id, approve } = await promotionSync(owner, browser, fixture, "local_name");
    const checkpoint = async () => (await db.pool.query(
      "SELECT row_key, row_hash, version FROM retl_sync_state WHERE sync_id = $1 ORDER BY row_key", [id],
    )).rows;
    const initial = await checkpoint();
    assert.equal(initial.length, 2);
    const config = async () => (await verifyConfigAccess(apiBaseUrl, readbackKey)).config.content_sha256;
    const original = await config();
    await click(owner, "Draft history");
    await owner.getByRole("combobox", { name: "Proposed schedule" }).selectOption("15");
    const first = await post(owner, "Submit for review", "/drafts");
    assert.deepEqual([first.review_policy, first.can_withdraw, first.can_approve], ["owners", true, false]);
    const admin = await browser.newPage({ viewport: mobile, reducedMotion: "reduce" });
    const errors = [];
    admin.on("pageerror", err => errors.push(err.name));
    fixture.nextAdminLogin();
    await admin.goto(fixture.appOrigin + "/syncs");
    await click(admin, "Draft history");
    await click(admin, "Review draft");
    await visible(admin, "Only a Console owner other than the author");
    for (const name of ["Approve change", "Reject change", "Withdraw draft"]) {
      assert.equal(await button(admin, name).count(), 0);
    }
    await screenshot(admin, "owner-policy-mobile");

    await owner.reload();
    await click(owner, "Draft history");
    await click(owner, "Review draft");
    await click(owner, "Withdraw draft");
    await click(owner, "Go back");
    await click(owner, "Withdraw draft");
    await screenshot(owner, "withdraw-confirmation");
    const schedule = await post(owner, "Confirm withdrawal", "/" + first.id + "/withdraw");
    assert.deepEqual([schedule.status, schedule.is_author, schedule.can_withdraw], ["withdrawn", true, undefined]);
    await visible(owner, "Schedule change withdrawn.");
    await owner.reload();
    await click(owner, "Draft history");
    await owner.getByLabel("Draft status").selectOption("withdrawn");
    await click(owner, "View draft");
    await owner.getByText("Withdrawn", { exact: true }).filter({ visible: true }).first().waitFor();
    assert.equal(await button(owner, "Withdraw draft").count(), 0);

    await admin.reload();
    await click(admin, "Draft history");
    await admin.getByRole("combobox", { name: "Draft type" }).selectOption("mapping");
    await admin.getByRole("combobox", { name: "Profile field" }).selectOption("first_name");
    await admin.getByRole("textbox", { name: "Warehouse column", exact: true }).fill("local_name");
    const draft = await post(admin, "Submit for review", "/drafts");
    assert.deepEqual([draft.is_author, draft.can_withdraw, draft.review_policy], [true, true, "owners"]);
    await owner.reload();
    await click(owner, "Draft history");
    await click(owner, "Review draft");
    await click(owner, "Approve change");
    const mapping = await verifyWithdrawals(fixture, schedule, draft);
    const conflict = await post(owner, "Confirm approval", "/" + draft.id + "/approve", undefined, 409);
    assert.doesNotMatch(JSON.stringify(conflict), /draft_closed|local_name|usr_stage1/);
    await visible(owner, "This draft or sync changed.");
    assert.equal(await config(), original);
    assert.deepEqual(await checkpoint(), initial);
    await admin.reload();
    await click(admin, "Draft history");
    await admin.getByLabel("Draft status").selectOption("withdrawn");
    await click(admin, "View draft");
    await visible(admin, "local_name");
    await screenshot(admin, "withdrawn-mapping-mobile");

    await admin.reload();
    await click(admin, "Draft history");
    await admin.getByRole("combobox", { name: "Proposed schedule" }).selectOption("15");
    const approved = await approve(await post(admin, "Submit for review", "/drafts"));
    assert.notEqual(await config(), original);
    const restored = await restoreSchedule(fixture, id);
    assert.equal(await config(), original);
    await verifySyncDrafts(fixture, id, [restored, approved, mapping, schedule]);
    assert.deepEqual(await checkpoint(), initial);
    assert.equal((await db.pool.query("SELECT id FROM retl_sync_runs WHERE sync_id = $1", [id])).rowCount, 0);
    await fixture.drain();
    assert.equal(vendor.requests.length, 0);
    assert.deepEqual(errors, []);
    t.diagnostic("Admin could propose but not decide. Owner schedule withdrawal matched CLI replay. MCP mapping withdrawal blocked pending approval.");
    t.diagnostic("Withdrawn history agreed across Studio, API, CLI and MCP. Independent owner approval and rollback preserved both rows. No run or send.");
  }, { retlDraftReviewers: "owners" }));

test("Review a warehouse schedule with a second Studio operator", { timeout: 300_000 }, t =>
  withWebsite(t, async (author, browser, _source, fixture) => {
    const { appOrigin, apiBaseUrl, db, drain, readbackKey, vendor } = fixture;
    const sync = (name, action) => post(author, name, "/api/studio/syncs", action);
    await author.locator('a[href="/syncs"]:visible').first().click();
    await click(author, "New Klaviyo sync");
    await author.getByLabel("Warehouse driver").selectOption("postgres");
    await author.getByRole("combobox", { name: "Schedule", exact: true }).selectOption("60");
    await sync("Preview profiles", "preview");
    const { id } = await sync("Start with silent baseline", "start");
    await visible(author, "Silent baseline saved.");
    const checkpoint = async () => (await db.pool.query(
      "SELECT row_key, row_hash, version FROM retl_sync_state WHERE sync_id = $1 ORDER BY row_key", [id],
    )).rows;
    const initial = await checkpoint();
    assert.equal(initial.length, 100);
    const checks = [];
    async function check(step, enabled, minutes) {
      const { config } = await verifyConfigAccess(apiBaseUrl, readbackKey);
      const { retlSyncs, destinations } = config.resources;
      assert.equal(retlSyncs.length, 1);
      const [saved] = retlSyncs;
      assert.deepEqual([saved.enabled, saved.scheduleMinutes], [enabled, minutes]);
      const routes = destinations.filter(d => d.eventFilter.sourceNames?.includes("retl:" + saved.name));
      assert.equal(routes.length, 1);
      assert.deepEqual([routes[0].type, routes[0].enabled, routes[0].testMode], ["klaviyo", enabled, true]);
      assert.deepEqual(await checkpoint(), initial);
      await drain();
      assert.equal(vendor.requests.length, 0);
      checks.push({ step, enabled, minutes, checkpoint_rows: initial.length, requests: vendor.requests.length });
      return config.content_sha256;
    }
    const original = await check("Baseline", true, 60);
    assert.match(original, /^[a-f0-9]{64}$/);
    const reviewer = await browser.newPage({ viewport: mobile, reducedMotion: "reduce" });
    reviewer.setDefaultTimeout(45_000);
    const errors = [];
    reviewer.on("pageerror", e => errors.push(e.name));
    fixture.nextReviewerLogin();
    await reviewer.goto(appOrigin + "/syncs");
    await button(reviewer, "Sync drafts").waitFor();
    const submit = async minutes => {
      await author.reload();
      await click(author, "Draft history");
      await author.getByRole("combobox", { name: "Proposed schedule", exact: true }).selectOption(String(minutes));
      const draft = await post(author, "Submit for review", "/drafts");
      assert.deepEqual([draft.sync_id, draft.status, draft.proposed_schedule_minutes, draft.is_author], [id, "pending", minutes, true]);
      await visible(author, "Draft submitted for review.");
      return draft;
    };
    async function review(draft, { retryWorkspace = false } = {}) {
      if (retryWorkspace) {
        const overview = "**/api/studio/overview";
        const syncRequests = [];
        const observe = request => {
          if (new URL(request.url()).pathname === "/api/studio/syncs") syncRequests.push(request.method());
        };
        reviewer.on("request", observe);
        await reviewer.route(overview, route => route.fulfill({ status: 503, json: { error: "unavailable" } }));
        await reviewer.reload();
        await button(reviewer, "Retry").waitFor();
        assert.deepEqual(syncRequests, [], "Warehouse reads must wait for the workspace");
        assert.equal(await button(reviewer, "Sync drafts").count(), 0);
        await screenshot(reviewer, "workspace-retry");
        await reviewer.unroute(overview);
        reviewer.off("request", observe);
        await click(reviewer, "Retry");
      } else {
        await reviewer.reload();
      }
      await button(reviewer, "Draft history").waitFor();
      await click(reviewer, "Sync drafts");
      await button(reviewer, "Review draft").waitFor();
      const [detail] = await Promise.all([
        reviewer.waitForResponse(r => r.request().method() === "GET" &&
          new URL(r.url()).pathname.endsWith("/drafts/" + draft.id)),
        click(reviewer, "Review draft"),
      ]);
      assert.equal(detail.status(), 200);
      const row = await detail.json();
      assert.deepEqual([row.id, row.is_author, row.can_approve, row.can_reject, row.stale], [draft.id, false, true, true, false]);
      await button(reviewer, "Approve change").waitFor();
    }
    async function decide(draft, approve) {
      await click(reviewer, approve ? "Approve change" : "Reject change");
      const action = approve ? "approve" : "reject";
      const done = await post(reviewer, approve ? "Confirm approval" : "Confirm rejection", "/" + draft.id + "/" + action);
      assert.equal(done.status, approve ? "approved" : "rejected");
      await visible(reviewer, approve ? "Schedule change approved." : "Schedule change rejected.");
      return done;
    }

    const first = await submit(15);
    await author.reload();
    await click(author, "Draft history");
    await click(author, "Review draft");
    await visible(author, "Another operator must review your draft.");
    assert.equal(await button(author, "Approve change").count(), 0);
    assert.equal(await button(author, "Reject change").count(), 0);
    await screenshot(author, "draft-author");
    assert.equal(await check("Pending after reload", true, 60), original);
    await author.reload();
    await button(author, "Draft history").waitFor();
    await click(author, "Sync drafts");
    await button(author, "Review draft").waitFor();
    await review(first, { retryWorkspace: true });
    const rejected = await decide(first, false);
    await click(author, "Review draft");
    await author.getByText("Another operator already rejected this draft.").waitFor({ timeout: 12_000 });
    await visible(author, "No matching drafts.");
    assert.equal(await button(author, "View draft").count(), 0);
    assert.equal(await check("Rejected", true, 60), original);

    const second = await submit(15);
    assert.notEqual(first.id, second.id);
    await review(second);
    await click(reviewer, "Approve change");
    await screenshot(reviewer, "draft-review-mobile");
    await click(reviewer, "Go back");
    assert.equal(await check("Confirmation dismissed", true, 60), original);
    const approved = await decide(second, true);
    assert.notEqual(await check("Approved", true, 15), original);
    await author.reload();
    await click(author, "Draft history");
    await author.getByText("Approved", { exact: true }).filter({ visible: true }).first().waitFor();
    await screenshot(author, "draft-applied");

    const restored = await restoreSchedule(fixture, id);
    assert.equal(await check("Approved rollback", true, 60), original);

    const last = await submit(1440);
    await review(last);
    await click(reviewer, "Approve change");
    await click(author, "Pause sync");
    await sync("Confirm pause", "pause");
    await post(reviewer, "Confirm approval", "/" + last.id + "/approve", undefined, 409);
    await visible(reviewer, "This draft or sync changed.");
    await click(reviewer, "Refresh drafts");
    await click(reviewer, "Review draft");
    await visible(reviewer, "This draft is out of date.");
    assert.equal(await button(reviewer, "Approve change").count(), 0);
    await screenshot(reviewer, "draft-stale-mobile");
    const closed = await decide(last, false);
    await check("Stale approval refused and closed", false, 60);
    await verifySyncDrafts(fixture, id, [closed, restored, approved, rejected]);
    assert.deepEqual(errors, []);
    assert.equal((await db.pool.query("SELECT id FROM retl_sync_runs WHERE sync_id = $1", [id])).rowCount, 0);
    t.diagnostic("Two distinct Console operators rejected, approved and rolled back a schedule. A pause blocked stale approval.");
    t.diagnostic("Four drafts across two pages matched the API, CLI and MCP. No run, checkpoint change or receiver request.");
    if (output) await writeFile(resolve(output, "draft-checks.json"), JSON.stringify(checks, null, 2) + "\n");
  }),
);

test("Queue a custom run behind an active warehouse read and reset the baseline silently", { timeout: 240_000 }, t =>
  withWebsite(t, async (page, browser, _source, fixture) => {
    const { db, deps, workspaceId, warehouse, vendor, drain, advance, appOrigin } = fixture;
    const sync = (name, action) => post(page, name, "/api/studio/syncs", action);
    warehouse.bigqueryRows.push(["bq-2", "bq2@example.test", "Second", "marketing", "false", "0"]);
    warehouse.config.timeoutMs = 30_000;
    await page.locator('a[href="/syncs"]:visible').first().click();
    await click(page, "New Klaviyo sync");
    await page.getByLabel("Warehouse driver").selectOption("bigquery");
    await page.getByRole("combobox", { name: "Schedule", exact: true }).selectOption("");
    await sync("Preview profiles", "preview");
    const { id } = await sync("Start with silent baseline", "start");
    const checkpoint = async () => (await db.pool.query(
      "select row_hash, version from retl_sync_state where sync_id = $1 order by row_key", [id],
    )).rows;
    const initial = await checkpoint();
    assert.equal(initial.length, 2);
    const endpoint = "/api/studio/syncs/triggers";
    const panel = page.getByRole("region", { name: "Custom run" });
    const checks = [];
    async function read(status, open = false) {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.request().method() === "GET" && new URL(r.url()).pathname === endpoint),
        click(open ? page : panel, open ? "Custom run" : "Check status"),
      ]);
      assert.equal(response.status(), 200);
      const view = await response.json();
      assert.equal(view.sync_id, id);
      assert.equal(view.request?.status ?? null, status);
      const badge = status ? status[0].toUpperCase() + status.slice(1) : "No custom runs requested.";
      await panel.getByText(badge, { exact: true }).waitFor();
      await compareTrigger(fixture, view);
      checks.push({ mode: view.request?.mode ?? null, status, running: view.running, writes: vendor.requests.length });
      return view;
    }
    const gate = warehouse.holdNextRead();
    const active = runRetlSync(deps, id, { workspaceId });
    let queued;
    try {
      await Promise.race([gate.started, active.then(() => assert.fail("Run ended before the model was read"))]);
      const before = await read(null, true);
      assert.ok(before.running && before.can_trigger);
      await panel.getByLabel("Run mode").selectOption("full_resync");
      await click(panel, "Queue run");
      await page.setViewportSize(mobile);
      await screenshot(page, "trigger-review-mobile");
      await click(panel, "Go back");
      await compareTrigger(fixture, before);
      await click(panel, "Queue run");
      // Lose the first request in transit. A fresh review must retain its ID and mode.
      let lost;
      await page.route("**" + endpoint, async route => {
        lost = route.request().postDataJSON();
        await route.abort();
      }, { times: 1 });
      await click(panel, "Confirm queue");
      await visible(panel, "Could not confirm the request.");
      assert.equal(await button(panel, "Queue run").count(), 0);
      await click(panel, "Check status");
      await visible(panel, "Retrying uses the same request ID.");
      await click(panel, "Queue run");
      queued = await post(page, "Confirm queue", endpoint, undefined, 202);
      assert.equal(queued.request.id, lost.request_id);
      assert.equal(lost.mode, "full_resync");
      assert.equal(queued.request.mode, "full_resync");
      assert.equal(queued.request.run_id, null);
      assert.deepEqual(await read("queued"), queued);
      assert.equal((await runDueRetlSyncs(deps)).executed, 0);
      await screenshot(page, "trigger-queued-mobile");
    } finally {
      gate.release();
      await active;
    }
    assert.deepEqual(await checkpoint(), initial);
    warehouse.bigqueryRows[1][3] = "denied";
    advance(1);
    await page.setViewportSize(desktop);
    const refresh = warehouse.holdNextRead();
    const poll = runDueRetlSyncs(deps);
    try {
      await Promise.race([refresh.started, poll.then(() => assert.fail("Queued full resync did not start"))]);
      const running = await read("running");
      assert.equal(running.request.id, queued.request.id);
      assert.ok(running.running && running.request.run_id);
      assert.equal((await runDueRetlSyncs(deps)).executed, 0);
    } finally {
      refresh.release();
      await poll;
    }
    assert.equal((await poll).executed, 1);
    await drain();
    const refreshed = await read("completed");
    assert.equal(refreshed.request.id, queued.request.id);
    await screenshot(page, "trigger-completed");
    const profile = firstName => [{ externalId: "bq-1", firstName, events: [] }];
    const [result] = (await poll).results;
    assert.deepEqual([result.queued_for_test, result.held_by_consent], [1, 1]);
    const outcomes = await db.pool.query("select status from deliveries order by status");
    assert.deepEqual(outcomes.rows.map(row => row.status), ["blocked_consent", "delivered"]);
    await vendor.check("Full resync after withdrawal", profile("Initial"), ["bq-2"]);
    assert.equal(vendor.requests.length, 1);
    const afterRefresh = await checkpoint();
    assert.equal(afterRefresh[0].version, initial[0].version + 1);

    async function run(view, mode, fromCli) {
      advance(1);
      const saved = await queueTrigger(fixture, view, mode, randomUUID(), fromCli);
      assert.deepEqual(await read("queued"), saved);
      assert.equal((await runDueRetlSyncs(deps)).executed, 1);
      assert.equal((await runDueRetlSyncs(deps)).checked, 0);
      await drain();
      const completed = await read("completed");
      assert.equal(completed.request.id, saved.request.id);
      assert.ok(completed.request.run_id);
      return completed;
    }
    warehouse.bigqueryRows[0][2] = "Silent";
    const reset = await run(refreshed, "reset_cdc", true);
    const baseline = await checkpoint();
    assert.notEqual(baseline[0].row_hash, afterRefresh[0].row_hash);
    assert.equal(baseline[0].version, afterRefresh[0].version + 1);
    const unchanged = await run(reset, "incremental", false);
    assert.deepEqual(await checkpoint(), baseline);
    assert.equal(vendor.requests.length, 1);
    await vendor.check("Silent reset and unchanged incremental", profile("Initial"), ["bq-2"]);
    warehouse.bigqueryRows[0][2] = "Later";
    await run(unchanged, "incremental", false);
    assert.equal(vendor.requests.length, 2);
    await vendor.check("New change after reset", profile("Later"), ["bq-2"]);
    const runs = await db.pool.query("select count(*)::int n from retl_sync_runs where sync_id = $1", [id]);
    assert.equal(runs.rows[0].n, 5);

    fixture.nextViewerLogin();
    const viewer = await browser.newPage({ viewport: mobile, reducedMotion: "reduce" });
    await viewer.goto(appOrigin + "/syncs");
    await click(viewer, "Custom run");
    const readonly = viewer.getByRole("region", { name: "Custom run" });
    await visible(readonly, "Only operators can queue a run.");
    await visible(readonly, "Completed");
    assert.equal(await button(readonly, "Queue run").count(), 0);
    await screenshot(viewer, "trigger-viewer-mobile");
    if (output) {
      await writeReceipts(vendor, "trigger-");
      await writeFile(resolve(output, "trigger-checks.json"), JSON.stringify(checks, null, 2) + "\n");
    }
    t.diagnostic("One active read and four custom runs. Studio, API, CLI and MCP agree. Two eligible test writes, none for the withdrawal or baseline reset.");
  }));

test("Review a paused sync, reject stale deletion and recover the receipt without touching the replacement", { timeout: 240_000 }, t =>
  withWebsite(t, async (page, browser, _source, fixture) => {
    const { appOrigin, apiBaseUrl, readbackKey, db, warehouse, deps, drain, vendor, advance } = fixture;
    const sync = (name, action) => post(page, name, "/api/studio/syncs", action);
    const name = "Warehouse profiles";
    await page.locator('a[href="/syncs"]:visible').first().click();
    async function start() {
      await click(page, "New Klaviyo sync");
      await page.getByLabel("Warehouse driver").selectOption("bigquery");
      await sync("Preview profiles", "preview");
      const result = await sync("Start with silent baseline", "start");
      await visible(page, "Silent baseline saved.");
      return result.id;
    }
    async function pause() {
      await click(page, "Pause sync");
      await sync("Confirm pause", "pause");
      await page.reload();
      await visible(page, "Paused. Production routing is unchanged.");
    }
    warehouse.bigqueryRows.push(["bq-2", "bq2@example.test", "Second", "marketing", "false", "0"]);
    const id = await start();
    const endpoint = syncId => "/api/studio/syncs/" + syncId + "/retirement";
    const panel = page.getByRole("region", { name: "Delete sync" });
    const field = panel.getByRole("textbox", { name: "Sync name" });
    const remove = button(panel, "Delete sync");
    const waitFor = (method, syncId = id) => page.waitForResponse(r =>
      r.request().method() === method && new URL(r.url()).pathname === endpoint(syncId));
    async function review(syncId = id) {
      const [response] = await Promise.all([waitFor("GET", syncId), click(page, "Review deletion")]);
      assert.equal(response.status(), 200);
      const result = await response.json();
      assert.equal(result.sync_id, syncId);
      await field.waitFor();
      assert.ok(await remove.isDisabled());
      return result;
    }

    warehouse.bigqueryRows[0][2] = "Updated";
    warehouse.bigqueryRows[1][3] = "denied";
    const run = await sync("Run changes", "run");
    assert.deepEqual([run.queued_for_test, run.held_by_consent], [1, 1]);
    await drain();
    await page.reload();
    await pause();
    const profiles = [{ externalId: "bq-1", firstName: "Updated", events: [] }];
    await vendor.check("Before deletion", profiles, ["bq-2"]);
    fixture.nextViewerLogin();
    const viewer = await browser.newPage({ viewport: mobile, reducedMotion: "reduce" });
    await viewer.goto(appOrigin + "/syncs");
    await visible(viewer, name);
    assert.equal(await button(viewer, "Review deletion").count(), 0);
    await viewer.close();

    await page.setViewportSize(mobile);
    const cancelled = await review();
    assert.deepEqual(cancelled.impact, { checkpoint_rows: 2, runs: 1, drafts: 0, triggers: 0 });
    await field.fill(name + " ");
    assert.ok(await remove.isDisabled());
    await screenshot(page, "deletion-review-mobile");
    await click(panel, "Cancel");
    await panel.waitFor({ state: "hidden" });
    const stale = await review();
    assert.deepEqual(stale, cancelled);
    await field.fill(name);
    const other = await browser.newPage();
    await other.goto(appOrigin + "/syncs");
    await post(other, "Review resume", "/api/studio/syncs", "preview_changes");
    await post(other, "Confirm resume", "/api/studio/syncs", "resume");
    await other.close();
    const [refused] = await Promise.all([waitFor("DELETE"), remove.click()]);
    assert.equal(refused.status(), 409);
    await visible(panel, "The sync changed. Review deletion again.");
    assert.equal(await remove.count(), 0);
    await page.setViewportSize(desktop);
    await page.reload();
    await pause();

    const current = await review();
    assert.notEqual(current.revision, stale.revision);
    const { receipt, confirm } = await verifyDeletion(fixture, current);
    const evidence = async () => (await db.pool.query(`
      select (select count(*)::int from events) as events,
             (select count(*)::int from deliveries) as deliveries,
             (select count(*)::int from consent_withdrawals) as withdrawals
    `)).rows[0];
    const before = await evidence();
    assert.ok(before.events && before.deliveries && before.withdrawals);
    await field.fill(name);
    await screenshot(page, "deletion-confirm");
    // Drop only the acknowledgement, after the database has committed.
    const lost = Promise.withResolvers();
    await page.route("**" + endpoint(id), async route => {
      try {
        const sent = await route.fetch();
        lost.resolve({ status: sent.status(), result: await sent.json(), body: route.request().postDataJSON() });
      } catch (error) {
        lost.reject(error);
      } finally {
        await route.abort();
      }
    }, { times: 1 });
    await remove.click();
    const first = await lost.promise;
    assert.equal(first.status, 200);
    assert.deepEqual(first.result, receipt);
    await button(panel, "Retry deletion").waitFor();
    const [retried] = await Promise.all([waitFor("DELETE"), click(panel, "Retry deletion")]);
    assert.deepEqual(retried.request().postDataJSON(), first.body);
    assert.equal(retried.status(), 200);
    assert.deepEqual(await retried.json(), receipt);
    await visible(page, "Klaviyo profiles are unchanged.");
    await button(page, "New Klaviyo sync").waitFor();
    const { config } = await verifyConfigAccess(apiBaseUrl, readbackKey);
    assert.deepEqual(config.resources.retlSyncs, []);
    assert.deepEqual(config.resources.destinations, []);
    await vendor.check("After deletion", profiles, ["bq-2"]);

    const replacement = await start();
    assert.notEqual(replacement, id);
    await button(page, "Pause sync").waitFor();
    assert.equal(await page.getByText("Klaviyo profiles are unchanged.").count(), 0);
    await Promise.all([confirm(true), confirm(false)]);
    await page.reload();
    await page.getByText(name, { exact: true }).first().waitFor();
    const active = await db.pool.query("select id, enabled from retl_syncs");
    assert.deepEqual(active.rows, [{ id: replacement, enabled: true }]);
    const saved = await db.pool.query(`
      select d.enabled, s.disabled_at is not null as disabled
      from retl_sync_retirements r join destinations d on d.id = r.destination_id
      join sources s on s.id = r.source_id where r.sync_id = $1
    `, [id]);
    assert.deepEqual(saved.rows, [{ enabled: false, disabled: true }]);
    advance(1);
    assert.equal((await runDueRetlSyncs(deps)).executed, 0);
    await drain();
    assert.deepEqual(await evidence(), before);
    assert.equal(vendor.requests.length, 1);
    await vendor.check("After same-name replacement and two old retries", profiles, ["bq-2"]);
    await pause();
    const replacementReview = await review(replacement);
    assert.deepEqual(replacementReview.impact, { checkpoint_rows: 2, runs: 0, drafts: 0, triggers: 0 });
    const fresh = await verifyDeletion(fixture, replacementReview);
    await fresh.confirm(engine === "chromium");
    assert.equal((await db.pool.query("select id from retl_syncs")).rowCount, 0);
    await fresh.confirm(engine !== "chromium");
    assert.equal((await db.pool.query("select sync_id from retl_sync_retirements")).rowCount, 2);
    await drain();
    assert.deepEqual(await evidence(), before);
    assert.equal(vendor.requests.length, 1);
    await vendor.check("After separately reviewed replacement deletion", profiles, ["bq-2"]);
    if (output) await writeReceipts(vendor, "deletion-");
    t.diagnostic((engine === "chromium" ? "CLI" : "MCP") + " deleted the replacement after a fresh review. Two receipts, one original test profile write.");
    t.diagnostic("Cancelled, stale, acknowledged after retry. CLI and MCP replays matched the lost receipt. Same-name replacement, existing events, consent and test profiles survived.");
  }));
