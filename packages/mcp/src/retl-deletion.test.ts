import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { buildContextFromEnv, ConnectionsMcpServer, runCli } from "./index.ts";

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const target = { workspace: "studio", sync_id: id };
const revision = "a".repeat(64);
const order = { ...target, revision };
const impact = { checkpoint_rows: 10, runs: 3, drafts: 1, triggers: 0 };
const review = { sync_id: id, revision, sync_revision: "b".repeat(64), impact, can_delete: true, blockers: [] };
const receipt = { sync_id: id, revision, impact, deleted: true };
const read = "connections_review_retl_deletion";
const remove = "connections_delete_retl_sync";
const args = ["delete", "studio", id, "--revision", revision];
const url = "https://api.example.com/admin/v1/workspaces/studio/retl/syncs/" + id + "/retirement";

function fixture(reply?: () => Response) {
  const calls: { url: string; method?: string; body: unknown }[] = [];
  const env = { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "test-only", CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method, body: init?.body && JSON.parse(String(init.body)) });
    if (reply) return reply();
    return Response.json({
      ...(init?.method === "DELETE" ? receipt : review),
      query_sql: "private-marker", impact: { ...impact, rows: "private-marker" },
    });
  };
  async function mcp(name: string, input: object, allow = true) {
    const ctx = buildContextFromEnv({ ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: allow ? "1" : "0" }, { fetch });
    const response = await new ConnectionsMcpServer({ ctx }).handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input },
    });
    assert.ok(response?.result);
    assert.doesNotMatch(JSON.stringify(response), /private-marker/);
    return response.result as {
      isError?: boolean;
      structuredContent: { status: string; decision_card: { payload: { digest: string } }; result: unknown };
    };
  }
  async function cli(argv: string[], expected = 0) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runCli(["retl", ...argv, "--json"], { env, fetch, stdin: new PassThrough(), stdout, stderr });
    assert.equal(code, expected);
    const text = (code ? stderr : stdout).read().toString();
    assert.doesNotMatch(text, /private-marker/);
    return JSON.parse(text);
  }
  return { calls, cli, mcp };
}

test("operators review deletion counts and blockers without exposing the query or checkpoint data", async () => {
  const { calls, cli } = fixture();
  assert.deepEqual(await cli(["review-deletion", "studio", id]), review);
  assert.deepEqual(calls, [{ url, method: "GET", body: undefined }]);
  const blocked = { ...review, can_delete: false, blockers: ["pending_drafts", "active_run"] };
  const { mcp } = fixture(() => Response.json(blocked));
  assert.deepEqual((await mcp(read, target)).structuredContent, blocked);
});

test("sync deletion needs approval of the exact target and retirement revision across CLI and MCP", async () => {
  const { calls, cli, mcp } = fixture();
  const proposal = await cli(args);
  assert.equal(proposal.status, "proposal_required");
  const digest = proposal.decision_card.payload.digest;
  const approved = { ...order, approval_digest: digest, confirm: true };
  const flags = ["--approval-digest", digest, "--confirm"];
  assert.equal((await mcp(remove, approved, false)).structuredContent.status, "mutations_disabled");
  for (const changed of [{ workspace: "other" }, { sync_id: other }, { revision: review.sync_revision }, { approval_digest: undefined }]) {
    assert.equal((await mcp(remove, { ...approved, ...changed })).structuredContent.status, "approval_mismatch");
  }
  assert.equal((await cli([...args, ...flags, "--dry-run"])).status, "proposal_required");
  for (const extra of [[other], ["--revision", revision], ["--sync-id", id], ["--force"], ["--confirm"]]) {
    await cli([...args, ...flags, ...extra], 2);
  }
  for (const extra of [{ sync_id: "any" }, { workspace: ".." }, { revision: "abc" }, { dry_run: true }]) {
    assert.ok((await mcp(remove, { ...approved, ...extra })).isError);
  }
  assert.equal(calls.length, 0);
  const first = (await mcp(remove, approved)).structuredContent;
  assert.equal(first.status, "executed");
  assert.deepEqual(first.result, receipt);
  assert.deepEqual((await cli([...args, ...flags])).result, receipt);
  assert.deepEqual(calls, Array(2).fill({ url, method: "DELETE", body: { revision, confirm: true } }));
});

test("reject inconsistent reviews, unexpected receipts and ambiguous responses without replaying the deletion", async () => {
  for (const response of [
    { ...review, sync_id: other }, { ...review, blockers: ["route_changed"] },
    { ...review, sync_revision: null }, { ...review, impact: { ...impact, runs: -1 } },
  ]) {
    const { mcp } = fixture(() => Response.json(response));
    assert.ok((await mcp(read, target)).isError);
  }
  for (const reply of [
    () => Response.json({ ...receipt, deleted: false }),
    () => Response.json({ ...receipt, revision: review.sync_revision }),
    () => Response.json({ ...receipt, sync_id: other }),
    () => Response.json(receipt, { status: 202 }),
    () => Response.json({ detail: "private-marker" }, { status: 409 }),
    () => { throw new Error("private-marker"); },
  ]) {
    const { mcp, calls } = fixture(reply);
    const card = (await mcp(remove, order)).structuredContent.decision_card;
    assert.ok((await mcp(remove, { ...order, confirm: true, approval_digest: card.payload.digest })).isError);
    assert.equal(calls.length, 1);
  }
});
