import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { startFixture } from "./stage1-fixtures.mjs";
import { seedJourney } from "./studio-journey.mjs";

const tools = createRequire(resolve(process.env.PLAYWRIGHT_DIR ?? ".", "package.json"));
const engine = process.env.STUDIO_BROWSER ?? "chromium";
assert.ok(["chromium", "firefox"].includes(engine));
const output = process.env.STUDIO_EVIDENCE_DIR;

test("Journey lift reconciles each arm with its export as verified orders and refunds arrive late", async t => {
  const cleanup = new globalThis.AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const { appOrigin, db, workspaceId, vendor, advance } = await startFixture(cleanup, { cdpEnabled: true });
  const { journey, publish, assign } = await seedJourney({ db, workspaceId });
  const version = await publish(1);
  const event = async (profile, order, value, { refund, days = 25, currency = "USD", trust = 2 } = {}) => {
    await db.pool.query(`INSERT INTO cdp_events (workspace_id,event_id,profile_id,event_name,effective_at,properties,source_trust)
      VALUES ($1,$2,$3,$4,now()-make_interval(days => $5),$6,$7)`,
    [workspaceId, randomUUID(), profile, refund ? "refund" : "purchase", days,
      { order_id: order, value_minor: value, currency, refund_id: refund }, trust]);
  };
  const first = await assign(version, { holdout: false });
  const second = await assign(version, { holdout: false });
  const excluded = await assign(version, { holdout: false, suppressed: true });
  await assign(version, { holdout: true, suppressed: true });
  await event(excluded, "suppressed", 9900);
  await event(first, "browser", 1000, { trust: 1 });
  await event(first, "euro", 700, { currency: "EUR" });
  await event(first, "outside", 1800, { days: 5 });

  const browser = await tools("playwright-core")[engine].launch({ headless: true });
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", locale: "en-US" });
  page.setDefaultTimeout(45_000);
  const errors = [];
  page.on("pageerror", err => errors.push(err.name));
  page.on("request", request => {
    const url = new URL(request.url());
    const fixtureLogin = url.hostname === "127.0.0.1" && url.pathname === "/authorize" && request.method() === "GET";
    if (url.origin !== appOrigin && !fixtureLogin) errors.push("Unexpected off-origin request");
  });
  const button = name => page.getByRole("button", { name, exact: true });
  await page.goto(appOrigin + "/metrics");
  let last = 0;
  async function check(name, treatment, holdout) {
    if (last) {
      advance();
      await button("Reload lift").click();
    }
    await button("Export summary").waitFor();
    const downloading = page.waitForEvent("download");
    await button("Export summary").click();
    const download = await downloading;
    const raw = await readFile(await download.path(), "utf8");
    const summary = JSON.parse(raw);
    assert.equal(summary.journey_id, journey);
    assert.equal(summary.experiment.journey_version_id, version);
    assert.equal(summary.split_node_id, "split");
    assert.equal(summary.window_days, 30);
    assert.equal(summary.currency, "USD");
    assert.ok(Date.parse(summary.as_of) > last);
    last = Date.parse(summary.as_of);
    assert.equal(summary.experiment.incomplete_profiles, holdout.profiles ? 1 : 0);
    assert.deepEqual(summary.excluded_profiles, { suppressed: 2, erased: 0 });
    assert.deepEqual(summary.experiment.assigned_profiles, { treatment: 3, holdout: holdout.profiles + 1 });
    assert.doesNotMatch(raw, /profile_id|email|customer_id|order_id/);
    const result = page.getByRole("region", { name: "Journey results" });
    await result.getByText("As of " + summary.as_of, { exact: true }).waitFor();
    const report = await result.innerText();
    assert.ok(report.includes("Excluded 2 suppressed and 0 erased"));
    assert.ok(report.includes("Open observation windows · " + summary.experiment.incomplete_profiles));
    assert.ok(report.includes(version));
    const bars = [];
    for (const [arm, label, expected] of [["treatment", "Treatment", treatment], ["holdout", "Holdout", holdout]]) {
      const { profiles, converters, gross, refunds } = expected;
      const net = gross - refunds;
      const rate = profiles ? converters / profiles : null;
      assert.deepEqual(summary.arms[arm], {
        profiles, converters, conversion_rate: rate, gross_revenue_minor: gross, refunds_minor: refunds,
        net_revenue_minor: net, net_revenue_per_user_minor: profiles ? net / profiles : null,
      });
      const group = result.getByRole("group", { name: label });
      const text = await group.innerText();
      assert.ok(text.includes(profiles + " included of " + (profiles + 1) + " assigned"));
      if (profiles) {
        assert.ok(text.includes(converters + " of " + profiles + " converted (" + rate * 100 + "%)"));
        const meter = group.getByRole("meter");
        assert.equal(await meter.getAttribute("aria-valuenow"), String(converters));
        assert.equal(await meter.getAttribute("aria-valuemax"), String(profiles));
        bars.push({ meter, rate });
        for (const [key, value] of [["Gross", gross], ["Refunds", refunds], ["Net", net], ["Net per profile", net / profiles]]) {
          assert.equal(await group.getByText(key, { exact: true }).evaluate(el => el.nextElementSibling.textContent), value.toLocaleString("en-US"));
        }
      } else {
        assert.ok(text.includes("No included profiles"));
        assert.doesNotMatch(text, /0%/);
        assert.equal(await group.getByRole("meter").count(), 0);
      }
    }
    const delta = holdout.profiles ? treatment.converters / treatment.profiles - holdout.converters / holdout.profiles : null;
    const amount = holdout.profiles ? (treatment.gross - treatment.refunds) / treatment.profiles - holdout.gross / holdout.profiles : null;
    assert.equal(summary.conversion.absolute_lift, delta);
    assert.equal(summary.net_revenue_per_user.absolute_lift_minor, amount);
    const decimal = n => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
    for (const [label, value, interval, scale] of [
      ["Conversion difference in percentage points", delta, summary.conversion.ci95, 100],
      ["Net revenue difference per profile in USD minor units", amount, summary.net_revenue_per_user.ci95_minor, 1],
    ]) {
      const displayed = await result.getByText(label, { exact: true }).evaluate(el => el.nextElementSibling.textContent);
      assert.equal(displayed, value === null ? "Unavailable · Interval unavailable" :
        decimal(value * scale) + " · 95% interval " + interval.map(n => decimal(n * scale)).join(" to "));
    }
    if (output) {
      await mkdir(output, { recursive: true });
      await writeFile(resolve(output, name + ".json"), raw);
    }
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1024 });
      await result.evaluate(el => el.scrollIntoView({ block: "center" }));
      assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1));
      for (const { meter, rate } of bars) {
        const fraction = await meter.evaluate(el => el.firstElementChild.getBoundingClientRect().width / el.getBoundingClientRect().width);
        assert.ok(Math.abs(fraction - rate) < 0.001);
      }
      if (output) await result.screenshot({ path: resolve(output, name + "-" + width + ".png"), animations: "disabled" });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    t.diagnostic(name + " matched downloaded counts, bar widths, net revenue and both differences at " + summary.as_of);
  }

  await check("before", { profiles: 2, converters: 0, gross: 0, refunds: 0 }, { profiles: 0, converters: 0, gross: 0, refunds: 0 });
  const control = await assign(version, { holdout: true });
  await assign(version, { holdout: true, days: 1 });
  await event(first, "first", 5000);
  await event(first, "first", 5000);
  await event(second, "second", 2000);
  await event(control, "control", 1000);
  const holdout = { profiles: 2, converters: 1, gross: 1000, refunds: 0 };
  await check("orders", { profiles: 2, converters: 2, gross: 7000, refunds: 0 }, holdout);
  await event(first, "first", 1500, { refund: "partial", days: 20 });
  await event(first, "first", 1500, { refund: "partial", days: 19 });
  await event(second, "second", 2000, { refund: "full", days: 20 });
  await check("refunds", { profiles: 2, converters: 1, gross: 7000, refunds: 3500 }, holdout);
  assert.deepEqual(errors, []);
  assert.deepEqual(vendor.requests, []);
  assert.deepEqual(vendor.errors, []);
  t.diagnostic(engine + " " + browser.version() + " used PostgreSQL and local Studio only.");
});
