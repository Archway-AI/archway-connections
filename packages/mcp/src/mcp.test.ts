import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { signWebhookBody } from "@archwayai/connections-spec";
import {
  AdminApiError,
  auditConnectionsPermissions,
  ConnectionsAdminClient,
  ConnectionsMcpServer,
  createConnectionsTools,
  initConnectionsAgentPack,
  KNOWN_CONNECTIONS_MCP_TOOLS,
  MUTATING_CONNECTIONS_MCP_TOOLS,
  runCli,
  verifyConnectionsAgentPack,
} from "./index.ts";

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

    // tools/list returns all tools with clean JSON Schemas and annotations
    const tools = (replies[2]!.result as { tools: { name: string; inputSchema: unknown; annotations: { readOnlyHint: boolean } }[] }).tools;
    assert.equal(tools.length, 133);
    assert.equal(new Set(tools.map(t => t.name)).size, tools.length);
    assert.deepEqual([...new Set(tools.map((t) => t.name))].sort(), [...KNOWN_CONNECTIONS_MCP_TOOLS].sort());
    for (const name of [
      "connections_validate_config",
      "connections_export_config",
      "connections_diff_config",
      "connections_config_schema",
      "connections_config_export",
      "connections_config_validate",
      "connections_config_diff",
      "connections_permissions_audit",
      "connections_pack_verify",
      "connections_list_retl_runs",
      "connections_get_retl_trigger",
      "connections_review_retl_deletion",
      "connections_get_retl_run",
      "connections_list_retl_drafts",
      "connections_get_retl_draft",
      "connections_get_retl_draft_query",
      "connections_export_retl_draft",
      "connections_preview_retl_promotion",
      "cdp_klaviyo_subscriptions",
      "cdp_klaviyo_membership",
      "connections_import_segment_plan",
      "connections_import_rudderstack_config",
      "connections_import_elevar_config",
      "connections_shadow_parity_report",
      "connections_dual_run_parity_diff",
      "connections_synthesize_cutover",
    ]) {
      assert.equal(tools.find(t => t.name === name)?.annotations.readOnlyHint, true, name);
    }
    assert.equal(tools.find(t => t.name === "connections_trigger_retl_sync")?.annotations.readOnlyHint, false);
    assert.equal(tools.find(t => t.name === "connections_submit_retl_promotion")?.annotations.readOnlyHint, false);
    assert.equal(tools.find(t => t.name === "connections_withdraw_retl_draft")?.annotations.readOnlyHint, false);
    assert.deepEqual(tools.find(t => t.name === "connections_delete_retl_sync")?.annotations, {
      readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true,
    });
    assert.equal(tools.find(t => t.name === "cdp_test_klaviyo_subscription")?.annotations.readOnlyHint, false);
    assert.equal(tools.find(t => t.name === "connections_apply_config")?.annotations.readOnlyHint, false);
    assert.equal(tools.find(t => t.name === "connections_config_apply")?.annotations.readOnlyHint, false);
    assert.deepEqual(tools.find(t => t.name === "connections_cancel_retl_run")?.annotations, {
      readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true,
    });
    assert.equal(tools.find((t) => t.name === "connections_update_destination_money")?.annotations.readOnlyHint, false);
    for (const name of ["connections_describe_fields", "connections_money"]) {
      assert.deepEqual(tools.find((t) => t.name === name)?.annotations, {
        readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
      });
    }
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

  it("describes canonical fields over real stdio, without a workspace or credentials", () => {
    const call = (args: object) => ({ method: "tools/call", params: { name: "connections_describe_fields", arguments: args } });
    const messages = [
      { method: "resources/list" },
      { method: "resources/read", params: { uri: "archway://connections/spec/event-schema" } },
      call({ field: "anonymous_id" }),
      call({ field: "revenue", event_name: "purchase" }),
      call({ field: "revenue", event_name: "page_view" }),
      call({ field: "unknown_field" }),
      call({ field: "a".repeat(257) }),
      call({ field: "anonymous_id", event: { user_id: "example" } }),
      { method: "tools/call", params: { name: "connections_money", arguments: { currency: "usd", decimal: "1.005" } } },
    ];
    const input = messages.map((msg, id) => JSON.stringify({ jsonrpc: "2.0", id, ...msg })).join("\n") + "\n";
    const proc = spawnSync(process.execPath, ["mcp-main.ts"], { cwd: import.meta.dirname, env: {}, input, encoding: "utf8" });
    assert.equal(proc.status, 0, proc.stderr);
    const replies = proc.stdout.trim().split("\n").map((line) => JSON.parse(line).result);
    assert.equal(replies.length, messages.length);
    assert.match(replies[0].resources[0].description, /archway\.event\.v1/);
    const schema = JSON.parse(replies[1].contents[0].text);
    const catalog = schema["x-archway-fields"];
    assert.ok(Array.isArray(catalog));
    const identity = replies[2].structuredContent;
    assert.equal(identity.version, "archway.event.v1");
    assert.equal(identity.fields.length, 1);
    assert.equal(identity.fields[0].path, "identity.instance_id");
    assert.ok(identity.fields[0].privacy);
    assert.ok(identity.fields[0].aliases.includes("anonymous_id"));
    const purchase = replies[3].structuredContent;
    assert.equal(purchase.fields.length, 1);
    assert.equal(purchase.fields[0].path, "properties.revenue_minor");
    assert.ok(purchase.fields[0].unit);
    assert.equal(purchase.fields[0].currency, "properties.currency");
    for (const field of [identity.fields[0], purchase.fields[0]]) {
      assert.deepEqual(catalog.find((item) => item.path === field.path), field);
    }
    for (const reply of replies.slice(4, 6)) {
      assert.deepEqual(reply.structuredContent.fields, []);
      assert.match(reply.structuredContent.message, /no .*match/i);
    }
    for (const reply of replies.slice(6, 8)) assert.equal(reply.isError, true);
    assert.deepEqual(replies[8].structuredContent, { currency: "USD", exponent: 2, minor: 101, decimal: "1.01" });
  });

  it("converts exactly one explicit money amount offline, including the safe integer limit", async () => {
    const server = new ConnectionsMcpServer({ ctx: { allowMutations: false, env: {}, now: () => FIXED_NOW } });
    const call = async (args: object) => {
      const reply = await server.handleMessage({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "connections_money", arguments: args },
      });
      return reply?.result as { structuredContent?: unknown; isError?: boolean };
    };
    for (const result of [
      { currency: "USD", exponent: 2, minor: Number.MAX_SAFE_INTEGER, decimal: "90071992547409.91" },
      { currency: "KWD", exponent: 3, minor: 120, decimal: "0.120" },
      { currency: "JPY", exponent: 0, minor: 0, decimal: "0" },
    ]) {
      assert.deepEqual((await call({ currency: result.currency, minor: result.minor })).structuredContent, result);
      assert.deepEqual((await call({ currency: result.currency, decimal: result.decimal })).structuredContent, result);
    }
    for (const invalid of [
      {}, { minor: 1, decimal: "0.01" }, { minor: 1.1 }, { minor: -1 }, { minor: Number.MAX_SAFE_INTEGER + 1 },
      { decimal: "90071992547409.92" }, { decimal: 12.34 }, { decimal: "1e2" }, { decimal: "-1" },
      { currency: "US", minor: 1 }, { currency: undefined, minor: 1 },
    ]) {
      assert.equal((await call({ currency: "USD", ...invalid })).isError, true, JSON.stringify(invalid));
    }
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

  it("CLI supports offline lookup, conversion, filtering, SQL validation and webhook verification", async () => {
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

    const fields = await run(["describe-fields", "revenue", "--event-name", "purchase"]);
    assert.equal(fields.code, 0, fields.err);
    assert.equal(JSON.parse(fields.out).fields[0].path, "properties.revenue_minor");
    const ambiguous = await run(["describe-fields", "total"]);
    assert.equal(ambiguous.code, 0, ambiguous.err);
    const { fields: matches, message } = JSON.parse(ambiguous.out);
    assert.deepEqual(matches.map((field: { path: string }) => field.path).sort(), ["properties.order_total_minor", "properties.refund_minor"]);
    assert.match(message, /event_name/);
    const refund = await run(["describe-fields", "total", "--event-name", "refund"]);
    assert.equal(JSON.parse(refund.out).fields[0].path, "properties.refund_minor");
    const money = await run(["money", "--currency", "USD", "--decimal", "12.34"]);
    assert.equal(money.code, 0, money.err);
    assert.equal(JSON.parse(money.out).minor, 1234);
    const yen = await run(["money", "--currency", "JPY", "--minor", "1234"]);
    assert.equal(yen.code, 0, yen.err);
    assert.equal(JSON.parse(yen.out).decimal, "1234");
    for (const invalid of ["", "1e2", "0x01", "9007199254740990.1"]) {
      assert.equal((await run(["money", "--currency", "USD", "--minor", invalid])).code, 2);
    }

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

  it("exposes Estate Config-as-Code v1 MCP tools, resource URI, CLI commands, drift exit codes, and invocation logging", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "connections-mcp-v1-"));
    try {
      assert.equal(createConnectionsTools().size, KNOWN_CONNECTIONS_MCP_TOOLS.size);
      const packDir = resolve(import.meta.dirname, "..", "..", "..", "agent-pack");
      const configPath = join(packDir, "config.json");
      const stagingPath = join(packDir, "overlays", "staging.json");
      const baseConfig = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      const stagingOverlay = JSON.parse(readFileSync(stagingPath, "utf8")) as Record<string, unknown>;

      const planHashClean = `sha256:${"a".repeat(64)}`;
      const planHashDrift = `sha256:${"b".repeat(64)}`;
      const rev1 = `sha256:${"1".repeat(64)}`;
      const rev2 = `sha256:${"2".repeat(64)}`;

      const requests: Array<{ method: string; url: string; headers: Record<string, string>; body?: unknown }> = [];
      let simulateDrift = false;
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => { headers[k.toLowerCase()] = v; });
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        requests.push({ method, url, headers, body });

        if (url.endsWith("/config/export")) {
          return Response.json({
            schema: "archway.connections.config.v1",
            schema_version: "1",
            revision: rev1,
            content_sha256: "1".repeat(64),
            config: baseConfig,
            cdp_enabled: false,
          });
        }
        if (url.endsWith("/config/diff")) {
          return Response.json({
            ok: true,
            schema: "archway.connections.config.v1",
            schema_version: "1",
            current_revision: rev1,
            desired_revision: simulateDrift ? rev2 : rev1,
            plan_hash: simulateDrift ? planHashDrift : planHashClean,
            prune: Boolean((body as { prune?: boolean } | undefined)?.prune),
            has_changes: simulateDrift,
            summary: { create: simulateDrift ? 1 : 0, update: 0, delete: 0, unchanged: 1 },
            risk: { level: simulateDrift ? "low" : "none", reasons: [] },
            changes: [],
            unmanaged: [],
            warnings: [],
          });
        }
        if (url.endsWith("/config/apply")) {
          const b = body as { dry_run?: boolean };
          return Response.json({
            ok: true,
            schema: "archway.connections.config.v1",
            schema_version: "1",
            dry_run: b.dry_run !== false,
            applied: b.dry_run === false,
            idempotent_replay: false,
            previous_revision: rev1,
            revision: b.dry_run === false ? rev2 : rev1,
            content_sha256: b.dry_run === false ? "2".repeat(64) : "1".repeat(64),
            plan_hash: planHashDrift,
            plan: { has_changes: true, summary: { create: 1, update: 0, delete: 0, unchanged: 0 } },
            config: baseConfig,
            rollback_snapshot: baseConfig,
            applied_counts: b.dry_run === false ? { destinations: 1 } : {},
            warnings: [],
          });
        }
        return Response.json({ error: { code: "NOT_FOUND", message: "missing" } }, { status: 404 });
      }) as typeof fetch;

      const client = new ConnectionsAdminClient({
        baseUrl: "https://api.example.com",
        adminKey: "adm_v1_secret_token",
        fetch: mockFetch,
      });

      // MCP resources/list and resources/read include archway://connections/config/schema
      const mcp = new ConnectionsMcpServer({
        ctx: { client, allowMutations: false, env: {}, now: () => FIXED_NOW },
      });
      const resList = (await mcp.handleMessage({ jsonrpc: "2.0", id: 1, method: "resources/list" }))?.result as {
        resources: Array<{ uri: string }>;
      };
      assert.ok(resList.resources.some((r) => r.uri === "archway://connections/config/schema"));
      const resRead = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: "archway://connections/config/schema" },
      }))?.result as { contents: Array<{ text: string }> };
      assert.equal(JSON.parse(resRead.contents[0]!.text).$schema, "https://json-schema.org/draft/2020-12/schema");

      // MCP connections_config_validate offline with overlay
      const valRes = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "connections_config_validate", arguments: { config: baseConfig, overlay: stagingOverlay } },
      }))?.result as { isError?: boolean; structuredContent: { valid: boolean; content_sha256: string } };
      assert.equal(valRes.isError, undefined);
      assert.equal(valRes.structuredContent.valid, true);
      assert.match(valRes.structuredContent.content_sha256, /^[0-9a-f]{64}$/);

      // MCP connections_config_apply defaults dry_run=true!
      const defaultApply = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "connections_config_apply", arguments: { workspace: "shop", config: baseConfig } },
      }))?.result as { structuredContent: { dry_run: boolean; applied: boolean } };
      assert.equal(defaultApply.structuredContent.dry_run, true);
      assert.equal(defaultApply.structuredContent.applied, false);

      // MCP live apply without confirm -> Decision Card proposal_required
      simulateDrift = true;
      const proposal = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "connections_config_apply", arguments: { workspace: "shop", config: baseConfig, dry_run: false } },
      }))?.result as { structuredContent: { status: string; decision_card: { payload: { plan_hash: string } } } };
      assert.equal(proposal.structuredContent.status, "proposal_required");
      assert.equal(proposal.structuredContent.decision_card.payload.plan_hash, planHashDrift);

      // MCP live apply with confirm=true & allowMutations=false -> mutations_disabled
      const denied = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "connections_config_apply",
          arguments: { workspace: "shop", config: baseConfig, dry_run: false, confirm: true, plan_hash: planHashDrift },
        },
      }))?.result as { isError?: boolean; structuredContent: { status: string } };
      assert.equal(denied.isError, true);
      assert.equal(denied.structuredContent.status, "mutations_disabled");

      // MCP live apply with confirm=true & allowMutations=true but missing plan_hash -> approval_mismatch
      const liveMcp = new ConnectionsMcpServer({
        ctx: { client, allowMutations: true, env: {}, now: () => FIXED_NOW },
      });
      const noHash = (await liveMcp.handleMessage({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "connections_config_apply", arguments: { workspace: "shop", config: baseConfig, dry_run: false, confirm: true } },
      }))?.result as { isError?: boolean; structuredContent: { status: string; error: string } };
      assert.equal(noHash.isError, true);
      assert.equal(noHash.structuredContent.error, "PLAN_HASH_REQUIRED");

      // MCP live apply with confirm=true + plan_hash + expected_revision + idempotency_key -> executes & sends headers!
      const executed = (await liveMcp.handleMessage({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "connections_config_apply",
          arguments: {
            workspace: "shop",
            config: baseConfig,
            overlay: stagingOverlay,
            dry_run: false,
            confirm: true,
            plan_hash: planHashDrift,
            expected_revision: rev1,
            idempotency_key: "idem-mcp-1",
          },
        },
      }))?.result as { isError?: boolean; structuredContent: { status: string; applied: boolean } };
      assert.equal(executed.isError, undefined);
      assert.equal(executed.structuredContent.status, "executed");
      assert.equal(executed.structuredContent.applied, true);
      const lastReq = requests.at(-1)!;
      assert.equal(new URL(lastReq.url).pathname, "/v1/config/apply");
      assert.equal(lastReq.headers["x-archway-workspace"], "shop");
      assert.equal(lastReq.headers["if-match"], `"${rev1}"`);
      assert.equal(lastReq.headers["idempotency-key"], "idem-mcp-1");
      assert.ok(requests.some((r) => new URL(r.url).pathname === "/v1/config/diff" && r.headers["x-archway-workspace"] === "shop"));

      // P2-2: connections_config_validate with explicit workspace fails when no client is configured (no silent offline downgrade)
      const offlineMcp = new ConnectionsMcpServer({
        ctx: { client: undefined, allowMutations: false, env: {}, now: () => FIXED_NOW },
      });
      const missingClientVal = (await offlineMcp.handleMessage({
        jsonrpc: "2.0",
        id: 81,
        method: "tools/call",
        params: { name: "connections_config_validate", arguments: { workspace: "shop", config: baseConfig } },
      }))?.result as { isError?: boolean };
      assert.equal(missingClientVal.isError, true);

      // CLI helper
      const run = async (argv: string[], env: Record<string, string> = {}) => {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let out = "";
        let err = "";
        stdout.on("data", (d) => { out += String(d); });
        stderr.on("data", (d) => { err += String(d); });
        const code = await runCli(argv, { stdin: new PassThrough(), stdout, stderr, env, fetch: mockFetch, now: () => FIXED_NOW });
        return { code, out, err };
      };
      const apiEnv = { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "adm_v1_secret_token" };

      // CLI config schema + --compact
      const schemaRes = await run(["config", "schema", "--json", "--compact"]);
      assert.equal(schemaRes.code, 0, schemaRes.err);
      assert.equal(schemaRes.out.trim().includes("\n"), false);
      assert.equal(JSON.parse(schemaRes.out).$schema, "https://json-schema.org/draft/2020-12/schema");

      // CLI config drift: exit 0 clean, exit 2 drift detected, exit 1 on typed error
      simulateDrift = false;
      const driftClean = await run(["config", "drift", "shop", "--config-file", configPath, "--overlay", stagingPath], apiEnv);
      assert.equal(driftClean.code, 0, driftClean.err);
      assert.equal(JSON.parse(driftClean.out).has_changes, false);

      simulateDrift = true;
      const driftDetected = await run(["config", "drift", "shop", "--config-file", configPath, "--overlay", stagingPath], apiEnv);
      assert.equal(driftDetected.code, 2, driftDetected.err);
      assert.equal(JSON.parse(driftDetected.out).has_changes, true);

      const driftMissingFile = await run(["config", "drift", "shop", "--config-file", join(tmpDir, "missing.json")], apiEnv);
      assert.equal(driftMissingFile.code, 1);
      assert.equal(typeof JSON.parse(driftMissingFile.err).error.code, "string");

      // P2-3: config drift parse/usage errors return exit 1 (so exit 2 exclusively means drift!)
      const driftUnknownFlag = await run(["config", "drift", "shop", "--unknown-flag-xyz"], apiEnv);
      assert.equal(driftUnknownFlag.code, 1);

      // P2-3: dry-run config apply without --confirm that errors early does NOT write to ARCHWAY_CLI_LOG_PATH
      const earlyErrLogPath = join(tmpDir, "early-err-invocations.jsonl");
      const earlyErrApply = await run(
        ["config", "apply", "shop", "--config-file", join(tmpDir, "missing.json")],
        { ...apiEnv, ARCHWAY_CLI_LOG_PATH: earlyErrLogPath, AGENT_TOOL_CALL_ID: "tc_early_dry" },
      );
      assert.equal(earlyErrApply.code, 1);
      assert.equal(existsSync(earlyErrLogPath), false);

      // CLI invocation logging: dry-run logs to stderr ONLY (zero writes to ARCHWAY_CLI_LOG_PATH, zero secrets/args)
      const logPath = join(tmpDir, "cli-invocations.jsonl");
      const dryRunApply = await run(
        ["config", "apply", "shop", "--config-file", configPath, "--dry-run"],
        { ...apiEnv, ARCHWAY_CLI_LOG_PATH: logPath, AGENT_TOOL_CALL_ID: "tc_dry_001" },
      );
      assert.equal(dryRunApply.code, 0);
      assert.equal(existsSync(logPath), false);
      const dryLogLine = JSON.parse(dryRunApply.err.trim()) as Record<string, unknown>;
      assert.equal(dryLogLine.command, "config.apply");
      assert.equal(dryLogLine.tool_call_id, "tc_dry_001");
      assert.equal(dryLogLine.mutated, false);
      assert.equal(dryLogLine.exit_code, 0);
      assert.equal(dryRunApply.err.includes("adm_v1_secret_token"), false);
      assert.equal(dryRunApply.err.includes(configPath), false);

      // Live apply appends to ARCHWAY_CLI_LOG_PATH with mutated: true and zero secrets/args
      const liveApply = await run(
        [
          "config", "apply", "shop",
          "--config-file", configPath,
          "--confirm",
          "--plan-hash", planHashDrift,
          "--expected-revision", rev1,
          "--idempotency-key", "idem-cli-1",
        ],
        {
          ...apiEnv,
          CONNECTIONS_MCP_ALLOW_MUTATIONS: "1",
          ARCHWAY_CLI_LOG_PATH: logPath,
          AGENT_TOOL_CALL_ID: "tc_live_002",
        },
      );
      assert.equal(liveApply.code, 0, liveApply.err);
      assert.equal(existsSync(logPath), true);
      const liveLog = JSON.parse(readFileSync(logPath, "utf8").trim()) as Record<string, unknown>;
      assert.equal(liveLog.command, "config.apply");
      assert.equal(liveLog.tool_call_id, "tc_live_002");
      assert.equal(liveLog.mutated, true);
      assert.equal(liveLog.exit_code, 0);
      assert.equal(readFileSync(logPath, "utf8").includes("adm_v1_secret_token"), false);
      assert.equal(readFileSync(logPath, "utf8").includes("idem-cli-1"), false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies committed agent-pack and fails closed on tamper, byte mismatch, symlink, wildcard, SKILL escalation, or raw secret", async () => {
    const committedPack = resolve(import.meta.dirname, "..", "..", "..", "agent-pack");
    const verified = verifyConnectionsAgentPack(committedPack);
    assert.equal(verified.ok, true, JSON.stringify(verified.issues));
    assert.equal(verified.evals_passed >= 5, true);
    const audited = auditConnectionsPermissions(committedPack);
    assert.equal(audited.ok, true, JSON.stringify(audited.issues));

    const tmpDir = mkdtempSync(join(tmpdir(), "connections-pack-test-"));
    try {
      // init creates a verified pack and refuses overwriting without --force
      const initDir = join(tmpDir, "scaffolded");
      const initRes = initConnectionsAgentPack(initDir, { brand: "Acme Commerce" });
      assert.equal(initRes.ok, true);
      assert.equal(verifyConnectionsAgentPack(initDir).ok, true);
      assert.equal(initConnectionsAgentPack(initDir, { brand: "Acme Commerce" }).code, "TARGET_NOT_EMPTY");
      assert.equal(initConnectionsAgentPack(initDir, { brand: "Acme Commerce", force: true }).ok, true);

      // 1. Tampered file fails checksum & byte-size check
      const tampered = join(tmpDir, "tampered");
      cpSync(committedPack, tampered, { recursive: true });
      writeFileSync(join(tampered, "AGENTS.md"), `${readFileSync(join(tampered, "AGENTS.md"), "utf8")}\nextra\n`);
      const tamperRes = verifyConnectionsAgentPack(tampered);
      assert.equal(tamperRes.ok, false);
      assert.ok(tamperRes.issues.some((i) => i.code === "CHECKSUM_MISMATCH"));
      assert.ok(tamperRes.issues.some((i) => i.code === "BYTE_SIZE_MISMATCH"));

      // 2. Unlisted extra file fails
      const extra = join(tmpDir, "extra");
      cpSync(committedPack, extra, { recursive: true });
      writeFileSync(join(extra, "stray.txt"), "unlisted");
      const extraRes = verifyConnectionsAgentPack(extra);
      assert.equal(extraRes.ok, false);
      assert.ok(extraRes.issues.some((i) => i.code === "UNLISTED_FILE"));

      // 3. Symlink fails closed
      const sym = join(tmpDir, "symlinked");
      cpSync(committedPack, sym, { recursive: true });
      symlinkSync(join(sym, "AGENTS.md"), join(sym, "link.md"));
      const symRes = verifyConnectionsAgentPack(sym);
      assert.equal(symRes.ok, false);
      assert.ok(symRes.issues.some((i) => i.code === "SYMLINK_FORBIDDEN"));

      // 4. Wildcard permission & non-deny default_policy fail audit
      const wild = join(tmpDir, "wildcard");
      cpSync(committedPack, wild, { recursive: true });
      const perms = JSON.parse(readFileSync(join(wild, "permissions.json"), "utf8")) as Record<string, unknown>;
      perms.default_policy = "allow";
      perms.allow = ["connections_*"];
      writeFileSync(join(wild, "permissions.json"), JSON.stringify(perms, null, 2));
      const wildAudit = auditConnectionsPermissions(wild);
      assert.equal(wildAudit.ok, false);
      assert.ok(wildAudit.issues.some((i) => i.code === "DEFAULT_POLICY_NOT_DENY"));
      assert.ok(wildAudit.issues.some((i) => i.code === "WILDCARD_PERMISSION_FORBIDDEN"));

      // 5. SKILL.md requesting a tool outside permissions.json allow fails
      const esc = join(tmpDir, "skill-escalation");
      cpSync(committedPack, esc, { recursive: true });
      const skillPath = join(esc, "skills", "connections-config-ops", "SKILL.md");
      writeFileSync(
        skillPath,
        readFileSync(skillPath, "utf8").replace(
          "  - connections_pack_verify",
          "  - connections_pack_verify\n  - connections_config_apply",
        ),
      );
      const escRes = verifyConnectionsAgentPack(esc);
      assert.equal(escRes.ok, false);
      assert.ok(escRes.issues.some((i) => i.code === "SKILL_TOOL_NOT_ALLOWED"));

      // 6. Raw secret injected into pack file fails
      const leak = join(tmpDir, "raw-secret");
      cpSync(committedPack, leak, { recursive: true });
      const synthToken = ["sk", "live", "9876543210abcdef"].join("_");
      writeFileSync(join(leak, "AGENTS.md"), `${readFileSync(join(leak, "AGENTS.md"), "utf8")}\n${synthToken}\n`);
      const leakRes = verifyConnectionsAgentPack(leak);
      assert.equal(leakRes.ok, false);
      assert.ok(leakRes.issues.some((i) => i.code === "RAW_SECRET_FORBIDDEN"));

      // CLI pack verify & permissions audit commands
      const runPackCli = async (argv: string[]) => {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let out = "";
        let err = "";
        stdout.on("data", (d) => { out += String(d); });
        stderr.on("data", (d) => { err += String(d); });
        const code = await runCli(argv, { stdin: new PassThrough(), stdout, stderr, env: {}, now: () => FIXED_NOW });
        return { code, out, err };
      };
      assert.equal((await runPackCli(["pack", "verify", committedPack])).code, 0);
      assert.equal((await runPackCli(["permissions", "audit", committedPack])).code, 0);
      assert.equal((await runPackCli(["pack", "verify", tampered])).code, 1);
      assert.equal((await runPackCli(["permissions", "audit", wild])).code, 1);

      // P1-3: mcp.json rejects literal secrets, unsafe CONNECTIONS_MCP_ALLOW_MUTATIONS=1, and URL credentials; accepts ${ENV_VAR} placeholders
      const badMcp = join(tmpDir, "bad-mcp");
      cpSync(committedPack, badMcp, { recursive: true });
      writeFileSync(
        join(badMcp, "mcp.json"),
        JSON.stringify(
          {
            schema: "archway.mcp_client.v1",
            mcpServers: {
              "archway-connections": {
                transport: "http",
                url: `https://${["usr", "pw123"].join(":")}@connections.example.com/mcp`,
                env: {
                  CONNECTIONS_ADMIN_KEY: "literal-admin-key-not-placeholder",
                  CONNECTIONS_MCP_ALLOW_MUTATIONS: "1",
                },
                headers: {
                  Authorization: "Bearer literal-bearer-token",
                },
              },
            },
          },
          null,
          2,
        ),
      );
      const badMcpAudit = auditConnectionsPermissions(badMcp);
      assert.equal(badMcpAudit.ok, false);
      assert.ok(badMcpAudit.issues.some((i) => i.code === "UNSAFE_MCP_MUTATIONS_ENABLED"));
      assert.ok(badMcpAudit.issues.some((i) => i.code === "RAW_SECRET_FORBIDDEN" && i.path.includes("CONNECTIONS_ADMIN_KEY")));
      assert.ok(badMcpAudit.issues.some((i) => i.code === "RAW_SECRET_FORBIDDEN" && i.path.includes("Authorization")));
      assert.ok(badMcpAudit.issues.some((i) => i.code === "RAW_SECRET_FORBIDDEN" && i.path.includes("url")));

      const goodPlaceholderMcp = join(tmpDir, "good-placeholder-mcp");
      cpSync(committedPack, goodPlaceholderMcp, { recursive: true });
      writeFileSync(
        join(goodPlaceholderMcp, "mcp.json"),
        JSON.stringify(
          {
            schema: "archway.mcp_client.v1",
            mcpServers: {
              "archway-connections": {
                transport: "http",
                url: "https://connections.example.com/mcp",
                env: {
                  CONNECTIONS_ADMIN_KEY: "${CONNECTIONS_ADMIN_KEY}",
                  CONNECTIONS_MCP_ALLOW_MUTATIONS: "0",
                },
                headers: {
                  Authorization: "Bearer ${CONNECTIONS_ADMIN_KEY}",
                },
              },
            },
          },
          null,
          2,
        ),
      );
      const goodMcpAudit = auditConnectionsPermissions(goodPlaceholderMcp);
      assert.equal(goodMcpAudit.ok, true, JSON.stringify(goodMcpAudit.issues));

      // P1-6: verifyConnectionsAgentPack returns immediately on symlink WITHOUT reading files; auditConnectionsPermissions rejects symlinked files/root
      const symTarget = join(tmpDir, "dangling-symlink-pack");
      cpSync(committedPack, symTarget, { recursive: true });
      rmSync(join(symTarget, "permissions.json"));
      symlinkSync(join(tmpDir, "does-not-exist-anywhere"), join(symTarget, "permissions.json"));
      const symVerify = verifyConnectionsAgentPack(symTarget);
      assert.equal(symVerify.ok, false);
      assert.deepEqual(
        symVerify.issues.map((i) => i.code),
        ["SYMLINK_FORBIDDEN"],
      );
      const symAudit = auditConnectionsPermissions(symTarget);
      assert.equal(symAudit.ok, false);
      assert.ok(symAudit.issues.some((i) => i.code === "SYMLINK_FORBIDDEN" && i.path === "permissions.json"));

      const symRoot = join(tmpDir, "symlink-root");
      symlinkSync(committedPack, symRoot);
      const symRootAudit = auditConnectionsPermissions(symRoot);
      assert.equal(symRootAudit.ok, false);
      assert.equal(symRootAudit.issues[0]?.code, "SYMLINK_FORBIDDEN");

      // P2-7: column-0 YAML list in SKILL.md, nested skills/a/b/SKILL.md, and mutating tool approval gate audit
      const nestedSkillPack = join(tmpDir, "nested-skill-pack");
      cpSync(committedPack, nestedSkillPack, { recursive: true });
      mkdirSync(join(nestedSkillPack, "skills", "nested", "ops"), { recursive: true });
      writeFileSync(
        join(nestedSkillPack, "skills", "nested", "ops", "SKILL.md"),
        "---\nname: nested-ops\ndescription: Nested skill\nallowed-tools:\n- connections_config_export\n- connections_config_apply\n---\n# Nested\n",
      );
      const nestedVerify = verifyConnectionsAgentPack(nestedSkillPack);
      assert.equal(nestedVerify.ok, false);
      assert.ok(
        nestedVerify.issues.some(
          (i) => i.code === "SKILL_TOOL_NOT_ALLOWED" && i.path === "skills/nested/ops/SKILL.md",
        ),
      );

      // P2-7: MUTATING_CONNECTIONS_MCP_TOOLS matches every write tool in createConnectionsTools(), and ungated mutating tool in allow fails audit
      const registryTools = createConnectionsTools();
      const writeToolNames = [...registryTools.values()]
        .filter((t) => !t.annotations.readOnlyHint)
        .map((t) => t.name)
        .sort();
      assert.deepEqual([...MUTATING_CONNECTIONS_MCP_TOOLS].sort(), writeToolNames);

      const ungatedMut = join(tmpDir, "ungated-mutation");
      cpSync(committedPack, ungatedMut, { recursive: true });
      const mutPerms = JSON.parse(readFileSync(join(ungatedMut, "permissions.json"), "utf8")) as {
        allow: string[];
      };
      mutPerms.allow.push("connections_apply_config");
      writeFileSync(join(ungatedMut, "permissions.json"), JSON.stringify(mutPerms, null, 2));
      const mutAudit = auditConnectionsPermissions(ungatedMut);
      assert.equal(mutAudit.ok, false);
      assert.ok(mutAudit.issues.some((i) => i.code === "MISSING_MUTATION_APPROVAL_GATE"));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exposes read-only connections_analytics_overview MCP tool wired to GET analytics/overview", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({
          workspace: { id: "01a28e92-ac48-7200-8623-2a66b2dd55cb", slug: "archwayai-com", name: "Archway AI" },
          window: { days: 14, from: "2026-12-05T00:00:00.000Z", to: "2026-12-19T00:00:00.000Z", environment: "production" },
          engine: "clickhouse",
          totals: { events: 50, page_views: 40, unique_instances: 20, unique_sessions: 25, leads: 3, sign_ups: 1, link_clicks: 5 },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const client = new ConnectionsAdminClient({ baseUrl: "https://ingest.example.com", adminKey: "adm_test_1234", fetch: fetchImpl });
    const mcp = new ConnectionsMcpServer({ ctx: { client, allowMutations: false, env: {}, now: () => FIXED_NOW } });
    const res = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name: "connections_analytics_overview", arguments: { workspace: "archwayai-com", days: 14, environment: "production" } },
    });
    const out = (res as { result: { isError?: boolean; structuredContent: { engine: string; totals: { leads: number } } } }).result;
    assert.equal(out.isError, undefined);
    assert.equal(out.structuredContent.engine, "clickhouse");
    assert.equal(out.structuredContent.totals.leads, 3);
    assert.equal(calls[0], "https://ingest.example.com/admin/v1/workspaces/archwayai-com/analytics/overview?days=14&environment=production");
  });

  it("declares the connections-mcp bin alias in package.json bin and publishConfig.bin", () => {
    const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8")) as {
      bin?: Record<string, string>;
      publishConfig?: { bin?: Record<string, string> };
    };
    assert.equal(manifest.bin?.["connections-mcp"], "./src/mcp-main.ts");
    assert.equal(manifest.bin?.["archway-connections-mcp"], "./src/mcp-main.ts");
    assert.equal(manifest.bin?.["archway-connections"], "./src/cli-main.ts");
    assert.equal(manifest.publishConfig?.bin?.["connections-mcp"], "./dist/mcp-main.js");
    assert.equal(manifest.publishConfig?.bin?.["archway-connections-mcp"], "./dist/mcp-main.js");
    assert.equal(manifest.publishConfig?.bin?.["archway-connections"], "./dist/cli-main.js");
  });

  it("prints stdio MCP usage on --help/-h and version on --version/-v while preserving stdio JSON-RPC", () => {
    const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8")) as {
      version: string;
    };

    for (const flag of ["--help", "-h"]) {
      const proc = spawnSync(process.execPath, ["mcp-main.ts", flag], {
        cwd: import.meta.dirname,
        env: {},
        input: "",
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(proc.status, 0, `${flag} stderr: ${proc.stderr}`);
      assert.equal(proc.stderr, "");
      assert.ok(proc.stdout.trim().length > 0, `${flag} produced empty stdout`);
      assert.match(proc.stdout, /MCP/);
      assert.match(proc.stdout, /stdio/i);
      assert.match(proc.stdout, /connections-mcp/);
      assert.match(proc.stdout, /archway-connections/);
    }

    for (const flag of ["--version", "-v"]) {
      const proc = spawnSync(process.execPath, ["mcp-main.ts", flag], {
        cwd: import.meta.dirname,
        env: {},
        input: "",
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(proc.status, 0, `${flag} stderr: ${proc.stderr}`);
      assert.equal(proc.stderr, "");
      assert.equal(proc.stdout.trim(), manifest.version);
    }

    const rpcInput = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    ].join("\n") + "\n";

    for (const extraArgs of [[], ["mcp"]]) {
      const proc = spawnSync(process.execPath, ["mcp-main.ts", ...extraArgs], {
        cwd: import.meta.dirname,
        env: {},
        input: rpcInput,
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(proc.status, 0, `args=${JSON.stringify(extraArgs)} stderr: ${proc.stderr}`);
      assert.equal(proc.stderr, "");
      const replies = proc.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
      assert.equal(replies.length, 2);
      assert.equal(replies[0]!.id, 1);
      assert.deepEqual(replies[0]!.result.serverInfo, { name: "@archwayai/connections-mcp", version: manifest.version });
      assert.deepEqual(replies[1], { jsonrpc: "2.0", id: 2, result: {} });
    }
  });
});
