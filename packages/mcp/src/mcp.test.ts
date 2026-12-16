import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { signWebhookBody } from "@archwayai/connections-spec";
import { AdminApiError, ConnectionsAdminClient, ConnectionsMcpServer, runCli } from "./index.ts";

const FIXED_NOW = new Date("2026-12-11T16:30:00Z");

describe("@archwayai/connections-mcp server, tools, safety gates, and CLI", () => {
  it("AdminClient encodes path segments, refuses redirects, and scrubs adminKey from errors", async () => {
    const calls: { url: string; method: string }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? "GET" });
      if (String(input).includes("redir")) return new Response("", { status: 302, headers: { location: "https://evil.example/leak" } });
      if (String(input).includes("fail")) return new Response(JSON.stringify({ detail: "boom adm_super_secret_999" }), { status: 500 });
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;

    const client = new ConnectionsAdminClient({
      baseUrl: "https://api.example.com/",
      adminKey: "adm_super_secret_999",
      fetch: fetchImpl,
    });

    await client.listSources("../traversal/ws");
    assert.equal(calls[0]!.url, "https://api.example.com/admin/v1/workspaces/..%2Ftraversal%2Fws/sources");

    await assert.rejects(() => client.listSources("redir"), (e: unknown) => e instanceof AdminApiError && e.status === 302);
    await assert.rejects(
      () => client.listSources("fail"),
      (e: unknown) =>
        e instanceof AdminApiError &&
        !e.message.includes("adm_super_secret_999") &&
        e.message.includes("[redacted]") &&
        !JSON.stringify(e.body).includes("adm_super_secret_999"),
    );
  });

  it("handles MCP JSON-RPC 2.0 initialize, ping, notifications, tools/list, resources/read, and offline tools over stdio", async () => {
    const server = new ConnectionsMcpServer({
      ctx: {
        allowMutations: false,
        env: { HOOK_SECRET: "whsec_mcp_test_secret_123" },
        now: () => FIXED_NOW,
      },
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    let acc = "";
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      acc += chunk;
      for (;;) {
        const nl = acc.indexOf("\n");
        if (nl < 0) break;
        lines.push(acc.slice(0, nl));
        acc = acc.slice(nl + 1);
      }
    });

    const serving = server.serveStdio(input, output);
    const send = (msg: unknown) => input.write(`${JSON.stringify(msg)}\n`);

    const rawBody = JSON.stringify({ delivery_id: "whd_1", events: [] });
    const ts = Math.floor(FIXED_NOW.getTime() / 1000);
    const sig = signWebhookBody(rawBody, "whsec_mcp_test_secret_123", ts);

    send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" }); // notification -> no response
    send({ jsonrpc: "2.0", id: 1, method: "ping" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "archway://connections/spec/event-schema" } });
    send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "connections_evaluate_filter",
        arguments: {
          filter: 'traits.email contains "@example.com"',
          event: { event_name: "page_view", consent: { scope: "denied" }, traits: { email: "secret@example.com" } },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "connections_validate_retl_sql", arguments: { query_sql: 'SELECT "pg_read_file"(\'/etc/passwd\')' } },
    });
    send({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "connections_verify_webhook", arguments: { raw_body: rawBody, signature: sig, secret_env: "HOOK_SECRET" } },
    });
    send({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "constructor", arguments: {} },
    });
    send({}); // malformed request without id -> must return -32600 with id: null (not silently dropped!)
    input.write("{bad json\n");
    input.end();

    await serving;

    const replies = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    // 8 requests + 1 malformed object without id + 1 parse error = 10 responses (notifications/initialized emits 0 responses!)
    assert.equal(replies.length, 10);

    // id: 0 (falsy id must still work!)
    assert.equal(replies[0]!.id, 0);
    assert.equal((replies[0]!.result as { protocolVersion: string }).protocolVersion, "2025-03-26");

    // ping
    assert.deepEqual(replies[1], { jsonrpc: "2.0", id: 1, result: {} });

    // tools/list returns all 52 tools with clean JSON Schemas and annotations
    const tools = (replies[2]!.result as { tools: { name: string; inputSchema: unknown; annotations: { readOnlyHint: boolean } }[] }).tools;
    assert.equal(tools.length, 52);
    assert.ok(tools.every((t) => t.inputSchema && typeof t.inputSchema === "object"));
    assert.equal(tools.find((t) => t.name === "connections_list_catalog")?.annotations.readOnlyHint, true);
    assert.equal(tools.find((t) => t.name === "connections_run_retl_sync")?.annotations.readOnlyHint, false);

    // resources/read returns ArchwayEvent JSON Schema
    const schemaText = ((replies[3]!.result as { contents: { text: string }[] }).contents[0]!.text);
    assert.equal((JSON.parse(schemaText) as { title: string }).title, "ArchwayEvent");

    // evaluate_filter runs consent gate FIRST: denied email is stripped so filter returns matched=false!
    const evalOut = (replies[4]!.result as { structuredContent: { ok: boolean; matched: boolean; effective_consent_scope: string } }).structuredContent;
    assert.equal(evalOut.ok, true);
    assert.equal(evalOut.matched, false);
    assert.equal(evalOut.effective_consent_scope, "denied");

    // validate_retl_sql rejects quoted forbidden function and sets MCP isError: true
    const sqlRes = replies[5]!.result as { isError?: boolean; structuredContent: { valid: boolean; error: string } };
    assert.equal(sqlRes.isError, true);
    assert.equal(sqlRes.structuredContent.valid, false);
    assert.match(sqlRes.structuredContent.error, /PG_READ_FILE/);

    // verify_webhook verifies cleanly using secret_env without echoing secret
    const whOut = (replies[6]!.result as { isError?: boolean; structuredContent: { ok: boolean; timestampSec: number } });
    assert.equal(whOut.isError, undefined);
    assert.deepEqual(whOut.structuredContent, { ok: true, timestampSec: ts });
    assert.equal(JSON.stringify(replies[6]).includes("whsec_mcp_test_secret_123"), false);

    // Unknown/prototype tool name returns JSON-RPC -32602
    assert.equal((replies[7]!.error as { code: number }).code, -32602);
    // Malformed object `{}` without id returns -32600 with id: null
    assert.equal(replies[8]!.id, null);
    assert.equal((replies[8]!.error as { code: number }).code, -32600);
    // Malformed JSON returns -32700
    assert.equal((replies[9]!.error as { code: number }).code, -32700);
  });

  it("enforces two-key Decision Card gate on mutating tools (confirm=false -> proposal, confirm=true without env -> mutations_disabled, both -> executes)", async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? "GET", url: String(input), body });
      if (String(input).endsWith("/destinations")) {
        return Response.json([{ id: "dest_1", event_filter: { source_ids: ["018f1483-cc54-716e-bf15-1cb35925ae15"], include: ["page_view"] } }]);
      }
      if (String(input).endsWith("/run")) {
        return new Response(
          JSON.stringify({
            sync_id: "00000000-0000-4000-8000-000000000001",
            dry_run: Boolean((body as { dry_run?: boolean } | undefined)?.dry_run),
            rows_scanned: 10,
            added: 3,
            updated: 1,
            removed: 0,
            unchanged: 6,
            events_emitted: 4,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: "dest_1", updated: true }), { status: 200 });
    }) as typeof fetch;

    const client = new ConnectionsAdminClient({ baseUrl: "https://api.example.com", adminKey: "adm_key_1234", fetch: fetchImpl });

    // 1. Default (allowMutations=false, confirm omitted): runs dry_run=true preview and returns Decision Card proposal!
    const safeServer = new ConnectionsMcpServer({ ctx: { client, allowMutations: false, env: {}, now: () => FIXED_NOW } });
    const prop = await safeServer.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "connections_run_retl_sync", arguments: { workspace: "shop", sync_id: "00000000-0000-4000-8000-000000000001" } },
    });
    const propData = (prop!.result as { structuredContent: { status: string; decision_card: { preview: { added: number } } } }).structuredContent;
    assert.equal(propData.status, "proposal_required");
    assert.equal(propData.decision_card.preview.added, 3);
    assert.equal(calls.length, 1);
    assert.equal((calls[0]!.body as { dry_run: boolean }).dry_run, true);

    // 2. confirm=true when allowMutations=false -> refused cleanly (`mutations_disabled`) with isError: true, NEVER sends dry_run=false!
    const denied = await safeServer.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "connections_run_retl_sync", arguments: { workspace: "shop", sync_id: "00000000-0000-4000-8000-000000000001", confirm: true } },
    });
    const deniedRes = denied!.result as { isError?: boolean; structuredContent: { status: string } };
    assert.equal(deniedRes.isError, true);
    assert.equal(deniedRes.structuredContent.status, "mutations_disabled");
    assert.equal(calls.every((c) => (c.body as { dry_run: boolean }).dry_run === true), true);

    // 3. confirm=true AND allowMutations=true -> executes live run!
    const liveServer = new ConnectionsMcpServer({ ctx: { client, allowMutations: true, env: {}, now: () => FIXED_NOW } });
    const exec = await liveServer.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "connections_run_retl_sync", arguments: { workspace: "shop", sync_id: "00000000-0000-4000-8000-000000000001", confirm: true } },
    });
    assert.equal((exec!.result as { structuredContent: { status: string } }).structuredContent.status, "executed");
    assert.equal((calls.at(-1)!.body as { dry_run: boolean }).dry_run, false);
    await liveServer.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "connections_update_destination_filter", arguments: { workspace: "shop", destination_id: "dest_1", exclude: ["purchase"], confirm: true } },
    });
    assert.deepEqual(calls.at(-1)?.body, { event_filter: { include: ["page_view"], exclude: ["purchase"] } });
  });

  it("CLI executes offline filter test, SQL validation, and verify-webhook cleanly", async () => {
    const run = async (argv: string[], env: Record<string, string> = {}) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let out = "";
      let err = "";
      stdout.on("data", (d) => { out += String(d); });
      stderr.on("data", (d) => { err += String(d); });
      const code = await runCli(argv, { stdin: new PassThrough(), stdout, stderr, env, now: () => FIXED_NOW });
      return { code, out, err };
    };

    const f = await run(["filter", "test", 'event_name == "purchase" && properties.value_minor >= 5000']);
    assert.equal(f.code, 0, f.err);
    assert.equal((JSON.parse(f.out) as { matched: boolean }).matched, true);

    const s = await run(["retl", "validate-sql", "SELECT id FROM customers; -- ok"]);
    assert.equal(s.code, 0, s.err);
    assert.equal((JSON.parse(s.out) as { valid: boolean }).valid, true);

    const badSql = await run(["retl", "validate-sql", "DROP TABLE customers"]);
    assert.equal(badSql.code, 1);
    assert.equal((JSON.parse(badSql.out) as { valid: boolean }).valid, false);

    const body = '{"ok":true}';
    const sig = signWebhookBody(body, "whsec_cli_secret_999", Math.floor(FIXED_NOW.getTime() / 1000));
    const v = await run(["verify-webhook", "--signature", sig, "--secret-env", "MY_WH_SECRET", "--body", body], { MY_WH_SECRET: "whsec_cli_secret_999" });
    assert.equal(v.code, 0, v.err);
    assert.equal((JSON.parse(v.out) as { ok: boolean }).ok, true);

    // Failed test-send outcome (`outcomes: [{ ok: false }]`) returns exit code 1 in CLI and isError: true in MCP
    const sourceId = "018f1483-cc54-716e-bf15-1cb35925ae15";
    const requests: unknown[] = [];
    const failedOutcomeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ decision: { kind: "pending" }, outcomes: [{ ok: false, class: "drop", message: "HTTP 400" }] }), { status: 200 });
    }) as typeof fetch;
    const stdout2 = new PassThrough();
    const stderr2 = new PassThrough();
    const failedCliCode = await runCli(["test-send", "shop", "dest_1", "--source-id", sourceId], {
      stdin: new PassThrough(),
      stdout: stdout2,
      stderr: stderr2,
      env: { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "adm_1234" },
      fetch: failedOutcomeFetch,
      now: () => FIXED_NOW,
    });
    assert.equal(failedCliCode, 1);

    const mcpClient = new ConnectionsAdminClient({ baseUrl: "https://api.example.com", adminKey: "adm_1234", fetch: failedOutcomeFetch });
    const mcpSrv = new ConnectionsMcpServer({ ctx: { client: mcpClient, allowMutations: false, env: {}, now: () => FIXED_NOW } });
    const mcpFail = await mcpSrv.handleMessage({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "connections_test_send", arguments: { workspace: "shop", destination_id: "dest_1", source_id: sourceId } },
    });
    assert.equal((mcpFail!.result as { isError?: boolean }).isError, true);
    assert.deepEqual(requests, [{ source_id: sourceId, live: false }, { source_id: sourceId, live: false }]);
  });

  it("exposes Composable CDP MCP tools and CLI subcommands with Decision Card two-key safety gates", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const cdpFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/cdp/profiles")) return new Response(JSON.stringify({ count: 1, profiles: [{ profile_id: "p_1" }] }), { status: 200 });
      if (url.includes("/explain")) return new Response(JSON.stringify({ matched: true, clauses: [] }), { status: 200 });
      if (url.endsWith("/cdp/materialize")) return new Response(JSON.stringify({ audience_entries: 3, cohort_events_emitted: 3 }), { status: 200 });
      if (url.includes("/nodes/send_email/status")) return new Response(JSON.stringify({ ok: true, status: "live" }), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const runCdpCli = async (argv: string[], env: Record<string, string>) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let out = "";
      let err = "";
      stdout.on("data", (d) => { out += String(d); });
      stderr.on("data", (d) => { err += String(d); });
      const code = await runCli(argv, { stdin: new PassThrough(), stdout, stderr, env, fetch: cdpFetch, now: () => FIXED_NOW });
      return { code, out, err };
    };

    const baseEnv = { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "adm_cdp_test" };

    // Read-only CLI commands execute directly
    const profRes = await runCdpCli(["cdp", "profiles", "shop-1"], baseEnv);
    assert.equal(profRes.code, 0, profRes.err);
    assert.equal((JSON.parse(profRes.out) as { count: number }).count, 1);

    const expRes = await runCdpCli(["cdp", "explain", "shop-1", "aud_1", "prof_1"], baseEnv);
    assert.equal(expRes.code, 0, expRes.err);
    assert.equal((JSON.parse(expRes.out) as { matched: boolean }).matched, true);

    // Mutating CLI command without --confirm returns Decision Card proposal with zero HTTP write
    const beforeCalls = calls.length;
    const proposeLive = await runCdpCli(["cdp", "node-status", "shop-1", "j_1", "send_email", "--status", "live"], baseEnv);
    assert.equal(proposeLive.code, 0, proposeLive.err);
    const propJson = JSON.parse(proposeLive.out) as { status: string; decision_card: { risk: string } };
    assert.equal(propJson.status, "proposal_required");
    assert.equal(propJson.decision_card.risk, "high");
    assert.equal(calls.length, beforeCalls);

    // --confirm WITHOUT CONNECTIONS_MCP_ALLOW_MUTATIONS=1 refuses fail-closed with exit code 1
    const deniedMat = await runCdpCli(["cdp", "materialize", "shop-1", "--emit-cohort-events", "--confirm"], baseEnv);
    assert.equal(deniedMat.code, 1);
    assert.equal((JSON.parse(deniedMat.out) as { status: string }).status, "mutations_disabled");

    // --confirm WITH CONNECTIONS_MCP_ALLOW_MUTATIONS=1 executes cleanly
    const execMat = await runCdpCli(["cdp", "materialize", "shop-1", "--emit-cohort-events", "--confirm"], {
      ...baseEnv,
      CONNECTIONS_MCP_ALLOW_MUTATIONS: "1",
    });
    assert.equal(execMat.code, 0, execMat.err);
    assert.equal((JSON.parse(execMat.out) as { status: string }).status, "executed");
    assert.equal((calls.at(-1)!.body as { emit_cohort_events: boolean }).emit_cohort_events, true);
  });
});
