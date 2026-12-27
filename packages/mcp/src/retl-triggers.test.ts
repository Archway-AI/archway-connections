import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { buildContextFromEnv, ConnectionsMcpServer, runCli } from "./index.ts";

const sync = "00000000-0000-4000-8000-000000000001";
const request = "00000000-0000-4000-8000-000000000002";
const target = { workspace: "studio", sync_slug: "sample-profiles" };
const order = { ...target, mode: "full_resync", request_id: request, revision: "c".repeat(64) };
const view = {
  sync_id: sync, sync_slug: target.sync_slug, running: true, revision: order.revision, can_trigger: true, request: null,
};
const job = { id: request, mode: order.mode, status: "queued", run_id: null };
const read = "connections_get_retl_trigger";
const queue = "connections_trigger_retl_sync";

function fixture(reply?: () => Response) {
  const calls: { method?: string; url: string; body: unknown }[] = [];
  const env = { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "local-fixture", CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({ method: init?.method, url: String(url), body: init?.body && JSON.parse(String(init.body)) });
    if (reply) return reply();
    return Response.json({
      ...view, query_sql: "private-marker", request: init?.method === "POST" ? { ...job, actor: "private-marker" } : null,
    }, { status: init?.method === "POST" ? 202 : 200 });
  };
  async function mcp(name: string, args: object, allow = true) {
    const ctx = buildContextFromEnv({ ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: allow ? "1" : "0" }, { fetch });
    const message = await new ConnectionsMcpServer({ ctx }).handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    });
    assert.ok(message?.result);
    assert.doesNotMatch(JSON.stringify(message), /private-marker/);
    return message.result as {
      isError?: boolean;
      structuredContent: { status: string; accepted?: boolean; decision_card: { payload: { digest: string } }; result: unknown };
    };
  }
  async function cli(...args: string[]) {
    const stdout = new PassThrough();
    const code = await runCli(["retl", ...args, "--json"], { env, fetch, stdin: new PassThrough(), stderr: new PassThrough(), stdout });
    assert.equal(code, 0);
    const text = stdout.read().toString();
    assert.doesNotMatch(text, /private-marker/);
    return JSON.parse(text);
  }
  return { mcp, cli, calls, fetch, env };
}

test("read status by ID or slug with no write and require exactly one selector", async () => {
  const { mcp, cli, calls } = fixture();
  assert.deepEqual(await cli("trigger-status", "studio", "--sync-id", sync), view);
  assert.deepEqual((await mcp(read, target)).structuredContent, view);
  for (const ref of [{ workspace: "studio" }, { ...target, sync_id: sync }, { ...target, sync_slug: "../another" }]) {
    assert.ok((await mcp(read, ref)).isError);
  }
  assert.deepEqual(calls.map(c => c.url), [`sync_id=${sync}`, "sync_slug=sample-profiles"]
    .map(query => "https://api.example.com/admin/v1/workspaces/studio/retl/triggers?" + query));
  assert.ok(calls.every(c => c.method === "GET"));
});

test("CLI and MCP approvals bind the mode, request, configuration and target and report queued only", async () => {
  const { cli, mcp, calls } = fixture();
  const args = ["trigger", "studio", "--sync-slug", target.sync_slug, "--mode", order.mode, "--request-id", request, "--revision", order.revision];
  const preview = await cli(...args);
  assert.equal(preview.status, "proposal_required");
  const digest = preview.decision_card.payload.digest;
  assert.match(digest, /^[a-f0-9]{64}$/);
  const approved = { ...order, confirm: true, approval_digest: digest };
  await mcp(queue, approved, false);
  await cli(...args, "--approval-digest", digest, "--confirm", "--dry-run");
  for (const changed of [{ workspace: "other" }, { mode: "reset_cdc" }, { sync_slug: "other" }, { request_id: sync },
    { revision: "e".repeat(64) }]) {
    assert.equal((await mcp(queue, { ...approved, ...changed })).structuredContent.status, "approval_mismatch");
  }
  for (const extra of [{ mode: "clear_and_fill" }, { clearAndFill: true }, { query_sql: "select 1" }]) {
    assert.ok((await mcp(queue, { ...approved, ...extra })).isError);
  }
  assert.equal(calls.length, 0);
  const posted = (await mcp(queue, approved)).structuredContent;
  assert.equal(posted.status, "queued");
  assert.equal(posted.accepted, true);
  assert.deepEqual(posted.result, { ...view, request: job });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.body, {
    sync_slug: target.sync_slug, mode: order.mode, request_id: request, revision: order.revision, confirm: true,
  });
});

test("reject mismatched receipts without revealing raw server errors or automatically retrying", async () => {
  for (const reply of [
    () => Response.json({ ...view, sync_slug: "unrelated", request: job }),
    () => Response.json({ ...view, request: { ...job, id: sync } }),
    () => Response.json({ ...view, request: { ...job, mode: "reset_cdc" } }),
    () => Response.json({ ...view, request: null }),
    () => Response.json({ error: "private-marker" }, { status: 409 }),
  ]) {
    const { mcp, calls } = fixture(reply);
    const card = (await mcp(queue, order)).structuredContent.decision_card;
    assert.ok((await mcp(queue, { ...order, confirm: true, approval_digest: card.payload.digest })).isError);
    assert.equal(calls.length, 1);
  }
});

test("CLI rejects repeated selectors and options before access", async () => {
  const { calls, fetch, env } = fixture();
  for (const args of [
    ["trigger-status", "studio", "--sync-id", sync, "--sync-id", request],
    ["trigger-status", "studio", "--sync-slug", "one", "--sync-slug=two"],
    ["trigger-status", "studio", "--sync-slug", "one", "--confirm"],
    ["trigger", "studio", "--sync-id", sync, "--revision", order.revision, "--request-id", request,
      "--mode", "full_resync", "--mode", "incremental"],
  ]) {
    const code = await runCli(["retl", ...args], {
      env, fetch, stdin: new PassThrough(), stderr: new PassThrough(), stdout: new PassThrough(),
    });
    assert.equal(code, 2);
  }
  assert.equal(calls.length, 0);
});

test("a matching replay returns the original job without claiming a new acceptance", async () => {
  const { mcp } = fixture(() => Response.json({ ...view, request: job }, { status: 200 }));
  const card = (await mcp(queue, order)).structuredContent.decision_card;
  const result = (await mcp(queue, { ...order, confirm: true, approval_digest: card.payload.digest })).structuredContent;
  assert.equal(result.status, "queued");
  assert.equal(result.accepted, false);
});
