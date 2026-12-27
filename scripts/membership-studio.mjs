import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { startFixture } from "./stage1-fixtures.mjs";
import { verifyConfigAccess } from "./stage1-surfaces.mjs";
import { connectInspector, denied } from "./stage1-connect.mjs";

// The identity provider is a local directory. Connections uses its real binding
// resolvers, including when the browser still has a previously issued grant.
async function directory(pool, { orgId, storeId, workspaceId, otherOrgId, otherStoreId, otherWorkspaceId }) {
  await pool.query(`CREATE TABLE console_members (
    subject text, org_id text, store_id text, workspace_id uuid NOT NULL, active boolean NOT NULL DEFAULT true,
    PRIMARY KEY (subject, org_id, store_id)
  )`);
  await pool.query(`INSERT INTO console_members (subject, org_id, store_id, workspace_id) VALUES
    ('usr_stage1', $1, $2, $3), ('usr_stage1_readback', $1, $2, $3), ('usr_unrelated', $4, $5, $6)`,
    [orgId, storeId, workspaceId, otherOrgId, otherStoreId, otherWorkspaceId]);
  return {
    async resolveBinding({ subject, orgId, storeId }) {
      const { rows } = await pool.query(`SELECT workspace_id FROM console_members
        WHERE active AND subject = $1 AND org_id = $2 AND store_id = $3`, [subject, orgId, storeId]);
      return rows[0]?.workspace_id ?? null;
    },
    async authorizeOrgScope({ subject, orgId }) {
      const { rows } = await pool.query(`SELECT workspace_id FROM console_members
        WHERE active AND subject = $1 AND org_id = $2`, [subject, orgId]);
      return { allowed: rows.length > 0, allowedTenantIds: rows.map(row => row.workspace_id) };
    },
  };
}

async function openStudio(cleanup) {
  const tools = createRequire(resolve(process.env.PLAYWRIGHT_DIR ?? ".", "package.json"));
  const engine = process.env.STUDIO_BROWSER ?? "chromium";
  assert.ok(["chromium", "firefox"].includes(engine));
  const browser = await tools("playwright-core")[engine].launch({ headless: true });
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(45_000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.name));
  const button = name => page.getByRole("button", { name, exact: true });
  const capture = async name => {
    if (!process.env.STUDIO_EVIDENCE_DIR) return;
    await mkdir(process.env.STUDIO_EVIDENCE_DIR, { recursive: true });
    await page.screenshot({ path: resolve(process.env.STUDIO_EVIDENCE_DIR, name + ".png") });
  };
  return { page, errors, button, capture, browserVersion: engine + " " + browser.version() };
}

test("Keep the selected workspace on reload and stop if its membership changes", { timeout: 150_000 }, async t => {
  const cleanup = new globalThis.AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const allowed = new Set();
  const fixture = await startFixture(cleanup, {
    siblingWorkspace: true, secondWorkspace: true,
    directory: async (_pool, { workspaceId, siblingId }) => {
      allowed.add(workspaceId);
      allowed.add(siblingId);
      return { authorizeOrgScope: ({ subject, orgId }) => ({
        allowed: subject === "usr_stage1" && orgId === "org_stage1", allowedTenantIds: [...allowed],
      }) };
    },
  });
  const { appOrigin, workspaceId, siblingId } = fixture;
  const { page, errors, button, capture } = await openStudio(cleanup);
  const selector = page.getByRole("combobox", { name: "Select workspace" });
  const path = appOrigin + "/api/studio/overview";
  async function overview(action, expected = 200) {
    const [response] = await Promise.all([page.waitForResponse(r => r.url() === path), action()]);
    assert.equal(response.status(), expected);
    return response.json();
  }
  const settings = await overview(() => page.goto(appOrigin + "/settings", { timeout: 120_000 }));
  const context = settings.session_context;
  assert.deepEqual(new Set(context.allowed_workspace_ids), new Set([workspaceId, siblingId]));
  assert.equal(context.workspace_id, workspaceId);
  await selector.waitFor();
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(path, async route => {
    const response = await route.fetch().catch(pending.reject);
    if (!response) return;
    pending.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.getByRole("button", { name: /^Account,/ }).click();
    await page.getByRole("menuitem", { name: "Refresh workspace" }).click();
    await pending.promise;
    await selector.click();
    const changed = await overview(() => page.getByRole("option", { name: siblingId }).click());
    assert.equal(changed.workspace.id, siblingId);
    await page.getByText("partner.example.test", { exact: true }).first().waitFor();
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
  const syncs = page.waitForRequest(r => r.url() === appOrigin + "/api/studio/syncs");
  await page.locator('a[href="/syncs"]:visible').first().click();
  assert.equal(await (await syncs).headerValue("x-workspace-id"), siblingId);
  await button("Sync drafts").waitFor();
  async function checkWorkspaceLabel() {
    await page.getByText("Archway test lab", { exact: true }).first().waitFor();
    const header = page.getByRole("banner");
    assert.equal(await header.getByText("Partner shop", { exact: true }).isVisible(), true,
      "The header must identify the workspace that receives sync changes");
    assert.equal(await header.getByText("Studio test shop", { exact: true }).count(), 0);
  }
  await checkWorkspaceLabel();
  const restored = await overview(() => page.reload());
  assert.equal(restored.workspace.id, siblingId, "Reload silently switched the active workspace");
  await button("New Klaviyo sync").waitFor();
  await checkWorkspaceLabel();
  await capture("workspace-reload");
  await page.goto(appOrigin + "/settings");
  await selector.waitFor();
  allowed.delete(siblingId);
  await overview(() => page.reload(), 403);
  await button("Retry").waitFor();
  assert.equal(await selector.count(), 0);
  assert.equal(await page.getByText("partner.example.test", { exact: true }).count(), 0);
  await overview(() => button("Retry").click(), 403);
  await page.setViewportSize({ width: 390, height: 844 });
  await button("Use default workspace").waitFor();
  await capture("workspace-unavailable");
  const recovered = await overview(() => button("Use default workspace").click());
  assert.equal(recovered.workspace.id, workspaceId);
  await page.getByText("studio.example.test", { exact: true }).first().waitFor();
  assert.equal((await overview(() => page.reload())).workspace.id, workspaceId);
  assert.deepEqual(fixture.vendor.requests, []);
  assert.deepEqual(errors, []);
  t.diagnostic("An overlapping refresh did not change the selected sync workspace. Reload restored it. Only an explicit choice after two denials opened the default.");
});

test("Removing a member while editing a plan stops Studio, API, CLI and MCP access", async t => {
  const cleanup = new globalThis.AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const fixture = await startFixture(cleanup, { secondWorkspace: true, directory });
  const { db, appOrigin, apiBaseUrl, workspaceId, operatorKey, orgKey, readbackKey, otherKey } = fixture;
  const plan = { name: "Cart checks", status: "active", enforcement_mode: "observe",
    rules: { events: {}, allow_unlisted_events: false } };
  const saved = await db.call("PUT", "/admin/v1/workspaces/" + workspaceId + "/tracking-plans", { admin: true, body: plan });
  assert.equal(saved.status, 200);
  const plans = async (key, workspace, status) => {
    const reply = await fetch(apiBaseUrl + "/admin/v1/workspaces/" + workspace + "/tracking-plans", {
      headers: { authorization: "Bearer " + key }, signal: AbortSignal.timeout(15_000), redirect: "error",
    });
    assert.equal(reply.status, status);
    return reply.json();
  };
  await plans(orgKey, workspaceId, 200);
  assert.equal((await plans(otherKey, "unrelated", 200)).tracking_plans.length, 0);
  await plans(otherKey, workspaceId, 403);
  await plans(operatorKey, "unrelated", 403);
  const foreign = await db.call("POST", "/admin/v1/workspaces/unrelated/sources", {
    admin: true, body: { name: "Other shop", kind: "http", environment: "test" },
  });
  assert.equal(foreign.status, 201);
  assert.ok(foreign.json.id);
  const binding = await fetch(apiBaseUrl + "/admin/v1/workspaces/studio/destinations", {
    method: "POST", headers: { authorization: "Bearer " + operatorKey, "content-type": "application/json" },
    body: JSON.stringify({ name: "Review", type: "klaviyo", enabled: false, test_mode: true,
      event_filter: { source_ids: [foreign.json.id] } }),
    signal: AbortSignal.timeout(15_000), redirect: "error",
  });
  assert.equal(binding.status, 400);
  assert.deepEqual(await binding.json(), { error: "invalid_source_ids" });

  const { page, errors, button, capture, browserVersion } = await openStudio(cleanup);
  await page.goto(appOrigin + "/schemas?tab=plans", { timeout: 120_000 });
  async function edit(eventName) {
    await button("Edit plan").click();
    await page.getByRole("tab", { name: "Raw rules JSON" }).click();
    const rules = { ...plan.rules, events: { [eventName]: { properties: {} } } };
    await page.getByRole("textbox", { name: "Raw rules JSON" }).fill(JSON.stringify(rules, null, 2));
    assert.ok(await button("Save plan").isEnabled());
  }
  async function save() {
    const response = page.waitForResponse(r => r.url().endsWith("/api/studio/schemas/plans") && r.request().method() === "PUT");
    await button("Save plan").click();
    return (await response).status();
  }
  await edit("cart_viewed");
  assert.equal(await save(), 200);
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  const original = await plans(readbackKey, workspaceId, 200);
  assert.ok(original.tracking_plans[0].rules.events.cart_viewed);
  const { revision, config } = await verifyConfigAccess(apiBaseUrl, operatorKey);
  assert.equal(config.resources.destinations.length, 0);

  await edit("cart_quote");
  await capture("pending");
  const connect = process.env.ARCHWAY_CONNECT_MODULES && await connectInspector(fixture, operatorKey);
  if (connect) assert.deepEqual((await connect.read("connections_find_retl_syncs")).syncs, []);
  const removed = await db.pool.query(`UPDATE console_members SET active=false
    WHERE subject='usr_stage1' AND workspace_id=$1 AND active`, [workspaceId]);
  assert.equal(removed.rowCount, 1);
  if (connect) {
    await assert.rejects(connect.read("connections_find_retl_syncs"), denied);
    await assert.rejects(connect.client.listTools(), denied);
    const observer = await connectInspector(fixture, readbackKey);
    assert.deepEqual((await observer.read("connections_find_retl_syncs")).syncs, []);
    t.diagnostic("Connect refused both the existing read plan and fresh discovery after removal. The second member retained access.");
  }
  assert.equal(await save(), 403);
  await plans(orgKey, workspaceId, 403);
  await page.getByRole("dialog").getByRole("alert").waitFor();
  await capture("denied");
  const deniedRead = await fetch(appOrigin + "/api/studio/schemas", {
    headers: { authorization: "Bearer " + operatorKey }, signal: AbortSignal.timeout(15_000), redirect: "error",
  });
  assert.equal(deniedRead.status, 403);
  const schemaReads = [];
  page.on("request", request => {
    if (request.url().endsWith("/api/studio/schemas")) schemaReads.push(request.method());
  });
  const reload = page.waitForResponse(r => r.url().endsWith("/api/studio/overview"));
  await page.reload();
  assert.equal((await reload).status(), 403);
  await button("Retry").waitFor();
  const retry = page.waitForResponse(r => r.url().endsWith("/api/studio/overview"));
  await button("Retry").click();
  assert.equal((await retry).status(), 403);
  await button("Retry").waitFor();
  assert.deepEqual(schemaReads, [], "A removed member must not start a workspace read");
  assert.equal(await button("Edit plan").count(), 0);
  await capture("workspace-denied");
  await verifyConfigAccess(apiBaseUrl, operatorKey, { denied: true });
  assert.deepEqual(await plans(readbackKey, workspaceId, 200), original);
  assert.equal((await verifyConfigAccess(apiBaseUrl, readbackKey)).revision, revision);
  assert.equal((await plans(otherKey, "unrelated", 200)).tracking_plans.length, 0);
  assert.deepEqual(errors, []);
  t.diagnostic(browserVersion + " saved the first edit. A source from the second workspace could not bind.");
  t.diagnostic("Removal blocked both store and organization grants. The pending save, reload, API, CLI and MCP returned 403. Owner readback matched.");
});
