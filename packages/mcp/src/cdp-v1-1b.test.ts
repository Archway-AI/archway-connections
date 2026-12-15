import assert from "node:assert/strict";
import { it } from "node:test";
import { ConnectionsAdminClient, ConnectionsMcpServer } from "./index.ts";

it("routes CDP tools and binds writes to a redacted reviewed digest", async () => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ credentials: { token: "private-value" }, ok: true }));
  }) as typeof globalThis.fetch;
  const client = new ConnectionsAdminClient({ baseUrl: "http://localhost", adminKey: "key", fetch });
  const invoke = async (name: string, args: object, enabled = true) => {
    const server = new ConnectionsMcpServer({ ctx: { client, allowMutations: enabled, env: {}, now: () => new Date() } });
    const response = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return (response?.result as { structuredContent: Record<string, unknown> }).structuredContent;
  };
  for (
    const [name, path] of [["cdp_list_traits", "/traits"], ["cdp_list_audience_syncs", "/audience-syncs"], [
      "cdp_list_cohort_outbox",
      "/cohort-outbox",
    ]]
  ) {
    await invoke(name!, { workspace: "ws" });
    assert.equal(calls.at(-1)?.url, `http://localhost/admin/v1/workspaces/ws/cdp${path}`);
  }
  for (const driver of ["bigquery", "snowflake", "databricks"]) {
    const proposed = await invoke("connections_create_retl_sync", {
      workspace: "ws",
      name: "external",
      driver,
      connection_ref: "sealed",
      query_sql: "SELECT 1 AS id",
      primary_key_column: "id",
    });
    assert.equal(proposed.status, "proposal_required");
  }
  const writes = [
    [
      "cdp_upsert_trait",
      { key: "x", name: "X", source_kind: "events", event_name: "view", aggregation: "count", window: "30d" },
      "/traits",
      "POST",
    ],
    ["cdp_delete_trait", { key: "x" }, "/traits/x", "DELETE"],
    ["cdp_compute_traits", { asOf: "2026-10-14T01:23:45Z" }, "/traits/compute", "POST"],
    ["cdp_compute_scores", { currency: "USD" }, "/scores/compute", "POST"],
    [
      "cdp_create_audience_sync",
      {
        audience_id: "a1",
        name: "sync",
        destination_type: "signed_webhook",
        config: { url: "https://example.com" },
        credentials: { secret: "private-value" },
      },
      "/audience-syncs",
      "POST",
    ],
    ["cdp_patch_audience_sync", { sync_id: "s1", enabled: false }, "/audience-syncs/s1", "PATCH"],
    ["cdp_delete_audience_sync", { sync_id: "s1" }, "/audience-syncs/s1", "DELETE"],
    ["cdp_run_audience_sync", { sync_id: "s1" }, "/audience-syncs/s1/run", "POST"],
  ] as const;
  for (const [name, args, path, method] of writes) {
    const before = calls.length;
    const proposal = await invoke(name, { workspace: "ws", ...args });
    assert.equal(proposal.status, "proposal_required");
    assert.doesNotMatch(JSON.stringify(proposal), /private-value/);
    const digest = (proposal.decision_card as { payload: { digest: string } }).payload.digest;
    assert.equal(
      (await invoke(name, { workspace: "ws", ...args, confirm: true, approval_digest: digest }, false)).status,
      "mutations_disabled",
    );
    assert.equal(
      (await invoke(name, { workspace: "ws", ...args, confirm: true, approval_digest: "0".repeat(64) })).status,
      "approval_mismatch",
    );
    assert.equal(calls.length, before);
    const result = await invoke(name, { workspace: "ws", ...args, confirm: true, approval_digest: digest });
    assert.equal(result.status, "executed");
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
    assert.equal(calls.at(-1)?.url, `http://localhost/admin/v1/workspaces/ws/cdp${path}`);
    assert.equal(calls.at(-1)?.method, method);
    if (name === "cdp_compute_scores" || name === "cdp_compute_traits") assert.deepEqual(calls.at(-1)?.body, args);
  }
});

it("uses the selected reverse ETL driver's SQL policy before issuing decision cards", async () => {
  const server = new ConnectionsMcpServer({ ctx: { allowMutations: false, env: {}, now: () => new Date() } });
  for (const driver of ["postgres", "clickhouse", "bigquery", "snowflake", "databricks"]) {
    const query_sql = "SELECT id FROM customers -- safe only on legacy dialects";
    const argumentsFor = {
      workspace: "ws", name: "example", driver, connection_ref: "ref", query_sql, primary_key_column: "id",
    };
    const external = driver !== "postgres" && driver !== "clickhouse";
    const invoke = async (name: string, args: object) => {
      const response = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      return (response?.result as { structuredContent: Record<string, unknown> }).structuredContent;
    };
    assert.equal((await invoke("connections_create_retl_sync", argumentsFor)).status, external ? "invalid" : "proposal_required", driver);
    assert.equal((await invoke("connections_validate_retl_sql", { query_sql, driver })).valid, !external, driver);
  }
});

function summaryFixture() {
  const syncId = "11111111-1111-4111-a111-111111111111";
  const requests: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url.pathname);
    let result: Record<string, unknown> = {};
    if (url.pathname.endsWith("/run")) result = { delivered: 3, pending: 0, dead_letter: 1 };
    if (url.pathname.endsWith("/traits/compute")) result = { persisted: 7, skipped: ["_visits", "tiers", "private@example.test", "constructor", "UPPER", "name-too-long" ] };
    if (url.pathname.endsWith("/scores/compute")) result = { scanned: 9, persisted: 17, engine: "wasm" };
    if (url.pathname.endsWith("/audience-syncs") || init?.method === "PATCH") result = { sync_id: syncId };
    return new Response(JSON.stringify({ ...result, payload: "private@example.test", status: "vendor-data", config: { name: "private" } }));
  };
  const client = new ConnectionsAdminClient({ baseUrl: "http://localhost", adminKey: "key", fetch });
  const server = new ConnectionsMcpServer({ ctx: { client, allowMutations: true, env: {}, now: () => new Date() } });
  const invoke = async (name: string, args: object) => {
    const response = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name, arguments: { workspace: "ws", ...args },
    } });
    return (response?.result as { structuredContent?: Record<string, unknown> })?.structuredContent;
  };
  const run = async (name: string, args: object) => {
    const proposal = await invoke(name, args);
    assert.equal(proposal?.status, "proposal_required", name);
    const digest = (proposal.decision_card as { payload: { digest: string } }).payload.digest;
    const execution = await invoke(name, { ...args, confirm: true, approval_digest: digest });
    assert.equal(execution?.status, "executed", name);
    assert.doesNotMatch(JSON.stringify(execution), /private@example\.test|vendor-data/);
    return execution.result;
  };
  return { client, invoke, requests, run, server, syncId };
}

it("uses the Data Graph identifier contract for computed trait keys", async () => {
  const { client, invoke, requests, run } = summaryFixture();
  const traitDefinition = { name: "Visits", source_kind: "events", event_name: "view", aggregation: "count", window: "30d" };
  await run("cdp_upsert_trait", { key: "_visits", ...traitDefinition });
  await run("cdp_delete_trait", { key: "_visits" });
  assert.match(requests.at(-1)!, /\/traits\/_visits$/);
  for (const key of ["constructor", "__proto__", "prototype", "UPPER", "a-b", "a".repeat(64)]) {
    const n = requests.length;
    assert.notEqual((await invoke("cdp_delete_trait", { key }))?.status, "proposal_required");
    assert.notEqual((await invoke("cdp_upsert_trait", { key, ...traitDefinition }))?.status, "proposal_required");
    assert.throws(() => client.cdpV11b("ws", "DELETE", ["traits", key]), /trait key/i);
    assert.throws(() => client.cdpV11b("ws", "POST", ["traits"], { key, ...traitDefinition }), /trait key/i);
    assert.equal(requests.length, n);
  }
});

it("exposes typed mutation results through per-tool response allowlists", async () => {
  const { run, syncId } = summaryFixture();
  assert.deepEqual(await run("cdp_compute_traits", {}), { persisted: 7, skipped: ["_visits", "tiers"] });
  assert.deepEqual(await run("cdp_compute_scores", {}), { scanned: 9, persisted: 17, engine: "wasm" });
  assert.deepEqual(await run("cdp_run_audience_sync", { sync_id: syncId }), { delivered: 3, pending: 0, dead_letter: 1 });
  assert.deepEqual(await run("cdp_patch_audience_sync", { sync_id: syncId, enabled: true }), { sync_id: syncId });
  assert.deepEqual(await run("cdp_create_audience_sync", {
    audience_id: syncId, name: "sync", destination_type: "signed_webhook", config: {}, credentials: {},
  }), { sync_id: syncId });

});

it("marks CDP deletions as destructive", async () => {
  const { server } = summaryFixture();
  const listed = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tools = (listed?.result as { tools: { name: string; annotations: { destructiveHint: boolean } }[] }).tools;
  for (const name of ["cdp_delete_trait", "cdp_delete_audience_sync"]) {
    assert.equal(tools.find((t) => t.name === name)?.annotations.destructiveHint, true);
  }
});
