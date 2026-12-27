import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConnectionsAdminClient, ConnectionsMcpServer } from "./index.ts";

const FIXED_NOW = new Date("2026-12-14T12:00:00Z");

describe("MCP adversarial security hardening", () => {
  it("binds restricted stdio sessions to one diagnosis, even when mutations are enabled", async () => {
    const syncId = "44444444-4444-4444-8444-444444444444";
    const options = (id: string) => ({
      ctx: { allowMutations: true, env: { CONNECTIONS_MCP_REVIEW_SYNC_ID: id }, now: () => FIXED_NOW },
    });
    assert.throws(() => new ConnectionsMcpServer(options("")), /REVIEW_SYNC_ID/);
    const server = new ConnectionsMcpServer(options(syncId));
    const rpc = (method: string, params = {}) => server.handleMessage({ jsonrpc: "2.0", id: 1, method, params });
    const list = (await rpc("tools/list"))?.result as { tools: { name: string }[] };
    assert.deepEqual(list.tools.map(t => t.name), ["connections_explain_retl_sync"]);
    assert.deepEqual((await rpc("resources/list"))?.result, { resources: [] });
    assert.ok((await rpc("resources/read", { uri: "archway://connections/catalog" }))?.error);
    for (const name of ["connections_config_export", "connections_list_retl_syncs", "connections_run_retl_sync"]) {
      assert.ok((await rpc("tools/call", { name, arguments: { workspace: "demo", sync_id: syncId, confirm: true } }))?.error);
    }
    assert.ok((await rpc("tools/call", {
      name: "connections_explain_retl_sync",
      arguments: { workspace: "demo", sync_id: "55555555-5555-4555-8555-555555555555" },
    }))?.error);
  });

  it("P1-7: blocks dot-segment URL path traversal in AdminClient and dynamic-fields tool", async () => {
    const client = new ConnectionsAdminClient({
      baseUrl: "https://api.example.com",
      adminKey: "adm_secret_1234567890",
      fetch: (async () => new Response("[]", { status: 200 })) as typeof fetch,
    });

    assert.throws(() => client.listSources(".."), /Invalid URL path segment/);
    assert.throws(() => client.listSources("."), /Invalid URL path segment/);
    assert.throws(() => client.resolveDynamicField("shop", "dest_1", "..", "test-send"), /Invalid URL path segment/);

    const server = new ConnectionsMcpServer({ ctx: { client, allowMutations: false, env: {}, now: () => FIXED_NOW } });
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "connections_resolve_dynamic_field",
        arguments: { workspace: "shop", destination_id: "dest_1", action: "..", field: "replay" },
      },
    });
    assert.equal((res?.result as { isError?: boolean }).isError, true);
  });

  it("P1-7 & P2-4: restricts secret_env allowlist in connections_verify_webhook and scrubs env secrets from unexpected errors", async () => {
    const server = new ConnectionsMcpServer({
      ctx: {
        allowMutations: false,
        env: {
          CONNECTIONS_ADMIN_KEY: "adm_top_secret_value_999",
          DATABASE_URL: "postgresql://user:supersecret@127.0.0.1/db",
        },
        now: () => FIXED_NOW,
      },
    });

    // Rejects arbitrary non-webhook env vars
    for (const forbiddenEnv of ["CONNECTIONS_ADMIN_KEY", "DATABASE_URL", "AWS_SECRET_ACCESS_KEY"]) {
      const res = await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "connections_verify_webhook",
          arguments: { raw_body: "{}", signature: "t=1,v1=aa", secret_env: forbiddenEnv },
        },
      });
      assert.equal((res?.result as { isError?: boolean }).isError, true);
    }

    // Missing allowlisted webhook secret returns uniform message (never leaks whether env var exists)
    const missing = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "connections_verify_webhook",
        arguments: { raw_body: "{}", signature: "t=1,v1=aa", secret_env: "CONNECTIONS_WEBHOOK_SECRET_MISSING" },
      },
    });
    const text = JSON.stringify(missing);
    assert.ok(text.includes("webhook signing secret unavailable"));
    assert.ok(!text.includes("CONNECTIONS_WEBHOOK_SECRET_MISSING"));

    // Unexpected tool exception scrubs env secrets
    const customTools = new Map([
      [
        "boom",
        {
          name: "boom",
          description: "throws secret",
          inputSchema: (await import("zod")).z.object({}),
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          async execute() {
            throw new Error("failed using adm_top_secret_value_999 against postgresql://user:supersecret@127.0.0.1/db");
          },
        },
      ],
    ]);
    const srv2 = new ConnectionsMcpServer({
      tools: customTools,
      ctx: {
        allowMutations: false,
        env: { CONNECTIONS_ADMIN_KEY: "adm_top_secret_value_999", DATABASE_URL: "postgresql://user:supersecret@127.0.0.1/db" },
        now: () => FIXED_NOW,
      },
    });
    const errReply = await srv2.handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "boom", arguments: {} } });
    const serialized = JSON.stringify(errReply);
    assert.ok(!serialized.includes("adm_top_secret_value_999"));
    assert.ok(!serialized.includes("supersecret"));
    assert.ok(serialized.includes("[redacted]"));
  });
});
