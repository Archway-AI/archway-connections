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
const draftCore = {
  id: target.draft_id, sync_id: sync.sync_id, status: "pending", ...versions,
  created_at: "2026-12-26T12:00:00.000Z", decided_at: null,
  can_approve: true, can_reject: true, is_author: false, stale: false,
};
const pending = {
  ...draftCore, before_schedule_minutes: 30, proposed_schedule_minutes: null, current_schedule_minutes: 30,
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

const mapping = { field: "first_name", column: "given_name" };
const mappingDraft = {
  ...draftCore,
  mapping_change: { field: mapping.field, before: null, after: mapping.column, current: null },
};

it("reads both draft kinds and strips unrelated row, SQL and mapping data", async () => {
  const raw = { ...mappingDraft, query_sql: "private-value", column_mapping: { email: "private-value" } };
  const page = fixture(() => Response.json({ drafts: [pending, raw], next_cursor: null }));
  assert.deepEqual((await page.mcp("list_retl_drafts", sync)).structuredContent, { drafts: [pending, mappingDraft], next_cursor: null });
  const { cli } = fixture(() => Response.json(raw));
  assert.deepEqual(await cli("draft", sync.workspace, sync.sync_id, target.draft_id), { code: 0, result: mappingDraft });
  const hidden = { ...mappingDraft, mapping_change: { ...mappingDraft.mapping_change, current_hidden: true } };
  const detail = fixture(() => Response.json(hidden));
  assert.deepEqual((await detail.mcp("get_retl_draft", target)).structuredContent, hidden);
  for (const draft of [{ ...pending, ...mappingDraft }, { ...mappingDraft, mapping_change: { ...mappingDraft.mapping_change, after: "private-value" } }]) {
    const malformed = fixture(() => Response.json(draft));
    assert.equal((await malformed.mcp("get_retl_draft", target)).isError, true);
  }
});

it("keeps each mapping proposal and decision behind both gates and sends the exact reviewed change", async () => {
  for (const column of ["given_name", null]) {
    const change = { field: mapping.field, column };
    const before = column === null ? "given_name" : "old_name";
    const flags = ["--field", change.field, ...(column === null ? ["--remove"] : ["--column", column])];
    const proposalBody = { revision: proposal.revision, mapping_change: change };
    const decisionBody = { ...versions, mapping_change: change };
    const reviewArgs = [sync.workspace, sync.sync_id, target.draft_id, ...flags,
      "--draft-version", versions.draft_version, "--resource-version", versions.resource_version];
    for (const [action, args, command, url, request, status] of [
      ["propose_retl_mapping", { ...sync, ...change, revision: proposal.revision },
        ["propose-mapping", sync.workspace, sync.sync_id, ...flags, "--revision", proposal.revision], collection, proposalBody, "pending"],
      ["approve_retl_draft", { ...target, ...decisionBody }, ["approve", ...reviewArgs], detail + "/approve", decisionBody, "approved"],
      ["reject_retl_draft", { ...target, ...decisionBody }, ["reject", ...reviewArgs], detail + "/reject", decisionBody, "rejected"],
    ] as const) {
      const draft = {
        ...draftCore, status, is_author: status === "pending", can_approve: false, can_reject: false,
        decided_at: status === "pending" ? null : rejected.decided_at,
        mapping_change: { field: change.field, before, after: column, current: status === "approved" ? column : before },
      };
      const { calls, mcp, cli } = fixture(() => Response.json(draft));
      const preview = (await mcp(action, args, true)).structuredContent;
      assert.equal(preview.status, "proposal_required");
      assert.deepEqual(preview.decision_card?.payload, {
        sync_id: sync.sync_id, ...(status !== "pending" && { draft_id: target.draft_id }), ...request,
      });
      assert.equal((await mcp(action, { ...args, confirm: true })).structuredContent.status, "mutations_disabled");
      assert.equal((await cli(...command, "--confirm", "--dry-run")).result.status, "proposal_required");
      assert.equal(calls.length, 0);
      assert.deepEqual((await mcp(action, { ...args, confirm: true }, true)).structuredContent.draft, draft);
      assert.deepEqual((await cli(...command, "--confirm")).result.draft, draft);
      assert.deepEqual(calls, Array(2).fill({ method: "POST", url, body: request }));
    }
  }
});

it("never interprets ambiguous, incomplete or protected mapping inputs as a different change", async () => {
  const { calls, mcp, cli } = fixture();
  for (const invalid of [
    { field: "consent_scope" }, { field: "email" }, { column: undefined }, { column: "prototype" },
    { column: "constructor" }, { column: "__proto__" }, { column: "raw name" }, { column: "x".repeat(129) },
    { column: "a.b" }, { extra: true },
  ]) {
    const change = { ...mapping, ...invalid };
    assert.equal((await mcp("propose_retl_mapping", { ...sync, ...change, revision: proposal.revision, confirm: true }, true)).isError, true);
    assert.equal((await mcp("approve_retl_draft", { ...target, ...versions, mapping_change: change, confirm: true }, true)).isError, true);
  }
  for (const flags of [
    ["--field", mapping.field], ["--remove"], ["--column", mapping.column],
    ["--field", mapping.field, "--remove", "--column", mapping.column],
    ["--field", mapping.field, "--remove", "--remove"],
    ["--field", mapping.field, "--remove", "--schedule-minutes", "15"],
    ["--field", mapping.field, "--field", "city", "--remove"],
  ]) {
    assert.equal((await cli("propose-mapping", sync.workspace, sync.sync_id, "--revision", proposal.revision, ...flags, "--confirm")).code, 2);
    assert.equal((await cli("approve", sync.workspace, sync.sync_id, target.draft_id,
      "--draft-version", versions.draft_version, "--resource-version", versions.resource_version, ...flags, "--confirm")).code, 2);
  }
  assert.equal((await cli("propose", sync.workspace, sync.sync_id, "--schedule-minutes", "5", "--revision", proposal.revision,
    "--field", mapping.field, "--remove", "--confirm")).code, 2);
  assert.equal(calls.length, 0);
});

it("rejects a mapping receipt for another change or a different kind of draft", async () => {
  for (const draft of [
    approved,
    { ...approved, ...mappingDraft, status: "approved", decided_at: approved.decided_at },
    { ...mappingDraft, status: "approved", decided_at: approved.decided_at, mapping_change: { ...mappingDraft.mapping_change, after: null } },
    { ...mappingDraft, status: "approved", decided_at: approved.decided_at, mapping_change: { ...mappingDraft.mapping_change, field: "city" } },
  ]) {
    const { mcp } = fixture(() => Response.json(draft));
    assert.equal((await mcp("approve_retl_draft", { ...target, ...versions, mapping_change: mapping, confirm: true }, true)).isError, true);
  }
  const unexpected = fixture(() => Response.json({ ...mappingDraft, status: "approved", decided_at: approved.decided_at }));
  assert.equal((await unexpected.mcp("approve_retl_draft", { ...target, ...versions, confirm: true }, true)).isError, true);
});

it("does not treat an asynchronous response as the reviewed mapping or decision", async () => {
  const accepted = (body: object) => fixture(() => Response.json(body, { status: 202 }));
  assert.equal((await accepted({ drafts: [mappingDraft], next_cursor: null }).mcp("list_retl_drafts", sync)).isError, true);
  assert.equal((await accepted(mappingDraft).mcp("get_retl_draft", target)).isError, true);
  const proposed = accepted({ ...mappingDraft, is_author: true, can_approve: false, can_reject: false });
  assert.equal((await proposed.mcp("propose_retl_mapping", { ...sync, ...mapping, revision: proposal.revision, confirm: true }, true)).isError, true);
  const decided = accepted({ ...mappingDraft, status: "rejected", decided_at: rejected.decided_at, can_approve: false, can_reject: false });
  assert.equal((await decided.mcp("reject_retl_draft", { ...target, ...versions, mapping_change: mapping, confirm: true }, true)).isError, true);
});
