// A real Studio session, local issuer, PostgreSQL outbox and an independent list receiver.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { startFixture } from "./stage1-fixtures.mjs";
import { compareListMembership } from "./stage1-surfaces.mjs";

const output = process.env.STUDIO_EVIDENCE_DIR;
const engine = process.env.STUDIO_BROWSER ?? "chromium";
assert.ok(["chromium", "firefox"].includes(engine));
const playwright = createRequire(resolve(process.env.PLAYWRIGHT_DIR ?? ".", "package.json"))("playwright-core");
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const consent = status => ({ channel: "email", purpose: "marketing", status });
const field = (name, valueType = "string") => ({
  name, valueType, sensitivity: "public", allowed_uses: ["segmentation", "external_destination"],
});

async function listReceiver(cleanup) {
  const token = randomUUID();
  const unrelated = Array.from({ length: 99 }, (_, i) => "other-" + i);
  const members = new Set(unrelated);
  const writes = [];
  const path = "/api/lists/TestList/relationships/profiles";
  let reads = 0;
  let hold;
  let unexpected = false;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "https://a.klaviyo.com");
    try {
      assert.equal(url.pathname, path);
      assert.ok(req.headers.authorization === "Klaviyo-API-Key " + token);
      assert.equal(req.headers.revision, "2026-10-15");
      if (req.method === "GET") {
        reads++;
        assert.equal(url.searchParams.get("page[size]"), "100");
        const cursor = url.searchParams.get("page[cursor]");
        assert.ok(cursor === null || cursor === "second");
        if (cursor && hold) {
          const gate = hold;
          hold = undefined;
          gate.started.resolve(res);
          await gate.release.promise;
          if (res.destroyed) return;
        }
        const data = [...members].slice(cursor ? 100 : 0, cursor ? 200 : 100).map(id => ({ type: "profile", id }));
        const next = new URL(url);
        next.searchParams.set("page[cursor]", "second");
        const links = cursor ? { self: url.href } : { self: url.href, next: members.size > 100 ? next.href : null };
        return res.writeHead(200, { "content-type": "application/vnd.api+json" }).end(JSON.stringify({ data, links }));
      }
      assert.ok(req.method === "POST" || req.method === "DELETE");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { data } = JSON.parse(raw);
      assert.ok(data.length > 0 && data.every(row => row.type === "profile" && ["eligible-0", "eligible-1"].includes(row.id)));
      const ids = data.map(row => row.id).sort();
      writes.push({ method: req.method, ids, key: req.headers["idempotency-key"] });
      for (const id of ids) {
        if (req.method === "POST") members.add(id);
        else members.delete(id);
      }
      // Persist the first addition, then lose the acknowledgment.
      if (writes.length === 1) return res.destroy();
      res.writeHead(204).end();
    } catch {
      unexpected = true;
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.defer(() => { server.closeAllConnections(); server.close(); });
  return {
    origin: "http://127.0.0.1:" + server.address().port, token, writes,
    get reads() { return reads; },
    delaySecondPage() {
      hold = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      return { started: hold.started.promise, release: hold.release.resolve };
    },
    check(...eligible) {
      assert.equal(unexpected, false);
      assert.deepEqual(members, new Set([...unrelated, ...eligible]));
    },
  };
}

async function seed(fixture, token) {
  const { db, workspaceId } = fixture;
  const api = async (method, path, body, status = 200) => {
    const res = await db.call(method, "/admin/v1/workspaces/" + workspaceId + "/cdp/" + path, { admin: true, body });
    assert.equal(res.status, status, method + " " + path + " returned " + res.status);
    assert.ok(!res.text.includes(token));
    return res.json;
  };
  await api("PUT", "data-graph", { graph: {
    parentModel: "customers", models: {
      customers: { name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: { profile_id: field("profile_id", "uuid"), tier: field("tier"), klaviyo_id: field("klaviyo_id") } },
    },
  } });
  const profiles = [];
  for (const [i, id] of ["eligible-0", "eligible-1", "denied", "suppressed"].entries()) {
    const profile = await api("POST", "profiles", {
      email: "member" + i + "@example.test", attributes: { tier: "gold", klaviyo_id: id },
      consent: [consent(id === "denied" ? "unsubscribed" : "subscribed")],
    }, 201);
    profiles.push(profile.profile_id);
  }
  await api("PATCH", "profiles/" + profiles[3], { suppressed: true });
  const audience = await api("POST", "audiences", {
    name: "Gold members", ir: { version: "audience-ir/1", workspaceId, parentModel: "customers",
      root: { kind: "property", property: "tier", op: "eq", value: "gold" } },
  }, 201);
  const sync = await api("POST", "audience-syncs", {
    audience_id: audience.audience_id, name: "Gold list", destination_type: "klaviyo_list",
    config: { list_id: "TestList", external_id_field: "klaviyo_id" }, credentials: { token },
  }, 201);
  const materialize = () => api("POST", "materialize", { emit_cohort_events: false });
  await materialize();
  return {
    syncId: sync.sync_id, materialize,
    ledger: async () => (await db.pool.query(
      "SELECT consent_id, status FROM cdp_consent_ledger WHERE workspace_id=$1 ORDER BY consent_id", [workspaceId],
    )).rows,
    withdraw: () => api("POST", "profiles/" + profiles[0] + "/consent", consent("unsubscribed"), 201),
  };
}

test("Compare a Klaviyo list through loss, retry, withdrawal and rollback in Studio", { timeout: 240_000 }, async t => {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  if (output) await mkdir(output, { recursive: true });
  const receiver = await listReceiver(cleanup);
  const fixture = await startFixture(cleanup, { cdpEnabled: true, secondWorkspace: true, cohortOrigin: receiver.origin });
  const { syncId, ledger, materialize, withdraw } = await seed(fixture, receiver.token);
  const initialConsent = await ledger();
  assert.equal(initialConsent.length, 4);
  const browser = await playwright[engine].launch({ headless: true });
  cleanup.defer(() => browser.close());
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(45_000);
  page.on("pageerror", error => errors.push(error.name));
  page.on("request", req => {
    const url = new URL(req.url());
    if (url.origin === receiver.origin || (url.protocol.startsWith("http") && url.hostname !== "127.0.0.1")) {
      errors.push("unexpected browser request");
    }
  });
  page.on("response", response => {
    const route = new URL(response.url()).pathname;
    if (response.status() >= 400 && route.startsWith("/api/studio/")) {
      t.diagnostic(response.request().method() + " " + route + " " + response.status());
    }
  });
  await page.goto(fixture.appOrigin + "/audiences", { timeout: 120_000 });
  await page.getByText("Gold members", { exact: true }).first().waitFor();
  await page.getByRole("tab", { name: "Cohort syncs" }).click();
  await button(page, "Run Gold list now").waitFor();
  assert.equal(receiver.reads, 0);
  assert.equal(await button(page, "Compare list").count(), 1, "The Klaviyo row needs an explicit comparison action");

  const snapshots = [];
  const endpoint = "/api/studio/audience-syncs/" + syncId;
  const waitFor = (method, path) => page.waitForResponse(r =>
    r.request().method() === method && new URL(r.url()).pathname === endpoint + path);
  async function run(delivered, pending = 0) {
    const [response] = await Promise.all([waitFor("POST", "/run"), button(page, "Run Gold list now").click()]);
    assert.equal(response.status(), 200);
    assert.deepEqual(await response.json(), { delivered, pending, dead_letter: 0 });
    const summary = page.getByRole("dialog", { name: "Run summary for Gold list" });
    await button(summary, "Close").last().click();
    await summary.waitFor({ state: "hidden" });
  }
  async function compare(label, expected, matched, pending, { clients = false, duringRead } = {}) {
    const writes = receiver.writes.length;
    const reads = receiver.reads;
    const [response] = await Promise.all([
      waitFor("GET", "/klaviyo-membership"), button(page, "Compare list").click(),
    ]);
    assert.equal(response.status(), 200, label + " membership read");
    assert.match(response.headers()["cache-control"], /no-store/);
    const snapshot = await response.json();
    assert.ok(Number.isFinite(Date.parse(snapshot.checked_at)));
    const observed = 99 + matched;
    const counts = {
      expected, observed, matched, missing: expected - matched, other: 99,
      pages: Math.ceil(observed / 100), pending, dead_letter: 0,
    };
    assert.deepEqual(snapshot, { sync_id: syncId, checked_at: snapshot.checked_at, ...counts });
    assert.equal(receiver.reads - reads, counts.pages);
    const region = page.getByRole("region", { name: "Klaviyo list comparison" });
    await region.waitFor();
    for (const [term, key] of Object.entries({
      Expected: "expected", "On list": "observed", Matched: "matched", Missing: "missing",
      "Other members": "other", Pending: "pending", Failed: "dead_letter",
    })) {
      const value = region.getByText(term, { exact: true });
      await value.waitFor();
      assert.equal((await value.locator("..").locator("dd").innerText()).trim(), String(counts[key]));
    }
    assert.doesNotMatch(await region.innerText(), /TestList|eligible-|other-\d|@example\.test/);
    if (clients) await compareListMembership(fixture, syncId, snapshot);
    assert.equal(receiver.writes.length, writes);
    assert.equal(receiver.reads - reads, counts.pages * (clients ? 4 : 1));
    assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1));
    if (output) await page.screenshot({ path: resolve(output, label + ".png"), animations: "disabled" });
    snapshots.push({ label, ...counts });
    const dialog = page.getByRole("dialog");
    if (duringRead) await duringRead(dialog, region, writes);
    await button(dialog, "Done").click();
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => globalThis.document.activeElement?.textContent?.trim() === "Compare list");
  }

  async function withdrawDuringComparison(dialog, region, writes) {
    const held = receiver.delaySecondPage();
    const changed = waitFor("GET", "/klaviyo-membership");
    try {
      await button(dialog, "Compare again").click();
      await Promise.race([held.started, changed.then(() => assert.fail("Expected a second page before withdrawal"))]);
      assert.equal(await region.locator("dd").count(), 0);
      fixture.advance();
      await withdraw();
      await materialize();
    } finally {
      held.release();
    }
    assert.equal((await changed).status(), 409);
    await region.getByRole("alert").waitFor();
    assert.equal(await region.locator("dd").count(), 0);
    assert.equal(receiver.writes.length, writes);
    if (output) await page.screenshot({ path: resolve(output, "stale-mobile.png"), animations: "disabled" });
    t.diagnostic("Withdrawal during the second page invalidated the open comparison. No old counts or write.");
  }

  await compare("before-run", 2, 0, 2);
  await run(0, 2);
  receiver.check("eligible-0", "eligible-1");
  await compare("lost-acknowledgment", 2, 2, 2, { clients: true });
  assert.equal(receiver.writes.length, 1);
  assert.ok(receiver.writes[0].key);
  const delayed = receiver.delaySecondPage();
  try {
    await button(page, "Compare list").click();
    const socket = await Promise.race([
      delayed.started,
      new Promise((_, reject) => AbortSignal.timeout(8_000).addEventListener("abort", () => reject(new Error("Expected a second page")))),
    ]);
    const closed = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
    await button(page.getByRole("dialog"), "Done").click();
    await closed;
    assert.equal(receiver.writes.length, 1);
    t.diagnostic("Dismissing the comparison cancelled the in-flight provider read.");
  } finally {
    delayed.release();
  }
  fixture.advance();
  await run(2);
  assert.deepEqual(receiver.writes[1], receiver.writes[0]);
  assert.deepEqual(await ledger(), initialConsent);
  await page.setViewportSize({ width: 390, height: 844 });
  await compare("retry-mobile", 2, 2, 0, { duringRead: withdrawDuringComparison });
  await run(1);
  receiver.check("eligible-1");
  const afterWithdrawal = await ledger();
  assert.equal(afterWithdrawal.length, 5);
  await compare("withdrawal-mobile", 1, 1, 0, { clients: true });

  await button(page, "Pause Gold list").click();
  const [pause] = await Promise.all([waitFor("PATCH", ""), button(page, "Pause sync").click()]);
  assert.equal(pause.status(), 200);
  await button(page, "Resume Gold list").waitFor();
  await run(1);
  receiver.check();
  await compare("paused-mobile", 0, 0, 0);
  await page.setViewportSize({ width: 1440, height: 980 });
  await button(page, "Resume Gold list").click();
  await button(page, "Pause Gold list").waitFor();
  await materialize();
  await run(1);
  await materialize();
  await run(0);
  receiver.check("eligible-1");
  await compare("resumed", 1, 1, 0);
  assert.deepEqual(await ledger(), afterWithdrawal);
  assert.deepEqual(receiver.writes.map(w => w.method), ["POST", "POST", "DELETE", "DELETE", "POST"]);
  const reads = receiver.reads;
  const foreign = await fetch(fixture.apiBaseUrl + "/admin/v1/workspaces/studio/cdp/audience-syncs/" + syncId + "/klaviyo-membership", {
    headers: { authorization: "Bearer " + fixture.otherKey }, signal: AbortSignal.timeout(15_000), redirect: "error",
  });
  assert.equal(foreign.status, 403);
  assert.equal(receiver.reads, reads);
  assert.deepEqual(errors, []);
  t.diagnostic(engine + " " + browser.version() + " on loopback. Studio, API, CLI and MCP agreed before retry and after withdrawal.");
  t.diagnostic("99 other members unchanged. Two additions, one retry, two removals, one restoration. No denied or suppressed profile, subscription write or repeat.");
  if (output) await writeFile(resolve(output, "list.json"), JSON.stringify({
    liveProvider: false, snapshots, requests: receiver.writes.map(w => ({ method: w.method, count: w.ids.length })),
  }, null, 2) + "\n");
});
