import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { startFixture } from "./stage1-fixtures.mjs";

const tools = createRequire(resolve(process.env.PLAYWRIGHT_DIR ?? ".", "package.json"));
const engine = process.env.STUDIO_BROWSER ?? "chromium";
assert.ok(["chromium", "firefox"].includes(engine));
const output = process.env.STUDIO_EVIDENCE_DIR;

test("Studio imports twice without restoring consent, and only the operator downloads formula-safe CSV", async t => {
  const cleanup = new globalThis.AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const { db, appOrigin, workspaceId, apiBaseUrl, viewerKey, vendor } = await startFixture(cleanup, { cdpEnabled: true });
  const root = "/admin/v1/workspaces/" + workspaceId + "/cdp";
  const post = async (path, body, status) => {
    const res = await db.call("POST", root + path, { admin: true, body });
    assert.equal(res.status, status);
    return res.json;
  };
  await post("/profiles", {
    email: "held@example.test",
    consent: [{ channel: "email", purpose: "marketing", status: "unsubscribed" }],
  }, 201);
  const csv = [
    "email,email_consent,external_id",
    "ready@example.test,subscribed,=1+1",
    "ready@example.test,subscribed,=1+1",
    "invalid,subscribed,",
    "held@example.test,subscribed,",
  ].join("\n");
  const browser = await tools("playwright-core")[engine].launch({ headless: true });
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 940 } });
  page.setDefaultTimeout(45000);
  t.diagnostic(engine + " " + browser.version());
  const button = name => page.getByRole("button", { name, exact: true });
  const errors = [];
  page.on("pageerror", e => { errors.push(e.name); t.diagnostic(e.name); });
  page.on("response", r => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/api/studio/") && r.status() >= 400) t.diagnostic(path + " " + r.status());
  });
  await page.goto(appOrigin + "/profiles");
  for (const pass of [1, 2]) {
    if (pass === 2) await page.reload();
    await page.locator("table tbody tr").first().waitFor();
    await button("Import CSV").click();
    await page.locator("#import-file").setInputFiles({ name: "profiles.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    const result = page.waitForResponse(r => new URL(r.url()).pathname === "/api/studio/profiles/import-csv");
    await button("Import").click();
    const response = await result;
    assert.equal(response.status(), 200);
    const { imported, updated, skipped, skip_counts, warnings, errors } = await response.json();
    assert.deepEqual([imported, updated, skipped], pass === 1 ? [1, 0, 2] : [0, 0, 3]);
    assert.deepEqual(skip_counts, { duplicate: 1, unchanged: pass - 1, refused: 1 });
    assert.deepEqual(errors.map(x => x.row), [3]);
    assert.deepEqual(warnings.map(x => x.row), [4]);
    await page.getByText("Duplicates 1 · Unchanged " + (pass - 1) + " · Refused 1").waitFor();
    if (output) {
      await mkdir(output, { recursive: true });
      await page.screenshot({ path: resolve(output, "csv-import-" + pass + ".png"), animations: "disabled" });
    }
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).last().click();
    t.diagnostic("Pass " + pass + " imported " + imported + ", updated " + updated + ", skipped " + skipped +
      ". One duplicate, one invalid address and one protected opt-out.");
  }
  const consent = async () => {
    const { rows } = await db.pool.query(`
      SELECT l.profile_id, l.status FROM cdp_consent_ledger l
      JOIN cdp_channel_endpoints e USING (workspace_id, profile_id)
      WHERE l.workspace_id=$1 AND l.purpose='marketing' AND l.channel='email' AND e.channel='email'
      ORDER BY e.address_or_token`, [workspaceId]);
    assert.deepEqual(rows.map(row => row.status), ["unsubscribed", "subscribed"]);
    return rows.map(row => row.profile_id);
  };
  const ids = await consent();
  const { list_id } = await post("/lists", { name: "Import review" }, 201);
  await post("/lists/" + list_id + "/members/add", { profile_ids: ids }, 200);
  const headers = { authorization: "Bearer " + viewerKey };
  const lists = apiBaseUrl + root + "/lists";
  assert.equal((await fetch(lists, { headers, redirect: "error" })).status, 200);
  assert.equal((await fetch(lists + "/" + list_id + "/export.csv", { headers, redirect: "error" })).status, 403);
  await page.goto(appOrigin + "/audiences");
  await page.getByRole("tab", { name: "Static lists (1)", exact: true }).click();
  const download = page.waitForEvent("download");
  await button("Export Import review as CSV").click();
  const body = await readFile(await (await download).path(), "utf8");
  const lines = body.trimEnd().split("\r\n");
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.slice(1).map(line => line.split(",")[0]).sort(), ids.toSorted());
  assert.match(body, /ready@example\.test,,'=1\+1,/);
  assert.deepEqual(await consent(), ids);
  assert.deepEqual(errors, []);
  assert.deepEqual(vendor.errors, []);
  t.diagnostic("The viewer could list but not export. The operator downloaded two distinct profiles with formula escaping. Consent was unchanged.");
});
