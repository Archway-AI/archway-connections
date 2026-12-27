import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { buildContextFromEnv, ConnectionsMcpServer, runCli } from "./index.ts";

const config = JSON.parse(readFileSync(new URL("../../../agent-pack/config.json", import.meta.url), "utf8"));
const plan = "sha256:" + "a".repeat(64);
const revision = "sha256:" + "b".repeat(64);
const next = "sha256:" + "c".repeat(64);
const scope = ["config", "apply", "shop", "--config-json", JSON.stringify(config)];
const prune = [...scope, "--prune", "--authorize-destructive", "--idempotency-key", "local-test"];
const flags = ["--plan-hash", plan, "--expected-revision", revision, "--confirm"];
const intent = { workspace: "shop", config, dry_run: false, prune: true, authorize_destructive: true, idempotency_key: "local-test" };

function fixture(response: "normal" | "forbidden" | "no-deletions" = "normal") {
  const calls: { path: string; body: Record<string, unknown>; headers: Headers }[] = [];
  const diff = {
    ok: true, prune: true, current_revision: revision, plan_hash: plan,
    summary: { create: 0, update: 0, delete: 1, unchanged: 0 },
    changes: [{ resource: "destinations.old", action: "delete", before: { secret: "private-marker" } }],
    raw: "private-marker",
  };
  const receipt = {
    ok: true, applied: true, previous_revision: revision, revision: next, plan_hash: plan,
    dry_run: false, idempotent_replay: false, rollback_snapshot: { hidden: "private-marker" },
    config: { hidden: "private-marker" }, plan: diff,
    applied_counts: { pruned: 1, destinations: 0 }, warnings: [] as string[],
  };
  const env = { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "admin-test-only", CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push({ path, body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
    if (response === "forbidden" && path.endsWith("/apply")) return Response.json({ details: "private-marker" }, { status: 403 });
    if (response === "no-deletions") {
      return Response.json({ ok: true, applied: true, plan: { summary: { delete: 0 } } });
    }
    return Response.json(path.endsWith("/diff") ? diff : receipt);
  };
  async function cli(args: string[], code = 0) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const result = await runCli(args, { env, fetch, stdin: new PassThrough(), stdout, stderr });
    const output = (stdout.read() ?? stderr.read()).toString();
    assert.doesNotMatch(output, /private-marker|admin-test-only/);
    assert.equal(result, code, output);
    return JSON.parse(output);
  }
  async function mcp(args: object) {
    const ctx = buildContextFromEnv(env, { fetch });
    const response = await new ConnectionsMcpServer({ ctx }).handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "connections_config_apply", arguments: args },
    });
    assert.doesNotMatch(JSON.stringify(response), /private-marker|admin-test-only/);
    return response?.result as { isError?: boolean; structuredContent: { status: string } };
  }
  return { env, fetch, calls, cli, mcp, diff, receipt };
}

test("a destructive prune proposal binds the CLI operator to a workspace, exact diff and request", async () => {
  const { cli, calls, env, receipt } = fixture();
  const proposal = await cli(prune);
  assert.equal(proposal.status, "proposal_required");
  assert.deepEqual(proposal.decision_card.impact.deletions, ["destinations.old"]);
  const { digest, plan_hash, expected_revision } = proposal.decision_card.payload;
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(plan_hash, plan);
  assert.equal(expected_revision, revision);
  const approve = [...flags, "--approval-digest", digest];
  for (const args of [
    [...prune, ...flags], [...prune, "--confirm", "--approval-digest", digest],
    [...prune, ...approve].map(v => v === "shop" ? "other" : v),
    [...prune, ...approve].map(v => v === "local-test" ? "other" : v),
    [...prune, ...approve].map(v => v === plan ? next : v),
    [...prune, ...approve].map(v => v === revision ? next : v),
    [...prune, ...approve, "--overlay", new URL("../../../agent-pack/overlays/staging.json", import.meta.url).pathname],
  ]) assert.equal((await cli(args, 1)).status, "approval_mismatch");
  env.CONNECTIONS_MCP_ALLOW_MUTATIONS = "0";
  assert.equal((await cli([...prune, ...approve], 1)).status, "mutations_disabled");
  assert.deepEqual(calls.map(c => c.path), ["/v1/config/diff"]);
  env.CONNECTIONS_MCP_ALLOW_MUTATIONS = "1";
  const done = await cli([...prune, ...approve]);
  assert.equal(done.status, "executed");
  assert.equal(done.revision, next);
  assert.deepEqual(calls[1]?.body, {
    config, dry_run: false, prune: true, authorize_destructive: true, expected_revision: revision,
    plan_hash: plan, idempotency_key: "local-test",
  });
  assert.equal(calls[1]?.headers.get("if-match"), '"' + revision + '"');
  receipt.idempotent_replay = true;
  assert.equal((await cli([...prune, ...approve])).idempotent_replay, true);
  receipt.previous_revision = next;
  assert.match((await cli([...prune, ...approve], 1)).error.message, /not confirmed/);
});

test("MCP can describe a deletion but cannot execute even with a CLI digest and the same key", async () => {
  const { cli, mcp, calls } = fixture();
  const { digest } = (await cli(prune)).decision_card.payload;
  const proposed = await mcp(intent);
  assert.equal(proposed.structuredContent.status, "proposal_required");
  assert.ok(!JSON.stringify(proposed).includes(digest));
  const confirm = { confirm: true, approval_digest: digest, plan_hash: plan, expected_revision: revision };
  assert.equal((await mcp({ ...intent, ...confirm })).isError, true);
  assert.equal((await mcp({ ...intent, ...confirm, prune: false })).isError, true);
  assert.equal((await mcp({ ...intent, ...confirm, authorize_destructive: false })).isError, true);
  assert.ok(calls.every(c => c.path === "/v1/config/diff" && !("authorize_destructive" in c.body)));
});

test("authorization is scoped to a v1 prune with actual deletes, and dry run cannot authorize", async () => {
  const { cli, calls, diff } = fixture();
  await cli(["config", "export", "shop", "--authorize-destructive"], 2);
  await cli([...scope, "--authorize-destructive"], 2);
  await cli([...prune, "--authorize-destructive"], 2);
  await cli([...prune, "--legacy"], 2);
  await cli(prune.map(v => v === JSON.stringify(config) ? '{"schemaVersion":"archway.connections.config/1"}' : v), 2);
  assert.equal(calls.length, 0);
  await cli([...prune, ...flags, "--dry-run"]);
  assert.ok(calls.every(c => c.path === "/v1/config/diff" && !("authorize_destructive" in c.body)));
  diff.summary.delete = 2;
  await cli(prune, 1);
  diff.summary.delete = 0;
  diff.changes = [];
  await cli(prune, 1);
  assert.ok(calls.every(c => c.path === "/v1/config/diff"));
});

test("ordinary prune does not imply deletion authority, and an error cannot expose the receipt", async () => {
  const { cli, calls, mcp, env } = fixture("forbidden");
  const args = { workspace: "shop", config, prune: true, dry_run: false, confirm: true, plan_hash: plan };
  assert.equal((await mcp(args)).isError, true);
  assert.equal(calls[0]?.body.prune, true);
  assert.equal(calls[0]!.body.authorize_destructive, false);

  const { digest } = (await cli(prune)).decision_card.payload;
  const approve = [...prune, ...flags, "--approval-digest", digest];
  env.CONNECTIONS_URL = "https://other.example.com";
  assert.equal((await cli(approve, 1)).status, "approval_mismatch");
  env.CONNECTIONS_URL = "https://api.example.com";
  assert.equal((await cli(approve, 1)).error.status, 403);
  assert.deepEqual(calls.map(c => c.path), ["/v1/config/apply", "/v1/config/diff", "/v1/config/apply"]);
});

test("AdminClient rejects authorization outside a live v1 prune with plan and revision", async () => {
  const { calls, env, fetch } = fixture();
  const { client } = buildContextFromEnv(env, { fetch });
  assert.ok(client);
  const live = { authorizeDestructive: true, dryRun: false, prune: true, expectedPlanHash: plan, expectedRevision: revision };
  for (const change of [
    { dryRun: true }, { dryRun: undefined }, { prune: false }, { expectedPlanHash: undefined }, { expectedRevision: "bad" },
  ]) {
    await assert.rejects(client.applyWorkspaceConfigV1("shop", config, { ...live, ...change }), /live v1 prune/);
  }
  await assert.rejects(client.applyWorkspaceConfigV1("shop", { schemaVersion: "archway.connections.config/1" }, live), /live v1 prune/);
  assert.equal(calls.length, 0);
});

test("a nondeleting prune still executes with the regular reviewed plan", async () => {
  const { cli, calls } = fixture("no-deletions");
  assert.equal((await cli([...scope, "--prune", "--confirm", "--plan-hash", plan])).status, "executed");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.body, { config, prune: true, dry_run: false, plan_hash: plan, authorize_destructive: false });
});

test("a partially applied prune and its replay report counts without exposing server warnings", async () => {
  const { cli, receipt, diff } = fixture();
  diff.summary.create = 1;
  const { digest } = (await cli(prune)).decision_card.payload;
  const approve = [...prune, ...flags, "--approval-digest", digest];
  receipt.warnings.push("private-marker");
  for (const replay of [false, true]) {
    receipt.idempotent_replay = replay;
    const result = await cli(approve, 1);
    assert.equal(result.status, "partial");
    assert.equal(result.ok, false);
    assert.equal(result.idempotent_replay, replay);
    assert.equal(result.warning_count, 1);
    assert.equal(result.pruned, 1);
    assert.equal(result.expected_deletions, 1);
    assert.match(result.message, /diff/);
  }
  receipt.applied_counts.destinations = 1;
  receipt.applied_counts.pruned = 0;
  assert.equal((await cli(approve, 1)).status, "partial");
  receipt.applied_counts.pruned = 1;
  const complete = await cli(approve);
  assert.equal(complete.status, "executed");
  assert.equal(complete.warning_count, 1);
  assert.match(complete.message, /diff/);
});
