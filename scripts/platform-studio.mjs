import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { startFixture } from "./stage1-fixtures.mjs";

const tools = createRequire(resolve(process.env.PLAYWRIGHT_DIR ?? ".", "package.json"));
const engine = process.env.STUDIO_BROWSER ?? "chromium";
assert.ok(["chromium", "firefox"].includes(engine));
const output = process.env.STUDIO_EVIDENCE_DIR;

async function seed({ db, workspaceId }) {
  const journey = randomUUID();
  const versions = [randomUUID(), randomUUID()];
  await db.pool.query("INSERT INTO journeys (workspace_id, journey_id, name, status) VALUES ($1,$2,'Welcome trial','active')", [workspaceId, journey]);
  for (const [i, version] of versions.entries()) {
    const graph = { journeyId: journey, versionId: version, versionNum: i + 1, entryNodeId: "split", nodes: [
      { id: "split", type: "random_split", salt: "trial", arms: [
        { key: "variant", weightPct: 50, isHoldout: false, next: null },
        { key: "control", weightPct: 50, isHoldout: true, next: null },
      ] },
    ] };
    await db.pool.query(`INSERT INTO journey_versions (workspace_id, version_id, journey_id, version_num, graph_json, actor_kind, actor_id, published_at)
      VALUES ($1,$2,$3,$4,$5,'admin_api','fixture',now()-interval '45 days')`, [workspaceId, version, journey, i+1, graph]);
    for (const holdout of [true, false]) {
      const profile = randomUUID();
      const run = randomUUID();
      await db.pool.query(`INSERT INTO cdp_profiles (workspace_id,profile_id,created_at)
        VALUES ($1,$2,now()-interval '50 days')`, [workspaceId, profile]);
      await db.pool.query(`INSERT INTO journey_runs (workspace_id,run_id,journey_id,journey_version_id,profile_id,entry_seq,current_node_id,status,created_at)
        VALUES ($1,$2,$3,$4,$5,1,'done','completed',now()-interval '40 days')`, [workspaceId, run, journey, version, profile]);
      await db.pool.query(`INSERT INTO journey_run_steps (workspace_id,run_id,node_id,outcome,detail,executed_at)
        VALUES ($1,$2,'split','random_split',$3,now()-interval '40 days')`,
      [workspaceId, run, { arm: holdout ? "control" : "variant", is_holdout: holdout, bucket: 1 }]);
    }
  }
  return versions;
}

async function capture(page, name) {
  const desktop = page.viewportSize();
  for (const size of [desktop, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1), name + " overflow");
    if (output) {
      await mkdir(output, { recursive: true });
      await page.screenshot({ path: resolve(output, name + "-" + size.width + ".png"), fullPage: true, animations: "disabled" });
    }
  }
  await page.setViewportSize(desktop);
}

test("Studio reviews three exports privately and reads each holdout revision independently", async t => {
  const cleanup = new globalThis.AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const fixture = await startFixture(cleanup, { cdpEnabled: true });
  const versions = await seed(fixture);
  const browser = await tools("playwright-core")[engine].launch({ headless: true });
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 940 }, reducedMotion: "reduce" });
  t.diagnostic(engine + " " + browser.version());
  page.setDefaultTimeout(45000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.name));
  page.on("response", r => {
    const path = new URL(r.url()).pathname;
    if (r.status() >= 400 && path.startsWith("/api/")) t.diagnostic(path + " " + r.status());
  });
  const visible = text => page.getByText(text, { exact: true }).first().waitFor();
  const click = name => page.getByRole("button", { name, exact: true }).first().click();
  await page.goto(fixture.appOrigin + "/migration");
  await click("Review workspace export");
  const leaked = [];
  const sentinel = "fixture-do-not-transmit";
  page.on("request", request => {
    if ([request.url(), request.postData(), ...Object.values(request.headers())].some(value => value?.includes(sentinel))
      || new URL(request.url()).origin !== fixture.appOrigin || request.method() !== "GET") leaked.push(request.method());
  });
  const segment = JSON.parse(await readFile("docs/examples/segment-klaviyo-subscriptions.json", "utf8"));
  segment.data.subscriptions[0].name = sentinel;
  const sync = { id: 40, modelId: 1, destinationId: 2, disabled: true, schedule: { type: "interval" }, configuration: { token: sentinel } };
  const rudder = { sources: [{ id: "1", enabled: true, sourceDefinition: { name: "Javascript" }, destinations: [
    { id: "2", enabled: false, destinationDefinition: { name: "KLAVIYO" }, transformations: [{ code: sentinel }] },
  ] }] };
  const upload = async files => {
    await page.getByLabel("Workspace JSON").setInputFiles(files.map(([name, value]) => ({
      name: name + ".json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)),
    })));
  };
  const list = (key, rows, pagination) => ({ data: { [key]: rows, pagination } });
  const functions = ["functions", list("functions", [{ id: "fn1", code: sentinel }], { current: "first" })];
  const first = ["first", list("destinations", [{ id: "d1", enabled: false }], { current: "first", next: "second", totalEntries: 2 })];
  const second = ["second", list("destinations", [{ id: "d2", enabled: true }], { current: "second", previous: "first", totalEntries: 2 })];
  await upload([second, first, functions]);
  await visible("Unsupported");
  await visible(/Credential required/);
  await visible("Disabled");
  await click("Use as baseline");
  await visible(/Baseline ready/);
  await upload([functions, first, second]);
  await visible("No inventory changes");
  const changed = structuredClone(second);
  changed[1].data.destinations[0].enabled = false;
  await upload([first, changed, functions]);
  await visible("Destination 2 · Enabled → Disabled");
  await upload([first, functions]);
  await visible(/Incomplete or conflicting pages/);
  assert.equal(await page.getByText("Destination 2 · Enabled → Disabled", { exact: true }).count(), 0);
  await upload([first, second, functions]);
  await visible("No inventory changes");
  assert.ok(!(await page.locator("body").innerText()).includes(sentinel));
  await click("Clear baseline");
  t.diagnostic("Segment joined two unordered cursor pages and one function list. Reimport matched, one switch changed, a missing page blocked comparison.");
  let current = "Segment";
  for (const [platform, data, expected] of [
    ["Segment", segment, ["Translated", "Disabled"]],
    ["Hightouch", { hasMore: true, data: [sync] }, ["Sync 1", "Disabled", "Schedule 1", /Incomplete export/]],
    ["RudderStack", rudder, ["Transformation 1", "Unsupported", "Disabled"]],
  ]) {
    if (current !== platform) {
      const field = page.getByLabel("Export platform");
      if (await field.evaluate(el => el.tagName === "SELECT")) await field.selectOption(platform);
      else {
        await field.click();
        await page.getByRole("option", { name: platform, exact: true }).click();
      }
      current = platform;
    }
    await page.getByLabel("Workspace JSON").setInputFiles({ name: "config.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data)) });
    await visible("Export reviewed locally");
    for (const item of expected) await visible(item);
    assert.ok(!(await page.locator("body").innerText()).includes(sentinel));
    await capture(page, platform);
    if (platform === "Hightouch") {
      const pages = [
        ["offset-0", { data: [sync], hasMore: true }],
        ["offset-1", { data: [{ ...sync, id: 41 }], hasMore: false }],
      ];
      await upload(pages);
      await click("Use as baseline");
      await visible(/Baseline ready/);
      await upload(pages.toReversed());
      await visible("No inventory changes");
      await upload([pages[1]]);
      await visible(/Comparison unavailable/);
      assert.equal(await page.getByText("No inventory changes").count(), 0);
    }
    t.diagnostic(platform + " review, disabled intent and privacy passed");
  }
  assert.deepEqual(leaked, []);
  assert.equal(fixture.vendor.requests.length, 0);
  t.diagnostic("No provider calls or off-origin browser requests during export review and comparison.");
  await page.goto(fixture.appOrigin + "/metrics");
  for (const version of versions) {
    await visible("Choose one version to compare.");
    await click(version);
    await visible("Too few profiles");
    await visible("Conversion difference in percentage points");
    await visible(/Withhold activation/);
    await visible(new RegExp("Version " + version));
    assert.equal(await page.getByText("1 included of 1 assigned", { exact: true }).count(), 2);
    await page.getByLabel("Currency").fill("EUR");
    await visible("Net revenue difference per profile in EUR minor units");
    const downloading = page.waitForEvent("download");
    await click("Export summary");
    const download = await downloading;
    const summary = JSON.parse(await readFile(await download.path(), "utf8"));
    assert.deepEqual([summary.experiment.journey_version_id, summary.currency, summary.experiment.status], [version, "EUR", "insufficient_sample"]);
    assert.deepEqual(summary.arms, { treatment: { profiles: 1 }, holdout: { profiles: 1 } });
    assert.deepEqual(summary.experiment.assigned_profiles, { treatment: 1, holdout: 1 });
    assert.ok(Number.isFinite(Date.parse(summary.as_of)));
    assert.doesNotMatch(JSON.stringify(summary), /profile_id|email|customer_id/);
    await capture(page, "holdout");
    await click("Clear selection");
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(fixture.vendor.errors, []);
  t.diagnostic("Two assigned versions separated, profile denominators and currency read back in Studio. No delivery.");
});
