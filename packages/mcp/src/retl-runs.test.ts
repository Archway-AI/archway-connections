import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { buildContextFromEnv, ConnectionsMcpServer, runCli } from "./index.ts";

const env = { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "test-only" };
const sync = { workspace: "shop", sync_id: "00000000-0000-4000-8000-000000000001" };
const target = { ...sync, run_id: "00000000-0000-4000-8000-000000000002" };
const endpoint = env.CONNECTIONS_URL + "/admin/v1/workspaces/shop/retl/syncs/" + sync.sync_id + "/runs";
const summary = {
  as_of: "2026-12-26T09:00:00.000Z", dry_run: false, rows_scanned: 3, added: 2,
  updated: 0, removed: 0, unchanged: 1, events_emitted: 2, events_accepted: 2,
  events_rejected: 0, queued_for_test: 1, held_by_consent: 1, duration_ms: 200,
};
const completed = {
  id: target.run_id, sync_id: sync.sync_id, status: "completed", trigger: "scheduled",
  started_at: summary.as_of, finished_at: "2026-12-26T09:00:00.200Z", summary, can_cancel: false,
};
const cancelled = { ...completed, status: "cancelled", summary: null };

function fixture(respond?: () => Response) {
  const calls: { method?: string; url: string; body?: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({ method: init?.method, url: String(url), body: init?.body });
    if (respond) return respond();
    if (init?.method === "POST") return Response.json({ ...cancelled, lease: "private-value" });
    const run = { ...completed, summary: { ...summary, previous: "private-value" }, query_sql: "private-value" };
    if (String(url).endsWith(target.run_id)) return Response.json(run);
    return Response.json({ runs: [run], next_cursor: target.run_id });
  };
  const mcp = async (name: string, args: object, enabled = false) => {
    const ctx = buildContextFromEnv({ ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: enabled ? "1" : "0" }, { fetch });
    const reply = await new ConnectionsMcpServer({ ctx }).handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    });
    assert.ok(reply?.result);
    assert.doesNotMatch(JSON.stringify(reply), /private-value/);
    return reply.result as { isError?: boolean; structuredContent: { status: string; run: unknown } };
  };
  const cli = async (sub: string, ...args: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runCli(["retl", sub, sync.workspace, sync.sync_id, ...args], {
      stdin: new PassThrough(), stdout, stderr, fetch, env: { ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" },
    });
    assert.equal(code, 0, stderr.read()?.toString());
    return JSON.parse(stdout.read().toString());
  };
  return { calls, cli, mcp };
}

it("lists one page and reads one specific attempt with only the public summary fields", async () => {
  const { calls, mcp } = fixture();
  const page = await mcp("connections_list_retl_runs", { ...sync, limit: 1, cursor: sync.sync_id });
  assert.deepEqual(page.structuredContent, { runs: [completed], next_cursor: target.run_id });
  assert.deepEqual((await mcp("connections_get_retl_run", target)).structuredContent, completed);
  assert.deepEqual(calls, [
    { method: "GET", url: endpoint + "?limit=1&cursor=" + sync.sync_id, body: undefined },
    { method: "GET", url: endpoint + "/" + target.run_id, body: undefined },
  ]);
});

it("only cancels a named run with explicit confirmation and mutation permission", async () => {
  const { calls, mcp } = fixture();
  const cancel = "connections_cancel_retl_run";
  for (const invalid of [sync, { ...target, run_id: "latest" }, { ...target, force: true }]) {
    assert.equal((await mcp(cancel, { ...invalid, confirm: true }, true)).isError, true);
  }
  for (const invalid of [{ limit: 0 }, { limit: 101 }, { cursor: "" }]) {
    assert.equal((await mcp("connections_list_retl_runs", { ...sync, ...invalid })).isError, true);
  }
  assert.equal((await mcp(cancel, target, true)).structuredContent.status, "proposal_required");
  const disabled = await mcp(cancel, { ...target, confirm: true });
  assert.equal(disabled.isError, true);
  assert.equal(disabled.structuredContent.status, "mutations_disabled");
  assert.deepEqual(calls, []);
  const result = await mcp(cancel, { ...target, confirm: true }, true);
  assert.equal(result.structuredContent.status, "executed");
  assert.deepEqual(result.structuredContent.run, cancelled);
  assert.deepEqual(calls, [{ method: "POST", url: endpoint + "/" + target.run_id + "/cancel", body: "{}" }]);
});

it("reads warehouse outcomes separately from cancellation and never exposes job details", async () => {
  for (const run of [
    cancelled,
    { ...cancelled, warehouse_stop: "unconfirmed" },
    { ...cancelled, warehouse_stop: "stopped" },
    { ...cancelled, warehouse_stop: "finished" },
  ]) {
    const { mcp, cli } = fixture(() => Response.json({ ...run, job_reference: "private-value" }));
    const receipt = await mcp("connections_cancel_retl_run", { ...target, confirm: true }, true);
    assert.equal(receipt.structuredContent.status, "executed");
    assert.deepEqual(receipt.structuredContent.run, run);
    assert.deepEqual((await cli("cancel", target.run_id, "--confirm")).run, run);
    assert.deepEqual((await mcp("connections_get_retl_run", target)).structuredContent, run);
    assert.deepEqual(await cli("status", target.run_id), run);
    const page = { runs: [run], next_cursor: null };
    const history = fixture(() => Response.json({ runs: [{ ...run, job_id: "private-value" }], next_cursor: null }));
    assert.deepEqual((await history.mcp("connections_list_retl_runs", sync)).structuredContent, page);
    assert.deepEqual(await history.cli("history"), page);
  }
});

it("rejects conflicting or invalid warehouse evidence on readback", async () => {
  const stopped = { ...cancelled, warehouse_stop: "stopped" };
  const detail = fixture(() => Response.json(stopped, { status: 202 }));
  const page = fixture(() => Response.json({ runs: [stopped], next_cursor: null }, { status: 202 }));
  assert.equal((await detail.mcp("connections_get_retl_run", target)).isError, true);
  assert.equal((await page.mcp("connections_list_retl_runs", sync)).isError, true);
  for (const run of [
    { ...completed, warehouse_stop: "stopped" },
    { ...cancelled, warehouse_stop: "private-value" },
    { ...stopped, finished_at: null },
    { ...stopped, can_cancel: true },
  ]) {
    const { mcp } = fixture(() => Response.json(run));
    assert.equal((await mcp("connections_get_retl_run", target)).isError, true);
  }
});

it("never reports cancellation for a stale, unapproved or mismatched attempt", async () => {
  for (const response of [
    Response.json({ detail: "private-value" }, { status: 409 }),
    Response.json({ status: "pending_approval", detail: "private-value" }, { status: 202 }),
    Response.json({ ...cancelled, warehouse_stop: "stopped" }, { status: 202 }),
    Response.json(completed),
    Response.json({ ...cancelled, id: sync.sync_id }),
    Response.json({ ...cancelled, sync_id: target.run_id }),
  ]) {
    const { mcp } = fixture(() => response);
    assert.equal((await mcp("connections_cancel_retl_run", { ...target, confirm: true }, true)).isError, true);
  }
});

it("uses the same CLI contract and never cancels in dry-run mode", async () => {
  const { calls, cli } = fixture();
  assert.deepEqual(await cli("history", "--limit", "1", "--cursor", sync.sync_id), { runs: [completed], next_cursor: target.run_id });
  assert.deepEqual(await cli("status", target.run_id), completed);
  assert.equal((await cli("cancel", target.run_id, "--confirm", "--dry-run")).status, "proposal_required");
  assert.equal((await cli("cancel", target.run_id, "--confirm")).status, "executed");
  assert.deepEqual(calls.map(c => c.method), ["GET", "GET", "POST"]);
});
