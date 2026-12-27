import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { MemoryNotifier, evaluateAlerts } from "../packages/server/src/alerts.ts";
import { startFixture } from "./stage1-fixtures.mjs";

const tools = createRequire(resolve(process.env.PLAYWRIGHT_DIR ?? ".", "package.json"));
const engine = process.env.STUDIO_BROWSER ?? "chromium";
assert.ok(["chromium", "firefox"].includes(engine));
const output = process.env.STUDIO_EVIDENCE_DIR;

test("Studio preserves source contracts and tracks a corrected quarantine through collector acceptance", async t => {
  const cleanup = new globalThis.AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const { db, appOrigin, deps, workspaceId } = await startFixture(cleanup);
  const root = "/admin/v1/workspaces/" + workspaceId;
  const owner = async (method, path, body) => {
    const result = await db.call(method, root + path, { admin: true, body });
    assert.ok(result.status === 200 || result.status === 201, path + " " + result.status + " " + result.json.error);
    return result.json;
  };
  const source = name => owner("POST", "/sources", { name, kind: "http", default_consent_scope: "analytics", environment: "test" });
  const web = await source("Storefront");
  const checkout = await source("Checkout");
  const price = { type: "number", required: true };
  const currency = { type: "string", required_if: { property: "channel", equals: "web" } };
  const channel = { type: "string", required: true, enum: ["web", "store"] };
  const v1 = { events: { cart_quote: { properties: { price } } } };
  const v2 = { events: { cart_quote: { properties: { price, currency, channel } } } };
  const sources = [
    { name: "Storefront", version: "v1", enforcement_mode: "observe" },
    { name: "Checkout", version: "v2", enforcement_mode: "quarantine" },
  ];
  const name = "Cart checks";
  await owner("PUT", "/tracking-plans", {
    name, status: "active", enforcement_mode: "drop", rules: { events: {}, allow_unlisted_events: false },
  });
  const browser = await tools("playwright-core")[engine].launch({ headless: true });
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(45_000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.name));
  const button = label => page.getByRole("button", { name: label, exact: true });
  const capture = async file => {
    if (!output) return;
    await mkdir(output, { recursive: true });
    assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1));
    await page.screenshot({ path: resolve(output, file + ".png") });
  };
  const save = async () => {
    const response = page.waitForResponse(r => r.url().endsWith("/api/studio/schemas/plans") && r.request().method() === "PUT");
    await button("Save plan").click();
    const result = await response;
    assert.equal(result.status(), 200, "contract save returned " + result.status());
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  };
  await page.goto(appOrigin + "/schemas?tab=plans", { timeout: 120_000 });
  await button("Edit plan").click();
  await page.getByRole("tab", { name: "Raw rules JSON" }).click();
  const raw = page.getByRole("textbox", { name: "Raw rules JSON" });
  const defaults = { legacy_quote: { properties: { price }, max_per_minute: 12 } };
  await raw.fill(JSON.stringify({ events: defaults, allow_unlisted_events: false, versions: { v1, v2 }, sources }, null, 2));
  await save();
  const before = (await owner("GET", "/tracking-plans")).tracking_plans[0];
  assert.deepEqual(before.rules.sources, sources);
  assert.deepEqual(before.rules.versions.v2.events.cart_quote.properties.currency.required_if, currency.required_if);
  await page.reload();
  await button(name).click();
  await page.getByText("v1 · observe", { exact: true }).waitFor();
  await page.getByText("v2 · quarantine", { exact: true }).waitFor();
  await capture("bindings");
  await button("Edit plan").click();
  assert.deepEqual(JSON.parse(await raw.inputValue()), before.rules);
  await page.getByRole("tab", { name: "Event rules", exact: true }).click();
  await page.getByText(/Keep editing in Raw rules JSON/).waitFor();
  assert.deepEqual(JSON.parse(await raw.inputValue()), before.rules);
  await capture("versions");
  await save();
  assert.deepEqual((await owner("GET", "/tracking-plans")).tracking_plans[0], before);

  const send = async (from, properties, eventName = "cart_quote", eventId = "quote-test-0003") => {
    const result = await db.call("POST", "/v1/b", { key: from.write_key, body: { batch: [{
      type: "track", event_name: eventName, event_id: eventId,
      identity: { instance_id: "fixture-shopper" }, occurred_at: new Date().toISOString(), properties,
    }] } });
    assert.equal(result.status, 202);
    return result.json.results[0].status;
  };
  const wrong = { price: "private_price_marker", channel: "web" };
  assert.equal(await send(web, wrong), "accepted");
  assert.equal(await send(checkout, wrong), "quarantined_contract");
  const notifier = new MemoryNotifier();
  const local = { ...deps, notifier };
  await Promise.all([evaluateAlerts(local), evaluateAlerts(local)]);
  assert.equal(notifier.alerts.length, 1);
  assert.doesNotMatch(JSON.stringify(notifier.alerts), /private_price_marker|quote-test|fixture-shopper|cart_quote/);
  await page.goto(appOrigin + "/schemas?tab=violations");
  await page.getByText(/1 event needs correction/).waitFor();
  await page.getByText("invalid_property_type", { exact: true }).waitFor();
  await page.getByText("missing_property", { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(), /private_price_marker|quote-test|fixture-shopper/);
  await capture("open");
  assert.equal(await send(checkout, { price: 7, channel: "web" }), "quarantined_contract");
  assert.equal((await evaluateAlerts(local)).length, 0);
  const correct = { price: 7, channel: "web", currency: "USD" };
  assert.equal(await send(checkout, correct), "accepted");
  assert.equal(await send(checkout, correct), "duplicate");
  await button("Refresh violations").click();
  await page.getByText(/No open events in the tracked quarantine/).waitFor();
  assert.equal(await page.getByText("Corrected", { exact: true }).count(), 3);
  assert.equal(await page.getByText("observed", { exact: true }).count(), 1);
  await capture("corrected");
  await page.setViewportSize({ width: 390, height: 844 });
  const status = page.getByText("Corrected", { exact: true }).first();
  await status.scrollIntoViewIfNeeded();
  const box = await status.boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 390);
  await capture("mobile");
  const events = await db.pool.query("SELECT source_id FROM events WHERE workspace_id=$1 AND event_id=$2", [workspaceId, "quote-test-0003"]);
  assert.deepEqual(events.rows.map(r => r.source_id).sort(), [web.id, checkout.id].sort());
  await page.setViewportSize({ width: 1440, height: 960 });
  assert.equal(await send(web, { price: 8 }, "legacy_quote", "quote-test-0004"), "accepted");
  await page.goto(appOrigin + "/schemas?tab=catalog");
  const legacy = page.getByRole("row").filter({ hasText: "legacy_quote" });
  await legacy.getByRole("button", { name: "Add rule to plan" }).click();
  assert.deepEqual(JSON.parse(await raw.inputValue()), before.rules);
  await save();
  assert.deepEqual((await owner("GET", "/tracking-plans")).tracking_plans[0], before);
  t.diagnostic("Adding a rule from an uncovered source left a required default field and its rate cap untouched.");
  assert.deepEqual(errors, []);
  t.diagnostic(engine + " " + browser.version() + " preserved both versions and source bindings on reload and a second save.");
  t.diagnostic("One grouped alert, two initial failures, partial correction held. Three resolved rule records, one warning, one stored event per source.");
});
