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
