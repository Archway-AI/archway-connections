// Run node --test test/pages.test.mjs with Playwright available and a local Studio
// production server on 45691 (or STUDIO_TEST_PORT) with a dummy Console issuer and client ID.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const root = `http://127.0.0.1:${process.env.STUDIO_TEST_PORT ?? "45691"}`,
  now = new Date(Date.now() - 120000).toISOString();
function snapshot(events) {
  return { events, cursor: now + "|00000000-0000-0000-0000-000000000001" };
}
const src = {
  id: "s1",
  kind: "pixel",
  name: "Online shop",
  key_prefix: null,
  environment: "production",
  default_consent_scope: "unknown",
  rate_limit_per_minute: 6000,
  disabled: false,
  events_total: 7200,
  events_24h: 123,
  last_event_at: now,
};
const dest = {
  id: "d1",
  name: "Order journal",
  type: "webhook",
  enabled: true,
  test_mode: true,
  config: {},
  event_filter: {},
  consent_category: "analytics",
  needs_reauth: false,
  paused_reason: null,
  retry_window_hours: 24,
  updated_at: now,
  delivered_24h: 99,
  failed_24h: 1,
  pending: 2,
  success_rate_24h: 0.99,
  blocked_consent_24h: 0,
  breaker_state: "closed",
  last_delivered_at: now,
};
const event = {
  id: 1,
  event_id: "evt-1",
  event_name: "purchase",
  source_id: src.id,
  source_name: src.name,
  source_kind: src.kind,
  occurred_at: now,
  received_at: now,
  consent_scope: "analytics",
  consent_stated: true,
  payload: { properties: { order_id: "521", currency: "USD", value: 42 } },
  currency: "USD",
  value_minor: 4200,
  deliveries: [{ destination_id: dest.id, status: "dead", attempts: 1, last_error: "Missing amount" }],
};
const frame = {
  schema: "archway.console-frame.v1",
  org: { id: "org", name: "North Studio", role: "owner" },
  otherOrgs: [],
  apps: [
    {
      slug: "connections",
      name: "Connections",
      url: root,
      group: "data",
      storeScope: "store",
      storeIds: ["store"],
    },
  ],
  stores: [{ id: "store", name: "North shop", host: "archway" }],
  attention: { total: 0, byApp: {}, incomplete: [] },
  links: {
    home: "/",
    stores: "/stores",
    attention: "/attention",
    people: null,
    orgSettings: null,
    mySettings: "/settings",
  },
};
async function launch() {
  return chromium.launch({ executablePath: process.env.CHROMIUM_PATH, chromiumSandbox: true });
}
async function open(browser, width = 1440, theme = "light", state = "") {
  const p = await browser.newPage({
    viewport: { width, height: width > 400 ? 940 : 844 },
    colorScheme: theme,
  });
  p.setDefaultTimeout(10000);
  p.on("pageerror", (error) => assert.fail(error.message));
  await p.addInitScript((state) => {
    sessionStorage.setItem(
      "archway_connections_oidc_session",
      JSON.stringify({
        accessToken: "offline-fixture",
        expiresAt: Date.now() + 900000,
        claims: { name: "Operator", email: state === "frame-email" ? null : "operator@example.test", sub: "operator", orgId: "org" },
      }),
    );
  }, state);
  const sources = [
      src,
      { ...src, id: "s2", name: "Order service", kind: "http", disabled: true, events_24h: 0 },
    ],
    destinations = [{ ...dest, test_mode: state !== "live" }];
  const counts = {
    sources_total: sources.length,
    sources_active: 1,
    destinations_total: 1,
    destinations_enabled: 1,
    destinations_paused: 0,
    events_total: 7200,
    events_24h: 123,
    deliveries_delivered_24h: 99,
    deliveries_failed_24h: 1,
    deliveries_pending: 2,
    deliveries_blocked_consent_24h: 0,
    deliveries_dead_total: 3,
    engine_rejections_24h: 0,
    tracking_plans_active: 0,
    tracking_violations_24h: 0,
    retl_syncs_total: 0,
    retl_syncs_enabled: 0,
    order_attribution_total: 0,
    cdp_profiles_total: 30,
    cdp_identities_total: 45,
  };
  const overview = {
    workspace: { id: "w", slug: "north", name: "North shop", shop_domain: null },
    counts,
    dry_run_mode: false,
    cdp_enabled: true,
    generated_at: now,
    sources_summary: sources,
    destinations_summary: destinations,
    session_context: { local_role: "operator", workspace_id: "w" },
    event_volume_daily: Array.from({ length: 14 }, (_, i) => ({
      day: "2026-12-" + (10 + i),
      events: 30 + ((i * 13) % 45),
    })),
    top_event_names: [{ event_name: "purchase", count: 34 }],
    consent_breakdown: [
      { scope: "analytics", count: 200 },
      { scope: "unknown", count: 20 },
    ],
  };
  const data = {
    frame: { frame: state === "frame-email" ? { ...frame, user: { email: "console@example.test" } } : frame, consoleUrl: "https://local.invalid" },
    overview,
    sources,
    destinations,
    events: [event],
    schemas: {
      tracking_plans: [],
      violations: [
        {
          id: 1,
          source_id: event.source_id,
          event_id: event.event_id,
          event_name: "purchase",
          rule_code: "missing_field",
          action_taken: "block",
          occurred_at: now,
        },
      ],
      engine_rejections: [],
      erasures: [],
    },
    metrics: { source_id: src.id, total_24h: 123, hourly_24h: [], window_hours: 24 },
    connectors: { connectors: [] },
    catalog: { destinations: [] },
    health: {
      destination_id: dest.id,
      type: dest.type,
      enabled: true,
      test_mode: state !== "live",
      window_hours: 24,
      window_since: new Date(Date.parse(now) - 86400000).toISOString(),
      needs_reauth: false,
      paused: false,
      paused_reason: null,
      last_success_at: now,
      counts: { delivered: 99, dead: 1, dropped: 2, skipped: 4, maybe_delivered: 2, pending: 2 },
      success_rate: 99 / 102,
      queue: { pending: 2, in_flight: 0 },
      match_inputs: { events: 101, present: {} },
      hourly_24h: [],
      last_error: null,
    },
    idr: { conflicts: [] },
    deliveries: { deliveries: [] },
    log: { entries: [] },
    "destination-money": { destinations: [] },
    trace: {
      order_id: "521",
      paired_shop: true,
      verified_purchase: event,
      browser_observations: [event],
      refunds: [{ currency: "EUR", value_minor: 1500, occurred_at: now }],
      refund_total_minor: 1500,
      deliveries: [
        {
          ...event.deliveries[0],
          destination_name: dest.name,
          event_name: "purchase",
          event_id: event.event_id,
          delivered_at: now,
          match_inputs: ["email"],
        },
      ],
      engine_rejections: [],
    },
  };
  await p.route("**/*", async (r) => {
    let u = new URL(r.request().url()),
      k = u.pathname.split("/").pop();
    if (u.origin !== root) return r.abort();
    if (!u.pathname.startsWith("/api/")) return r.continue();
    if (k === "lift") return r.fulfill({ json: { journeys: [] } });
    if (k === "events" && u.searchParams.has("with_cursor")) return r.fulfill({ json: snapshot(data.events) });
    if (k === "stream") return r.fulfill({ contentType: "text/event-stream", body: ": connected\n\n" });
    if (r.request().method() !== "GET") {
      if (k === "test-send")
        return r.fulfill({
          json: {
            decision: { kind: "pending" },
            test_mode: !r.request().postDataJSON().live || state !== "live",
            dry_run: !r.request().postDataJSON().live,
            vendor_event: "Purchase",
            match_inputs: ["email"],
            outcomes: [{ ok: true }],
            http: [],
          },
        });
      if (k === "sources")
        return r.fulfill({
          json: { ...src, ...r.request().postDataJSON(), write_key: "fixture-masked-1234" },
        });
      if (k === "s1") return r.fulfill({ json: { ...src, ...r.request().postDataJSON() } });

      return r.abort();
    }
    return r.fulfill({ json: data[k] ?? {} });
  });
  return p;
}
async function go(p, path) {
  await p.goto(path.startsWith("http") ? path : root + path, { timeout: 60000 });
  await p.waitForTimeout(550);
}
let browser;
before(async () => {
  browser = await launch();
});
after(async () => browser?.close());
const button = (p, name) => p.getByRole("button", { name, exact: true }).first();
const visible = (p, text) => p.getByText(text, { exact: true }).first().waitFor();
for (const mode of ["live", "test"])
  for (const useSettings of [false, true]) {
    test("destination " + mode + ", use settings " + useSettings, async () => {
      const p = await open(browser, 1440, "light", mode);
      await go(p, "/destinations/d1?tab=tester");
      if (useSettings) await p.locator("input[value=live]").check();
      const real = mode === "live" && useSettings;
      if (real) await p.getByText(/Order journal can count this as a real purchase/).waitFor();
      const request = p.waitForRequest("**/test-send");
      await button(p, real ? "Send live event" : "Send test event").click();
      assert.equal((await request).postDataJSON().live, useSettings);
      await visible(p, useSettings ? "Accepted by Order journal" : "Simulated");
      const outcomes = await p.locator("p").filter({ hasText: /^Outcomes$/ }).locator("..").textContent();
      assert.equal(outcomes, useSettings ? "OutcomesAccepted" : "OutcomesSimulated");
      assert.equal(await p.getByRole("heading", { name: "Result", exact: true }).count(), 1);
      assert.equal(
        await p.getByText("No event was sent.", { exact: true }).count(),
        useSettings ? 0 : 1,
      );
      await p.close();
    });
  }
test("interrupted sign-in offers both recovery links on a narrow phone", async (t) => {
  const p = await browser.newPage({ viewport: { width: 320, height: 844 }, hasTouch: true });
  t.after(() => p.close());
  await p.goto(root + "/auth/callback?error=cancelled");
  await visible(p, "To choose an organization or store, go back to Console.");
  const consoleLink = p.getByRole("link", { name: "Back to Console", exact: true });
  const localLink = p.getByRole("link", { name: "Back to Connections", exact: true });
  assert.equal(new URL(await consoleLink.getAttribute("href"), root).pathname, "/apps");
  assert.equal(await localLink.getAttribute("href"), "/?auth_error=1");
  for (const link of [consoleLink, localLink]) {
    const box = await link.boundingBox();
    assert.ok(box && box.height >= 40 && box.x >= 0 && box.x + box.width <= p.viewportSize().width);
  }
  assert.ok(await p.locator("html").evaluate((page) => page.scrollWidth <= page.clientWidth));
});

test("new key can be selected without clipboard access", async () => {
  const p = await open(browser);
  await p.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await go(p, "/sources?add=1");
  await p.getByRole("button", { name: /Website/ }).click();
  await button(p, "Next").click();
  await p.locator("#add-source-name").fill("Site");
  const rate = p.locator("#add-source-rate");
  assert.equal(await rate.inputValue(), "6,000");
  for (const invalid of ["0", "100,001", "1,00", "1.5"]) {
    await rate.fill(invalid);
    assert.equal(await button(p, "Create source").isDisabled(), true, invalid);
  }
  await rate.fill("100000");
  await rate.blur();
  assert.equal(await rate.inputValue(), "100,000");
  const creation = p.waitForRequest((req) => req.method() === "POST" && req.url().endsWith("/api/studio/sources"));
  await button(p, "Create source").click();
  assert.equal((await creation).postDataJSON().rate_limit_per_minute, 100000);
  await visible(p, "Site is ready");
  const key = p.getByRole("textbox", { name: "Key", exact: true });
  await key.waitFor();
  await button(p, "Copy key").click();
  await visible(p, "Copy failed. Select the key to copy it.");
  assert.ok(
    await key.evaluate((element) =>
      element.selectionStart === 0 && element.selectionEnd === element.value.length,
    ),
  );
  assert.equal(
    await p.evaluate(() =>
      JSON.stringify([
        globalThis.location.href,
        localStorage,
        sessionStorage,
        globalThis.history.state,
      ]).includes("fixture-masked"),
    ),
    false,
  );
  await p.close();
});

test("Rotating a source key requires its name and sends one request", async () => {
  const p = await open(browser);
  let rotations = 0;
  await p.route("**/api/studio/sources/s1/credentials", async (route) => {
    rotations++;
    await route.fulfill({ json: { id: src.id, key_prefix: "fixture", write_key: "fixture-replacement" } });
  });
  await go(p, "/sources/s1?tab=settings");
  await button(p, "Make a new key").click();
  const submit = button(p, "Make new key");
  assert.equal(await submit.isDisabled(), true);
  await p.getByLabel("Type Online shop to confirm").fill("Wrong");
  assert.equal(await submit.isDisabled(), true);
  await button(p, "Cancel").click();
  assert.equal(rotations, 0);
  await button(p, "Make a new key").click();
  await p.getByLabel("Type Online shop to confirm").fill("Online shop");
  await submit.click();
  await p.getByRole("textbox", { name: "Write key" }).waitFor();
  assert.equal(rotations, 1);
  await p.close();
});
test("source routing and invalid drafts, review before disabling", async () => {
  const p = await open(browser, 390);
  await go(p, "/sources/s1");
  await visible(p, "From Online shop");
  await p.getByRole("switch", { name: /Order journal/ }).waitFor();
  await visible(p, "¹ Destination success and failures cover all sources in the last 24 hours.");
  await p.getByRole("tab", { name: "Settings" }).click();
  await visible(p, "Most requests a minute");
  assert.equal(await p.locator("#source-rate").inputValue(), "6,000");
  await p.locator("#source-rate").fill("6,00");
  assert.ok(await button(p, "Save").isDisabled());
  await p.locator("#source-rate").fill("6000");
  assert.ok(await button(p, "Save").isDisabled());
  await p.locator("#source-active").click();
  await p.locator("#source-rate").fill("0");
  assert.ok(await button(p, "Save").isDisabled());
  await p.getByRole("tab", { name: "Overview" }).click();
  await button(p, "Stay").click();
  await p.locator("#source-rate").fill("24");
  await p.locator("#source-consent").click();
  await p.getByRole("option", { name: "Refused" }).click();
  await button(p, "Save").click();
  await visible(p, "Events from this source will be refused");
  await button(p, "Turn off").waitFor();
  await p.getByRole("row").filter({ hasText: "Default consent" }).filter({ hasText: "Unknown" }).filter({ hasText: "Refused" }).waitFor();
  assert.doesNotMatch(await p.getByRole("dialog").innerText(), /true|false/);
  await p.close();
});
test("a mapping survives canceled navigation", async () => {
  const p = await open(browser);
  await go(p, "/destinations/d1?tab=mappings");
  await button(p, "Suggest fields").click();
  const advanced = p.locator("summary").filter({ hasText: "For developers" });
  assert.equal(await advanced.count(), 1);
  assert.doesNotMatch(await p.locator("main").innerText(), /properties\.currency/);
  await advanced.click();
  assert.equal(await p.getByLabel("Source path or constant").first().isVisible(), true);
  assert.equal(await p.getByLabel("Source path or constant").first().inputValue(), "properties.currency");
  await advanced.click();
  await button(p, "Send a test").click();
  await visible(p, "Tests use saved fields and filters.");
  await p.getByRole("button", { name: "Close", exact: true }).last().click();
  await p.getByRole("tab", { name: "Delivery" }).click();
  await button(p, "Stay").click();
  await p.locator('main a[href="/destinations"]').first().click();
  await button(p, "Stay").click();
  await button(p, "Discard").waitFor();
  await p.close();
});
test("store and destination failures, broken rules and refund currency", async () => {
  const p = await open(browser);
  await go(p, "/");
  const queue = p.getByRole("link", { name: "View queue" });
  await queue.getByText(/^Failed for good /).waitFor();
  await queue.click();
  await p.getByRole("tab", { name: "Queue", selected: true }).waitFor();
  await visible(p, "No deliveries match these filters.");
  await go(p, "/destinations/d1");
  await p.getByRole("status").filter({ hasText: "Unconfirmed, may have been sent twice" }).waitFor();
  await visible(p, "Skipped");
  assert.match(await p.locator("main").innerText(), /Failed, 24 h\s*3/);
  await go(p, "/debugger");
  const purchaseRow = p.getByRole("row").filter({ hasText: "Purchase" }).first();
  await purchaseRow.waitFor();
  await purchaseRow.getByText("Broken rule").waitFor({ timeout: 3000 });
  assert.match(await purchaseRow.innerText(), /Failed/);
  await button(p, "Open Purchase").click();
  for (const text of ["A required field is missing", "Blocked", "Missing amount"]) await visible(p, text);
  const inspector = p.getByRole("region", { name: "Event details" });
  assert.equal(await inspector.getByText(/missing_field/).isVisible(), false);
  await inspector.locator("summary").filter({ hasText: "For developers" }).click();
  await inspector.getByText(/missing_field/).waitFor();
  await go(p, "/debugger?tab=trace&order=521");
  await p.getByText(/Refunds/i, { exact: true }).first().waitFor({ timeout: 10000 });
  await visible(p, "Email, hidden");
  await visible(p, "Phone, hidden");
  await visible(p, "Ad click");
  assert.match(await p.locator("main").innerText(), /Refunds\s*(€|EUR)/);
  await p.close();
});

test("Sources keeps the search and returns focus when More closes", async () => {
  const p = await open(browser, 390);
  await go(p, "/sources");
  const search = p.getByRole("searchbox", { name: "Search sources" });
  assert.equal(await search.isVisible(), false);
  assert.equal(await button(p, "Turn off Online shop").isVisible(), false);
  await button(p, "More").click();
  await button(p, "Turn off Online shop").waitFor();
  await button(p, "Search and filter").click();
  await search.fill("Online");
  await button(p, "More").click();
  await button(p, "Hide filters").click();
  await button(p, "More").click();
  await button(p, "Filtered").click();
  assert.equal(await search.inputValue(), "Online");
  await p.getByRole("link", { name: "Open Online shop" }).waitFor();
  const more = button(p, "More");
  await more.press("Enter");
  await button(p, "Refresh").waitFor();
  await p.keyboard.press("Escape");
  await p.waitForFunction((trigger) => globalThis.document.activeElement === trigger, await more.elementHandle(), { timeout: 2500 });
  assert.equal(await more.evaluate((element) => globalThis.document.activeElement === element), true);
  await more.click();
  await button(p, "Refresh").click();
  await p.getByRole("link", { name: "Open Online shop" }).waitFor();
  assert.equal(await search.inputValue(), "Online");
  await p.close();
});

test("Activity keeps the requested event visible as unavailable when the sample changes", async () => {
  const p = await open(browser);
  let sample = [event, { ...event, id: 2, event_id: "evt-2", event_name: "page_viewed", deliveries: [] }];
  await p.route("**/api/studio/events?*", (route) => route.fulfill({ json: snapshot(sample) }));
  await go(p, "/debugger");
  await button(p, "Pause").click();
  await button(p, "Open Purchase").click();
  await visible(p, "Where it went");
  const purchase = p.getByRole("dialog", { name: "Purchase" });
  const description = await purchase.getAttribute("aria-describedby");
  assert.ok(description, "The panel describes the selected order and receipt time");
  const subtitle = await purchase.evaluate(el => el.ownerDocument.getElementById(el.getAttribute("aria-describedby"))?.textContent);
  assert.match(subtitle, /^Order 521, .+/);
  sample = sample.slice(1);
  await button(p, "More").click();
  await button(p, "Refresh").click();
  await visible(p, "This event is outside the loaded sample");
  assert.equal(await purchase.evaluate(el => el.ownerDocument.getElementById(el.getAttribute("aria-describedby"))?.textContent), subtitle);
  assert.equal(await button(p, "Follow order").isDisabled(), true);
  assert.equal(await button(p, "Send test event").isDisabled(), true);
  assert.equal(await p.getByText("Where it went", { exact: true }).count(), 0);
  await p.close();
});

test("Overview retries a failed destination list without hiding loaded figures", async () => {
  const p = await open(browser);
  let fail = true;
  await p.route("**/api/studio/destinations", (route) =>
    fail ? route.fulfill({ status: 503, json: { error: "Unavailable" } }) :
      route.fulfill({ json: [dest] }),
  );
  await go(p, "/");
  await p.getByText("Could not load destinations", { exact: false }).first().waitFor();
  await visible(p, "Events received");
  const numbers = p.locator("details").filter({hasText:"More numbers"}).first();
  await numbers.locator("summary").first().click();
  assert.ok((await numbers.boundingBox()).width > p.viewportSize().width / 2);
  await numbers.locator("summary").first().click();
  fail = false;
  await button(p, "Try again").click();
  await p.getByRole("link", { name: /Order journal/ }).waitFor();
  assert.equal(await p.getByText("Could not load destinations", { exact: false }).count(), 0);
  await visible(p, "Events received");
  await p.close();
});

test("Profile tabs use the requested record and distinguish missing from failed reads", async () => {
  const p = await open(browser);
  const id = "00000000-0000-4000-8000-000000000001";
  const url = "/profiles/" + id;
  let status = 200;
  await p.route("**/api/studio/csrf", (route) => route.fulfill({ json: { canWrite: true, csrfToken: "offline", role: { local_role: "operator" } } }));
  await p.route("**/api/studio/objects", (route) => route.fulfill({ json: { types: [] } }));
  await p.route("**/api/studio/profiles/" + id, (route) => route.fulfill({
    status,
    json: status === 200 ? {
      profile_id: id, collection: "person", as_of: now, suppressed: false,
      attributes: { first_name: "Test", last_name: "Person" },
      traits: { city: "Bristol" }, audiences: {}, identities: [], endpoints: [], consent_state: {},
      recent_events: [{ event_id: "evt-1", event_name: "purchase", effective_at: now, properties: { order_id: "521" } }],
      orders: ["JPY", "USD", "KWD", "JPY", null, "USD"].map((currency, i) => ({
        order_id: String(i), total_minor: i === 5 ? 1.5 : i === 3 ? 1 : 4199, currency, created_at: now,
      })), merges: [], journey_runs: [], created_at: now, updated_at: now,
    } : { error: status === 404 ? "not_found" : "unavailable" },
  }));
  await go(p, url);
  await p.getByRole("heading", { name: "Test Person" }).waitFor({ timeout: 10000 });
  await visible(p, "Order 521");
  await visible(p, "Likely to buy again");
  await p.getByRole("tab", { name: "Consent" }).click();
  assert.equal(await p.getByText("No endpoint", { exact: true }).count(), 3);
  assert.match(await p.locator("body").innerText(), /Spent excludes orders without a currency/);
  assert.match(await p.locator("body").innerText(), /Spent excludes orders without a valid amount/);
  assert.match(await p.locator("body").innerText(), /¥4,200, \$41\.99, KWD\s4\.199/);
  await p.getByRole("tab", { name: "Traits" }).click();
  await visible(p, "Bristol");
  await button(p, "Edit attributes").click();
  assert.match(await p.getByRole("dialog").innerText(), /Values that parse as JSON/);
  await button(p, "Add change").click();
  await p.getByLabel("Change 2 operation").selectOption("discard");
  assert.equal(await p.getByLabel("Change 2 key").count(), 0);
  await button(p, "Cancel").click();
  status = 404;
  await button(p, "More").click();
  await button(p, "Refresh").click();
  await visible(p, "Profile not found");
  assert.equal(await p.getByRole("link", { name: "Back to Profiles" }).getAttribute("href"), "/profiles");
  assert.equal(await p.getByText("Bristol", { exact: true }).count(), 0);
  status = 503;
  await button(p, "More").click();
  await button(p, "Refresh").click();
  await visible(p, "Could not load profile");
  assert.equal(await p.getByText("Profile not found", { exact: true }).count(), 0);
  await p.close();
});

test("Catalog keyboard paging keeps focus when the last page adds no rows", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  const group = (name) => ({
    audience_id: name, name, portability_tier: "standard",
    holdout_pct: 0, holdout_salt: null, graph_usable: true, created_at: now, updated_at: now,
  });
  const list = { list_id: "list-1", name: "West Coast", updated_at: now };
  const listsTab = p.getByRole("tab", { name: /^Lists/ });
  const groups = button(p, "Load more groups");
  const lists = button(p, "Load more lists");
  const focused = (locator) => locator.and(p.locator(":focus")).waitFor();
  await p.route("**/api/studio/audiences", route => route.fulfill({ json: {
    audiences: [group("Returning shoppers")], audiences_next_cursor: "second",
    lists: [list], lists_next_cursor: "second", journeys: [], cohort_outbox: null,
  } }));
  await p.route("**/api/studio/audiences?audiences_cursor=second", route => route.fulfill({ json: {
    audiences: [group("New shoppers"), group("Subscribers")], audiences_next_cursor: "last",
  } }));
  await p.route("**/api/studio/audiences?audiences_cursor=last", route => route.fulfill({
    json: { audiences: [group("Subscribers")] },
  }));
  await p.route("**/api/studio/audiences?lists_cursor=second", async route => {
    await listsTab.focus();
    await route.fulfill({ json: { lists: [{ ...list, list_id: "list-2", name: "East Coast" }], lists_next_cursor: "third" } });
  });
  await p.route("**/api/studio/audiences?lists_cursor=third", route => route.fulfill({
    json: { lists: [], lists_next_cursor: "last" },
  }));
  await p.route("**/api/studio/audiences?lists_cursor=last", route => route.fulfill({ json: { lists: [] } }));

  await go(p, "/audiences");
  await groups.press("Enter");
  await focused(p.getByText("New shoppers", { exact: true }));
  await groups.press("Enter");
  await focused(p.getByText("Subscribers", { exact: true }));
  assert.equal(await groups.count(), 0);

  await listsTab.click();
  await lists.press("Enter");
  await visible(p, "East Coast");
  await focused(listsTab);
  await lists.press("Enter");
  await focused(lists);
  await lists.press("Enter");
  await focused(p.getByText("East Coast", { exact: true }));
  assert.equal(await lists.count(), 0);
});

test("Groups refresh keeps earlier Lists pages read-only until a fresh snapshot arrives", async t => {
  const p = await open(browser, 390);
  t.after(() => p.close());
  const first = { list_id: "west", name: "West Coast", updated_at: now };
  const second = { ...first, list_id: "east", name: "East Coast" };
  const group = {
    audience_id: "group-1", name: "Spring buyers", graph_usable: true,
    portability_tier: "standard", holdout_pct: 0, created_at: now, updated_at: now,
    ir_json: { root: { kind: "group", op: "and", children: [{ kind: "list_ref", listId: "east", member: true }] } },
  };
  let reads = 0;
  await p.route("**/api/studio/csrf", route => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/audiences", route => route.fulfill({ json: {
    audiences: [++reads === 1 ? group : { ...group, name: "Summer buyers" }], journeys: [], cohort_outbox: null,
    ...(reads === 1 ? { lists: [first], lists_next_cursor: "next" }
      : reads === 2 ? { lists: [], listsUnavailable: true }
      : { lists: [{ ...second, name: "East region" }] }),
  } }));
  await p.route("**/api/studio/audiences?lists_cursor=next", route => route.fulfill({ json: {
    lists: [second], lists_next_cursor: "old",
  } }));
  await go(p, "/audiences");
  const tab = p.getByRole("tab", { name: /^Lists/ });
  await tab.click();
  await button(p, "Load more lists").click();
  await visible(p, "East Coast");
  await p.getByRole("tab", { name: /^Groups/ }).click();
  await visible(p, "On list East Coast");
  await button(p, "More").click();
  await button(p, "Refresh").click();
  await visible(p, "Summer buyers");
  assert.equal(await p.getByText("On list East Coast").count(), 0);
  await tab.click();
  for (const list of [first, second]) {
    assert.equal(await p.getByText(list.name, { exact: true }).count(), 1);
    assert.equal(await button(p, "Export " + list.name + " as CSV").count(), 0);
  }
  await visible(p, /previously loaded lists/i);
  assert.equal(await button(p, "Load more lists").count(), 0);
  await button(p, "Try again").click();
  await visible(p, "East region");
  assert.equal(await button(p, "Export East region as CSV").isEnabled(), true);
  assert.equal(await p.getByText("West Coast", { exact: true }).count(), 0);
  assert.equal(await p.getByText("East Coast", { exact: true }).count(), 0);
  assert.equal(reads, 3);
});

test("A partial Groups response retains groups when Journeys is unavailable", async (t) => {
  const p = await open(browser);
  const totals = Promise.withResolvers();
  t.after(() => {
    totals.resolve();
    return p.close();
  });
  const group = {
    audience_id: "group-1", name: "Returning shoppers", portability_tier: "standard",
    holdout_pct: 0, holdout_salt: null, graph_usable: true, created_at: now, updated_at: now,
  };
  let journeysUnavailable = true;
  let syncReads = 0;
  await p.route("**/api/studio/audience-syncs?view=syncs", async route => {
    const retry = ++syncReads > 1;
    if (retry) await totals.promise;
    await route.fulfill({ json: {
      cdpDisabled: false, syncs: [],
      outbox: { rows: [], counts: { pending: retry ? 733 : 177, leased: 0, delivered: 0, dead_letter: 0 } },
    } });
  });
  await p.route("**/api/studio/audiences", (route) => route.fulfill({
    json: { audiences: [group], lists: [], journeys: [], journeysUnavailable, cohort_outbox: null },
  }));
  await go(p, "/audiences");
  await visible(p, group.name);
  await p.getByRole("tab", { name: "Journeys" }).click();
  await visible(p, "Could not load journeys");
  await button(p, "Open groups").click();
  await visible(p, group.name);
  await p.getByRole("tab", { name: "Journeys" }).click();
  journeysUnavailable = false;
  assert.equal(syncReads, 1);
  await button(p, "Try again").click();
  await visible(p, "No journeys yet");
  assert.equal(await p.getByText("177", { exact: true }).count(), 0);
  totals.resolve();
  await visible(p, "733");
  assert.equal(syncReads, 2);
});

test("Journeys keeps fresh totals without pairing them with stale group names", async t => {
  const p = await open(browser, 390);
  const later = Promise.withResolvers();
  t.after(() => { later.resolve(); return p.close(); });
  let reads = 0;
  let syncReads = 0;
  const group = {
    audience_id: "group-1", name: "Spring buyers", portability_tier: "standard",
    holdout_pct: 0, graph_usable: true, created_at: now, updated_at: now,
  };
  const totals = pending => ({
    rows: [{ id: "entry", sync_id: "weekly", audience_id: group.audience_id, action: "remove",
      status: "pending", priority: "urgent", attempts: 0, generation: 1, last_error: null,
      next_attempt_at: now, updated_at: now, created_at: now }],
    counts: { pending, leased: 0, delivered: 0, dead_letter: 0 },
  });
  await p.route("**/api/studio/audiences", route => route.fulfill({ json: {
    audiences: [], audiences_next_cursor: "more", lists: [], journeys: [], cohort_outbox: totals(++reads === 1 ? 177 : 183),
  } }));
  await p.route("**/api/studio/audiences?audiences_cursor=more", async route => {
    if (reads === 2) {
      await later.promise;
      return route.fulfill({ status: 503, json: { error: "unavailable" } });
    }
    return route.fulfill({ json: { audiences: [{ ...group, name: reads === 1 ? group.name : "Summer buyers" }] } });
  });
  await p.route("**/api/studio/audience-syncs?view=syncs", route => {
    if (++syncReads === 3) return route.fulfill({ status: 503, json: { error: "unavailable" } });
    return route.fulfill({ json: {
      cdpDisabled: false, syncs: [], outbox: syncReads === 4 ? null : totals(syncReads === 1 ? 177 : 733),
    } });
  });
  const refresh = async () => {
    await button(p, "More").click();
    await button(p, "Refresh").click();
  };
  await go(p, "/audiences");
  await button(p, "Load more groups").click();
  await visible(p, group.name);
  await p.getByRole("tab", { name: "Journeys" }).click();
  await visible(p, group.name);
  await refresh();
  await visible(p, "733");
  assert.equal(await p.getByText(group.name, { exact: true }).count(), 0);
  await visible(p, "Unknown group");
  later.resolve();
  await p.locator('main [role="alert"]').filter({ hasText: /\S/ }).first().waitFor();
  await visible(p, "733");
  assert.equal(await p.getByText(group.name, { exact: true }).count(), 0);
  await refresh();
  await visible(p, "Summer buyers");
  await visible(p, "183");
  assert.equal(await p.getByText("Could not load delivery totals. Refresh to try again.").count(), 0);
  const empty = p.waitForResponse(response => response.url().endsWith("/audience-syncs?view=syncs"));
  await refresh();
  await empty;
  await button(p, "More").click();
  await p.getByRole("button", { name: "Refresh", exact: true, disabled: false }).waitFor();
  assert.equal(reads, 4);
  assert.equal(syncReads, 4);
  assert.equal(await p.getByText("Sends waiting", { exact: true }).count(), 0);
});

test("Settings splits its sections and keeps an export selectable when copy fails", async () => {
  const p = await open(browser);
  await p.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await p.route("**/api/studio/config/export", (route) => route.fulfill({
    json: {
      schema: "archway.connections.config", schema_version: "1", revision: "fixture",
      content_sha256: "fixture", config: { sources: [] },
    },
  }));
  await go(p, "/settings");
  await visible(p, "This workspace");
  await p.getByRole("link", { name: "Safety", exact: true }).first().click();
  await visible(p, "Sending to destinations");
  await p.getByRole("link", { name: "Import and export", exact: true }).first().click();
  await visible(p, "Check a change");
  await button(p, "Export settings").click();
  await button(p, "Copy").click();
  await visible(p, "Copy failed. Select the text to copy it.");
  assert.deepEqual(JSON.parse(await p.getByLabel("Settings file", { exact: true }).inputValue()), { sources: [] });
  await p.getByLabel("Edited settings file").fill("{");
  await button(p, "Show what changes").click();
  await p.getByRole("alert").filter({ hasText: "Check the JSON" }).waitFor();
  await p.close();
});

test("Frame search groups visited pages, available actions and matching kinds", async () => {
  const p = await open(browser);
  await go(p, "/sources");
  await go(p, "/destinations");
  await p.keyboard.press("Control+k");
  const search = p.getByRole("combobox", { name: "Search Connections" });
  const list = p.getByRole("listbox");
  await list.getByRole("option", { name: "Add source" }).waitFor();
  assert.match(await list.innerText(), /Recent.*Destinations.*Sources.*Do.*Add source/is);
  assert.doesNotMatch(await list.innerText(), /Warehouse syncs/);
  await search.fill("Order");
  await list.getByRole("option", { name: "Order journal" }).waitFor();
  assert.match(await list.innerText(), /Orders.*Follow order Order.*Profiles.*Search profiles for Order.*Destinations.*Order journal/is);
  await search.fill("20460");
  await list.getByRole("option", { name: /Follow order 20460/ }).waitFor();
  assert.match(await list.innerText(), /Purchase, refunds and sends.*Customer number.*Activity named 20460.*Go to.*Destinations/is);
  await p.close();
});

test("Frame search opens an action in the same document and the account controls theme", async () => {
  const p = await open(browser);
  await go(p, "/sources");
  await p.evaluate(() => { globalThis.connectionsDocument = true; });
  await p.keyboard.press("Control+k");
  await p.getByRole("combobox", { name: "Search Connections" }).fill("Add source");
  await p.getByRole("option", { name: "Add source", exact: true }).click();
  await p.getByRole("heading", { name: "Add source", exact: true }).waitFor();
  assert.equal(await p.evaluate(() => globalThis.connectionsDocument), true);
  await button(p, "Cancel").click();
  await p.locator('[role="dialog"]').waitFor({ state: "detached" });
  const account = p.getByRole("button", { name: /^Account,/ }).first();
  await account.click({ trial: true });
  await account.press("Enter");
  await p.getByRole("menuitem", { name: "Sign out" }).waitFor();
  assert.equal(await p.getByText("Refresh overview", { exact: true }).count(), 0);
  await visible(p, "operator@example.test");
  const theme = p.getByRole("group", { name: "Theme" });
  assert.equal(await theme.getByRole("menuitemradio", { name: "Auto" }).getAttribute("aria-checked"), "true");
  await theme.getByRole("menuitemradio", { name: "Dark" }).click();
  await p.waitForFunction(() => globalThis.document.documentElement.dataset.dsMode === "dark");
  await p.keyboard.press("Escape");
  await p.waitForFunction((trigger) => globalThis.document.activeElement === trigger, await account.elementHandle(), { timeout: 2500 });
  assert.equal(await account.evaluate((element) => globalThis.document.activeElement === element), true);
  await account.press("Enter");
  await theme.getByRole("menuitemradio", { name: "Auto" }).click();
  await p.reload();
  await p.waitForFunction(() => globalThis.document.documentElement.dataset.dsMode === "light");
  await p.emulateMedia({ colorScheme: "dark" });
  await p.waitForFunction(() => globalThis.document.documentElement.dataset.dsMode === "dark");
  await p.close();
});

test("Review amounts requires a fresh preview and a settled queue", async () => {
  const p = await open(browser);
  const before = { purchase: "legacy", refund: "legacy" };
  await p.route("**/api/studio/destination-money", (route) => route.fulfill({
    json: { destinations: [{ id: dest.id, type: dest.type, name: dest.name, enabled: true, money: before }] },
  }));
  let unsettled = 2;
  const applies = [];
  await p.route("**/api/studio/destinations/d1/money", (route) => {
    const body = route.request().postDataJSON();
    if (body.revision) applies.push(body.revision);
    if (applies.length === 1 && body.revision) return route.fulfill({ status: 409, json: { error: "stale_preview" } });
    return route.fulfill({
      json: {
        destination_id: dest.id, type: dest.type, name: dest.name, enabled: true,
        before, after: body.money, revision: "fixture-revision", unsettled, applied: Boolean(body.revision),
        sample: { examined: 2, changed: 1, unchanged: 1, missing: 0 },
      },
    });
  });
  await go(p, "/destinations/d1?tab=settings");
  await button(p, "Review amounts").click();
  await p.getByRole("combobox", { name: "Purchase amount", exact: true }).click();
  await p.getByRole("option", { name: "Goods after discounts" }).click();
  const apply = button(p, "Apply change");
  assert.equal(await apply.isDisabled(), true);
  await button(p, "Preview impact").click();
  await p.getByRole("alert").filter({ hasText: "2 deliveries are still waiting" }).waitFor();
  assert.equal(await apply.isDisabled(), true);
  unsettled = 0;
  await button(p, "Preview impact").click();
  await p.getByRole("table", { name: "Amount changes" }).getByRole("row", { name: /Purchase Original event value Goods after discounts/ }).waitFor();
  await apply.click();
  await p.getByRole("alert").filter({ hasText: "The preview expired" }).waitFor();
  assert.equal(await apply.isDisabled(), true);
  await button(p, "Preview impact").click();
  await apply.click();
  await visible(p, "Purchase amount settings saved");
  assert.deepEqual(applies, ["fixture-revision", "fixture-revision"]);
  await p.close();
});

test("An active rule set asks before it starts dropping events", async () => {
  const p = await open(browser);
  const plan = {
    id: "plan-1", workspace_id: "w", name: "Order rules", status: "active",
    enforcement_mode: "observe", version: 2, created_at: now, updated_at: now,
    rules: { allow_unlisted_events: true, events: { purchase: { properties: {} } } },
  };
  let writes = 0;
  await p.route("**/api/studio/schemas", (route) => route.fulfill({
    json: { tracking_plans: [plan], violations: [], engine_rejections: [], erasures: [] },
  }));
  await p.route("**/api/studio/schemas/plans", (route) => {
    writes++;
    assert.equal(route.request().postDataJSON().enforcement_mode, "drop");
    return route.fulfill({ json: { ...plan, enforcement_mode: "drop", version: 3 } });
  });
  await go(p, "/schemas?tab=plans");
  await button(p, "Edit").click();
  await p.getByRole("heading", { name: "Order rules", exact: true }).waitFor();
  assert.equal(await p.getByRole("dialog").count(), 0);
  await p.getByRole("radio", { name: "Drop it", exact: true }).check();
  await button(p, "Save rules").click();
  await visible(p, "Drop events that break these rules?");
  assert.equal(writes, 0);
  await button(p, "Keep editing").click();
  await button(p, "Save rules").click();
  await button(p, "Save and drop events").click();
  await p.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(writes, 1);
  await p.close();
});

test("Events keeps the observed field and sampled count associated with its selected event", async () => {
  const p = await open(browser);
  const metric = {
    event_name: "purchase", last_seen_at: now, sampled: 2,
    volume: { "24h": { count: 2, exact: false }, "7d": { count: 2, exact: false }, "30d": { count: 12, exact: true } },
    properties: [{ key: "order_id", types: ["string"], seen: 2 }],
  };
  await p.route("**/api/studio/metrics", (route) => route.fulfill({ json: {
    generated_at: now, sample: { size: 2, limit: 200, oldest_received_at: now, newest_received_at: now },
    metrics: [metric, { ...metric, event_name: "page_viewed", properties: [{ key: "path", types: ["string"], seen: 1 }] }],
  } }));
  await go(p, "/metrics");
  await visible(p, "Purchase fields");
  await visible(p, "Order number");
  await button(p, "Open Page view").click();
  await visible(p, "Page view fields");
  await visible(p, "Path");
  const sample = p.getByRole("table", { name: "Recent event sample" });
  await sample.getByRole("columnheader", { name: "24 h sample" }).waitFor();
  assert.match(await sample.getByRole("row").filter({ hasText: "Page view" }).innerText(), /At least 2\s+At least 2\s+12/);
  await p.close();
});

test("Sync picker shares group pages, keeps the draft on retry and runs the newly created sync", async (t) => {
  const p = await open(browser, 390);
  t.after(() => p.close());
  const group = n => ({
    audience_id: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"), name: "Group " + n,
    portability_tier: "standard", graph_usable: true, holdout_pct: 0, updated_at: now, created_at: now,
  });
  const page = start => Array.from({ length: 200 }, (_, i) => group(start + i));
  const sync = { sync_id: "weekly", audience_id: group(201).audience_id, name: "Weekly",
    destination_type: "signed_webhook", enabled: false, schedule_minutes: 10080, last_synced_at: now, last_generation: 1 };
  let created;
  let attempts = 0;
  const runs = [];
  const writes = [];
  let catalogReads = 0;
  let outbox = null;
  let lastGroup = group(401);
  let failRefresh = false;
  await p.route("**/api/studio/csrf", route => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/audiences", route => {
    catalogReads++;
    return route.fulfill({ json: {
      audiences: page(1), audiences_next_cursor: "second", lists: [], listsUnavailable: true, journeys: [],
      cohort_outbox: { rows: [], counts: { pending: 4567, leased: 0, delivered: 0, dead_letter: 0 } },
    } });
  });
  await p.route("**/api/studio/audience-syncs/*/run", route => {
    runs.push(new URL(route.request().url()).pathname);
    lastGroup = { ...lastGroup, name: "Summer buyers" };
    return route.fulfill({ json: { delivered: 1, pending: 0, dead_letter: 0 } });
  });
  await p.route("**/api/studio/audiences?audiences_cursor=second", route => route.fulfill({ json: {
    audiences: page(201).map(row => row.audience_id === sync.audience_id && !lastGroup.graph_usable
      ? { ...row, graph_usable: false } : row), audiences_next_cursor: "last",
  } }));
  await p.route("**/api/studio/audiences?audiences_cursor=last", route => route.fulfill(++attempts === 1 || failRefresh
    ? { status: 503, json: { error: "unavailable" } }
    : { json: { audiences: [{ ...group(201), name_conflict_off_page: true }, lastGroup, { ...group(402), name_conflict_off_page: true }] } }));
  await p.route("**/api/studio/audience-syncs?view=syncs", route => route.fulfill({ json: {
    cdpDisabled: false, syncs: created ? [created, sync] : [sync], outbox,
  } }));
  await p.route("**/api/studio/audience-syncs", route => {
    const { audience_id, name, enabled, schedule_minutes } = route.request().postDataJSON();
    writes.push(audience_id);
    lastGroup = { ...lastGroup, name: "Spring buyers" };
    created = { ...sync, sync_id: "daily", audience_id, name, enabled, schedule_minutes };
    return route.fulfill({ status: 201, json: created });
  });
  await go(p, "/audiences");
  await button(p, "Load more groups").click();
  await visible(p, "Group 400");
  await p.getByRole("tab", { name: /^Syncs/ }).click();
  await button(p, "New sync").click();
  const dialog = p.getByRole("dialog");
  const picker = dialog.locator("#sync-audience");
  await dialog.locator("#sync-name").fill("Daily");
  await picker.selectOption({ label: "Group 201" });
  await button(dialog, "Load more groups").press("Enter");
  await dialog.getByRole("alert").filter({ hasText: "Could not load more groups" }).waitFor();
  assert.equal(await picker.inputValue(), group(201).audience_id);
  assert.equal(await button(dialog, "Create sync").isDisabled(), true);
  await button(dialog, "Try again").press("Enter");
  await picker.and(p.locator(":focus")).waitFor();
  assert.equal(await dialog.locator("#sync-name").inputValue(), "Daily");
  assert.equal(await picker.inputValue(), "");
  await visible(dialog, "Choose another group. This one is no longer available for syncing.");
  assert.equal(await button(dialog, "Create sync").isDisabled(), true);
  assert.equal(await picker.locator("option", { hasText: "Group 402" }).isDisabled(), true);
  const search = dialog.getByRole("searchbox", { name: "Search loaded groups" });
  await search.fill("Group 999");
  assert.equal(await picker.inputValue(), "");
  await visible(dialog, "No matching groups.");
  await search.fill("  gRoUp 401 ");
  await search.press("Enter");
  await picker.and(p.locator(":focus")).waitFor();
  assert.equal(await picker.locator("option").count(), 2);
  assert.deepEqual(writes, []);
  await picker.selectOption({ label: "Group 401" });
  await dialog.locator("#sync-destination").selectOption("signed_webhook");
  await dialog.locator("#sync-config-url").fill("https://example.test/events");
  await dialog.locator("#sync-cred-secret").fill("synthetic");
  await dialog.locator("#sync-schedule").fill("1440");
  assert.equal(catalogReads, 1);
  assert.equal(attempts, 2);
  await button(dialog, "Create sync").click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(writes, [group(401).audience_id]);
  await visible(p, "Daily");
  const newSyncReady = p.locator('button:not(:disabled)').filter({ hasText: /^New sync$/ });
  await newSyncReady.waitFor();
  assert.equal(catalogReads, 2);
  await visible(p, "Spring buyers");
  const refreshed = p.waitForResponse(response => response.url().endsWith("/audience-syncs?view=syncs"));
  await button(p, "Run now").click();
  await refreshed;
  assert.deepEqual(runs, ["/api/studio/audience-syncs/daily/run"]);
  await visible(p, "Sent in this run");
  await newSyncReady.waitFor();
  await visible(p, "Summer buyers");
  await p.getByRole("tab", { name: /^Journeys/ }).click();
  await p.getByRole("tabpanel").waitFor();
  assert.equal(await p.getByText("Sends waiting", { exact: true }).count(), 0);
  await p.getByRole("tab", { name: /^Syncs/ }).click();
  assert.equal(catalogReads, 3);
  assert.equal(attempts, 4);
  lastGroup = { ...lastGroup, name: "Renamed group", graph_usable: false };
  failRefresh = true;
  await button(p, "More").click();
  await button(p, "Refresh").click();
  await p.locator('main [role="alert"]').filter({ hasText: /\S/ }).first().waitFor();
  assert.equal(catalogReads, 4);
  assert.equal(attempts, 5);
  assert.equal(await p.getByText("Summer buyers", { exact: true }).count(), 0);
  for (const action of ["New sync", "Run now", "Resume"]) {
    assert.equal(await button(p, action).isDisabled(), true, action);
  }
  await button(p, "More for Weekly").click();
  const runActions = p.getByRole("button", { name: "Run now", exact: true });
  assert.equal(await runActions.count(), 1);
  assert.ok(await runActions.evaluateAll(buttons => buttons.every(button => button.disabled)));
  assert.equal(await button(p, "Send removals").isEnabled(), true);
  await p.keyboard.press("Escape");
  failRefresh = false;
  outbox = { rows: [], counts: { pending: 733, leased: 0, delivered: 0, dead_letter: 0 } };
  await button(p, "More").click();
  const manual = p.waitForResponse(response => response.url().endsWith("/audience-syncs?view=syncs"));
  await button(p, "Refresh").click();
  await manual;
  await newSyncReady.waitFor();
  assert.equal(catalogReads, 5);
  await visible(p, "Renamed group");
  assert.equal(await button(p, "Run now").isDisabled(), true);
  assert.equal(await button(p, "Resume").isDisabled(), true);
  await visible(p, "Rebuild this group to send new members. Scheduled removals can still run.");
  await button(p, "More for Weekly").click();
  assert.equal(await runActions.count(), 1);
  assert.ok(await runActions.evaluateAll(buttons => buttons.every(button => button.disabled)));
  assert.equal(await button(p, "Send removals").isEnabled(), true);
  await p.keyboard.press("Escape");
  assert.equal(await p.getByText("Summer buyers", { exact: true }).count(), 0);
  await button(p, "New sync").click();
  assert.equal(await picker.locator("option", { hasText: "Renamed group" }).isDisabled(), true);
  await p.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await p.getByRole("tab", { name: /^Journeys/ }).click();
  await visible(p, "Sends waiting");
  await visible(p, "733");
  assert.deepEqual(runs, ["/api/studio/audience-syncs/daily/run"]);
  assert.equal(catalogReads, 5);
  assert.equal(attempts, 6);
});

test("A background sync refresh cannot submit a renamed group hidden by the current search", async t => {
  const p = await open(browser, 390);
  const pending = Promise.withResolvers();
  t.after(() => { pending.resolve(); return p.close(); });
  let renamed = false;
  const writes = [];
  const groups = () => Array.from({ length: 21 }, (_, i) => ({
    audience_id: "00000000-0000-4000-8000-" + String(i).padStart(12, "0"),
    name: i ? "Group " + i : renamed ? "East coast" : "West coast",
    portability_tier: "standard", graph_usable: true, holdout_pct: 0, updated_at: now, created_at: now,
  }));
  await p.route("**/api/studio/csrf", route => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/audiences", route => route.fulfill({ json: {
    audiences: groups(), lists: [], journeys: [], cohort_outbox: null,
  } }));
  const sync = { sync_id: "weekly", audience_id: groups()[1].audience_id, name: "Weekly",
    destination_type: "signed_webhook", enabled: false, schedule_minutes: 10080, last_synced_at: now, last_generation: 1 };
  await p.route("**/api/studio/audience-syncs?view=syncs", route => route.fulfill({ json: {
    cdpDisabled: false, syncs: [{ ...sync, enabled: renamed }], outbox: null,
  } }));
  await p.route("**/api/studio/audience-syncs/weekly", async route => {
    await pending.promise;
    renamed = true;
    await route.fulfill({ json: { ...sync, enabled: true } });
  });
  await p.route("**/api/studio/audience-syncs", route => {
    writes.push(route.request().method());
    return route.fulfill({ status: 201, json: {} });
  });
  await go(p, "/audiences");
  await p.getByRole("tab", { name: /^Syncs/ }).click();
  const started = p.waitForRequest(request => request.url().endsWith("/audience-syncs/weekly"));
  await button(p, "Resume").click();
  await started;
  await button(p, "New sync").click();
  const dialog = p.getByRole("dialog");
  const picker = dialog.locator("#sync-audience");
  const search = dialog.getByRole("searchbox");
  await search.fill("West");
  await picker.selectOption({ label: "West coast" });
  assert.equal(await picker.inputValue(), groups()[0].audience_id);
  pending.resolve();
  await visible(dialog, "No matching groups.");
  assert.equal(await picker.inputValue(), "");
  assert.equal(await button(dialog, "Create sync").isDisabled(), true);
  await search.fill("East");
  assert.equal(await picker.inputValue(), "");
  await picker.selectOption({ label: "East coast" });
  assert.equal(await button(dialog, "Create sync").isEnabled(), true);
  assert.deepEqual(writes, []);
});

test("A sync draft survives failed refreshes and rechecks the selected revision on retry", async t => {
  const p = await open(browser, 390);
  const pending = Promise.withResolvers();
  t.after(() => { pending.resolve(); return p.close(); });
  let resumed = false;
  let reads = 0;
  let writes = 0;
  const group = {
    audience_id: "00000000-0000-4000-8000-000000000001", name: "West coast",
    portability_tier: "standard", graph_usable: true, holdout_pct: 0, updated_at: now, created_at: now,
  };
  const sync = { sync_id: "weekly", audience_id: group.audience_id, name: "Weekly",
    destination_type: "signed_webhook", enabled: false, schedule_minutes: 10080, last_synced_at: now, last_generation: 1 };
  await p.route("**/api/studio/csrf", route => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/audiences", route => route.fulfill({ json: {
    audiences: [group], lists: [], journeys: [], cohort_outbox: null, audiences_next_cursor: "next",
  } }));
  await p.route("**/api/studio/audiences?audiences_cursor=next", route => {
    reads++;
    if (reads === 2 || reads === 3) return route.fulfill({ status: 503, json: { error: "unavailable" } });
    return route.fulfill({ json: { audiences: [{ ...group, name: "East coast",
      audience_id: "00000000-0000-4000-8000-000000000002", revision: (resumed ? "b" : "a").repeat(64) }] } });
  });
  await p.route("**/api/studio/audience-syncs?view=syncs", route => route.fulfill({ json: {
    cdpDisabled: false, syncs: [{ ...sync, enabled: resumed }], outbox: null,
  } }));
  await p.route("**/api/studio/audience-syncs/weekly", async route => {
    await pending.promise;
    resumed = true;
    await route.fulfill({ json: { ...sync, enabled: true } });
  });
  await p.route("**/api/studio/audience-syncs", route => {
    writes++;
    return route.fulfill({ status: 201, json: {} });
  });
  await go(p, "/audiences");
  await p.getByRole("tab", { name: /^Syncs/ }).click();
  const started = p.waitForRequest(request => request.url().endsWith("/audience-syncs/weekly"));
  await button(p, "Resume").click();
  await started;
  await button(p, "New sync").click();
  const dialog = p.getByRole("dialog");
  const picker = dialog.locator("#sync-audience");
  const submit = button(dialog, "Create sync");
  await dialog.locator("#sync-name").fill("Daily");
  await button(dialog, "Load more groups").click();
  await picker.selectOption({ label: "East coast" });
  await dialog.locator("#sync-destination").selectOption("signed_webhook");
  await dialog.locator("#sync-schedule").fill("1440");
  pending.resolve();
  const retry = button(dialog, "Retry refresh");
  await retry.waitFor({ timeout: 5000 });
  const field = dialog.locator("#sync-schedule");
  await field.focus();
  assert.ok(await field.evaluate(input => {
    const bounds = input.getBoundingClientRect();
    return input.ownerDocument.elementFromPoint(bounds.left + bounds.width / 2, bounds.bottom - 2) === input;
  }), "The footer must not cover the focused schedule field");
  assert.equal(await submit.isDisabled(), true);
  assert.equal(await picker.isDisabled(), true);
  const failedRefresh = p.waitForResponse(response => response.url().endsWith("audiences_cursor=next"));
  await retry.press("Enter");
  assert.equal((await failedRefresh).status(), 503);
  await dialog.getByText("Could not refresh groups.", { exact: true }).waitFor();
  assert.equal(reads, 3);
  assert.equal(await submit.isDisabled(), true);
  await retry.press("Enter");
  await picker.and(p.locator(":focus")).waitFor();
  assert.equal(reads, 4);
  assert.equal(await picker.inputValue(), "");
  assert.equal(await submit.isDisabled(), true);
  assert.equal(await dialog.locator("#sync-name").inputValue(), "Daily");
  assert.equal(await dialog.locator("#sync-destination").inputValue(), "signed_webhook");
  assert.equal(await dialog.locator("#sync-schedule").inputValue(), "1440");
  await picker.selectOption({ label: "East coast" });
  assert.equal(await submit.isEnabled(), true);
  assert.equal(writes, 0);
});

test("A paused sync can send removals while its group rebuilds without sending additions", async t => {
  const p = await open(browser, 390);
  t.after(() => p.close());
  const group = { audience_id: "00000000-0000-4000-8000-000000000001", name: "Buyers",
    revision: "a".repeat(64), portability_tier: "standard", graph_usable: false, holdout_pct: 0, updated_at: now, created_at: now };
  const sync = { sync_id: "weekly", audience_id: group.audience_id, name: "Weekly", enabled: false,
    destination_type: "signed_webhook", schedule_minutes: 60, last_synced_at: now, last_generation: 2 };
  const writes = [];
  await p.route("**/api/studio/csrf", route => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/audiences", route => route.fulfill({ json: {
    audiences: [group], lists: [], journeys: [], cohort_outbox: null,
  } }));
  await p.route("**/api/studio/audience-syncs?view=syncs", route => route.fulfill({ json: {
    cdpDisabled: false, syncs: [sync], outbox: null,
  } }));
  await p.route("**/api/studio/audience-syncs/weekly/run*", route => {
    writes.push({ path: new URL(route.request().url()).pathname, method: route.request().method(), body: route.request().postData() });
    return route.fulfill({ json: { delivered: 1, pending: 0, dead_letter: 0 } });
  });
  await go(p, "/audiences");
  await p.getByRole("tab", { name: /^Syncs/ }).click();
  await visible(p, "Rebuild this group to send new members. Scheduled removals can still run.");
  assert.equal(await button(p, "Resume").isDisabled(), true);
  await button(p, "More for Weekly").click();
  assert.equal(await p.getByRole("button", { name: "Run now", exact: true }).count(), 0);
  await button(p, "Send removals").click();
  await visible(p, "Sent in this run");
  assert.deepEqual(writes, [{ path: "/api/studio/audience-syncs/weekly/run-removals", method: "POST", body: null }]);
  assert.equal(await button(p, "Resume").isDisabled(), true);
});

test("A sync cannot send while another group page is pending or failed", async t => {
  const p = await open(browser, 390);
  const pending = Promise.withResolvers();
  t.after(() => { pending.resolve(); return p.close(); });
  const group = {
    audience_id: "00000000-0000-4000-8000-000000000001", name: "West coast",
    portability_tier: "standard", graph_usable: true, holdout_pct: 0, updated_at: now, created_at: now,
  };
  const east = { ...group, audience_id: "00000000-0000-4000-8000-000000000002", name: "East coast" };
  const weekly = { sync_id: "weekly", audience_id: group.audience_id, name: "Weekly",
    destination_type: "signed_webhook", enabled: false, schedule_minutes: 10080, last_synced_at: now, last_generation: 1 };
  const daily = { ...weekly, sync_id: "daily", audience_id: east.audience_id, name: "Daily", enabled: true };
  await p.route("**/api/studio/csrf", route => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/audiences", route => route.fulfill({ json: {
    audiences: [group, east], lists: [], journeys: [], cohort_outbox: null, audiences_next_cursor: "more",
  } }));
  let reads = 0;
  await p.route("**/api/studio/audiences?audiences_cursor=more", async route => {
    if (++reads === 1) {
      await pending.promise;
      return route.fulfill({ status: 503, json: { error: "unavailable" } });
    }
    return route.fulfill({ json: { audiences: [{ ...group, name_conflict_off_page: true }] } });
  });
  await p.route("**/api/studio/audience-syncs?view=syncs", route => route.fulfill({ json: {
    cdpDisabled: false, syncs: [daily, weekly], outbox: null,
  } }));
  await go(p, "/audiences");
  await p.getByRole("tab", { name: /^Syncs/ }).click();
  await button(p, "New sync").click();
  const dialog = p.getByRole("dialog");
  await dialog.locator("#sync-audience").selectOption({ label: "West coast" });
  await button(dialog, "Load more groups").click();
  assert.equal(await button(dialog, "Create sync").isDisabled(), true);
  await button(dialog, "Cancel").click();
  const assertHeld = async () => {
    assert.equal(await button(p, "Run now").isDisabled(), true);
    assert.equal(await button(p, "Resume").isDisabled(), true);
    await button(p, "More for Weekly").click();
    const actions = p.getByRole("button", { name: "Run now", exact: true });
    assert.equal(await actions.count(), 1);
    assert.ok(await actions.evaluateAll(buttons => buttons.every(button => button.disabled)));
    assert.equal(await button(p, "Send removals").isEnabled(), true);
    await p.keyboard.press("Escape");
  };
  await assertHeld();
  pending.resolve();
  await visible(p, "Could not load more groups.");
  await assertHeld();
  await button(p, "Try again").click();
  await visible(p, "Resolve the similar group names before sending.");
  assert.equal(reads, 2);
  assert.equal(await button(p, "Run now").isEnabled(), true);
  assert.equal(await button(p, "Resume").isDisabled(), true);
  await p.getByRole("tab", { name: /^Groups/ }).click();
  await button(p, "More").click();
  const reloaded = p.waitForResponse(response => response.url().endsWith("/audience-syncs?view=syncs"));
  await button(p, "Refresh").click();
  await reloaded;
  await p.getByRole("tab", { name: /^Syncs/ }).click();
  await p.locator("button:enabled").filter({ hasText: /^Run now$/ }).waitFor();
  assert.equal(await button(p, "Resume").isDisabled(), true);
  assert.equal(reads, 3);
});

test("Sync picker matches pasted group names and never restores a choice invalidated by a later page", async t => {
  const p = await open(browser, 390);
  const pending = Promise.withResolvers();
  t.after(() => { pending.resolve(); return p.close(); });
  const group = {
    audience_id: "00000000-0000-4000-8000-000000000001", name: "Spring  buyers", revision: "a".repeat(64),
    portability_tier: "standard", graph_usable: true, holdout_pct: 0, updated_at: now, created_at: now,
  };
  const other = { ...group, audience_id: "00000000-0000-4000-8000-000000000002", name: "Winter buyers" };
  const sync = { sync_id: "weekly", audience_id: other.audience_id, name: "Weekly",
    destination_type: "signed_webhook", enabled: false, schedule_minutes: 10080, last_synced_at: now, last_generation: 1 };
  let resumed = false;
  const writes = [];
  await p.route("**/api/studio/csrf", route => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/audiences", route => route.fulfill({ json: {
    audiences: [group, other], lists: [], journeys: [], cohort_outbox: null, audiences_next_cursor: "next",
  } }));
  await p.route("**/api/studio/audiences?audiences_cursor=next", route => route.fulfill({ json: {
    audiences: [{ ...group, name_conflict_off_page: !resumed }],
  } }));
  await p.route("**/api/studio/audience-syncs?view=syncs", route => route.fulfill({ json: {
    cdpDisabled: false, syncs: [{ ...sync, enabled: resumed }], outbox: null,
  } }));
  await p.route("**/api/studio/audience-syncs/weekly", async route => {
    await pending.promise;
    resumed = true;
    await route.fulfill({ json: { ...sync, enabled: true } });
  });
  await p.route("**/api/studio/audience-syncs", route => {
    writes.push(route.request().postDataJSON().audience_id);
    return route.fulfill({ status: 201, json: {} });
  });
  await go(p, "/audiences");
  await p.getByRole("tab", { name: /^Syncs/ }).click();
  const started = p.waitForRequest(request => request.url().endsWith("/audience-syncs/weekly"));
  await button(p, "Resume").click();
  await started;
  await button(p, "New sync").click();
  const dialog = p.getByRole("dialog");
  const picker = dialog.locator("#sync-audience");
  const search = dialog.getByRole("searchbox");
  const submit = button(dialog, "Create sync");
  const label = "Spring␣␣buyers";
  await dialog.locator("#sync-name").fill("Spring offers");
  await search.fill(group.name);
  await picker.selectOption({ label });
  await search.fill(label);
  assert.equal(await picker.inputValue(), group.audience_id);
  await search.fill(group.name);
  assert.equal(await picker.inputValue(), group.audience_id);
  await dialog.locator("#sync-destination").selectOption("signed_webhook");
  await dialog.locator("#sync-config-url").fill("https://example.test/events");
  await dialog.locator("#sync-cred-secret").fill("synthetic");
  await button(dialog, "Load more groups").click();
  await picker.locator("option[disabled]").waitFor({ state: "attached" });
  assert.equal(await picker.inputValue(), "");
  assert.equal(await submit.isDisabled(), true);

  const refreshed = p.waitForResponse(response => response.url().endsWith("audiences_cursor=next"));
  pending.resolve();
  await refreshed;
  await picker.locator("option:not([disabled])").filter({ hasText: label }).waitFor({ state: "attached" });
  assert.equal(await picker.inputValue(), "");
  assert.equal(await submit.isDisabled(), true);
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.locator("#sync-name").inputValue(), "Spring offers");
  assert.equal(await search.inputValue(), group.name);
  assert.deepEqual(writes, []);
  await picker.selectOption({ label });
  await submit.click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(writes, [group.audience_id]);
});

test("Group CSV export requires a new confirmation after a partial refresh", async t => {
  const p = await open(browser, 390);
  const resume = Promise.withResolvers();
  const later = Promise.withResolvers();
  t.after(() => { resume.resolve(); later.resolve(); return p.close(); });
  const group = {
    audience_id: "00000000-0000-4000-8000-000000000001", name: "Spring buyers",
    portability_tier: "standard", graph_usable: true, holdout_pct: 0, updated_at: now, created_at: now,
  };
  const weekly = { sync_id: "weekly", audience_id: group.audience_id, name: "Weekly",
    destination_type: "signed_webhook", enabled: false, schedule_minutes: 10080, last_synced_at: now, last_generation: 1 };
  let reads = 0;
  const downloads = [];
  await p.route("**/api/studio/csrf", route => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/audiences", route => route.fulfill({ json: {
    audiences: [++reads === 1 ? group : { ...group, name: "Summer buyers" }],
    lists: [], journeys: [], cohort_outbox: null, audiences_next_cursor: "more",
  } }));
  await p.route("**/api/studio/audiences?audiences_cursor=more", async route => {
    if (reads === 2) {
      await later.promise;
      return route.fulfill({ status: 503, json: { error: "unavailable" } });
    }
    return route.fulfill({ json: { audiences: [] } });
  });
  await p.route("**/api/studio/audience-syncs?view=syncs", route => route.fulfill({ json: {
    cdpDisabled: false, syncs: [{ ...weekly, enabled: reads > 1 }], outbox: null,
  } }));
  await p.route("**/api/studio/audience-syncs/weekly", async route => {
    await resume.promise;
    await route.fulfill({ json: { ...weekly, enabled: true } });
  });
  await p.route("**/api/studio/profiles/export?*", route => {
    downloads.push(new URL(route.request().url()).searchParams.get("audience_id"));
    return route.fulfill({ contentType: "text/csv", body: "id\n" });
  });
  await go(p, "/audiences");
  await button(p, "Load more groups").click();
  await button(p, "Load more groups").waitFor({ state: "hidden" });
  await p.getByRole("tab", { name: /^Syncs/ }).click();
  const started = p.waitForRequest(request => request.url().endsWith("/audience-syncs/weekly"));
  await button(p, "Resume").click();
  await started;
  await p.getByRole("tab", { name: /^Groups/ }).click();
  const original = button(p, "Export Spring buyers as CSV");
  await original.click();
  const dialog = p.getByRole("dialog");
  const confirm = button(dialog, "Download CSV");
  assert.equal(await confirm.isEnabled(), true);
  const refreshing = p.waitForRequest(request => request.url().endsWith("?audiences_cursor=more"));
  resume.resolve();
  await refreshing;
  assert.equal(await confirm.isDisabled(), true);
  later.resolve();
  await button(dialog, "Cancel").click();
  await dialog.waitFor({ state: "detached" });
  await p.locator('main [role="alert"]').filter({ hasText: /\S/ }).first().waitFor();
  assert.equal(await original.isDisabled(), true);
  assert.deepEqual(downloads, []);
  await button(p, "More").click();
  await button(p, "Refresh").click();
  await button(p, "Export Summer buyers as CSV").click();
  await visible(dialog, /saved membership for “Summer buyers”/);
  assert.deepEqual(downloads, []);
  await confirm.click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(downloads, [group.audience_id]);
});

test("A workspace without a group cannot open the new sync form", async () => {
  const p = await open(browser);
  await p.route("**/api/studio/audiences", (route) => route.fulfill({ json: {
    audiences: [], lists: [], journeys: [], cohort_outbox: null,
  } }));
  await p.route("**/api/studio/audience-syncs?view=syncs", (route) => route.fulfill({ json: {
    cdpDisabled: false, audiences: [], syncs: [], outbox: null,
  } }));
  await p.route("**/api/studio/csrf", (route) => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await go(p, "/audiences");
  await p.getByRole("tab", { name: "Syncs" }).click();
  await visible(p, "No groups to sync");
  assert.equal(await button(p, "New sync").isDisabled(), true);
  await button(p, "Open groups").click();
  assert.equal(await p.getByRole("tab", { name: /^Groups/ }).getAttribute("aria-selected"), "true");
  await p.close();
});

test("Back asks before discarding an invalid source draft", async () => {
  const p = await open(browser);
  await go(p, "/sources");
  await p.getByRole("link", { name: "Open Online shop" }).first().click();
  await p.getByRole("tab", { name: "Settings" }).click({ timeout: 15000 });
  await p.locator("#source-rate").fill("0");
  await p.evaluate(() => globalThis.history.back());
  await button(p, "Stay").click();
  assert.equal(await p.locator("#source-rate").inputValue(), "0");

  await p.evaluate(() => globalThis.history.pushState(null, "", globalThis.location.href + "#edit"));
  await p.evaluate(() => globalThis.history.back());
  await p.waitForURL((url) => url.pathname === "/sources/s1" && !url.hash);
  assert.equal(await button(p, "Stay").count(), 0);
  assert.equal(await p.locator("#source-rate").inputValue(), "0");

  const prompt = p.waitForEvent("dialog");
  const reload = p.reload().catch(() => {});
  const dialog = await prompt;
  assert.equal(dialog.type(), "beforeunload");
  await dialog.dismiss();
  await reload;
  assert.equal(await p.locator("#source-rate").inputValue(), "0");

  await p.evaluate(() => globalThis.history.back());
  await button(p, "Leave").click();
  await p.waitForURL((url) => !url.searchParams.has("tab"));
  await p.close();
});

test("Save chains versions and retries only the failed filter", async () => {
  const p = await open(browser);
  let current = dest;
  const calls = [];
  await p.route("**/destinations/d1", (r) => {
    if (r.request().method() !== "PATCH") return r.fallback();
    const body = r.request().postDataJSON();
    calls.push(body);
    if (calls.length === 3) return r.fulfill({ status: 409, json: { error: "conflict" } });
    current = {
      ...current,
      ...body,
      updated_at: new Date(Date.parse(now) + calls.length * 1000).toISOString(),
    };
    return r.fulfill({ json: current });
  });
  await go(p, "/destinations/d1?tab=mappings");
  await button(p, "Suggest fields").click();
  await p.locator("summary").filter({ hasText: "Connected sources" }).click();
  await p.getByRole("radio", { name: "Only these sources" }).check();
  await p.locator("#source-scope-s1").click();
  await p.locator("#filter-include").fill("purchase");
  await button(p, "Add condition").click();
  await p.getByLabel("Property or trait key").fill("amount");
  await p.getByLabel("Condition value").fill("10");
  await button(p, "Save").click();
  await p
    .getByText(/Refresh before saving/i)
    .first()
    .waitFor();
  assert.equal(calls.length, 3);
  assert.ok(calls[0].config.transform);
  assert.deepEqual(calls[1].event_filter.source_ids, ["s1"]);
  assert.deepEqual(calls[2].event_filter.source_ids, ["s1"]);
  assert.equal(calls[2].event_filter.when.path, "properties.amount");
  assert.equal(calls[2].expected_updated_at, current.updated_at);
  assert.notEqual(calls[1].expected_updated_at, now);
  await button(p, "Refresh").click({ timeout: 2000 });
  await button(p, "Stay").click();
  assert.equal(await p.getByLabel("Condition value").inputValue(), "10");
  await button(p, "Save").click();
  await p
    .getByText(/Settings saved/)
    .first()
    .waitFor();
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[2], calls[3]);
  await p.close();
});

test("destination settings keep invalid config on Stay", async () => {
  const p = await open(browser);
  await go(p, "/destinations/d1?tab=settings");
  assert.equal(await button(p, "Edit config").isVisible(), false);
  await p.locator("summary").filter({ hasText: "For developers" }).click();
  await button(p, "Edit config").click();
  const dialog = p.getByRole("dialog", { name: /Configure/ });
  const config = dialog.getByLabel("Raw config JSON", { exact: true });
  await config.waitFor({ state: "visible" });
  await config.fill("{");
  await button(dialog, "Cancel").click();
  await button(p, "Stay").click();
  assert.equal(await config.inputValue(), "{");
  await p.close();
});

test("Warehouse sync confirms the selected run and order paging follows the server cursor", async () => {
  const p = await open(browser);
  const sync = {
    id: "00000000-0000-4000-8000-000000000006", source_id: src.id, name: "Customer updates",
    enabled: true, driver: "postgres", connection_ref: "ref:warehouse", query_sql: "select customer_id from customers",
    primary_key_column: "customer_id", event_name: "customer_updated", event_type: "track", sync_mode: "diff",
    removed_event_name: null, default_consent_scope: "analytics", schedule_minutes: 60, last_run_at: null,
    last_run_status: null, last_run_error: null, last_run_summary: null, updated_at: now,
  };
  const first = {
    order_id: "521", visitor_id: null, consent_scope: "marketing", touches: [], click_ids: { gclid: "example" },
    ordered_at: now, received_at: now,
  };
  let runs = 0;
  let pages = 0;
  await p.route("**/api/studio/csrf", (route) => route.fulfill({
    json: { canWrite: true, csrfToken: "offline", role: { local_role: "operator" } },
  }));
  await p.route("**/api/studio/syncs", (route) => route.fulfill({ json: {
    syncs: [sync], order_attribution: { rows: [first], next_cursor: "issued-page" }, data_graph: null,
  } }));
  await p.route("**/api/studio/syncs?*", (route) => {
    pages++;
    assert.equal(new URL(route.request().url()).searchParams.get("cursor"), "issued-page");
    return route.fulfill({ json: { rows: [{ ...first, order_id: "520" }], next_cursor: null } });
  });
  await p.route(`**/api/studio/syncs/${sync.id}/run`, (route) => {
    assert.equal(route.request().method(), "POST");
    runs++;
    return route.fulfill({ json: { sync_id: sync.id, rows_scanned: 4, added: 2, events_accepted: 2 } });
  });

  await go(p, "/syncs");
  await button(p, "New Klaviyo sync").click();
  await visible(p, "Test mode");
  await button(p, "Cancel").click();
  const warehouse = p.getByRole("table", { name: "Warehouse syncs" });
  await button(p, "See query").click();
  assert.match(await warehouse.innerText(), /Customer updated/);
  assert.match(await warehouse.innerText(), /Every hour/);
  await visible(p, "Customer updates query");
  await button(p, "Close").click();
  assert.equal(await p.getByText(sync.query_sql).count(), 0);
  await button(p, "See query").click();
  await visible(p, sync.query_sql);
  await button(p, "Run now").click();
  await visible(p, "Run Customer updates now?");
  await button(p, "Cancel").click();
  assert.equal(runs, 0);
  await button(p, "Run now").click();
  await button(p, "Run sync").click();
  await p.getByRole("status").filter({ hasText: "Rows scanned" }).waitFor();
  assert.equal(runs, 1);

  await p.getByRole("tab", { name: "Ad clicks on orders" }).click();
  await p.getByRole("cell").filter({ hasText: "Google" }).first().waitFor();
  assert.equal(await p.getByText("gclid", { exact: false }).first().isVisible(), false);
  await p.locator("summary").filter({ hasText: "For developers" }).last().click();
  await p.getByText("gclid", { exact: false }).first().waitFor();
  await button(p, "Show more").click();
  await visible(p, "520");
  assert.equal(pages, 1);
  assert.equal(await p.getByRole("link", { name: "Follow order" }).last().getAttribute("href"),
    "/debugger?tab=trace&order=520");
  await p.close();
});

test("Contact blocks search loaded rows and apply the selected channel and filters", async () => {
  const p = await open(browser);
  const contact = {
    profile_id: "00000000-0000-4000-8000-000000000007", email: "buyer@example.invalid", phone: null,
    source: "support", channel: "email", reason: "Customer request", since: now,
  };
  const reads = [];
  await p.route("**/api/studio/csrf", (route) => route.fulfill({
    json: { canWrite: true, csrfToken: "offline", role: { local_role: "operator" } },
  }));
  await p.route("**/api/studio/suppressions?*", (route) => {
    reads.push(new URL(route.request().url()).searchParams);
    return route.fulfill({ json: { suppressions: [contact], next_cursor: null } });
  });

  await go(p, "/suppressions");
  await visible(p, contact.email);
  const count = reads.length;
  await p.getByLabel("Search loaded contacts", { exact: true }).fill("other");
  await visible(p, "No matching contacts");
  await visible(p, "Search covers the contacts already loaded.");
  assert.equal(reads.length, count);
  await p.getByLabel("Search loaded contacts", { exact: true }).fill("");
  await button(p, "Email").click();
  const filter = button(p, "Filter");
  await filter.click();
  await p.getByRole("region", { name: "Filter contacts" }).getByLabel("Source").fill("support");
  await button(p, "Apply filters").click();
  await visible(p, contact.email);
  assert.equal(reads.at(-1).get("channel"), "email");
  assert.equal(reads.at(-1).get("source"), "support");
  await p.keyboard.press("Escape");
  await p.getByRole("button", { name: `Allow ${contact.email} again on Email` }).click();
  await p.getByRole("dialog", { name: `Allow messages to ${contact.email} again?` }).waitFor();
  await visible(p, `${contact.email} will be able to receive messages on Email again, if consent allows.`);
  await p.close();
});


test("Destination settings save all edited fields together and preserve a refused draft", async () => {
  const p = await open(browser);
  try {
    let attempts = 0;
    const bodies = [];
    await p.route("**/api/studio/destinations/d1", async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      attempts++;
      const body = route.request().postDataJSON();
      bodies.push(body);
      if (attempts === 1) return route.fulfill({ status: 403, json: { error: "forbidden", detail: "Write access expired." } });
      return route.fulfill({ json: { ...dest, ...body, updated_at: new Date().toISOString() } });
    });
    await go(p, "/destinations/d1?tab=settings");
    await p.getByRole("switch", { name: "Send live events" }).click();
    await p.getByRole("spinbutton", { name: "Keep trying for" }).fill("48");
    await button(p, "Save").click();
    await p.getByRole("alert").first().waitFor();
    assert.equal(await p.getByRole("spinbutton", { name: "Keep trying for" }).inputValue(), "48");
    assert.equal(await p.getByRole("switch", { name: "Send live events" }).getAttribute("aria-checked"), "false");
    await button(p, "Save").click();
    await p.getByRole("status").filter({ hasText: /Saved/ }).waitFor();
    assert.deepEqual(bodies, Array.from({ length: 2 }, () => ({
      enabled: false, retry_window_hours: 48, expected_updated_at: dest.updated_at,
    })));
  } finally {
    await p.close();
  }
});

test("Destination replay validates the range and sends it once after confirmation", async () => {
  const p = await open(browser);
  try {
    const requests = [];
    await p.route("**/api/studio/destinations/d1/replay", (route) => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: { examined: 3, requeued: 2, blocked_consent: 0, skipped: 1 } });
    });
    await go(p, "/destinations/d1?tab=delivery");
    await button(p, "Replay deliveries").click();
    assert.equal(await p.getByLabel("From", { exact: true }).count(), 0);
    await p.getByRole("combobox", { name: "Time range" }).click();
    await p.getByRole("option", { name: "Choose dates" }).click();
    assert.equal(await p.getByLabel("From date").count(), 1);
    await p.getByLabel("From date").fill("");
    await visible(p, "Enter both dates and times.");
    await p.getByLabel("From date").fill("2026-10-01");
    await p.getByLabel("From time").fill("10:00");
    await p.getByLabel("To date").fill("2026-10-01");
    await p.getByLabel("To time").fill("08:00");
    await visible(p, "From must be earlier than To.");
    assert.equal(await button(p, "Replay failed").isDisabled(), true);
    await p.getByLabel("To time").fill("11:00");
    await p.getByRole("radio", { name: /All events/ }).check();
    assert.equal(await button(p, "Replay all events").isDisabled(), true);
    const typed = p.getByLabel(/REPLAY ALL/);
    await typed.fill("REPLAY ALL");
    await p.getByRole("radio", { name: /Failed only/ }).check();
    await p.getByRole("radio", { name: /All events/ }).check();
    assert.equal(await typed.inputValue(), "");
    const send = button(p, "Replay all events");
    assert.ok(await send.isDisabled());
    await p.getByLabel("From time").fill("");
    await typed.fill("REPLAY ALL");
    assert.ok(await send.isDisabled());
    await p.getByLabel("From time").fill("10:00");
    await typed.fill("REPLAY ALL");
    await send.click();
    await visible(p, "Replay result");
    assert.deepEqual(await p.getByRole("dialog").locator("dt").allTextContents(), ["Examined", "Requeued", "Skipped", "Blocked by consent"]);
    assert.ok(await p.getByLabel("From time").isDisabled());
    assert.equal(await button(p, "Replay all events").count(), 0);
    assert.deepEqual(requests, await p.evaluate(() => [{
      from: new Date("2026-10-01T10:00").toISOString(), to: new Date("2026-10-01T11:00").toISOString(), mode: "all",
    }]));
  } finally {
    await p.close();
  }
});

test("Records open on their own page and clear the profile filter", async () => {
  const p = await open(browser);
  try {
    await p.route("**/api/studio/csrf", (route) => route.fulfill({
      json: { canWrite: true, csrfToken: "offline", role: { local_role: "operator" } },
    }));
    const profileId = "00000000-0000-4000-8000-000000000021";
    const requests = [];
    await p.route("**/api/studio/objects", (route) => route.fulfill({ json: {
      types: [{ slug: "subscription", name: "Subscription", fields: { plan: "string" } }],
    } }));
    await p.route("**/api/studio/objects/subscription/records?*", (route) => {
      const profile = new URL(route.request().url()).searchParams.get("profile_id");
      requests.push(profile);
      return route.fulfill({ json: { records: [], next_cursor: null } });
    });
    await go(p, "/objects");
    await p.getByRole("link", { name: "Open records for Subscription" }).click();
    await p.waitForURL("**/objects/subscription");
    assert.match(new URL(p.url()).pathname, /\/objects\/subscription$/);
    await p.getByRole("link", { name: "Record types", exact: true }).last().waitFor();
    assert.equal(await p.getByRole("table", { name: "Record types" }).count(), 0);
    await p.getByRole("textbox", { name: "Filter by profile ID" }).fill(profileId);
    const applied = p.waitForResponse((r) => new URL(r.url()).searchParams.get("profile_id") === profileId);
    await button(p, "Apply").click();
    await applied;
    const cleared = p.waitForResponse((r) => r.url().includes("/subscription/records?") && !r.url().includes("profile_id"));
    await button(p, "Clear").click();
    await cleared;
    assert.deepEqual(requests.slice(-2), [profileId, null]);
    let write;
    await p.route("**/api/studio/objects/subscription/records", (route) => {
      write = route.request().postDataJSON();
      return route.fulfill({ json: { created: 1, updated: 0, unchanged: 0 } });
    });
    await button(p, "Add records").click();
    const dialog = p.getByRole("dialog", { name: "Add or change records" });
    await dialog.getByRole("button", { name: "Up to 500 at once" }).click();
    await dialog.getByRole("textbox", { name: "Records", exact: true }).fill('[{"record_id":"sample","attributes":{"plan":"Annual"}}]');
    await dialog.getByRole("button", { name: "Save records" }).click();
    await dialog.getByText("Created 1, updated 0, unchanged 0.").waitFor();
    assert.deepEqual(write, { records: [{ record_id: "sample", attributes: { plan: "Annual" } }] });
  } finally {
    await p.close();
  }
});

test("Merging profiles shows both people and keeps the deletion confirmation", async () => {
  const p = await open(browser);
  try {
    const currentId = "00000000-0000-4000-8000-000000000021";
    const otherId = "00000000-0000-4000-8000-000000000022";
    const person = (profile_id, first_name) => ({
      profile_id, collection: "person", as_of: now, suppressed: false,
      attributes: { first_name, last_name: "Example", email: first_name.toLowerCase() + "@example.invalid" },
      traits: {}, audiences: {}, identities: [], endpoints: [], consent_state: {},
      recent_events: [], orders: [{
        order_id: "521", total_minor: 4200, currency: "USD", status: "paid",
        created_at: new Date(Date.parse(now) - 9 * 86_400_000).toISOString(),
      }], merges: [], journey_runs: [], created_at: now, updated_at: now,
    });
    const writes = [];
    await p.route("**/api/studio/objects", (route) => route.fulfill({ json: { types: [] } }));
    await p.route("**/api/studio/csrf", (route) => route.fulfill({ json: {
      canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
    } }));
    await p.route("**/api/studio/profiles/" + currentId, (route) => route.fulfill({ json: person(currentId, "Sam") }));
    await p.route("**/api/studio/profiles/" + otherId, (route) => route.fulfill({ json: person(otherId, "Tess") }));
    await p.route("**/api/studio/profiles/merge", (route) => {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: { to_profile_id: currentId } });
    });
    await go(p, "/profiles/" + currentId);
    await visible(p, "Spent");
    await visible(p, "Orders");
    await visible(p, "9 days ago");
    await button(p, "More").click();
    await button(p, "Merge").click();
    const dialog = p.getByRole("dialog", { name: "Merge two profiles" });
    await dialog.getByLabel("Other profile ID", { exact: true }).fill(otherId);
    await dialog.getByRole("radio", { name: /Keep Tess Example, tess@example.invalid/ }).waitFor();
    const kept = dialog.locator("dd").first();
    assert.equal(await dialog.getByText("Keep profile", { exact: true }).count(), 1);
    assert.equal(await kept.textContent(), currentId);
    await dialog.getByRole("radio", { name: /Keep Tess Example/ }).check();
    assert.equal(await kept.textContent(), otherId);
    assert.equal(await dialog.locator("dd").last().textContent(), currentId);
    await dialog.getByRole("radio", { name: /Keep Sam Example, sam@example.invalid/ }).check();
    await dialog.getByRole("combobox", { name: "Merge reason" }).getByText("Manual merge", { exact: true }).waitFor();
    await dialog.getByLabel(/Reason/).fill("Confirmed with the customer");
    await button(dialog, "Merge profiles").click();
    await dialog.getByRole("alert").waitFor();
    assert.deepEqual(writes, []);
    await dialog.getByLabel(/Type the full ID/).fill(otherId);
    await button(dialog, "Merge profiles").click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(writes, [{ from_profile_id: otherId, to_profile_id: currentId, reason: "governed_manual_merge" }]);
  } finally {
    await p.close();
  }
});

test("Overview keeps delivery warnings in one notice beside the failed figure", async () => {
  const p = await open(browser);
  try {
    await p.route("**/api/studio/destinations", (route) => route.fulfill({ json: [
      { ...dest, name: "North Marketing", needs_reauth: true, paused_reason: "Access revoked" },
    ] }));
    await go(p, "/");
    const warnings = p.getByRole("region", { name: "Delivery notices" });
    await warnings.getByText("North Marketing").waitFor();
    assert.match(await warnings.innerText(), /Access revoked/);
    assert.match(await p.locator("main").innerText(), /All for North Marketing/);
    await p.getByRole("link", { name: "View queue" }).waitFor();
    assert.equal(await warnings.getByText("Failed for good", { exact: false }).count(), 0);
    assert.equal(await warnings.count(), 1);
    await visible(p, "Failed to send");
  } finally {
    await p.close();
  }
});

test("Sources asks before refusing events and reviews restoration before writing again", async () => {
  const p = await open(browser);
  const writes = [];
  await p.route("**/api/studio/sources/s1", (route) => {
    const patch = route.request().postDataJSON();
    writes.push(patch);
    return route.fulfill({ json: { ...src, ...patch } });
  });
  await go(p, "/sources");
  await button(p, "Turn off Online shop").click();
  await visible(p, "Connections stops taking its events. Events sent while it is off are refused.");
  await button(p, "Keep on").click();
  assert.equal(writes.length, 0);
  await button(p, "Turn off Online shop").click();
  await button(p, "Turn off").click();
  await p.getByRole("status").filter({ hasText: "Online shop is off" }).waitFor();
  await button(p, "More").click();
  assert.equal(await button(p, "Dismiss saved settings").isVisible(), true);
  await p.keyboard.press("Escape");
  await button(p, "Restore settings").click();
  assert.deepEqual(writes, [{ disabled: true }]);
  await button(p, "Save settings").click();
  await button(p, "Turn off Online shop").waitFor();
  assert.deepEqual(writes, [{ disabled: true }, { disabled: false }]);
  await p.close();
});

test("Source event selection shows fields beside the sample and links to the rule editor", async () => {
  const p = await open(browser);
  await go(p, "/sources/s1?tab=debugger");
  await p.getByRole("table", { name: "Observed events" }).waitFor();
  await p.getByRole("heading", { name: "Purchase" }).waitFor();
  assert.match(await p.getByRole("link", { name: "Edit rule" }).getAttribute("href"), /rule=purchase/);
  await button(p, "Recent events").click();
  assert.equal(await p.getByRole("dialog").getByRole("button", { name: "Copy event" }).count(), 0);
  await p.close();
});

test("Rule misses progressively reveal the loaded history", async () => {
  const p = await open(browser);
  await p.route("**/api/studio/schemas", (route) => route.fulfill({ json: {
    tracking_plans: [], engine_rejections: [], erasures: [],
    violations: Array.from({length: 8}, (_, id) => ({ id, event_name: "purchase",
      event_id: String(id), rule_code: "missing_field", action_taken: "block", occurred_at: now })),
  } }));
  await go(p, "/schemas?tab=violations");
  const links = p.getByRole("link", { name: "Open event" });
  assert.equal(await links.count(), 6);
  await button(p, "Show more").click();
  assert.equal(await links.count(), 8);
  await p.close();
});

test("A scoped destination refuses a test from an unrelated source", async () => {
  const p = await open(browser);
  await p.route("**/api/studio/destinations", (route) => route.fulfill({
    json: [{ ...dest, event_filter: { source_ids: ["s2"] } }],
  }));
  await go(p, "/destinations/d1?tab=tester");
  await p.getByRole("combobox", { name: "Source", exact: true }).click();
  await p.getByRole("option", { name: /Online shop/ }).click();
  assert.ok(await button(p, "Send test event").isDisabled());
  await p.close();
});

test("Health separates weekly quality from daily totals and opens amount review", async () => {
  const p = await open(browser);
  await p.route("**/health?hours=168", route => route.fulfill({ json: {
    destination_id: dest.id, window_hours: 168, success_rate: 0.75, counts: { dead: 3, dropped: 2 },
  } }));
  await p.route("**/api/studio/destination-money", route => route.fulfill({ json: {
    destinations: [{ ...dest, money: { purchase: "legacy", refund: "legacy" } }],
  } }));
  await go(p, "/destinations");
  await button(p, "Health").click();
  const week = p.getByRole("heading", { name: "Delivery, last 7 days" }).locator("..");
  await week.getByText("75%", { exact: true }).waitFor({ timeout: 2500 });
  assert.match(await week.innerText(), /Failed\s+5/);
  assert.match(await p.locator("body").innerText(), /Delivery, last 24 hours[\s\S]*Dropped\s+2[\s\S]*Skipped\s+4/);
  await p.getByRole("link", { name: "Review amounts" }).click();
  await p.getByRole("dialog", { name: "Change the purchase amount" }).waitFor();
  assert.ok(await button(p, "Apply change").isDisabled());
  await p.close();
});

test("An unsupported destination explains original amounts without offering an apply action", async () => {
  const p = await open(browser);
  await go(p, "/destinations/d1?tab=settings&amounts=review");
  await p.getByText(/uses the order’s original amount/).waitFor({ timeout: 2500 });
  assert.equal(await button(p, "Apply change").count(), 0);
  await p.close();
});

test("Health carries a selected source into Test without sending", async () => {
  const p = await open(browser);
  await go(p, "/destinations");
  await button(p, "Health").click();
  await p.getByRole("combobox", { name: "Test event source" }).click();
  await p.getByRole("option", { name: src.name }).click();
  await p.getByRole("link", { name: "Test event" }).click();
  await p.getByRole("combobox", { name: "Source", exact: true }).getByText(src.name).waitFor();
  assert.ok(await button(p, "Send test event").isEnabled());
  await p.close();
});

test("Numeric filters mark the invalid value and prevent saving", async () => {
  const p = await open(browser);
  await go(p, "/destinations/d1?tab=mappings");
  await button(p, "Add condition").click();
  await p.getByLabel("Property or trait key").fill("amount");
  await p.getByRole("combobox", { name: "Operator" }).click();
  await p.getByRole("option", { name: "At least" }).click();
  const value = p.getByLabel("Condition value");
  await value.fill("ten");
  assert.equal(await value.getAttribute("aria-invalid"), "true");
  const writes = [];
  p.on("request", req => {
    if (req.method() === "PATCH") writes.push(req.url());
  });
  await button(p, "Save").click();
  assert.ok(await value.evaluate(el => el.ownerDocument.activeElement === el));
  assert.deepEqual(writes, []);
  await value.fill("10");
  assert.equal(await value.getAttribute("aria-invalid"), "false");
  assert.ok(await button(p, "Save").isEnabled());
  await p.close();
});

for (const [path, endpoint] of [
  ["/sources", "sources"], ["/sources/s1", "sources"],
  ["/", "overview"], ["/destinations", "destinations"], ["/destinations/d1", "destinations"],
  ["/debugger", "events"], ["/profiles", "profiles"], ["/profiles/p1", "profiles/p1"],
  ["/audiences", "audiences"], ["/metrics", "metrics"], ["/schemas", "schemas"], ["/schemas", "events"],
  ["/objects", "objects"], ["/objects/items", "objects"], ["/syncs", "syncs"],
  ["/suppressions", "suppressions"], ["/settings?section=safety", "syncs"], ["/settings?section=matching", "idr"],
]) {
  for (const status of [403, 500]) {
    test(`Failed read keeps navigation and retries ${path} (${status})`, async () => {
      const p = await open(browser);
      try {
        const url = (u) => u.pathname === "/api/studio/" + endpoint;
        await p.route(url, (route) => route.fulfill({ status, json: { error: "internal_error" } }));
        await p.goto(root + path);
        const retry = button(p, "Try again");
        await retry.waitFor({ timeout: 2500 });
        assert.doesNotMatch(await p.locator("body").innerText(), /internal_error/);
        assert.ok(await p.getByRole("navigation").first().isVisible());
        await Promise.all([p.waitForRequest((request) => url(new URL(request.url())), { timeout: 2500 }), retry.click()]);
      } finally {
        await p.close();
      }
    });
  }
}

test("Source rules count blocked events", async () => {
  const p = await open(browser);
  await go(p, "/sources/s1?tab=schema");
  const table = p.getByRole("table", { name: "Observed events" });
  const index = (await table.getByRole("columnheader").allTextContents()).indexOf("Blocked");
  assert.ok(index >= 0);
  assert.equal(await table.getByRole("row").nth(1).locator("td").nth(index).innerText(), "1");
  await p.close();
});

test("Recent events distinguish failed delivery from unavailable rules", async () => {
  const p = await open(browser);
  await p.route("**/api/studio/schemas", (r) => r.fulfill({ status: 500, json: { error: "internal_error" } }));
  await go(p, "/sources/s1?tab=debugger");
  await button(p, "Recent events").click();
  await p.getByPlaceholder("Search recent events").fill("purchase");
  const row = p.getByRole("dialog").getByRole("row").filter({ hasText: "Purchase" }).first();
  const text = await row.innerText();
  assert.match(text, /Delivery failed/);
  assert.match(text, /Rules unavailable/);
  assert.doesNotMatch(text, /Received/);
  const activity = p.getByRole("dialog").getByRole("link", { name: "Open in Activity" });
  assert.equal(await activity.count(), 0);
  await button(p, "Open Purchase").click();
  await activity.waitFor({ timeout: 3000 });
  await p.getByRole("dialog").getByText("Missing amount", { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 3000 });
  await p.close();
});

test("A sync awaiting removals cannot be deleted again from the refusal", async () => {
  const p = await open(browser);
  await p.route("**/api/studio/csrf", (route) => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/audiences", (route) => route.fulfill({ json: {
    audiences: [{ audience_id: "a", name: "Shoppers", graph_usable: true,
      portability_tier: "standard", holdout_pct: 0, created_at: now, updated_at: now }],
    lists: [], journeys: [], cohort_outbox: null,
  } }));
  await p.route("**/api/studio/audience-syncs?view=syncs", (route) => route.fulfill({ json: {
    outbox: null,
    syncs: [{ sync_id: "s", audience_id: "a", name: "Shoppers", destination_type: "meta_custom_audience",
      enabled: true, schedule_minutes: 1440, last_synced_at: now, last_generation: 2 }],
  } }));
  await p.route("**/api/studio/audience-syncs/s", (route) => route.fulfill({
    status: 409, json: { error: "drain_required" },
  }));
  await go(p, "/audiences");
  await p.getByRole("tab", { name: /^Groups/ }).waitFor();
  await p.getByRole("tab", { name: /Syncs\s*1/ }).waitFor({ timeout: 2500 });
  await p.getByRole("tab", { name: "Syncs" }).click();
  await p.route("**/api/studio/audience-syncs/s/run", (route) => route.fulfill({
    status: 503, json: { error: "temporarily_unavailable" },
  }));
  await button(p, "Run now").click();
  const failure = p.getByRole("alert").filter({ hasText: "Run now failed" });
  await failure.waitFor();
  assert.match(await failure.innerText(), /temporarily unavailable/i);
  assert.equal(await button(p, "More for Shoppers").innerText(), "Shoppers");
  await button(p, "More for Shoppers").click();
  await button(p, "Delete").click();
  assert.equal(await button(p, "Keep sync").count(), 1);
  await p.locator("#confirm-reason").fill("Replacing this sync");
  await button(p, "Delete sync").click();
  const refusal = p.getByRole("dialog").getByRole("alert");
  await refusal.waitFor();
  assert.match(await refusal.innerText(), /still has members from this sync/);
  assert.equal(await refusal.locator("svg").count(), 1);
  assert.ok(await button(p, "Delete sync").isDisabled());
  const dialog = p.getByRole("dialog");
  assert.equal(await dialog.getByText("Members still synced", { exact: true }).count(), 1);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(await p.getByRole("dialog").count(), 0);
  await p.close();
});

test("Events separates daily counts from the field sample and leaves unknown counts blank", async () => {
  const p = await open(browser);
  await p.route("**/sources/s1/metrics?*", (route) => route.fulfill({ json: {
    source_id: "s1", window_hours: 24, by_name: [{ label: "purchase", received: 213, did_not_match: 1 }],
  } }));
  await p.route("**/api/studio/events?*", (route) => route.fulfill({ json: [
    event, { ...event, id: 2, event_id: "other", event_name: "signup" },
  ] }));
  await go(p, "/sources/s1?tab=debugger");
  const rows = p.getByRole("table", { name: "Observed events" }).getByRole("row");
  assert.match(await rows.filter({ hasText: "Purchase" }).innerText(), /213/);
  assert.match(await rows.filter({ hasText: "Signup" }).innerText(), /—/);
  await visible(p, "Count, 24 h");
  assert.ok(await p.getByText("Online shop", { exact: true }).first().isVisible());
  await visible(p, "Order id");
  await p.close();
});

test("Standalone Go live warns about irreversible sends and requires the named step", async (t) => {
  const { renderStudioHtml } = await import("../../../packages/studio/src/render.ts");
  const studio = renderStudioHtml({ initialTab: "journeys", defaultWorkspace: "demo" });
  const p = await browser.newPage();
  t.after(() => p.close());
  p.setDefaultTimeout(4000);
  const journey = { journey_id: "welcome", name: "Welcome back", status: "active", latest_version_num: 2, active_runs: 1, updated_at: now };
  const responses = {
    destinations: [],
    journeys: { journeys: [journey] },
    welcome: {
      ...journey, version_num: 2, node_statuses: { reminder: "draft" },
      graph: { entryNodeId: "reminder", nodes: [
        { id: "reminder", name: "Reminder", type: "send_message", channel: "email", next: "end" },
        { id: "end", name: "Done", type: "end" },
      ] },
    },
    runs: { runs: [] },
    audiences: { audiences: [] },
    lists: { lists: [] },
    "audience-syncs": [],
    "cohort-outbox": { counts: { pending: 0, leased: 0, delivered: 0, dead_letter: 0 }, rows: [] },
  };
  let writes = 0;
  await p.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/studio") return route.fulfill({ headers: studio.headers, body: studio.html });
    if (route.request().method() !== "GET") writes++;
    const json = responses[path.split("/").at(-1)];
    return json ? route.fulfill({ json }) : route.fulfill({ status: 404, json: {} });
  });
  await p.goto(root + "/studio");
  await p.locator('input[type="password"]').fill("offline-fixture");
  await button(p, "Connect").click();
  await p.setViewportSize({ width: 390, height: 844 });
  const openJourney = button(p, "Open Welcome back");
  await openJourney.waitFor();
  assert.equal(await openJourney.evaluate((b) => b.scrollHeight < 45), true);
  await openJourney.click();
  await button(p, "Reminder").click();
  const step = p.getByRole("table").filter({ hasText: "Selected step" });
  assert.match(await step.innerText(), /Reminder.*Draft.*—/s);
  assert.equal(await button(p, "Require review").count(), 0);
  const makeLive = button(p, "Make live");
  assert.equal(await makeLive.evaluate((b) => {
    const label = b.ownerDocument.createRange();
    label.selectNodeContents(b);
    return label.getClientRects().length;
  }), 1);
  await makeLive.click();
  const dialog = p.getByRole("dialog");
  await dialog.getByText(/cannot be recalled/).waitFor();
  const submit = button(p, "Go live");
  assert.match(await submit.getAttribute("class"), /primary/);
  await dialog.getByRole("textbox").fill("Other step");
  assert.ok(await submit.isDisabled());
  await dialog.getByRole("textbox").fill("Reminder");
  assert.ok(await submit.isEnabled());
  await button(p, "Cancel").click();
  assert.equal(writes, 0);
});

for (const [tab, endpoint, emptyText] of [
  ["Lists", "lists", "No static lists."], ["Syncs", "audience-syncs", "No cohort syncs."],
]) {
  test(`Standalone ${tab} replaces a failed read and retries in place`, async (t) => {
    const { renderStudioHtml } = await import("../../../packages/studio/src/render.ts");
    const studio = renderStudioHtml({ initialTab: "audiences", defaultWorkspace: "demo" });
    const p = await browser.newPage();
    t.after(() => p.close());
    p.setDefaultTimeout(3000);
    let failed = true;
    await p.route("**/*", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/studio") return route.fulfill({ headers: studio.headers, body: studio.html });
      if (failed && path.endsWith("/" + endpoint)) return route.fulfill({ status: 500, json: { error: "internal_error" } });
      const json = {
        destinations: [], lists: { lists: [] }, "audience-syncs": [], audiences: { audiences: [] },
        journeys: { journeys: [] }, "cohort-outbox": { rows: [], counts: { pending: 0, leased: 0, delivered: 0, dead_letter: 0 } },
      }[path.split("/").at(-1)];
      return route.fulfill({ json: json ?? {} });
    });
    await p.goto(root + "/studio");
    await p.locator('input[type="password"]').fill("offline-fixture");
    await button(p, "Connect").click();
    await p.getByRole("tab", { name: tab, exact: true }).click();
    const panel = p.getByRole("tabpanel", { name: tab });
    await panel.getByRole("alert").waitFor();
    failed = false;
    await button(panel, "Try again").click();
    await panel.getByText(emptyText, { exact: true }).waitFor();
    assert.equal(await panel.getByRole("alert").count(), 0);
  });
}

test("Readers can refresh sources without being offered a write", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  await p.route("**/api/studio/overview", (route) => route.fulfill({ json: {
    workspace: { id: "w", name: "Shop" }, session_context: { workspace_id: "w", local_role: "read_only" },
    counts: {}, sources_summary: [], destinations_summary: [],
  } }));
  await go(p, "/sources");
  await visible(p, "Read only");
  assert.equal(await button(p, "Add source").isDisabled(), true);
  await button(p, "More").click();
  await visible(p, "Refresh");
});

test("Standalone sync deletion needs the whole name and locks after a refusal", async (t) => {
  const { renderStudioHtml } = await import("../../../packages/studio/src/render.ts");
  const studio = renderStudioHtml({ initialTab: "audiences", defaultWorkspace: "demo" });
  const p = await browser.newPage();
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  let deletes = 0;
  await p.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/studio") return route.fulfill({ headers: studio.headers, body: studio.html });
    if (route.request().method() === "DELETE") {
      assert.ok(path.endsWith("/audience-syncs/first"));
      deletes++;
      return route.fulfill({ status: 409, json: { error: "drain_required" } });
    }
    const json = {
      destinations: [], lists: { lists: [] }, journeys: { journeys: [] }, audiences: { audiences: [] },
      "audience-syncs": [{ sync_id: "first", name: "Returning shoppers", audience_id: "a",
        destination_type: "meta_custom_audience", schedule_minutes: 60, enabled: true, last_generation: 2 }],
      "cohort-outbox": { rows: [], counts: { pending: 0, leased: 0, delivered: 0, dead_letter: 0 } },
    }[path.split("/").at(-1)];
    return route.fulfill({ json: json ?? {} });
  });
  await p.goto(root + "/studio");
  await p.locator('input[type="password"]').fill("offline-fixture");
  await button(p, "Connect").click();
  await p.getByRole("tab", { name: "Syncs", exact: true }).click();
  await p.getByRole("tabpanel", { name: "Syncs" }).getByText("More", { exact: true }).click();
  await button(p, "Delete Returning shoppers").click();
  const dialog = p.getByRole("dialog");
  await dialog.getByRole("textbox").fill("Returning");
  assert.ok(await button(dialog, "Delete sync").isDisabled());
  await dialog.getByRole("textbox").fill("Returning shoppers");
  await button(dialog, "Delete sync").click();
  await dialog.getByRole("alert").waitFor();
  assert.ok(await button(dialog, "Delete sync").isDisabled());
  await button(dialog, "Cancel").click();
  assert.equal(deletes, 1);
});

test("Editing a record type keeps its short name and discards unsaved changes", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  await p.route("**/api/studio/csrf", (route) => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/objects", (route) => route.fulfill({ json: {
    types: [{ slug: "membership", name: "Membership", fields: { plan: { type: "string", required: true } } }],
  } }));
  await p.route("**/api/studio/objects/membership/records?*", (route) =>
    route.fulfill({ json: { records: [], next_cursor: null } }));
  await go(p, "/objects");
  await button(p, "Edit Membership").click();
  const dialog = p.getByRole("dialog");
  assert.equal(await dialog.getByRole("heading", { name: "Edit record type" }).count(), 1);
  await dialog.getByText("membership", { exact: true }).waitFor();
  await dialog.locator("#object-name").fill("New name");
  await button(dialog, "Discard").click();
  await button(p, "Edit Membership").click();
  assert.equal(await dialog.locator("#object-name").inputValue(), "Membership");
});

test("The event catalog can narrow the sample to a source and clear it", async () => {
  const p = await open(browser);
  try {
    await go(p, "/schemas?tab=catalog");
    await button(p, "More").click({ timeout: 2500 });
    const refreshed = p.waitForResponse(r => r.url().endsWith("/api/studio/schemas"));
    await button(p, "Refresh").click();
    await refreshed;
    const purchase = p.getByRole("link", { name: "Open Purchase in Activity" });
    await purchase.waitFor();
    await button(p, "Filter").click({ timeout: 2500 });
    await p.getByRole("combobox", { name: "Source", exact: true }).click();
    await p.getByRole("option", { name: "Order service" }).click();
    await purchase.waitFor({ state: "hidden" });
    await button(p, "Clear filters").click();
    await purchase.waitFor();
  } finally {
    await p.close();
  }
});

test("A saved field cannot be removed when records depend on it", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  await p.route("**/api/studio/csrf", r => r.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/objects", r => r.fulfill({ json: {
    types: [{ slug: "membership", name: "Membership", fields: { plan: { type: "string", required: true } } }],
  } }));
  await p.route("**/api/studio/objects/membership/records?*", r =>
    r.fulfill({ json: { records: [{ record_id: "m1" }], next_cursor: null } }));
  await go(p, "/objects");
  await button(p, "Edit Membership").click();
  assert.ok(await button(p, "Remove field 1").isDisabled());
  assert.equal(await button(p, "Edit plan").innerText(), "Edit");
  await button(p, "Edit plan").click();
  assert.ok(await button(p, "Remove field 1").isDisabled());
});

test("Structured destination settings stay editable under For developers", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  await p.route("**/api/studio/catalog", r => r.fulfill({ json: {
    destinations: [{ type: dest.type, category: "analytics", credential_keys: [], actions: [],
      config_schema: { properties: { eventMap: { type: "object" }, region: { type: "string" } } } }],
  } }));
  await go(p, "/destinations/d1?tab=settings");
  await p.locator("summary").filter({ hasText: "For developers" }).click();
  await button(p, "Edit config").click();
  const dialog = p.getByRole("dialog", { name: /Configure/ });
  await dialog.locator("#config-region").waitFor();
  const map = dialog.locator("#config-eventMap");
  assert.equal(await map.isVisible(), false);
  await dialog.locator("summary").filter({ hasText: "For developers" }).click();
  await map.fill("{");
  await button(dialog, "Save").click();
  assert.equal(await map.getAttribute("aria-invalid"), "true");
});

test("Account shows the Console email when the session has none", async (t) => {
  const p = await open(browser, 1440, "light", "frame-email");
  t.after(() => p.close());
  await go(p, "/sources");
  await p.getByRole("button", { name: /^Account,/ }).first().click();
  await p.getByText("console@example.test", { exact: true }).waitFor({ timeout: 2500 });
});

test("A conflicting record type explains the fix and keeps the code in developer details", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  await p.route("**/api/studio/csrf", (route) => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  const code = "object_definition_conflict";
  await p.route("**/api/studio/objects", (route) => route.fulfill(route.request().method() === "POST"
    ? { status: 409, json: { error: code } } : { json: { types: [] } }));
  await go(p, "/objects");
  await button(p, "New record type").click();
  const dialog = p.getByRole("dialog");
  await dialog.locator("#object-name").fill("Membership");
  await dialog.locator("#object-slug").fill("membership");
  await dialog.getByLabel("Field 1 name").fill("plan");
  await button(dialog, "Create record type").click();
  const alert = dialog.getByRole("alert");
  await alert.getByText(/choose another short name/i).waitFor();
  assert.doesNotMatch(await alert.innerText(), /object_definition_conflict|try again/i);
  await alert.getByText("For developers").click();
  await alert.getByText(code, { exact: true }).waitFor();
});

for (const [list, message] of [
  ["sources", "The sources list could not be retrieved."],
  ["destinations", "Try loading the destinations list again."],
]) {
  test(`Failed inventory identifies the ${list} list`, async () => {
    const p = await open(browser);
    await p.route(`**/api/studio/${list}`, (route) =>
      route.fulfill({ status: 503, json: { error: "unavailable" } }),
    );
    await go(p, `/${list}`);
    await p.getByText(`Could not load ${list}`, { exact: true }).waitFor();
    assert.ok((await p.getByRole("main").innerText()).includes(message));
    await p.close();
  });
}


test("The source catalog keeps extra providers available after the featured choices", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  await go(p, "/sources?add=1");
  const dialog = p.getByRole("dialog");
  const cards = dialog.locator("li button");
  await cards.first().waitFor();
  assert.equal(await cards.count(), 9);
  assert.match(await cards.nth(7).innerText(), /Gorgias.*Support tickets/s);
  assert.match(await cards.nth(8).innerText(), /Zendesk.*Support tickets/s);
  await button(p, "More sources").click();
  await dialog.getByRole("button", { name: /Attentive/ }).click();
  await button(p, "Next").click();
  await visible(p, "Add Attentive");
});

test("Blocked export keeps the last successful facts without offering the old file", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  let blocked = false;
  await p.route("**/api/studio/config/export", (route) => blocked
    ? route.fulfill({ status: 409, json: { error: "export_blocked_raw_secret" } })
    : route.fulfill({ json: { schema_version: 1, revision: "previous", config: { sources: [] } } }));
  await go(p, "/settings?section=transfer");
  await button(p, "Export settings").click();
  await visible(p, "previous");
  blocked = true;
  await button(p, "Export settings").click();
  await visible(p, "Save credentials as protected references before exporting.");
  assert.equal(await p.getByText(/Use a secret reference before exporting/).count(), 0);
  assert.equal(await p.getByText("previous", { exact: true }).count(), 1);
  for (const name of ["Load last export", "Download JSON", "Copy"]) {
    assert.equal(await button(p, name).isDisabled(), true);
  }
});

test("Source events show the selected event and let operators group counts by type", async () => {
  const p = await open(browser);
  try {
    await p.route("**/api/studio/sources/s1/metrics*", route => route.fulfill({ json: {
      source_id: "s1", total_24h: 1, hourly_24h: [], window_hours: 24, did_not_match: 0,
      by_name: [{ label: "purchase", received: 1, did_not_match: 0, last_received_at: now }],
      by_type: [{ label: "track", received: 1, did_not_match: 0, last_received_at: now }],
    } }));
    await go(p, "/sources/s1");
    await visible(p, "Purchase");
    assert.equal(await p.getByText("Purchase", { exact: true }).count(), 2);
    await p.locator("summary").filter({ hasText: "For developers" }).first().click();
    await p.getByRole("combobox", { name: "Group events" }).click({ timeout: 2500 });
    await p.getByRole("option", { name: "By type" }).click();
    await visible(p, "Track");
  } finally {
    await p.close();
  }
});

test("Source event filters offer extra categories when present in the sample", async () => {
  const p = await open(browser);
  try {
    await go(p, "/sources/s1?tab=debugger");
    await visible(p, "Count, 24 h");
    const categories = p.getByRole("group", { name: "Event category" });
    await categories.getByRole("button", { name: "Actions" }).click();
    assert.equal(await categories.getByRole("button", { name: "Screen" }).count(), 0);
  } finally {
    await p.close();
  }
});

for (const width of [390, 1440]) {
  test(`Frame search returns to People and Back closes the old preview at ${width}px`, async (t) => {
    const p = await open(browser, width);
    t.after(() => p.close());
    await p.route("**/api/studio/profiles?*", route => {
      const query = new URL(route.request().url()).searchParams.get("search");
      const profiles = [{
        profile_id: query, attributes: { first_name: "Person", last_name: query },
        audiences: {}, identity_count: 1, updated_at: now,
      }];
      return route.fulfill({ json: { profiles, count: 1, limit: 7, offset: 0 } });
    });
    await p.route("**/api/studio/profiles/second", route => route.fulfill({ json: {
      identities: [], endpoints: [], orders: [], audiences: {}, merges: [], recent_events: [],
    } }));
    await go(p, "/profiles?search=first");
    await visible(p, "Person first");
    for (const repeat of [false, true]) {
      await p.getByRole("tab", { name: "May be the same person" }).click();
      await visible(p, "Why profiles stayed separate");
      if (repeat) {
        await p.evaluate(() => globalThis.addEventListener("studio-search-navigation", event => event.preventDefault(), { once: true }));
        await chooseSecond();
        await visible(p, "Why profiles stayed separate");
      }
      await chooseSecond();
      await visible(p, "Person second");
      assert.equal(await p.getByRole("tab", { name: "People" }).getAttribute("aria-selected"), "true");
    }
    await button(p, "Open Person second").click();
    await visible(p, "Open full profile");
    await p.goBack();
    await visible(p, "Person first");
    assert.equal(await p.getByText("Open full profile", { exact: true }).count(), 0);

    async function chooseSecond() {
      await p.keyboard.press("Control+k");
      await p.getByRole("combobox", { name: "Search Connections" }).fill("second");
      await p.getByRole("option", { name: "Search profiles for second" }).click();
    }
  });
}

test("The directory loads seven people and appends the next page without doubling the count", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  const offsets = [];
  await p.route("**/api/studio/profiles?*", route => {
    const query = new URL(route.request().url()).searchParams;
    const offset = Number(query.get("offset"));
    const limit = Number(query.get("limit"));
    offsets.push(offset);
    const profiles = Array.from({ length: Math.min(limit, 9 - offset) }, (_, index) => ({
      profile_id: String(offset + index),
      attributes: { first_name: "Person", last_name: String(offset + index) },
      audiences: {}, identity_count: 1, updated_at: new Date().toISOString(),
    }));
    return route.fulfill({ json: { limit, offset, count: profiles.length, profiles } });
  });
  await go(p, "/profiles");
  await visible(p, "Person 6");
  const people = p.getByRole("table", { name: "People" });
  assert.match(await people.innerText(), /Today, /);
  assert.match(await p.getByRole("tab", { name: "People" }).innerText(), /…/);
  await p.route("**/api/studio/profiles/1", route => route.fulfill({ json: {
    identities: [], endpoints: [], orders: [], audiences: {}, merges: [],
    recent_events: [{ event_id: "p", event_name: "purchase", effective_at: now, properties: { order_id: "521" } }],
  } }));
  await button(p, "Open Person 1").click();
  await visible(p, "Open full profile");
  assert.deepEqual(await people.getByRole("columnheader").allTextContents(), ["Person", "Known by"]);
  await visible(p, "Purchase, order 521");
  await p.keyboard.press("Escape");
  await people.getByRole("columnheader", { name: "Updated" }).waitFor();
  assert.equal(await p.getByText("Person 7", { exact: true }).count(), 0);
  await button(p, "Show more").click();
  await visible(p, "Person 8");
  assert.deepEqual(offsets.slice(-2), [0, 7]);
  assert.match(await p.getByRole("tab", { name: "People" }).innerText(), /^People\s*9$/);
});

test("Add contacts counts nonblank pasted lines only until a file replaces them", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  await p.route("**/api/studio/csrf", r => r.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/suppressions*", r => r.fulfill({ json: { suppressions: [], next_cursor: null } }));
  await go(p, "/suppressions");
  await button(p, "Add contacts").click();
  const dialog = p.getByRole("dialog");
  const lines = dialog.getByLabel("Emails or phone numbers, one per line");
  await lines.fill("one@example.invalid\n  \n");
  assert.equal(await button(dialog, "Add 1 contact").count(), 1);
  await lines.fill("one@example.invalid\ntwo@example.invalid");
  assert.equal(await button(dialog, "Add 2 contacts").count(), 1);
  await dialog.locator("input[type=file]").setInputFiles({
    name: "people.csv", mimeType: "text/csv", buffer: Buffer.from("email\none@example.invalid"),
  });
  assert.equal(await button(dialog, "Add contacts").count(), 1);
});

test("A recent purchase highlights Purchase while keeping its own payload", async t => {
  const p = await open(browser);
  t.after(() => p.close());
  await go(p, "/destinations/d1?tab=tester&event=evt-1");
  await p.locator("#tester-load-event").filter({ hasText: /Purchase/ }).waitFor({ timeout: 4000 });
  assert.equal(await p.getByText("Purchase", { exact: true }).first().getAttribute("aria-pressed"), "true");
});

test("Saving an invalid order total focuses the threshold without writing", async t => {
  const p = await open(browser);
  t.after(() => p.close());
  const writes = [];
  p.on("request", req => {
    if (req.method() === "PATCH") writes.push(req.url());
  });
  await go(p, "/destinations/d1?tab=mappings");
  await button(p, "Add condition").click();
  await p.getByRole("combobox", { name: "Field type" }).last().click();
  await p.getByRole("option", { name: "Order total" }).click();
  await p.getByRole("combobox", { name: "Order total is" }).click();
  await p.getByRole("option", { name: "More than…" }).click();
  const field = p.getByLabel("Order total threshold");
  await field.fill("ten");
  assert.equal(await p.getByRole("combobox", { name: "Order total is" }).count(), 0);
  const save = p.getByRole("alert").getByRole("button", { name: "Save" });
  assert.ok(await save.isEnabled());
  await save.click();
  assert.ok(await field.evaluate(el => el.ownerDocument.activeElement === el));
  assert.deepEqual(writes, []);
});

for (const role of [undefined, "owner", "admin"]) {
test("Host-bound destinations stay read only " + (role ?? "without a role header"), async (t) => {
  const { renderStudioHtml } = await import("../../../packages/studio/src/render.ts");
  const p = await browser.newPage();
  t.after(() => p.close());
  p.setDefaultTimeout(5000);
  const host = "https://host.example.invalid";
  const origin = "https://connections.example.invalid";
  const studio = renderStudioHtml({ embed: true, initialTab: "destinations", frameAncestors: [host] });
  const writes = [];
  await p.route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET") writes.push(request.method());
    if (url.origin === host) return route.fulfill({ contentType: "text/html", body: `
      <script>addEventListener("message", event => {
        if (event.origin === "${origin}" && event.data?.type === "ready") {
          event.source.postMessage({ schema: event.data.schema, type: "session", workspace: "demo", token: "offline-fixture" }, event.origin);
        }
      })</script><iframe src="${origin}/studio"></iframe>` });
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/studio") return route.fulfill({ headers: studio.headers, body: studio.html });
    if (url.pathname.endsWith("/destinations")) return route.fulfill({ headers: role ? { "X-Connections-Role": role } : {}, json: [{ ...dest, event_filter: { source_ids: ["missing"] } }] });
    if (url.pathname.endsWith("/sources")) return route.fulfill({ json: [] });
    if (url.pathname.endsWith("/analytics/overview")) return route.fulfill({ json: { destinations: [], consent: [] } });
    if (url.pathname.endsWith("/health")) return route.fulfill({ json: {
      ...dest, counts: { delivered: 1 }, queue: { pending: 2, in_flight: 0 }, window_hours: 24,
      match_inputs: { events: 0, present: {} }, success_rate: 1, last_error: null,
    } });
    return route.fulfill({ status: 404, json: {} });
  });
  await p.goto(host);
  const frame = p.frameLocator("iframe");
  await frame.getByText("Read only", { exact: true }).waitFor();
  await frame.getByRole("button", { name: "Health" }).waitFor();
  for (const name of ["Add destination", "Send test event", "Replay deliveries", "Review amounts"]) {
    const action = frame.getByRole("button", { name, exact: true });
    assert.ok(await action.isDisabled());
    assert.match(await action.evaluate(node => node.ariaDescribedByElements[0].textContent), /owner or admin/);
  }
  assert.equal(await frame.getByText("Unknown source").count(), 0);
  await frame.getByRole("tab", { name: "Queue" }).click();
  await frame.getByRole("button", { name: "Health" }).click();
  await frame.getByText("Delivery, last 24 hours").waitFor();
  assert.deepEqual(writes, []);
});

}

test("A standalone group accepts custom events and keeps its threshold when comparing", async t => {
  const { renderStudioHtml } = await import("../../../packages/studio/src/render.ts");
  const studio = renderStudioHtml({ initialTab: "audiences", defaultWorkspace: "demo" });
  const p = await browser.newPage();
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  await p.route("**/*", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/studio") return route.fulfill({ headers: studio.headers, body: studio.html });
    const json = {
      "data-graph": { graph: { parentModel: "customers", models: {} } },
      destinations: [], lists: { lists: [] }, journeys: { journeys: [] }, audiences: { audiences: [] },
      "audience-syncs": [], types: { types: [] },
    }[path.split("/").at(-1)];
    return route.fulfill({ json: json ?? {} });
  });
  await p.goto(root + "/studio");
  await p.locator('input[type="password"]').fill("offline-fixture");
  await button(p, "Connect").click();
  await p.locator("summary").filter({ hasText: /^More$/ }).first().click();
  await button(p, "New group").click();
  const editor = p.getByRole("heading", { name: "New group" }).locator("..");
  assert.equal(await p.getByRole("button", { name: "Check membership" }).isVisible(), false);
  await editor.getByLabel("Condition", { exact: true }).selectOption("event");
  await editor.getByLabel("Event", { exact: true }).selectOption("");
  await editor.getByLabel("Event name").fill("custom_sale");
  await editor.getByLabel("At least this many").fill("12");
  await editor.getByLabel("Comparison").selectOption(">");
  assert.equal(await editor.getByLabel("Threshold").inputValue(), "12");
  assert.equal(await editor.getByLabel("Event name").inputValue(), "custom_sale");
  await button(editor, "Add group").click();
  assert.equal(await editor.getByLabel("Condition", { exact: true }).count(), 2);
  assert.equal(await editor.getByRole("button", { name: "Save group" }).count(), 1);
  await editor.getByLabel("Add condition", { exact: true }).first().selectOption("consent");
  assert.equal(await editor.getByLabel("Condition", { exact: true }).last().inputValue(), "consent");
  await p.locator("summary").filter({ hasText: /^More$/ }).first().click();
  await button(p, "Check membership").click();
  await p.getByLabel("Person (profile ID required)", { exact: true }).waitFor();
});

test("Save reveals an unfinished mapping even after the disclosure closes", async t => {
  const p = await open(browser);
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  await go(p, "/destinations/d1?tab=mappings");
  await button(p, "Add field").click();
  const path = p.getByLabel("Source path or constant").last();
  await path.fill("properties.currency");
  await p.locator("summary").filter({ hasText: "For developers" }).click();
  assert.equal(await path.isVisible(), false);
  await button(p, "Save").click();
  await visible(p, "Fields: fix the highlighted mappings.");
  await path.waitFor();
});

test("Save reopens source selection when no source is selected", async t => {
  const p = await open(browser);
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  await go(p, "/destinations/d1?tab=mappings");
  const summary = p.locator("summary").filter({ hasText: "Connected sources" });
  await summary.click();
  const selected = p.getByRole("radio", { name: "Only these sources" });
  await selected.check();
  await summary.click();
  await button(p, "Save").click();
  await selected.waitFor();
});


test("Record details open from More and keep the full profile ID", async t => {
  const p = await open(browser);
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  await p.route("**/api/studio/objects", route => route.fulfill({ json: {
    types: [{ slug: "subscription", name: "Subscription", fields: { plan: "string" } }],
  } }));
  const profile = "00000000-0000-4000-8000-000000000021";
  await p.route("**/api/studio/objects/subscription/records?*", route => route.fulfill({ json: {
    records: [{ record_id: "SUB-1", profile_id: profile, attributes: { plan: "Basic" }, updated_at: now }], next_cursor: null,
  } }));
  await go(p, "/objects/subscription");
  await visible(p, "SUB-1");
  assert.equal(await p.locator("summary").filter({ hasText: "For developers" }).count(), 0);
  await button(p, "More").click();
  await button(p, "For developers").click();
  const dialog = p.getByRole("dialog");
  await dialog.getByText("SUB-1").click();
  await dialog.getByText("Profile ID " + profile).waitFor();
});

test("Custom filters show the event condition and preserve the editable expression", async t => {
  const p = await open(browser);
  t.after(() => p.close());
  p.setDefaultTimeout(3000);
  const when = 'event == "purchase"';
  await p.route("**/api/studio/destinations", route => route.fulfill({ json: [{ ...dest, event_filter: { when } }] }));
  await go(p, "/destinations/d1?tab=mappings");
  await visible(p, "Only send when");
  await p.getByText("Event name", { exact: true }).waitFor();
  await p.getByText("Purchase", { exact: true }).waitFor();
  await p.locator("summary").filter({ hasText: "For developers" }).click();
  assert.equal(await p.getByLabel("Filter expression").inputValue(), when);
});

test("A signed source explains the minimum at the key and refuses a short key", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  await go(p, "/sources?add=1");
  await button(p, "Webhooks").click();
  await p.getByRole("button", { name: /^Shopify webhook/i }).click();
  await button(p, "Next").click();
  await p.locator("#add-source-name").fill("Store");
  const key = p.locator("#add-source-secret");
  assert.equal(await button(p, "Create source").isDisabled(), true);
  assert.equal(await key.getAttribute("aria-describedby"), "add-source-secret-hint");
  assert.match(await p.locator("#add-source-secret-hint").innerText(), /At least 16 characters/);
  await key.fill("too short");
  assert.equal(await button(p, "Create source").isDisabled(), true);
  await key.fill("example-signing-value");
  assert.equal(await button(p, "Create source").isEnabled(), true);
});

test("CSV source selection preserves consent defaults and the text proof requirement", async t => {
  const p = await open(browser);
  t.after(() => p.close());
  await p.route("**/api/studio/csrf", route => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await go(p, "/profiles");
  await button(p, "Import CSV").click();
  const dialog = p.getByRole("dialog");
  const source = dialog.locator("#import-source");
  assert.equal(await source.getByRole("option", { name: "BigQuery" }).count(), 1);
  await source.selectOption({ label: "BigQuery" });
  assert.equal(await dialog.locator("#import-email-consent").inputValue(), "");
  assert.equal(await dialog.locator("#import-sms-consent").inputValue(), "");
  await dialog.locator("#import-file").setInputFiles({
    name: "contacts.csv", mimeType: "text/csv", buffer: Buffer.from("phone,sms_consent\n+12025550134,subscribed"),
  });
  await dialog.getByLabel("Opt-in proof").waitFor();
  const submit = dialog.getByRole("button", { name: /^Import 1 row/ });
  assert.ok(await submit.isDisabled());
  await source.selectOption("custom");
  await dialog.getByLabel("Source name").fill("BigQuery");
  assert.ok(await submit.isDisabled());
  await dialog.getByLabel("Text sender ID").fill("Shop");
  await dialog.getByLabel("Opt-in proof").fill("a".repeat(64));
  assert.ok(await submit.isEnabled());
});

test("Test mode stays visible on both delivery and test tabs", async () => {
  const p = await open(browser);
  for (const tab of ["delivery", "tester"]) {
    await go(p, "/destinations/d1?tab=" + tab);
    await p.getByText("Test mode", { exact: true }).first().waitFor({ timeout: 3000 });
  }
  await p.close();
});

test("Recent events expose delivery states without opening developer details", async () => {
  const p = await open(browser);
  const deliveries = ["blocked_consent", "maybe_delivered", "pending", "delivered"].map(status =>
    ({ destination_id: dest.id, status, attempts: 1, last_error: null }));
  await p.route("**/api/studio/events**", route => route.fulfill({ json: route.request().url().includes("with_cursor") ? snapshot([{ ...event, deliveries }]) : [{ ...event, deliveries }] }));
  await go(p, "/sources/s1?tab=debugger");
  await button(p, "Recent events").click();
  await button(p, "Open Purchase").click();
  const panel = p.getByRole("dialog").locator("aside");
  await panel.getByText("Consent", { exact: true }).first().waitFor({ timeout: 3000 });
  for (const label of ["No consent", "Uncertain", "Waiting", "Accepted means"]) {
    assert.ok((await panel.innerText()).includes(label), label);
  }
  await p.close();
});

test("Stored custom rules open the working JSON editor and explain the disabled fields", async () => {
  const p = await open(browser);
  await p.route("**/api/studio/schemas", route => route.fulfill({ json: {
    tracking_plans: [{ id: "x", name: "Custom rules", status: "active", enforcement_mode: "observe",
      version: 1, rules: { events: { purchase: { custom: true } } } }],
    violations: [], engine_rejections: [], erasures: [],
  } }));
  await go(p, "/schemas?tab=plans");
  await button(p, "Edit").click();
  await p.getByLabel("Raw rules JSON").waitFor({ timeout: 3000 });
  assert.match(await p.locator("main").innerText(), /field editor is read-only/i);
  await p.close();
});

test("A destination with only raw settings opens its editor immediately", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  await go(p, "/destinations/d1?tab=settings");
  await p.locator("summary").filter({ hasText: "For developers" }).click();
  await button(p, "Edit config").click();
  await p.getByLabel("Raw config JSON", { exact: true }).waitFor({ timeout: 3000 });
});

test("Order trace names the waiting service and keeps its sign-in reason", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  await p.route("**/api/studio/**/trace**", route => route.fulfill({ json: {
    order_id: "521", paired_shop: true, verified_purchase: event,
    browser_observations: [{ ...event, event_name: "product_viewed", payload: { properties: { product_name: "moss bowl" } } }],
    refunds: [], engine_rejections: [],
    deliveries: [{ ...event.deliveries[0], destination_name: "Meta", status: "pending",
      last_error: "Sign-in needed", delivered_at: null, match_inputs: [] }],
  } }));
  await go(p, "/debugger?tab=trace&order=521");
  await p.getByText(/Sign-in needed/).first().waitFor({ timeout: 3000 });
  assert.match(await p.locator("main").innerText(), /Meta is waiting/);
  await visible(p, "Meta, waiting");
  await visible(p, "Sign-in needed");
  await visible(p, "Purchase checked with your store");
  assert.match(await p.locator("main").innerText(), /Product viewed, moss bowl/);
});

test("A paused sync keeps its status visible and offers list comparison in More", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  await p.route("**/api/studio/csrf", route => route.fulfill({ json: {
    canWrite: true, csrfToken: "offline", role: { local_role: "operator" },
  } }));
  await p.route("**/api/studio/audiences", route => route.fulfill({ json: {
    audiences: [{ audience_id: "a", name: "Shoppers", graph_usable: true,
      portability_tier: "standard", holdout_pct: 0, created_at: now, updated_at: now }],
    lists: [], journeys: [], cohort_outbox: null,
  } }));
  await p.route("**/api/studio/audience-syncs?view=syncs", route => route.fulfill({ json: {
    outbox: null,
    syncs: [{ sync_id: "s", audience_id: "a", name: "Shoppers", destination_type: "klaviyo_list",
      enabled: false, schedule_minutes: 60, last_synced_at: now, last_generation: 2 }],
  } }));
  await p.route("**/api/studio/audience-syncs/s/klaviyo-membership", route =>
    route.fulfill({ status: 503, json: { error: "temporarily_unavailable" } }));
  await go(p, "/audiences");
  await p.getByRole("tab", { name: /^Syncs/ }).click();
  await visible(p, "Paused");
  assert.equal(await button(p, "Compare list").count(), 0);
  const status = await p.getByText("Paused", { exact: true }).first().boundingBox();
  const action = await button(p, "Resume").boundingBox();
  assert.ok(status.x + status.width <= action.x);
  await button(p, "More for Shoppers").click();
  await button(p, "Compare list").click();
  const dialog = p.getByRole("dialog", { name: "Klaviyo list comparison" });
  await dialog.getByRole("alert").waitFor({ timeout: 3000 });
  assert.match(await dialog.innerText(), /List membership does not grant marketing consent/);
  await button(dialog, "Done").click();
  await dialog.waitFor({ state: "hidden" });
});

test("Mapping summary names the target while the editor preserves its path", async t => {
  const p = await open(browser);
  t.after(() => p.close());
  await go(p, "/destinations/d1?tab=mappings");
  await button(p, "Add field").click();
  const target = p.getByLabel("Destination target field").last();
  await p.getByLabel("Source path or constant").last().fill("properties.amount");
  await target.fill("properties.purchase_total");
  assert.equal(await target.inputValue(), "properties.purchase_total");
  await p.getByText("Purchase total", { exact: true }).first().waitFor({ timeout: 3000 });
});

test("Delivery totals describe request acceptance", async t => {
  const p = await open(browser);
  t.after(() => p.close());
  await p.route("**/api/studio/deliveries?*", route => route.fulfill({ json: {
    deliveries: [
      { id: "request", event_name: "purchase", status: "delivered", attempts: 1, updated_at: now },
      { id: "unanswered", event_name: "refund", status: "maybe_delivered", attempts: 1, updated_at: now },
      { id: "queued", event_name: "signup", status: "pending", attempts: 0, updated_at: now },
    ],
  } }));
  await go(p, "/destinations/d1?tab=delivery");
  await visible(p, "Purchase");
  assert.equal(await p.getByRole("table", { name: "Recent deliveries" }).getByText("Accepted", { exact: true }).count(), 1);
  assert.equal(await p.getByRole("table", { name: "Recent deliveries" }).getByText("Unconfirmed", { exact: true }).count(), 1);
  assert.equal(await p.getByRole("table", { name: "Recent deliveries" }).getByText("Pending", { exact: true }).count(), 1);
  await p.getByText("Accepted, 24 h", { exact: true }).first().waitFor({ timeout: 3000 });
});

for (const [status, expected] of [[200, "No broken rules"], [503, "Rules unavailable"]]) {
  test("Activity rule sample shows " + expected, async t => {
    const p = await open(browser);
    t.after(() => p.close());
    await p.route("**/api/studio/schemas", route => route.fulfill({ status, json: { violations: [] } }));
    await go(p, "/debugger");
    await button(p, "Open Purchase").click();
    const panel = p.getByRole("dialog");
    await panel.getByText(expected, { exact: true }).waitFor({ timeout: 3000 });
    assert.equal(await panel.getByRole("link", { name: "Open event rules" }).count(), 1);
  });
}

test("A blocked first export keeps the fact labels without inventing export details", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  await p.route("**/api/studio/config/export", route =>
    route.fulfill({ status: 409, json: { error: "export_blocked_raw_secret" } }));
  await go(p, "/settings?section=transfer");
  await button(p, "Export settings").click();
  await visible(p, "Save credentials as protected references before exporting.");
  for (const label of ["Made", "Version", "Revision", "Protected references"]) {
    assert.equal(await p.getByText(label, { exact: true }).count(), 1);
  }
  assert.equal(await p.locator("dd").filter({ hasText: "Not known" }).count(), 4);
  assert(await button(p, "Copy").isDisabled());
});

test("The Activity title spans the event panel on desktop", async (t) => {
  const p = await open(browser);
  t.after(() => p.close());
  await p.setViewportSize({ width: 1440, height: 900 });
  await go(p, "/debugger");
  await button(p, "Open Purchase").click();
  const panel = await p.getByRole("dialog").boundingBox();
  const heading = await p.getByRole("heading", { name: "Activity", exact: true }).boundingBox();
  assert.ok(panel.y >= heading.y + heading.height);
});

for (const tab of ["queue", "log"]) {
  test("Phone shows the failure and recovery link in " + tab, async t => {
    const p = await open(browser, 390);
    t.after(() => p.close());
    const failed = { destination_id: dest.id, destination_name: dest.name, event_name: "purchase",
      status: "dead", outcome: "dead", error: "Missing amount", last_error: "Missing amount",
      attempts: 3, updated_at: now, created_at: now };
    await p.route("**/api/studio/deliveries?*", route => route.fulfill({ json: { deliveries: [{ ...failed, id: "1" }] } }));
    await p.route("**/api/studio/log?*", route => route.fulfill({ json: { entries: [{ ...failed, id: 1 }] } }));
    await go(p, "/destinations?tab=" + tab);
    const row = p.getByRole("row").filter({ hasText: "Failed" }).first();
    await row.waitFor();
    assert.match(await row.innerText(), /Missing amount/);
    if (tab === "queue") assert.match(await row.innerText(), /Tries\s*3/);
    const review = row.getByRole("link", { name: "Review connection" });
    assert.ok(await review.isVisible());
    assert.equal(await review.getAttribute("href"), "/destinations/d1?tab=settings");
    assert.equal(await p.locator("details[open]").count(), 0);
  });
}

test("Draft list retry and refresh after an unconfirmed approval only read drafts", async (t) => {
  const p = await open(browser, 390);
  t.after(() => p.close());
  const draft = {
    id: "draft-1", sync_id: "sync-1", status: "pending", is_author: false, can_approve: true,
    draft_version: "a".repeat(64), resource_version: "b".repeat(64), created_at: now,
    before_schedule_minutes: null, proposed_schedule_minutes: 60,
  };
  const syncs = Array.from({ length: 4 }, (_, index) => ({
    id: `sync-${index + 1}`, name: `Profile updates ${index + 1}`, driver: "bigquery", enabled: true,
    klaviyo_test_revision: "b".repeat(64), event_type: "identify", event_name: "identify",
    primary_key_column: "user_id", sync_mode: "upsert", schedule_minutes: 60, default_consent_scope: "analytics",
    query_sql: "SELECT user_id FROM profiles", last_run_at: null, last_run_status: null,
  }));
  let reads = 0;
  let approvals = 0;
  await p.route("**/api/studio/csrf", route => route.fulfill({
    json: { canWrite: true, csrfToken: "offline", role: { local_role: "operator" } },
  }));
  await p.route("**/api/studio/syncs", route => route.fulfill({
    json: { syncs, order_attribution: { rows: [], next_cursor: null }, data_graph: null },
  }));
  await p.route("**/api/studio/syncs/drafts?*", route => route.fulfill(++reads === 1
    ? { status: 503, json: { error: "unavailable" } }
    : { json: { drafts: [draft], next_cursor: null } }));
  await p.route("**/api/studio/syncs/sync-1/drafts/draft-1", route => route.fulfill({ json: draft }));
  await p.route("**/api/studio/syncs/sync-1/drafts/draft-1/approve", route => {
    approvals++;
    return route.fulfill({ status: 500, json: { error: "unavailable" } });
  });
  await go(p, "/syncs");
  await p.route("**/api/studio/syncs/sync-1/drafts?*", route =>
    route.fulfill({ status: 503, json: { error: "unavailable" } }));
  await button(p, "Draft history").press("Enter");
  const history = p.getByRole("region", { name: "Sync drafts for Profile updates 1" });
  const retry = button(history, "Try again");
  await retry.waitFor();
  assert.ok(await history.evaluate(node => node === globalThis.document.activeElement));
  assert.ok(await history.getByRole("alert").evaluate(node => node.getBoundingClientRect().top >= 0));
  assert.ok(await retry.evaluate(node => node.getBoundingClientRect().bottom <= globalThis.innerHeight));
  await p.keyboard.press("Tab");
  await p.keyboard.press("Tab");
  assert.ok(await retry.evaluate(node => node === globalThis.document.activeElement));
  await retry.press("Enter");
  await history.getByRole("alert").waitFor();
  assert.ok(await history.evaluate(node => node === globalThis.document.activeElement));
  await p.setViewportSize({ width: 1440, height: 940 });
  await button(p, "Sync drafts").click();
  const panel = p.getByRole("region", { name: "Sync drafts", exact: true });
  await button(panel, "Try again").waitFor();
  assert.ok(await panel.evaluate(node => node === globalThis.document.activeElement));
  assert.ok(await button(panel, "Try again").evaluate(node => node.getBoundingClientRect().bottom <= globalThis.innerHeight));
  await button(p, "Try again").click();
  await button(p, "Review draft").click();
  await button(p, "Approve change").click();
  await button(p, "Confirm approval").click();
  await p.getByText("Could not confirm this change. Refresh drafts to check the result.").waitFor();
  assert.equal(await button(p, "Try again").count(), 0);
  await button(p, "Refresh drafts").click();
  await button(p, "Review draft").waitFor();
  assert.equal(reads, 3);
  assert.equal(approvals, 1);
});

test("Sensitive fields summarize server classifications outside developer details", async t => {
  const { readDataGraphRow } = await import("../../../packages/server/src/cdp/data-graph.ts");
  const field = (name, sensitivity) => ({ name, sensitivity, valueType: "string", allowed_uses: [] });
  const custom = readDataGraphRow({ version: 3, graph_json: {
    parentModel: "customers",
    models: { customers: {
      name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
      columns: {
        profile_id: { ...field("profile_id", "internal"), valueType: "uuid" },
        mailbox: field("mailbox", "pii"), private_note: field("private_note", "secret"), city: field("city", "public"),
      },
    } },
  } });
  const p = await open(browser);
  t.after(() => p.close());
  let graph = custom;
  await p.route("**/api/studio/syncs", route => route.fulfill({ json: {
    syncs: [], order_attribution: { rows: [], next_cursor: null }, data_graph: graph,
  } }));
  await go(p, "/settings?section=safety");
  const value = p.getByText("Sensitive fields", { exact: true }).locator("..").locator("dd");
  await value.waitFor();
  assert.equal(await value.innerText(), "2 of 4 are personal or secret");
  graph = readDataGraphRow(undefined);
  await go(p, "/settings?section=safety");
  await value.waitFor();
  assert.equal(await value.innerText(), "40 unknown · 0 of 2 are personal or secret");
  graph = { ...custom, graph: { models: {} } };
  await go(p, "/settings?section=safety");
  await value.waitFor();
  assert.equal(await value.innerText(), "Not known");
});

test("Failed contact filter clears previous results and retries the selected channel", async t => {
  const p = await open(browser);
  t.after(() => p.close());
  let attempts = 0;
  await p.route("**/api/studio/suppressions?*", route => {
    const filtered = new URL(route.request().url()).searchParams.get("channel") === "email";
    if (filtered && ++attempts === 1) return route.fulfill({ status: 503, json: { error: "unavailable" } });
    return route.fulfill({ json: { suppressions: [{
      profile_id: "00000000-0000-4000-8000-000000000007", phone: null, source: "support",
      email: filtered ? "filtered@example.invalid" : "previous@example.invalid",
      channel: "email", reason: "Customer request", since: now,
    }], next_cursor: null } });
  });
  await go(p, "/suppressions");
  await visible(p, "previous@example.invalid");
  await button(p, "Email").click();
  await button(p, "Try again").waitFor();
  assert.equal(await p.getByText("previous@example.invalid").count(), 0);
  await button(p, "Try again").click();
  await visible(p, "filtered@example.invalid");
  assert.equal(attempts, 2);
});
