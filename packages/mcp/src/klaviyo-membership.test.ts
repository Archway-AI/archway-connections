import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { buildContextFromEnv, ConnectionsMcpServer, runCli } from "./index.ts";

const ref = { workspace: "studio", sync_id: "6a9fdb6a-eda5-42a5-8d0f-a201d7e59474" };
const summary = {
  sync_id: ref.sync_id, checked_at: "2026-12-26T15:32:41.000Z",
  expected: 2, observed: 3, matched: 1, missing: 1, other: 2, pages: 2, pending: 1, dead_letter: 0,
};

function fixture(respond: () => Response) {
  const env = { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "local-fixture" };
  const calls: { path: string; method?: string; body?: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({ path: String(url), method: init?.method, body: init?.body });
    return respond();
  };
  const server = new ConnectionsMcpServer({ ctx: buildContextFromEnv(env, { fetch }) });
  async function mcp(args: object = ref) {
    const response = await server.handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cdp_klaviyo_membership", arguments: args },
    });
    assert.ok(response?.result);
    assert.doesNotMatch(JSON.stringify(response), /private-marker/);
    return response.result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
  }
  async function cli(...extra: string[]) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runCli(["cdp", "klaviyo-membership", ref.workspace, ref.sync_id, "--json", ...extra], {
      env, stdin: new PassThrough(), stdout, stderr, fetch,
    });
    const output = String(stdout.read() ?? "");
    const error = String(stderr.read() ?? "");
    assert.doesNotMatch(output + error, /private-marker/);
    return { code, output, error };
  }
  return { calls, cli, mcp };
}

it("reads one Klaviyo audience sync on demand with identical CLI and MCP counts", async () => {
  const { calls, cli, mcp } = fixture(() => Response.json(summary));
  const result = await cli();
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.output), summary);
  assert.deepEqual((await mcp()).structuredContent, summary);
  const request = {
    path: `https://api.example.com/admin/v1/workspaces/studio/cdp/audience-syncs/${ref.sync_id}/klaviyo-membership`,
    method: "GET", body: undefined,
  };
  assert.deepEqual(calls, [request, request]);
});

it("reports unrelated list members during a pause even when no additions are expected", async () => {
  const paused = { ...summary, expected: 0, matched: 0, missing: 0, other: summary.observed };
  const { cli, mcp } = fixture(() => Response.json(paused));
  assert.deepEqual((await mcp()).structuredContent, paused);
  assert.deepEqual(JSON.parse((await cli()).output), paused);
});

it("accepts only an audience sync UUID and workspace, without list overrides or mutation inputs", async () => {
  const { calls, cli, mcp } = fixture(() => Response.json(summary));
  assert.equal((await mcp({ ...ref, sync_id: "list-id" })).isError, true);
  assert.equal((await mcp({ ...ref, list_id: "private-marker" })).isError, true);
  assert.equal((await cli("--confirm")).code, 2);
  assert.equal((await cli("--dry-run")).code, 2);
  assert.equal((await cli("extra-list")).code, 2);
  assert.equal(calls.length, 0);
});

it("refuses incomplete, inconsistent, unrelated or identifying responses", async () => {
  for (const invalid of [
    { checked_at: "private-marker" }, { sync_id: "6a9fdb6a-eda5-42a5-8d0f-a201d7e59475" },
    { expected: 1 }, { observed: 4 }, { pages: 0 }, { pending: -1 }, { dead_letter: 0.5 },
    { pending: Number.MAX_SAFE_INTEGER + 1 }, { other: undefined }, { profiles: ["private-marker"] },
  ]) {
    const { mcp } = fixture(() => Response.json({ ...summary, ...invalid }));
    const result = await mcp();
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
  }
  const { cli } = fixture(() => Response.json(summary, { status: 206 }));
  assert.equal((await cli()).code, 1);
});

it("returns only recognized comparison errors, without provider, cursor or transport details", async () => {
  for (const [status, code] of [
    [409, "membership_changed"], [409, "membership_unavailable"], [422, "membership_limit"],
    [502, "membership_read_failed"], [404, "not_found"],
  ] as const) {
    const { cli, mcp } = fixture(() => Response.json({ error: code, detail: "private-marker" }, { status }));
    const result = await cli();
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.error).error.code, code);
    const reply = await mcp();
    assert.equal(reply.isError, true);
    assert.match(reply.content[0]!.text, new RegExp(code));
  }
  for (const respond of [
    () => Response.json({ error: "private-marker" }, { status: 500 }),
    () => Response.json({ error: "membership_changed", detail: "private-marker" }, { status: 401 }),
    () => { throw new Error("private-marker"); },
  ]) {
    const { cli, mcp } = fixture(respond);
    const result = await cli();
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.error, /membership_changed/);
    const reply = await mcp();
    assert.equal(reply.isError, true);
    assert.doesNotMatch(reply.content[0]!.text, /membership_changed/);
  }
});
