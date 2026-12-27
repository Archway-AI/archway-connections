import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { buildContextFromEnv, ConnectionsMcpServer, runCli } from "./index.ts";

const env = { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "test-only" };
const sync = { workspace: "shop", sync_id: "00000000-0000-4000-8000-000000000001" };
const target = { ...sync, draft_id: "00000000-0000-4000-8000-000000000002" };
const base = env.CONNECTIONS_URL + "/admin/v1/workspaces/shop/retl";
const collection = base + "/syncs/" + sync.sync_id + "/drafts";
const detail = collection + "/" + target.draft_id;
const versions = { draft_version: "a".repeat(64), resource_version: "b".repeat(64) };
const proposal = { schedule_minutes: null, revision: "c".repeat(64) };
const pending = {
  id: target.draft_id, sync_id: sync.sync_id, status: "pending", ...versions,
  before_schedule_minutes: 30, proposed_schedule_minutes: null, current_schedule_minutes: 30,
  created_at: "2026-12-26T12:00:00.000Z", decided_at: null,
  can_approve: true, can_reject: true, is_author: false, stale: false,
};
const submitted = { ...pending, is_author: true, can_approve: false, can_reject: false };
const rejected = {
  ...pending, status: "rejected", decided_at: "2026-12-26T12:05:00.000Z", can_approve: false, can_reject: false,
};
const approved = { ...rejected, status: "approved", current_schedule_minutes: null, resource_version: "d".repeat(64) };

function fixture(respond?: () => Response) {
  const calls: { method?: string; url: string; body?: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({ method: init?.method, url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (respond) return respond();
    if (init?.method === "POST") {
      const draft = String(url) === collection ? submitted : String(url).endsWith("/approve") ? approved : rejected;
      return Response.json({ ...draft, actor: "private-value" });
    }
    const draft = { ...pending, query_sql: "private-value" };
    return Response.json(String(url) === detail ? draft : { drafts: [draft], next_cursor: target.draft_id, extra: "private-value" });
  };
  async function mcp(action: string, args: object, enabled = false) {
    const ctx = buildContextFromEnv({ ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: enabled ? "1" : "0" }, { fetch });
    const reply = await new ConnectionsMcpServer({ ctx }).handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "connections_" + action, arguments: args },
    });
    assert.ok(reply?.result);
    assert.doesNotMatch(JSON.stringify(reply), /private-value/);
    return reply.result as {
      isError?: boolean;
      structuredContent: { status: string; draft: unknown; decision_card?: { payload: unknown } };
    };
  }
  async function cli(...args: string[]) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runCli(["retl", ...args], {
      stdin: new PassThrough(), stdout, stderr, fetch, env: { ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" },
    });
    const result = JSON.parse((stdout.read() ?? stderr.read()).toString());
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
    return { code, result };
  }
  return { calls, mcp, cli };
}

it("pages a workspace or a single sync and inspects the exact schedule draft", async () => {
  const { calls, mcp, cli } = fixture();
  const page = { drafts: [pending], next_cursor: target.draft_id };
  const filters = { status: "pending", updated_since: pending.created_at, limit: 1, cursor: target.draft_id };
  assert.deepEqual((await mcp("list_retl_drafts", { workspace: sync.workspace, ...filters })).structuredContent, page);
  assert.deepEqual((await mcp("list_retl_drafts", sync)).structuredContent, page);
  assert.deepEqual((await mcp("get_retl_draft", target)).structuredContent, pending);
  assert.deepEqual(await cli("drafts", sync.workspace, "--status", "pending", "--updated-since", pending.created_at,
    "--limit", "1", "--cursor", target.draft_id), { code: 0, result: page });
  assert.deepEqual(await cli("drafts", sync.workspace, sync.sync_id), { code: 0, result: page });
  assert.deepEqual(await cli("draft", sync.workspace, sync.sync_id, target.draft_id), { code: 0, result: pending });
  assert.deepEqual(calls.slice(3), calls.slice(0, 3));
  assert.deepEqual(calls.slice(0, 3).map(c => c.url), [
    base + "/drafts?status=pending&updated_since=" + encodeURIComponent(pending.created_at) + "&limit=1&cursor=" + target.draft_id,
    collection, detail,
  ]);
  assert.ok(calls.every(call => call.method === "GET" && call.body === undefined));
});

it("submits, approves and rejects only confirmed proposals with mutation permission and exact review inputs", async () => {
  const { calls, mcp } = fixture();
  for (const [action, args, draft] of [
    ["propose_retl_draft", { ...sync, ...proposal }, submitted],
    ["approve_retl_draft", { ...target, ...versions }, approved],
    ["reject_retl_draft", { ...target, ...versions }, rejected],
  ] as const) {
    const preview = await mcp(action, args, true);
    assert.equal(preview.structuredContent.status, "proposal_required");
    const { workspace: _workspace, ...reviewed } = args;
    assert.deepEqual(preview.structuredContent.decision_card?.payload, reviewed);
    const disabled = await mcp(action, { ...args, confirm: true });
    assert.equal(disabled.isError, true);
    assert.equal(disabled.structuredContent.status, "mutations_disabled");
    const executed = await mcp(action, { ...args, confirm: true }, true);
    assert.equal(executed.structuredContent.status, "executed");
    assert.deepEqual(executed.structuredContent.draft, draft);
  }
  assert.deepEqual(calls, [
    { method: "POST", url: collection, body: proposal },
    { method: "POST", url: detail + "/approve", body: versions },
    { method: "POST", url: detail + "/reject", body: versions },
  ]);
});

it("keeps invalid schedules, unversioned decisions and CLI dry runs local", async () => {
  const { calls, mcp, cli } = fixture();
  for (const schedule_minutes of [undefined, 0, 10_081, 1.5, "manual"]) {
    assert.equal((await mcp("propose_retl_draft", { ...sync, ...proposal, schedule_minutes, confirm: true }, true)).isError, true);
  }
  for (const invalid of [{ status: "all" }, { updated_since: "yesterday" }, { cursor: "latest" }, { limit: 101 }]) {
    assert.equal((await mcp("list_retl_drafts", { ...sync, ...invalid })).isError, true);
  }
  for (const invalid of [{ draft_id: "latest" }, { resource_version: undefined }, { draft_version: "ABC" }, { force: true }]) {
    const request = { ...target, ...versions, ...invalid, confirm: true };
    assert.equal((await mcp("approve_retl_draft", request, true)).isError, true);
  }
  const propose = ["propose", sync.workspace, sync.sync_id, "--revision", proposal.revision];
  assert.equal((await cli(...propose, "--confirm")).code, 2);
  assert.equal((await cli(...propose, "--schedule-minutes", "15", "--confirm", "--dry-run")).result.status, "proposal_required");
  const decide = [sync.workspace, sync.sync_id, target.draft_id, "--draft-version", versions.draft_version];
  assert.equal((await cli("approve", ...decide, "--confirm")).code, 2);
  decide.push("--resource-version", versions.resource_version);
  assert.equal((await cli("reject", ...decide, "--confirm", "--dry-run")).result.status, "proposal_required");
  assert.equal(calls.length, 0);
  assert.deepEqual((await cli(...propose, "--schedule-minutes", "manual", "--confirm")).result.draft, submitted);
  assert.deepEqual((await cli("approve", ...decide, "--confirm")).result.draft, approved);
  assert.deepEqual((await cli("reject", ...decide, "--confirm")).result.draft, rejected);
  assert.deepEqual(calls.map(c => c.body), [proposal, versions, versions]);
});

it("does not report another draft, stale approval or a pending governance response as success", async () => {
  for (const response of [
    Response.json({ detail: "private-value" }, { status: 409 }),
    Response.json({ status: "pending_approval", detail: "private-value" }, { status: 202 }),
    Response.json({ ...approved, id: target.sync_id }),
    Response.json({ ...approved, sync_id: target.draft_id }),
    Response.json({ ...approved, draft_version: "f".repeat(64) }),
    Response.json({ ...approved, decided_at: null }),
    Response.json(rejected),
    Response.json(pending),
  ]) {
    const { mcp } = fixture(() => response);
    assert.equal((await mcp("approve_retl_draft", { ...target, ...versions, confirm: true }, true)).isError, true);
  }
  const badList = fixture(() => Response.json({ drafts: [{ ...pending, sync_id: target.draft_id }], next_cursor: null }));
  assert.equal((await badList.mcp("list_retl_drafts", sync)).isError, true);
  const badSubmission = fixture(() => Response.json({ ...submitted, proposed_schedule_minutes: 60 }));
  assert.equal((await badSubmission.mcp("propose_retl_draft", { ...sync, ...proposal, confirm: true }, true)).isError, true);
});
