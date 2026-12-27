import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { computeConnectionsConfigV1Hash } from "@archwayai/connections-sdk";

function run(env, entry, args, { input = "", denied = false } = {}) {
  const path = fileURLToPath(new URL("../packages/mcp/dist/" + entry + "-main.js", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [path, ...args], { env, timeout: 20_000 }, (error, stdout, stderr) => {
      if (denied) {
        if (error?.code === 1 && !stdout.trim()) return resolve(stderr);
        return reject(new Error(entry + " expected a denied request without config output"));
      }
      if (error) {
        const action = entry === "cli" ? args.slice(0, 2).join(" ") : "tools/call";
        const status = stderr.match(/HTTP [45]\d\d|"(?:code|status)"\s*:\s*(?:"[A-Z_]+"|[45]\d\d)/)?.[0] ?? "exit " + error.code;
        return reject(new Error(entry + " " + action + " failed (" + status + ")"));
      }
      resolve(stdout);
    });
    child.stdin.on("error", () => reject(new Error(entry + " input failed")));
    child.stdin.end(input);
  });
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    assert.fail("Invalid JSON in Stage 1 config readback");
  }
}

async function callMcp(env, name, parameters) {
  const protocolVersion = "2025-03-26";
  const input = [
    { id: 1, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "stage1", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: { name, arguments: { workspace: "studio", ...parameters } } },
  ].map(message => JSON.stringify({ jsonrpc: "2.0", ...message })).join("\n");
  const output = await run(env, "mcp", [], { input: input + "\n" });
  const replies = output.trim().split("\n").map(parse);
  assert.ok(replies.length === 2 && replies[0].id === 1 && replies[0].result?.protocolVersion === protocolVersion);
  assert.equal(replies[1].id, 2);
  return replies[1].result;
}

async function readMcp(env, name = "connections_config_export", parameters = {}) {
  const result = await callMcp(env, name, parameters);
  assert.ok(result?.structuredContent && !result.isError, "MCP readback failed for " + name);
  assert.ok(isDeepStrictEqual(result.structuredContent, parse(result.content[0].text)), "MCP text and structured exports disagree");
  return result.structuredContent;
}

export async function verifyConfigAccess(apiBaseUrl, operatorKey, { denied = false } = {}) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && operatorKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: operatorKey };
  const [api, cli, mcp] = await Promise.all([
    fetch(apiBaseUrl + "/v1/config/export", {
      headers: { authorization: "Bearer " + operatorKey, "x-archway-workspace": "studio" },
      signal: AbortSignal.timeout(15_000), redirect: "error",
    }),
    run(env, "cli", ["config", "export", "studio", "--json"], { denied }),
    callMcp(env, "connections_config_export", {}),
  ]);
  if (!denied) {
    assert.equal(api.status, 200);
    const config = await api.json();
    assert.ok(config.revision && config.config);
    assert.ok(isDeepStrictEqual(config, parse(cli)), "CLI and owner API exports disagree");
    assert.ok(!mcp.isError && isDeepStrictEqual(config, mcp.structuredContent), "MCP and owner API exports disagree");
    assert.ok(isDeepStrictEqual(config, parse(mcp.content[0].text)), "MCP text and structured exports disagree");
    return config;
  }
  assert.equal(api.status, 403);
  assert.deepEqual(await api.json(), { error: "forbidden" });
  assert.equal(parse(cli).error.status, 403);
  assert.equal(mcp.isError, true);
  assert.match(parse(mcp.content[0].text).error, /Admin API HTTP 403/);
  assert.equal(mcp.structuredContent, undefined);
}

export async function verifyDiagnosis({ apiBaseUrl, viewerKey, readbackKey }, id) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && viewerKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: viewerKey };
  const headers = { authorization: "Bearer " + viewerKey };
  const base = apiBaseUrl + "/admin/v1/workspaces/";
  const path = "/retl/syncs/" + id;
  for (const [method, url] of [
    ["GET", base + "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" + path + "/diagnosis"],
    ["PATCH", base + "studio" + path],
  ]) {
    const res = await fetch(url, { method, headers, redirect: "error", signal: AbortSignal.timeout(15000) });
    assert.equal(res.status, 403, "Viewer may only read the authorized workspace");
    await res.body?.cancel();
  }
  const [cli, mcp] = await Promise.all([
    run(env, "cli", ["retl", "explain", "studio", id, "--json"]),
    readMcp({ ...env, CONNECTIONS_MCP_REVIEW_SYNC_ID: id }, "connections_explain_retl_sync", { sync_id: id }),
  ]);
  assert.deepEqual(parse(cli), mcp);
  assert.deepEqual([mcp.current.rows_scanned, mcp.previous.rows_scanned, mcp.change.events_accepted], [101, 100, 2]);
  assert.equal(mcp.source, "retl_syncs.last_run_summary");
  assert.equal(mcp.as_of, mcp.current.as_of);
  assert.ok(Number.isFinite(Date.parse(mcp.as_of)));
  assert.match(mcp.finding, /2 more events accepted/);
  assert.equal(mcp.activation_allowed, false);
  const ownerSnapshot = async () => {
    const response = await fetch(base + "studio/retl/syncs", {
      headers: { authorization: "Bearer " + readbackKey }, redirect: "error", signal: AbortSignal.timeout(15000),
    });
    assert.ok(response.ok);
    const row = (await response.json()).find(sync => sync.id === id);
    assert.ok(row.column_mapping.first_name && row.column_mapping.email && row.column_mapping.consent_scope);
    return row.klaviyo_test_revision;
  };
  const revision = await ownerSnapshot();
  assert.ok(revision);
  assert.deepEqual(mcp.mapping_draft, {
    status: "review_required", base_revision: revision,
    diff: ["first_name", "last_name", "city", "region", "postal_code", "country"]
      .map(field => ({ op: "remove", path: "/column_mapping/" + field })),
  });
  const denied = await callMcp({ ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" },
    "connections_run_retl_sync", { sync_id: id, confirm: true });
  assert.equal(denied?.isError, true);
  assert.match(parse(denied.content[0].text).error, /Admin API HTTP 403/);
  assert.equal(await ownerSnapshot(), revision);
  assert.doesNotMatch(cli, /warehouse_profiles|test_warehouse|query_sql|example\.test/);
}

export async function verifyRunHistory({ apiBaseUrl, viewerKey }, syncId, cancelled, recovered) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && viewerKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: viewerKey };
  const base = apiBaseUrl + "/admin/v1/workspaces/studio/retl/syncs/" + syncId + "/runs";
  async function compare(path, args, tool, input) {
    const [api, cli, mcp] = await Promise.all([
      fetch(base + path, {
        headers: { authorization: "Bearer " + viewerKey }, redirect: "error", signal: AbortSignal.timeout(15_000),
      }),
      run(env, "cli", ["retl", ...args, "--json"]),
      readMcp(env, tool, { sync_id: syncId, ...input }),
    ]);
    assert.equal(api.status, 200);
    const result = await api.json();
    assert.ok(isDeepStrictEqual(result, parse(cli)) && isDeepStrictEqual(result, mcp), "Run history surfaces disagree");
    assert.doesNotMatch(cli, /lease_token|running_token|warehouse_profiles|test_warehouse|query_sql|example\.test|active-job|jobReference/);
    return result;
  }
  const page = await compare("?limit=10", ["history", "studio", syncId, "--limit", "10"],
    "connections_list_retl_runs", { limit: 10 });
  assert.equal(page.runs.length, 10);
  assert.ok(page.next_cursor);
  const older = await compare("?limit=10&cursor=" + encodeURIComponent(page.next_cursor),
    ["history", "studio", syncId, "--limit", "10", "--cursor", page.next_cursor],
    "connections_list_retl_runs", { limit: 10, cursor: page.next_cursor });
  assert.equal(older.next_cursor, null);
  const attempts = [...page.runs, ...older.runs];
  assert.equal(new Set(attempts.map(row => row.id)).size, attempts.length);
  assert.deepEqual(attempts.map(row => row.status), [...Array(10).fill("completed"), "cancelled"]);
  assert.equal(attempts[0].trigger, "scheduled");
  assert.deepEqual(attempts.at(-1), cancelled);
  assert.equal(attempts[9].summary.queued_for_test, recovered.queued_for_test);
  assert.equal(attempts[9].summary.updated, 1);
  const detail = await compare("/" + cancelled.id, ["status", "studio", syncId, cancelled.id],
    "connections_get_retl_run", { run_id: cancelled.id });
  assert.deepEqual(detail, cancelled);
  const denied = await callMcp({ ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" },
    "connections_cancel_retl_run", { sync_id: syncId, run_id: cancelled.id, confirm: true });
  assert.equal(denied?.isError, true);
  assert.match(parse(denied.content[0].text).error, /Admin API HTTP 403/);
  return attempts;
}

// Use two different fixture identities. The credentials only authorize this loopback test workspace.
export async function restoreSchedule({ apiBaseUrl, operatorKey, readbackKey }, syncId) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && operatorKey && readbackKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const author = { ...env, CONNECTIONS_ADMIN_KEY: operatorKey };
  const reviewer = { ...env, CONNECTIONS_ADMIN_KEY: readbackKey };
  const res = await fetch(apiBaseUrl + "/admin/v1/workspaces/studio/retl/syncs", {
    headers: { authorization: "Bearer " + operatorKey }, redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  assert.equal(res.status, 200);
  const sync = (await res.json()).find(s => s.id === syncId);
  assert.equal(sync.schedule_minutes, 15);
  const args = ["retl", "propose", "studio", syncId, "--schedule-minutes", "60", "--revision", sync.klaviyo_test_revision, "--json"];
  const preview = parse(await run(author, "cli", args));
  assert.equal(preview.status, "proposal_required");
  const proposed = parse(await run(author, "cli", [...args, "--confirm"]));
  assert.equal(proposed.status, "executed");
  const target = { sync_id: syncId, draft_id: proposed.draft.id };
  const draft = await readMcp(reviewer, "connections_get_retl_draft", target);
  assert.deepEqual([draft.status, draft.before_schedule_minutes, draft.proposed_schedule_minutes, draft.can_approve],
    ["pending", 15, 60, true]);
  const input = { ...target, resource_version: draft.resource_version, draft_version: draft.draft_version };
  const action = "connections_approve_retl_draft";
  const card = await callMcp(reviewer, action, input);
  assert.equal(card.structuredContent.status, "proposal_required");
  const approved = await callMcp(reviewer, action, { ...input, confirm: true });
  assert.equal(approved.structuredContent.status, "executed");
  const saved = await readMcp(reviewer, "connections_get_retl_draft", target);
  assert.deepEqual(approved.structuredContent.draft, saved);
  assert.deepEqual([saved.status, saved.current_schedule_minutes], ["approved", 60]);
  return saved;
}

export async function restoreFirstName({ apiBaseUrl, operatorKey, readbackKey }, syncId, before = null) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && operatorKey && readbackKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const author = { ...env, CONNECTIONS_ADMIN_KEY: operatorKey };
  const reviewer = { ...env, CONNECTIONS_ADMIN_KEY: readbackKey };
  const res = await fetch(apiBaseUrl + "/admin/v1/workspaces/studio/retl/syncs", {
    headers: { authorization: "Bearer " + operatorKey }, redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  assert.equal(res.status, 200);
  const sync = (await res.json()).find(s => s.id === syncId);
  if (before === null) assert.ok(!("first_name" in sync.column_mapping));
  else assert.equal(sync.column_mapping.first_name, before);
  const args = ["retl", "propose-mapping", "studio", syncId, "--revision", sync.klaviyo_test_revision,
    "--field", "first_name", "--column", "first_name", "--json"];
  assert.equal(parse(await run(author, "cli", args)).status, "proposal_required");
  const submitted = parse(await run(author, "cli", [...args, "--confirm"]));
  assert.equal(submitted.status, "executed");
  const target = { sync_id: syncId, draft_id: submitted.draft.id };
  const read = () => readMcp(reviewer, "connections_get_retl_draft", target);
  const draft = await read();
  assert.ok(draft.can_approve && draft.status === "pending");
  assert.deepEqual(draft.mapping_change, { field: "first_name", before, after: "first_name", current: before });
  const versions = { ...target, draft_version: draft.draft_version, resource_version: draft.resource_version };
  const action = "connections_approve_retl_draft";
  const denied = await callMcp(reviewer, action, { ...versions, confirm: true });
  assert.equal(denied?.isError, true, "A schedule-only client must not approve a mapping");
  const input = { ...versions, mapping_change: { field: "first_name", column: "first_name" } };
  const card = await callMcp(reviewer, action, input);
  assert.equal(card.structuredContent.status, "proposal_required");
  assert.equal((await read()).status, "pending");
  const approved = await callMcp(reviewer, action, { ...input, confirm: true });
  assert.equal(approved.structuredContent.status, "executed");
  const saved = await read();
  assert.deepEqual(approved.structuredContent.draft, saved);
  assert.equal(saved.mapping_change.current, "first_name");
  return saved;
}

export async function exportSyncChange({ apiBaseUrl, operatorKey }, draft) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && operatorKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: operatorKey };
  const cli = parse(await run(env, "cli", ["retl", "export-draft", "studio", draft.sync_id, draft.id, "--json"]));
  const mcp = await readMcp(env, "connections_export_retl_draft", { sync_id: draft.sync_id, draft_id: draft.id });
  assert.deepEqual(cli, mcp);
  return cli;
}

export async function promoteSchedule({ apiBaseUrl, operatorKey }, syncId, promotion) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && operatorKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: operatorKey };
  const args = ["studio", syncId, "--promotion-json", JSON.stringify(promotion), "--json"];
  const preview = parse(await run(env, "cli", ["retl", "preview-promotion", ...args]));
  const input = { sync_id: syncId, promotion };
  assert.deepEqual(await readMcp(env, "connections_preview_retl_promotion", input), preview);
  assert.deepEqual([preview.sync_id, preview.before_schedule_minutes, preview.proposed_schedule_minutes], [syncId, 60, 15]);
  const version = preview.preview_version;
  const submit = ["retl", "submit-promotion", ...args, "--preview-version", version];
  assert.equal(parse(await run(env, "cli", submit)).status, "proposal_required");
  const write = { ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const name = "connections_submit_retl_promotion";
  const reviewed = { ...input, preview_version: version };
  assert.equal((await callMcp(write, name, reviewed)).structuredContent.status, "proposal_required");
  const result = (await callMcp(write, name, { ...reviewed, confirm: true })).structuredContent;
  assert.equal(result.status, "executed");
  assert.equal(result.draft.status, "pending");
  const saved = parse(await run(env, "cli", ["retl", "draft", "studio", syncId, result.draft.id, "--json"]));
  // The v1 promotion receipt has a fixed shape. A fresh read adds the author's current permissions.
  assert.deepEqual(saved, { ...result.draft, can_withdraw: true });
  assert.ok(!("can_withdraw" in result.draft) && !("review_policy" in result.draft));
  return result.draft;
}

// Submitting the same proposal through either packaged client must recover the browser's pending draft.
export async function verifyQueryDraft({ apiBaseUrl, operatorKey, readbackKey, viewerKey }, draft, revision, before, after) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && operatorKey && readbackKey && viewerKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const author = { ...env, CONNECTIONS_ADMIN_KEY: operatorKey };
  const reviewer = { ...env, CONNECTIONS_ADMIN_KEY: readbackKey };
  const viewer = { ...env, CONNECTIONS_ADMIN_KEY: viewerKey };
  const target = { sync_id: draft.sync_id, draft_id: draft.id };
  const args = ["retl", "propose-query", "studio", target.sync_id, "--revision", revision, "--query-file", "-", "--json"];
  const tool = "connections_propose_retl_query";
  const body = { sync_id: target.sync_id, query_sql: after, revision };
  const proposal = confirm => Promise.all([
    run(author, "cli", confirm ? [...args, "--confirm"] : args, { input: after }).then(parse),
    callMcp(author, tool, { ...body, confirm }).then(response => response.structuredContent),
  ]);
  for (const result of await proposal(false)) {
    assert.ok(result?.status === "proposal_required" && !JSON.stringify(result).includes(after));
  }
  for (const result of await proposal(true)) {
    assert.equal(result?.status, "executed");
    assert.deepEqual(result.draft, draft);
  }
  const cli = ["retl", "draft-query", "studio", target.sync_id, target.draft_id, "--json"];
  const get = "connections_get_retl_draft_query";
  const expected = { id: draft.id, sync_id: draft.sync_id, draft_version: draft.draft_version, before_sql: before, after_sql: after };
  assert.ok(isDeepStrictEqual(parse(await run(reviewer, "cli", cli)), expected), "CLI reviewed different SQL");
  assert.ok(isDeepStrictEqual(await readMcp(reviewer, get, target), expected), "MCP reviewed different SQL");
  const denied = await callMcp(viewer, get, target);
  assert.ok(denied.isError && !JSON.stringify(denied).includes(after), "Viewer should not receive draft SQL");
}

export async function verifyQueryApproval({ apiBaseUrl, readbackKey }, pending, approved) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && readbackKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: readbackKey, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const { sync_id, id: draft_id, draft_version, resource_version, query_change } = pending;
  const query_sha256 = query_change.after_sha256;
  const cli = ["retl", "approve", "studio", sync_id, draft_id, "--draft-version", draft_version,
    "--resource-version", resource_version, "--query-sha256", query_sha256, "--json", "--confirm"];
  const result = await callMcp(env, "connections_approve_retl_draft", {
    sync_id, draft_id, draft_version, resource_version, query_sha256, confirm: true,
  });
  assert.equal(result.structuredContent?.status, "executed");
  assert.deepEqual(result.structuredContent.draft, approved);
  assert.deepEqual(parse(await run(env, "cli", cli)).draft, approved);
}

export async function verifyWithdrawals({ apiBaseUrl, operatorKey, draftAdminKey }, schedule, mapping) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && operatorKey && draftAdminKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const owner = { ...env, CONNECTIONS_ADMIN_KEY: operatorKey };
  const admin = { ...env, CONNECTIONS_ADMIN_KEY: draftAdminKey };
  const args = ["retl", "withdraw", "studio", schedule.sync_id, schedule.id,
    "--draft-version", schedule.draft_version, "--resource-version", schedule.resource_version, "--json"];
  // The browser applied this decision. Repeating the author's exact request returns its original receipt.
  assert.equal(parse(await run(owner, "cli", args)).status, "proposal_required");
  const replay = parse(await run(owner, "cli", [...args, "--confirm"]));
  assert.equal(replay.status, "executed");
  assert.deepEqual(replay.draft, schedule);

  const target = { sync_id: mapping.sync_id, draft_id: mapping.id };
  const read = () => readMcp(admin, "connections_get_retl_draft", target);
  assert.deepEqual(await read(), mapping);
  const { field, after: column } = mapping.mapping_change;
  const request = {
    ...target, draft_version: mapping.draft_version, resource_version: mapping.resource_version,
    mapping_change: { field, column },
  };
  const tool = "connections_withdraw_retl_draft";
  assert.equal((await callMcp(admin, tool, request)).structuredContent.status, "proposal_required");
  assert.equal((await read()).status, "pending");
  const result = await callMcp(admin, tool, { ...request, confirm: true });
  assert.equal(result.structuredContent.status, "executed");
  const withdrawn = await read();
  assert.deepEqual(result.structuredContent.draft, withdrawn);
  assert.equal(withdrawn.status, "withdrawn");
  assert.equal(withdrawn.can_withdraw, undefined);
  return withdrawn;
}

export async function verifySyncDrafts({ apiBaseUrl, viewerKey }, syncId, outcomes) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && viewerKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: viewerKey };
  const base = apiBaseUrl + "/admin/v1/workspaces/studio/retl";
  const path = "/syncs/" + syncId + "/drafts";

  async function compare(endpoint, args, tool, parameters) {
    const [res, cli, mcp] = await Promise.all([
      fetch(base + endpoint, {
        headers: { authorization: "Bearer " + viewerKey }, redirect: "error", signal: AbortSignal.timeout(15_000),
      }),
      run(env, "cli", ["retl", ...args, "--json"]),
      readMcp(env, tool, parameters),
    ]);
    assert.equal(res.status, 200);
    const saved = await res.json();
    assert.ok(isDeepStrictEqual(saved, parse(cli)) && isDeepStrictEqual(saved, mcp), "Sync draft surfaces disagree");
    assert.doesNotMatch(cli, /usr_stage1|console:|query_sql|lease_token|running_token|example\.test|test_warehouse/);
    return saved;
  }
  const list = "connections_list_retl_drafts";
  const approved = await compare("/drafts?status=approved", ["drafts", "studio", "--status", "approved"], list, { status: "approved" });
  const expected = outcomes.filter(d => d.status === "approved");
  assert.deepEqual(approved.drafts.map(d => d.id), expected.map(d => d.id));
  const withdrawn = outcomes.filter(d => d.status === "withdrawn");
  if (withdrawn.length) {
    const closed = await compare("/drafts?status=withdrawn", ["drafts", "studio", "--status", "withdrawn"], list, { status: "withdrawn" });
    assert.deepEqual(closed.drafts.map(d => d.id), withdrawn.map(d => d.id));
    assert.ok(closed.drafts.every(d => d.status === "withdrawn" && d.decided_at && !d.can_withdraw));
  }
  const first = await compare(path + "?limit=2", ["drafts", "studio", syncId, "--limit", "2"], list, { sync_id: syncId, limit: 2 });
  assert.ok(first.next_cursor);
  const second = await compare(path + "?limit=2&cursor=" + first.next_cursor,
    ["drafts", "studio", syncId, "--limit", "2", "--cursor", first.next_cursor], list,
    { sync_id: syncId, limit: 2, cursor: first.next_cursor });
  assert.equal(second.next_cursor, null);
  const rows = [...first.drafts, ...second.drafts];
  const decision = d => [d.id, d.sync_id, d.status, ...(d.mapping_change
    ? [d.mapping_change.field, d.mapping_change.before, d.mapping_change.after]
    : [d.before_schedule_minutes, d.proposed_schedule_minutes])];
  assert.deepEqual(rows.map(decision), outcomes.map(decision));
  assert.ok(rows.every(d => !d.can_approve && !d.can_reject && !d.is_author && d.decided_at));
  const detail = await compare(path + "/" + rows[0].id, ["draft", "studio", syncId, rows[0].id],
    "connections_get_retl_draft", { sync_id: syncId, draft_id: rows[0].id });
  assert.deepEqual(detail, rows[0]);
}

function verifySettings({ sources, destinations, retlSyncs }, phase) {
  const pixel = sources[0];
  assert.ok(sources.length === 1 && pixel.kind === "pixel" && pixel.name === "Storefront pixel" &&
    pixel.environment === "test" && pixel.disabled === false && pixel.defaultConsentScope === "unknown",
  "Expected one test Pixel with unknown consent");
  assert.ok(destinations.every(d => d.testMode === true && d.consentCategory === "marketing"),
    "Every route must require marketing consent and test mode");

  const website = destinations.filter(d => isDeepStrictEqual(d.eventFilter.sourceNames, [pixel.name]));
  const relay = website.find(d => d.type === "segment");
  const direct = website.find(d => d.type === "klaviyo");
  assert.ok(website.length === 2 && relay?.enabled === (phase !== "direct") && direct?.enabled === (phase === "direct"),
    "Unexpected Website owner");
  assert.ok(isDeepStrictEqual(relay.config.targets, ["Klaviyo (Actions)"]));
  assert.ok(isDeepStrictEqual(relay.config.eventMap, direct.config.eventMap));
  assert.ok(isDeepStrictEqual(direct.config.eventMap, { product_added: "Product Added", product_view: "Product Viewed" }));
  assert.ok(isDeepStrictEqual(relay.eventFilter, direct.eventFilter), "Website filters disagree");
  assert.ok(isDeepStrictEqual(direct.eventFilter.include, ["identify", "product_added", "product_view"]));
  assert.ok(isDeepStrictEqual(direct.eventFilter.exclude, ["checkout_started", "purchase_observed"]));

  const expected = phase === "paused" ? [
    { name: "Warehouse profiles", driver: "postgres", schedule: 15 },
    { name: "BigQuery profiles", driver: "bigquery", schedule: null },
  ] : [];
  assert.equal(retlSyncs.length, expected.length);
  assert.equal(destinations.length, 2 + expected.length);
  for (const { name, driver, schedule } of expected) {
    const sync = retlSyncs.find(s => s.name === name);
    assert.ok(sync?.driver === driver && sync.enabled === false && sync.scheduleMinutes === schedule,
      "Unexpected Warehouse schedule or activation");
    assert.ok(sync.eventType === "identify" && sync.syncMode === "upsert" && sync.defaultConsentScope === "unknown");
    const distinct = driver === "postgres";
    const sql = distinct
      ? "SELECT row_id, user_id, email, first_name, surname, town, state_code, postcode, nation, tier, is_vip, balance, consent_scope FROM warehouse_profiles"
      : "SELECT user_id, email, first_name, consent_scope, is_vip, balance FROM warehouse_profiles";
    assert.equal(sync.querySql, sql, "Unexpected Warehouse model");
    assert.ok(sync.primaryKeyColumn === (distinct ? "row_id" : "user_id") && isDeepStrictEqual(sync.columnMapping,
      { ...(distinct && { user_id: "user_id", last_name: "surname", city: "town", region: "state_code", postal_code: "postcode", country: "nation" }),
        traits: { ...(distinct && { "Loyalty tier": "tier" }), VIP: "is_vip", Points: "balance" },
        email: "email", first_name: "first_name", consent_scope: "consent_scope" }));
    const route = destinations.find(d => isDeepStrictEqual(d.eventFilter.sourceNames, ["retl:" + name]));
    assert.ok(route?.type === "klaviyo" && route.enabled === false && isDeepStrictEqual(route.eventFilter.include, ["identify"]),
      "Expected a paused Klaviyo profile route for each warehouse");
  }
}

export async function verifySurfaces({ apiBaseUrl: readbackUrl, readbackKey }, phase) {
  assert.ok(["setup", "direct", "rollback", "paused"].includes(phase));
  const api = await verifyConfigAccess(readbackUrl, readbackKey);
  assert.ok(api.config.schema === "archway.connections.config.v1" && api.config.schema_version === "1");
  const digest = computeConnectionsConfigV1Hash(api.config.resources);
  assert.ok(api.content_sha256 === digest && api.config.content_sha256 === digest && api.revision === "sha256:" + digest,
    "Saved config revision does not describe the exported settings");
  verifySettings(api.config.resources, phase);
  return api.revision;
}

export async function compareListMembership({ apiBaseUrl, viewerKey }, syncId, expected) {
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: viewerKey };
  const api = await fetch(apiBaseUrl + "/admin/v1/workspaces/studio/cdp/audience-syncs/" + syncId + "/klaviyo-membership", {
    headers: { authorization: "Bearer " + viewerKey }, redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  assert.equal(api.status, 200);
  const cli = parse(await run(env, "cli", ["cdp", "klaviyo-membership", "studio", syncId, "--json"]));
  const mcp = await readMcp(env, "cdp_klaviyo_membership", { sync_id: syncId });
  for (const snapshot of [await api.json(), cli, mcp]) {
    assert.ok(Number.isFinite(Date.parse(snapshot.checked_at)));
    assert.deepEqual({ ...snapshot, checked_at: expected.checked_at }, expected);
  }
}

export async function compareSubscriptions({ apiBaseUrl, viewerKey }, profileId, expected) {
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: viewerKey };
  const response = await fetch(apiBaseUrl + "/admin/v1/workspaces/studio/cdp/profiles/" + profileId + "/klaviyo-subscriptions", {
    headers: { authorization: "Bearer " + viewerKey }, redirect: "error", signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, 200);
  const api = await response.json();
  const cli = parse(await run(env, "cli", ["cdp", "klaviyo-subscriptions", "studio", profileId, "--json"]));
  const mcp = await readMcp(env, "cdp_klaviyo_subscriptions", { profile_id: profileId });
  for (const snapshot of [api, cli, mcp]) {
    assert.ok(isDeepStrictEqual(snapshot, expected), "Subscription comparison disagrees with Studio");
  }
}

export async function rehearseSubscription({ apiBaseUrl, operatorKey, viewerKey }, profileId, channel, fromCli) {
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: operatorKey, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const tool = "cdp_test_klaviyo_subscription";
  const args = ["cdp", "test-klaviyo-subscription", "studio", profileId, channel.channel, channel.action,
    "--revision", channel.revision, "--json"];
  const input = { profile_id: profileId, channel: channel.channel, action: channel.action, revision: channel.revision };
  const preview = parse(await run(env, "cli", args));
  const proposal = await callMcp(env, tool, input);
  assert.equal(proposal.structuredContent.status, "proposal_required");
  assert.equal(preview.status, "proposal_required");
  const digest = preview.decision_card.payload.digest;
  assert.equal(proposal.structuredContent.decision_card.payload.digest, digest);
  const viewer = { ...env, CONNECTIONS_ADMIN_KEY: viewerKey };
  const denied = await callMcp(viewer, tool, input);
  const rejected = await callMcp(viewer, tool, {
    ...input, approval_digest: denied.structuredContent.decision_card.payload.digest, confirm: true,
  });
  assert.equal(rejected.isError, true);
  const saved = fromCli
    ? parse(await run(env, "cli", [...args, "--confirm", "--approval-digest", digest]))
    : (await callMcp(env, tool, { ...input, confirm: true, approval_digest: digest })).structuredContent;
  assert.equal(saved.status, "pending");
}

export async function compareTrigger({ apiBaseUrl, viewerKey }, view) {
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: viewerKey };
  const [response, cli, mcp] = await Promise.all([
    fetch(apiBaseUrl + "/admin/v1/workspaces/studio/retl/triggers?sync_id=" + view.sync_id, {
      headers: { authorization: "Bearer " + viewerKey }, redirect: "error", signal: AbortSignal.timeout(15_000),
    }),
    run(env, "cli", ["retl", "trigger-status", "studio", "--sync-slug", view.sync_slug, "--json"]),
    readMcp(env, "connections_get_retl_trigger", { sync_id: view.sync_id }),
  ]);
  assert.equal(response.status, 200);
  for (const actual of [await response.json(), parse(cli), mcp]) {
    assert.ok(isDeepStrictEqual(actual, { ...view, can_trigger: false }), "Viewer status differs from Studio");
  }
}

export async function queueTrigger({ apiBaseUrl, operatorKey, viewerKey }, view, mode, requestId, fromCli) {
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: operatorKey, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const tool = "connections_trigger_retl_sync";
  const selector = fromCli ? ["--sync-id", view.sync_id] : ["--sync-slug", view.sync_slug];
  const args = ["retl", "trigger", "studio", ...selector, "--mode", mode, "--revision", view.revision,
    "--request-id", requestId, "--json"];
  const input = {
    ...(fromCli ? { sync_id: view.sync_id } : { sync_slug: view.sync_slug }),
    mode, revision: view.revision, request_id: requestId,
  };
  const preview = parse(await run(env, "cli", args));
  const proposal = await callMcp(env, tool, input);
  assert.equal(proposal.structuredContent.status, "proposal_required");
  assert.equal(preview.status, "proposal_required");
  const digest = preview.decision_card.payload.digest;
  assert.equal(proposal.structuredContent.decision_card.payload.digest, digest);
  const viewer = { ...env, CONNECTIONS_ADMIN_KEY: viewerKey };
  const denied = await callMcp(viewer, tool, input);
  const rejected = await callMcp(viewer, tool, {
    ...input, approval_digest: denied.structuredContent.decision_card.payload.digest, confirm: true,
  });
  assert.equal(rejected.isError, true);
  await compareTrigger({ apiBaseUrl, viewerKey }, view);
  const cli = async () => parse(await run(env, "cli", [...args, "--confirm", "--approval-digest", digest]));
  const mcp = async () => (await callMcp(env, tool, { ...input, confirm: true, approval_digest: digest })).structuredContent;
  const [send, repeat] = fromCli ? [cli, mcp] : [mcp, cli];
  const saved = await send();
  assert.equal(saved.status, "queued");
  assert.equal(saved.result.request.id, requestId);
  assert.equal(saved.accepted, true);
  const replay = await repeat();
  assert.equal(replay.accepted, false);
  assert.deepEqual(replay.result, saved.result);
  return saved.result;
}

export async function verifyDeletion({ apiBaseUrl, operatorKey, viewerKey }, review) {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBaseUrl) && operatorKey && viewerKey);
  const env = { CONNECTIONS_URL: apiBaseUrl, CONNECTIONS_ADMIN_KEY: operatorKey, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const { sync_id, revision, impact } = review;
  const tool = "connections_delete_retl_sync";
  const reviewTool = "connections_review_retl_deletion";
  const args = ["retl", "delete", "studio", sync_id, "--revision", revision, "--json"];
  const [raw, cliReview, mcpReview, viewer] = await Promise.all([
    fetch(apiBaseUrl + "/admin/v1/workspaces/studio/retl/syncs/" + sync_id + "/retirement", {
      headers: { authorization: "Bearer " + operatorKey }, redirect: "error", signal: AbortSignal.timeout(15_000),
    }),
    run(env, "cli", ["retl", "review-deletion", "studio", sync_id, "--json"]),
    readMcp(env, reviewTool, { sync_id }),
    callMcp({ ...env, CONNECTIONS_ADMIN_KEY: viewerKey }, reviewTool, { sync_id }),
  ]);
  assert.equal(raw.status, 200);
  assert.equal(viewer.isError, true);
  for (const actual of [await raw.json(), parse(cliReview), mcpReview]) assert.deepEqual(actual, review);
  assert.ok(review.can_delete);
  const preview = parse(await run(env, "cli", args));
  const proposal = await readMcp(env, tool, { sync_id, revision });
  assert.equal(preview.status, "proposal_required");
  assert.equal(proposal.status, "proposal_required");
  const digest = preview.decision_card.payload.digest;
  assert.equal(proposal.decision_card.payload.digest, digest);
  const receipt = { deleted: true, sync_id, revision, impact };
  async function confirm(fromCli) {
    const result = fromCli
      ? parse(await run(env, "cli", [...args, "--confirm", "--approval-digest", digest]))
      : await readMcp(env, tool, { sync_id, revision, confirm: true, approval_digest: digest });
    assert.equal(result.status, "executed");
    assert.deepEqual(result.result, receipt);
  }
  return { receipt, confirm };
}
