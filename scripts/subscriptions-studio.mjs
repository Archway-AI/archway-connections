import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { startFixture } from "./stage1-fixtures.mjs";
import { subscriptionReceiver } from "./klaviyo-subscription-receiver.mjs";
import { compareSubscriptions, rehearseSubscription } from "./stage1-surfaces.mjs";

const engine = process.env.STUDIO_BROWSER ?? "chromium";
assert.ok(["chromium", "firefox"].includes(engine));
const playwright = createRequire(resolve(process.env.PLAYWRIGHT_DIR ?? ".", "package.json"))("playwright-core");
const output = process.env.STUDIO_EVIDENCE_DIR;
const email = "consent@example.test";
const phone = "+12025550123";
const smsProof = { opt_in_method: "import", sender_id: "studio-test", disclosure_copy_hash: "1".repeat(64) };
const optedIn = channel => ({
  channel, purpose: "marketing", status: "subscribed", ...(channel === "sms" && { tcpa_evidence: smsProof }),
});
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const region = page => page.getByRole("region", { name: "Klaviyo subscriptions" });
const group = (page, channel) => region(page).getByRole("group", { name: channel, exact: true });

async function step(page, name, status = 200) {
  const method = name === "Check status" ? "GET" : "POST";
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/klaviyo-subscriptions") && r.request().method() === method),
    button(region(page), name).click(),
  ]);
  assert.equal(response.status(), status);
  if (status !== 200) return;
  const result = await response.json();
  assert.equal(result.test_mode, true);
  assert.equal(result.channels.length, 2);
  assert.ok(!JSON.stringify(result).includes(email) && !JSON.stringify(result).includes(phone));
  for (const row of result.channels) {
    const label = row.state[0].toUpperCase() + row.state.slice(1);
    await group(page, row.channel === "email" ? "Email" : "SMS").getByText(label, { exact: true }).waitFor();
  }
  return result;
}

async function capture(page, name) {
  const card = region(page);
  await card.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
  assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
  if (output) await card.screenshot({ path: resolve(output, name + ".png"), animations: "disabled" });
}

test("Studio reconciles independent email and SMS test jobs after delay, withdrawal and a lost acknowledgement", {
  timeout: 300_000,
}, async t => {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  if (output) await mkdir(output, { recursive: true });
  const receiver = await subscriptionReceiver(cleanup);
  receiver.add("01TESTPROFILE", email, phone);
  const fixture = await startFixture(cleanup, { cdpEnabled: true, secondWorkspace: true, subscriptionOrigin: receiver.origin });
  const { db, appOrigin, workspaceId, advance, vendor } = fixture;
  const root = "/admin/v1/workspaces/" + workspaceId + "/cdp/profiles";
  const admin = async (suffix, body) => {
    const res = await db.call("POST", root + suffix, { admin: true, body });
    assert.equal(res.status, 201);
    return res.json;
  };
  const { profile_id: id } = await admin("", { email, phone, consent: [optedIn("email"), optedIn("sms")] });
  const record = async (channel, status, purpose = "marketing") => {
    advance();
    await admin("/" + id + "/consent", { ...optedIn(channel), status, purpose });
  };
  const ledger = async () => (await db.pool.query(
    "SELECT consent_id,channel,status FROM cdp_consent_ledger WHERE workspace_id = $1 AND profile_id = $2 ORDER BY consent_id",
    [workspaceId, id],
  )).rows;
  const before = await ledger();
  assert.equal(before.length, 2);
  const browser = await playwright[engine].launch({ headless: true });
  cleanup.defer(() => browser.close());
  t.diagnostic(engine + " " + browser.version() + ", synthetic Console users, local PostgreSQL and HTTP receiver");
  const errors = [];
  const open = async width => {
    const page = await browser.newPage({ viewport: { width, height: 910 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(45_000);
    page.on("pageerror", error => errors.push(error.name));
    page.on("request", req => {
      const url = new URL(req.url());
      if (url.origin === receiver.origin || (url.protocol.startsWith("http") && url.hostname !== "127.0.0.1")) {
        errors.push("unexpected browser request");
      }
    });
    await page.goto(appOrigin + "/profiles/" + id, { timeout: 120_000 });
    await button(region(page), "Check status").waitFor();
    return page;
  };
  const page = await open(1440);
  const checks = [];
  async function check(label, local, remote) {
    const result = await step(page, "Check status");
    assert.deepEqual(result.channels.map(row => row.state), local);
    const observed = await receiver.read(email);
    assert.deepEqual(observed, remote);
    checks.push({ label, states: local, readback: observed, requests: receiver.receipts.length });
    return result;
  }
  const neither = ["NEVER_SUBSCRIBED", "NEVER_SUBSCRIBED"];
  const ready = await check("Separate explicit grants", ["ready", "ready"], neither);
  await compareSubscriptions(fixture, id, ready);
  await capture(page, "ready");

  fixture.nextViewerLogin();
  const viewer = await open(390);
  await step(viewer, "Check status");
  assert.equal(await region(viewer).getByRole("button").count(), 1);
  await capture(viewer, "viewer");
  await viewer.close();
  await button(region(page), "Subscribe email").click();
  await button(region(page), "Go back").click();
  assert.equal(receiver.receipts.length, 0);

  // A changed grant cannot be replayed through the old confirmation.
  await button(region(page), "Subscribe email").click();
  await record("email", "unsubscribed");
  await step(page, "Confirm subscription", 409);
  await region(page).getByRole("alert").waitFor();
  await capture(page, "stale");
  assert.equal(receiver.receipts.length, 0);
  await record("email", "subscribed");
  await check("New grant after stale review", ["ready", "ready"], neither);

  await button(region(page), "Subscribe email").click();
  await record("email", "suppressed", "transactional");
  await step(page, "Confirm subscription", 409);
  await region(page).getByRole("alert").waitFor();
  const blocked = await check("Email suppression protects all purposes", ["blocked", "ready"], neither);
  assert.equal(blocked.channels[0].reason, "suppressed");
  await compareSubscriptions(fixture, id, blocked);
  await capture(page, "suppressed");
  await record("email", "unsubscribed", "transactional");
  await check("Explicit marketing consent remains separate", ["ready", "ready"], neither);
  assert.equal(receiver.receipts.length, 0);
  const granted = await ledger();
  await button(region(page), "Subscribe email").click();
  await step(page, "Confirm subscription");
  await page.reload();
  await check("Accepted but not applied", ["pending", "ready"], neither);
  assert.equal(await group(page, "Email").getByRole("button").count(), 0);
  await capture(page, "pending");
  receiver.settle("email", "SUBSCRIBED");
  const emailOnly = ["SUBSCRIBED", "NEVER_SUBSCRIBED"];
  await check("Only email applied", ["matched", "ready"], emailOnly);

  await page.setViewportSize({ width: 390, height: 844 });
  await button(region(page), "Subscribe SMS").click();
  receiver.loseReply();
  await step(page, "Confirm subscription");
  await check("Lost SMS acknowledgement", ["matched", "uncertain"], emailOnly);
  await capture(page, "uncertain-mobile");
  assert.deepEqual(await ledger(), granted);
  await record("sms", "unsubscribed");
  await page.reload();
  await check("Withdrawal while SMS grant is outstanding", ["matched", "uncertain"], emailOnly);
  assert.equal(receiver.receipts.length, 2);
  receiver.settle("sms", "SUBSCRIBED");
  await check("Late SMS grant requires withdrawal", ["matched", "ready"], ["SUBSCRIBED", "SUBSCRIBED"]);
  await button(region(page), "Unsubscribe SMS").click();
  await capture(page, "withdraw-mobile");
  await step(page, "Confirm unsubscribe");
  receiver.settle("sms", "UNSUBSCRIBED");
  const withdrawn = ["SUBSCRIBED", "UNSUBSCRIBED"];
  await check("Only SMS withdrawn", ["matched", "matched"], withdrawn);
  await record("email", "unsubscribed");
  await check("Email withdrawal requested", ["ready", "matched"], withdrawn);
  await button(region(page), "Unsubscribe email").click();
  await step(page, "Confirm unsubscribe");
  await record("email", "subscribed");
  const inFlight = await check("A new grant cannot hide a pending withdrawal", ["pending", "matched"], withdrawn);
  await compareSubscriptions(fixture, id, inFlight);
  assert.equal(await group(page, "Email").getByRole("button").count(), 0);
  receiver.settle("email", "UNSUBSCRIBED");
  const stopped = ["UNSUBSCRIBED", "UNSUBSCRIBED"];
  await check("Later local grant cannot clear provider opt-out", ["blocked", "matched"], stopped);
  assert.equal(await group(page, "Email").getByRole("button").count(), 0);
  await capture(page, "blocked-mobile");
  await record("email", "unsubscribed");
  const final = await check("Both channels withdrawn", ["matched", "matched"], stopped);
  await compareSubscriptions(fixture, id, final);
  await capture(page, "matched-mobile");
  assert.equal(receiver.receipts.length, 4);
  const current = await ledger();
  assert.equal(current.length, before.length + 8);
  t.diagnostic("Rejected stale confirmation, confirmed two grants and two withdrawals separately. No SMS retry after a lost reply.");

  const second = "second@example.test";
  receiver.add("02TESTPROFILE", second, "+12025550124");
  const profile = await admin("", { email: second, consent: [optedIn("email")] });
  const view = async () => {
    const res = await fetch(fixture.apiBaseUrl + root + "/" + profile.profile_id + "/klaviyo-subscriptions", {
      headers: { authorization: "Bearer " + fixture.operatorKey }, redirect: "error", signal: AbortSignal.timeout(10000),
    });
    assert.equal(res.status, 200);
    return (await res.json()).channels.find(row => row.channel === "email");
  };
  await rehearseSubscription(fixture, profile.profile_id, await view(), true);
  receiver.settle("email", "SUBSCRIBED");
  assert.equal((await view()).state, "matched");
  advance();
  await admin("/" + profile.profile_id + "/consent", { channel: "email", status: "unsubscribed" });
  await rehearseSubscription(fixture, profile.profile_id, await view(), false);
  receiver.settle("email", "UNSUBSCRIBED");
  assert.equal((await view()).state, "matched");
  assert.deepEqual(await receiver.read(second), ["UNSUBSCRIBED", "NEVER_SUBSCRIBED"]);
  assert.deepEqual(await receiver.read(email), stopped);
  assert.deepEqual(await ledger(), current);
  assert.deepEqual(errors, []);
  assert.deepEqual(vendor.errors, []);
  assert.equal(vendor.requests.length, 0);
  receiver.verify();
  assert.equal(receiver.receipts.length, 6);
  t.diagnostic("Studio, owner API, CLI and MCP agreed. A second profile changed only through explicit CLI and MCP approvals. Viewer could not submit.");
  if (output) await writeFile(resolve(output, "subscriptions.json"), JSON.stringify({
    transport: "loopback-http", liveProvider: false, receipts: receiver.receipts, checks,
  }, null, 2) + "\n");
});
