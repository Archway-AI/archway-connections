import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConnectionsMcpServer, handleWorkspaceMcp, type WorkspaceMcpReads } from "./index.ts";

const sync = "019cfb03-4272-7e8d-9ab1-643c85a61aca";
const run = "019cfb03-4272-7e8d-9ab1-643c85a61acb";
const names = [
  "connections_find_retl_syncs", "connections_list_retl_runs",
  "connections_get_retl_run", "connections_explain_retl_sync",
];
const headers = { "content-type": "application/json; charset=utf-8", accept: "application/json, text/event-stream" };
const rpc = (method: string, params = {}) => ({ jsonrpc: "2.0", id: "test", method, params });
const call = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });

function fixture(overrides: Partial<WorkspaceMcpReads> = {}) {
  const calls: unknown[][] = [];
  const record = async (...args: unknown[]) => {
    calls.push(args);
    return { status: "cancelled", warehouse_stop: "stopped" };
  };
  const reads = { findSyncs: record, listRuns: record, getRun: record, explain: record, ...overrides };
  const send = (message: unknown, extra = {}, method = "POST") => {
    const body = Buffer.isBuffer(message) ? Uint8Array.from(message) : typeof message === "string" ? message : JSON.stringify(message);
    return handleWorkspaceMcp(new Request("https://connections.example/mcp", {
      method, headers: { ...headers, ...extra },
      body: method === "GET" ? undefined : body,
    }), reads);
  };
  return { send, calls };
}

describe("workspace MCP over HTTP", () => {
  it("negotiates only the tool surface, with no session or change to stdio", async () => {
    const { send } = fixture();
    for (const version of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
      const reply = await send(rpc("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } }),
        { "mcp-protocol-version": version });
      assert.equal(reply.status, 200);
      assert.equal(reply.headers.get("mcp-session-id"), null);
      assert.equal(reply.headers.get("cache-control"), "no-store");
      const { result } = await reply.json();
      assert.equal(result.protocolVersion, version);
      assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
    }
    const stdio = new ConnectionsMcpServer({ ctx: { allowMutations: false, env: {}, now: () => new Date() } });
    const result = (await stdio.handleMessage(rpc("initialize")))?.result;
    assert.equal((result as { protocolVersion: string }).protocolVersion, "2025-03-26");
    assert.ok((result as { capabilities: { resources?: unknown } }).capabilities.resources);
  });

  it("lists only read tools and calls each with strict workspace-bound arguments", async () => {
    const { send, calls } = fixture();
    const { result } = await (await send(rpc("tools/list"))).json();
    assert.deepEqual(result.tools.map((t: { name: string }) => t.name).sort(), [...names].sort());
    for (const tool of result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal("workspace" in tool.inputSchema.properties, false);
    }
    for (const input of [
      call(names[0]!), call(names[1]!, { sync_id: sync, cursor: run, limit: 25 }),
      call(names[2]!, { sync_id: sync, run_id: run }), call(names[3]!, { sync_id: sync }),
    ]) {
      const { result, id } = await (await send(input)).json();
      assert.equal(id, "test");
      assert.equal(result.structuredContent.warehouse_stop, "stopped");
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    }
    assert.deepEqual(calls, [[10, undefined], [sync, 25, run], [sync, run], [sync]]);
  });

  it("rejects invalid transport input and unsupported versions before dispatch", async () => {
    const { send, calls } = fixture();
    const input = call(names[0]!);
    assert.equal((await send(input, {}, "GET")).status, 405);
    for (const method of ["GET", "POST"]) assert.equal((await send(input, { origin: "null" }, method)).status, 403);
    assert.equal((await send(input, { "content-type": "text/plain" })).status, 415);
    for (const accept of ["*/*", "application/json", "text/event-stream", "application/json, text/event-stream;q=0"]) {
      assert.equal((await send(input, { accept })).status, 406);
    }
    assert.equal((await send(input, { "mcp-protocol-version": "unsupported" })).status, 400);
    for (const message of ["{", [], [input], null, { ...input, id: null }, { ...input, jsonrpc: "1.0" }]) {
      assert.equal((await send(message)).status, 400);
    }
    assert.equal((await send(" ".repeat(64 * 1024 + 1))).status, 413);
    const invalidEncoding = Buffer.from(JSON.stringify(input));
    invalidEncoding[invalidEncoding.indexOf("test")] = 0xff;
    assert.equal((await send(invalidEncoding)).status, 400);
    assert.deepEqual(calls, []);
  });

  it("accepts notifications without a response body or executing a read", async () => {
    const { send, calls } = fixture();
    for (const message of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 0 } },
      { ...call(names[0]!), id: undefined },
    ]) {
      const reply = await send(message);
      assert.equal(reply.status, 202);
      assert.equal(await reply.text(), "");
    }
    assert.deepEqual(calls, []);
  });

  it("does not dispatch resources, writes, other workspaces, invalid IDs or out-of-range pages", async () => {
    const { send, calls } = fixture();
    for (const message of [
      rpc("resources/list"), rpc("resources/read"), rpc("private_marker"),
      rpc("tools/call", { name: names[0], workspace: sync }),
      call("connections_cancel_retl_run", { sync_id: sync, run_id: run, confirm: true }), call("private_marker"),
      call(names[0]!, { workspace: sync }), call(names[0]!, { private_marker: true }), call(names[0]!, null),
      call(names[0]!, { cursor: "bad" }), call(names[0]!, { limit: 0 }), call(names[1]!, { sync_id: sync, limit: 26 }),
      call(names[2]!, { sync_id: sync, run_id: "bad" }), call(names[3]!, { sync_id: "bad" }),
    ]) {
      const reply = await (await send(message)).json();
      assert.ok(reply.error || reply.result?.isError);
      assert.doesNotMatch(JSON.stringify(reply), /private_marker/);
    }
    assert.deepEqual(calls, []);
  });

  it("bounds results and hides internal failures and unavailable records", async () => {
    for (const explain of [
      async () => null, async () => undefined, async () => { throw new Error("private_marker"); },
      async () => ({ detail: "private_marker" + "é".repeat(128 * 1024) }),
    ]) {
      const { send } = fixture({ explain });
      const response = await send(call(names[3]!, { sync_id: sync }));
      const body = await response.text();
      assert.ok(Buffer.byteLength(body) < 1024);
      assert.doesNotMatch(body, /private_marker/);
      assert.ok(JSON.parse(body).result?.isError || JSON.parse(body).error);
    }
  });
});
