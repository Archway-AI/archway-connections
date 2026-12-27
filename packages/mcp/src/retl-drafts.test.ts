import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
const withdrawn = { ...rejected, status: "withdrawn", is_author: true, review_policy: "owners" };

function fixture(respond?: (url: string) => Response, stdin?: string | Buffer) {
  const calls: { method?: string; url: string; body?: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({ method: init?.method, url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (respond) return respond(String(url));
    if (init?.method === "POST") {
      const draft = String(url) === collection ? submitted : String(url).endsWith("/approve") ? approved
        : String(url).endsWith("/withdraw") ? withdrawn : rejected;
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
      stdin: new PassThrough().end(stdin ?? ""), stdout, stderr, fetch, env: { ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" },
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

it("submits and closes drafts only with confirmation, mutation permission and exact review inputs", async () => {
  const { calls, mcp } = fixture();
  for (const [action, args, draft] of [
    ["propose_retl_draft", { ...sync, ...proposal }, submitted],
    ["approve_retl_draft", { ...target, ...versions }, approved],
    ["reject_retl_draft", { ...target, ...versions }, rejected],
    ["withdraw_retl_draft", { ...target, ...versions }, withdrawn],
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
    { method: "POST", url: detail + "/withdraw", body: versions },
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
    assert.equal((await mcp("withdraw_retl_draft", request, true)).isError, true);
  }
  const propose = ["propose", sync.workspace, sync.sync_id, "--revision", proposal.revision];
  assert.equal((await cli(...propose, "--confirm")).code, 2);
  assert.equal((await cli(...propose, "--schedule-minutes", "15", "--confirm", "--dry-run")).result.status, "proposal_required");
  const decide = [sync.workspace, sync.sync_id, target.draft_id, "--draft-version", versions.draft_version];
  assert.equal((await cli("approve", ...decide, "--confirm")).code, 2);
  decide.push("--resource-version", versions.resource_version);
  assert.equal((await cli("reject", ...decide, "--confirm", "--dry-run")).result.status, "proposal_required");
  assert.equal((await cli("withdraw", ...decide, "--confirm", "--dry-run")).result.status, "proposal_required");
  assert.equal((await cli("withdraw", ...decide, "--draft-version", versions.draft_version, "--confirm")).code, 2);
  assert.equal((await cli("withdraw", ...decide, "--schedule-minutes", "15", "--confirm")).code, 2);
  assert.equal(calls.length, 0);
  assert.deepEqual((await cli(...propose, "--schedule-minutes", "manual", "--confirm")).result.draft, submitted);
  assert.deepEqual((await cli("approve", ...decide, "--confirm")).result.draft, approved);
  assert.deepEqual((await cli("reject", ...decide, "--confirm")).result.draft, rejected);
  assert.deepEqual((await cli("withdraw", ...decide, "--confirm")).result.draft, withdrawn);
  assert.deepEqual(calls.map(c => c.body), [proposal, versions, versions, versions]);
});

it("shows owner review and author eligibility without inventing withdrawal rights", async () => {
  const author = { ...submitted, can_withdraw: true, review_policy: "owners" };
  for (const draft of [author, { ...author, stale: true }, { ...pending, review_policy: "owners" },
    { ...pending, review_policy: "owners", can_approve: false, can_reject: false }, { ...withdrawn, is_author: false }]) {
    const { mcp, cli } = fixture(() => Response.json(draft));
    assert.deepEqual((await mcp("get_retl_draft", target)).structuredContent, draft);
    assert.deepEqual((await cli("draft", sync.workspace, sync.sync_id, target.draft_id)).result, draft);
  }
  const submittedTarget = fixture(() => Response.json(author));
  const args = { ...sync, promotion: manual, preview_version, confirm: true };
  assert.deepEqual((await submittedTarget.mcp("submit_retl_promotion", args, true)).structuredContent.draft, author);
  const page = { drafts: [withdrawn], next_cursor: null };
  const { mcp, cli, calls } = fixture(() => Response.json(page));
  assert.deepEqual((await mcp("list_retl_drafts", { ...sync, status: "withdrawn" })).structuredContent, page);
  assert.deepEqual(await cli("drafts", sync.workspace, sync.sync_id, "--status", "withdrawn"), { code: 0, result: page });
  assert.deepEqual(calls.map(c => c.url), Array(2).fill(collection + "?status=withdrawn"));
  for (const draft of [
    { ...pending, can_withdraw: true }, { ...author, can_reject: true },
    { ...submitted, can_withdraw: false }, { ...pending, review_policy: "unknown" },
  ]) {
    const malformed = fixture(() => Response.json(draft));
    assert.equal((await malformed.mcp("get_retl_draft", target)).isError, true);
  }
});

it("requires a closed author receipt for the exact withdrawal and never retries a decision", async () => {
  const args = { ...target, ...versions, confirm: true };
  for (const draft of [submitted, rejected, approved, { ...withdrawn, is_author: false },
    { ...withdrawn, can_withdraw: true }, { ...withdrawn, stale: true }, { ...withdrawn, can_approve: true },
    { ...withdrawn, can_reject: true }, { ...withdrawn, decided_at: null }, { ...withdrawn, id: sync.sync_id },
    { ...withdrawn, draft_version: "d".repeat(64) }]) {
    const { mcp } = fixture(() => Response.json(draft));
    assert.equal((await mcp("withdraw_retl_draft", args, true)).isError, true);
  }
  for (const status of [202, 403, 409, 428]) {
    const { calls, mcp } = fixture(() => Response.json({ ...withdrawn, detail: "private-value" }, { status }));
    assert.equal((await mcp("withdraw_retl_draft", args, true)).isError, true);
    assert.equal(calls.length, 1);
  }
  const replay = { ...withdrawn, resource_version: "d".repeat(64) };
  const { mcp } = fixture(() => Response.json(replay));
  assert.deepEqual((await mcp("withdraw_retl_draft", args, true)).structuredContent.draft, replay);
});

it("returns actionable decisions without echoing governance or identity details", async () => {
  for (const [command, status, message] of [
    ["withdraw", 403, /author/],
    ["approve", 403, /owner/],
    ["withdraw", 409, /Read the draft/],
    ["withdraw", 428, /warrant/],
  ] as const) {
    const { cli, calls } = fixture(() => Response.json({ detail: "private-value" }, { status }));
    const response = await cli(command, sync.workspace, sync.sync_id, target.draft_id,
      "--draft-version", versions.draft_version, "--resource-version", versions.resource_version, "--confirm");
    assert.equal(response.code, 1);
    assert.equal(response.result.error.status, status);
    assert.match(response.result.error.message, message);
    assert.equal(calls.length, 1);
  }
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

const schema = "archway.connections.sync-change/v1";
const preview_version = "e".repeat(64);
const setField = { schema, mapping_change: { field: mapping.field, operation: "set" } };
const removeField = { schema, mapping_change: { field: mapping.field, operation: "remove" } };
const manual = { schema, schedule_minutes: null };
const diff = { sync_id: sync.sync_id, preview_version };

it("exports only portable intent, previews the selected target and submits a pending draft behind both gates", async () => {
  for (const request of [
    { promotion: manual }, { promotion: { schema, schedule_minutes: 45 } },
    { promotion: setField, column: mapping.column }, { promotion: removeField },
  ]) {
    const { promotion, column } = request;
    const before = column ? null : "surname";
    const change = "schedule_minutes" in promotion
      ? { before_schedule_minutes: 30, proposed_schedule_minutes: promotion.schedule_minutes }
      : { mapping_change: { field: mapping.field, before, after: column ?? null } };
    const preview = { ...diff, ...change };
    const draft = {
      ...draftCore, is_author: true, can_approve: false, can_reject: false,
      ...("mapping_change" in change
        ? { mapping_change: { ...change.mapping_change, current: before } }
        : { ...change, current_schedule_minutes: 30 }),
    };
    const responses = [promotion, promotion, preview, preview, draft, draft];
    const { calls, mcp, cli } = fixture(() => Response.json(responses.shift()));
    const inputs = [sync.workspace, sync.sync_id, "--promotion-json", JSON.stringify(promotion), ...(column ? ["--column", column] : [])];
    assert.deepEqual((await mcp("export_retl_draft", target)).structuredContent, promotion);
    assert.deepEqual(await cli("export-draft", sync.workspace, sync.sync_id, target.draft_id), { code: 0, result: promotion });
    assert.deepEqual((await mcp("preview_retl_promotion", { ...sync, ...request })).structuredContent, preview);
    assert.deepEqual(await cli("preview-promotion", ...inputs), { code: 0, result: preview });

    const args = { ...sync, ...request, preview_version };
    const command = ["submit-promotion", ...inputs, "--preview-version", preview_version];
    const card = (await mcp("submit_retl_promotion", args, true)).structuredContent;
    assert.equal(card.status, "proposal_required");
    assert.deepEqual(card.decision_card?.payload, { sync_id: sync.sync_id, ...request, preview_version });
    assert.equal((await mcp("submit_retl_promotion", { ...args, confirm: true })).structuredContent.status, "mutations_disabled");
    assert.equal((await cli(...command, "--confirm", "--dry-run")).result.status, "proposal_required");
    assert.equal(calls.length, 4);
    assert.deepEqual((await mcp("submit_retl_promotion", { ...args, confirm: true }, true)).structuredContent.draft, draft);
    assert.deepEqual((await cli(...command, "--confirm")).result.draft, draft);
    assert.deepEqual(calls, [
      ...Array(2).fill({ method: "GET", url: detail + "/export", body: undefined }),
      ...Array(2).fill({ method: "POST", url: collection + "/preview", body: request }),
      ...Array(2).fill({ method: "POST", url: collection, body: { ...request, preview_version } }),
    ]);
  }
});

it("refuses malformed or ambiguous promotions and never treats promotion flags as an ordinary write", async () => {
  const { calls, mcp, cli } = fixture();
  for (const invalid of [
    { promotion: setField }, { promotion: removeField, column: "name" }, { promotion: manual, column: "name" },
    { promotion: setField, column: "constructor" }, { promotion: setField, column: null },
    { promotion: { ...manual, schema: "v2" } }, { promotion: { ...manual, ...removeField } },
    { promotion: { ...manual, workspace: "source" } }, { promotion: { schema, schedule_minutes: 0 } },
    { promotion: { schema, mapping_change: { field: "consent_scope", operation: "remove" } } },
    { promotion: { schema, mapping_change: { ...removeField.mapping_change, column: "old_column" } } },
    { promotion: "https://example.com/change.json" }, { promotion: manual, approval: true },
  ]) {
    const args = { ...sync, ...invalid };
    assert.equal((await mcp("preview_retl_promotion", args)).isError, true);
    assert.equal((await mcp("submit_retl_promotion", { ...args, preview_version, confirm: true }, true)).isError, true);
  }
  const flags = ["--promotion-json", JSON.stringify(manual)];
  const submit = ["submit-promotion", sync.workspace, sync.sync_id, ...flags, "--preview-version", preview_version, "--confirm"];
  for (const extras of [["--remove"], ["--column", "name"], ["--preview-version", preview_version], flags, ["--revision", proposal.revision], ["extra"]]) {
    assert.equal((await cli(...submit, ...extras)).code, 2);
  }
  assert.equal((await cli("submit-promotion", sync.workspace, sync.sync_id, ...flags, "--confirm")).code, 2);
  assert.equal((await cli("preview-promotion", sync.workspace, sync.sync_id, ...flags, "--confirm")).code, 2);
  assert.equal((await cli("propose", sync.workspace, sync.sync_id, ...flags, "--schedule-minutes", "5", "--revision", proposal.revision, "--confirm")).code, 2);
  assert.equal(calls.length, 0);
});

it("rejects nonportable exports, mismatched previews and incorrect promotion receipts", async () => {
  const args = { ...sync, promotion: setField, column: mapping.column };
  const review = { field: mapping.field, before: null, after: mapping.column };
  for (const response of [
    Response.json({ ...manual, key: "private-value" }), Response.json(setField, { status: 202 }),
    Response.json({ schema, mapping_change: { ...setField.mapping_change, column: "private-value" } }),
  ]) {
    assert.equal((await fixture(() => response).mcp("export_retl_draft", target)).isError, true);
  }
  for (const response of [
    { ...diff, mapping_change: { ...review, field: "city" } }, { ...diff, mapping_change: { ...review, after: "other" } },
    { ...diff, mapping_change: { ...review, before: mapping.column } }, { ...diff, mapping_change: review, query_sql: "private-value" },
    { ...diff, mapping_change: review, sync_id: target.draft_id }, { ...diff, mapping_change: review, preview_version: "invalid" },
    { ...diff, before_schedule_minutes: 30, proposed_schedule_minutes: null },
  ]) {
    assert.equal((await fixture(() => Response.json(response)).mcp("preview_retl_promotion", args)).isError, true);
  }
  const expected = { ...mappingDraft, is_author: true, can_approve: false, can_reject: false };
  for (const response of [
    submitted, mappingDraft, { ...expected, sync_id: target.draft_id }, { ...expected, stale: true },
    { ...expected, mapping_change: { ...mappingDraft.mapping_change, after: "other" } },
    { ...expected, status: "approved", decided_at: approved.decided_at },
  ]) {
    const { mcp } = fixture(() => Response.json(response));
    assert.equal((await mcp("submit_retl_promotion", { ...args, preview_version, confirm: true }, true)).isError, true);
  }
});

it("gives target-specific guidance without disclosing errors from the warehouse", async () => {
  const args = [sync.workspace, sync.sync_id, "--promotion-json", JSON.stringify(setField), "--column", mapping.column];
  const invalid = fixture(() => Response.json({ error: "private-value" }, { status: 400 }));
  const check = await invalid.cli("preview-promotion", ...args);
  assert.equal(check.result.error.status, 400);
  assert.match(check.result.error.message, /warehouse columns/);
  const conflict = fixture(() => Response.json({ detail: "private-value" }, { status: 409 }));
  const attempt = await conflict.cli("submit-promotion", ...args, "--preview-version", preview_version, "--confirm");
  assert.equal(attempt.result.error.status, 409);
  assert.match(attempt.result.error.message, /fresh preview/);
  assert.equal(conflict.calls.length, 1);
});

it("rejects duplicate properties before preview or submission even when escaped or nested", async () => {
  const { calls, cli } = fixture();
  for (const text of [
    '{"schema":"private-value","schema":"' + schema + '","schedule_minutes":60}',
    '{"schema":"' + schema + '","schedule_minutes":"private-value","schedule_\\u006dinutes":null}',
    '{"schema":"' + schema + '","mapping_change":{"field":"private-value","field":"city","operation":"remove"}}',
    '{"schema":"' + schema + '","mapping_change":{"field":"city","op\\u0065ration":"private-value","operation":"remove"}}',
  ]) {
    const flags = [sync.workspace, sync.sync_id, "--promotion-json", text];
    for (const result of [await cli("preview-promotion", ...flags),
      await cli("submit-promotion", ...flags, "--preview-version", preview_version, "--confirm")]) {
      assert.notEqual(result.code, 0);
      assert.match(result.result.error.message, /promotion-json/);
    }
  }
  assert.equal(calls.length, 0);
});

it("does not confirm promotion when pending draft state conflicts with the preview", async () => {
  const draft = { ...mappingDraft, is_author: true, can_approve: false, can_reject: false };
  const change = draft.mapping_change;
  for (const response of [
    { ...draft, mapping_change: { ...change, current_hidden: true } },
    { ...draft, mapping_change: { ...change, current: "another" } },
    { ...draft, current_schedule_minutes: 30 },
    { ...draft, schedule_minutes: 30 },
    { ...draft, stale: true },
  ]) {
    const { mcp } = fixture(() => Response.json(response));
    const args = { ...sync, promotion: setField, column: mapping.column, preview_version, confirm: true };
    assert.equal((await mcp("submit_retl_promotion", args, true)).isError, true);
  }
  for (const response of [
    { ...submitted, current_schedule_minutes: 45 },
    { ...submitted, before_schedule_minutes: null, current_schedule_minutes: null },
    { ...submitted, mapping_change: change },
    { ...submitted, stale: true },
  ]) {
    const { cli } = fixture(() => Response.json(response));
    const result = await cli("submit-promotion", sync.workspace, sync.sync_id, "--promotion-json", JSON.stringify(manual),
      "--preview-version", preview_version, "--confirm");
    assert.equal(result.code, 1);
    assert.match(result.result.error.message, /not confirmed/);
  }
});

it("reads schedule and mapping drafts and strips unrelated row, SQL and mapping data", async () => {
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
      ["withdraw_retl_draft", { ...target, ...decisionBody }, ["withdraw", ...reviewArgs], detail + "/withdraw", decisionBody, "withdrawn"],
    ] as const) {
      const draft = {
        ...draftCore, status, is_author: status === "pending" || status === "withdrawn", can_approve: false, can_reject: false,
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

const query = {
  id: target.draft_id, sync_id: sync.sync_id, draft_version: versions.draft_version,
  before_sql: "SELECT customer FROM old_model", after_sql: "SELECT customer FROM new_model WHERE city = 'München'",
};
const sha = (sql: string) => createHash("sha256").update(sql).digest("hex");
const query_change = {
  before_sha256: sha(query.before_sql), after_sha256: sha(query.after_sql), rows: 15, changed: 2, held: 3,
};
const queryDraft = { ...draftCore, query_change };
const querySubmission = { ...queryDraft, is_author: true, can_approve: false, can_reject: false, can_withdraw: true };
const proposedQuery = { revision: proposal.revision, query_sql: query.after_sql };
const submitQuery = ["propose-query", sync.workspace, sync.sync_id, "--revision", proposal.revision, "--query-file", "-"];
const queryVersions = { ...versions, query_sha256: query_change.after_sha256 };

it("keeps SQL local during previews and matches a confirmed proposal to the trimmed input", async () => {
  const { mcp, cli, calls } = fixture(() => Response.json(querySubmission), "  " + query.after_sql + "\n");
  const args = { ...sync, ...proposedQuery };
  const card = (await mcp("propose_retl_query", args, true)).structuredContent;
  assert.equal(card.status, "proposal_required");
  assert.deepEqual(card.decision_card?.payload, { sync_id: sync.sync_id, revision: proposal.revision, query_sha256: query_change.after_sha256 });
  const disabled = await mcp("propose_retl_query", { ...args, confirm: true });
  assert.equal(disabled.structuredContent.status, "mutations_disabled");
  const dry = await cli(...submitQuery, "--confirm", "--dry-run");
  assert.equal(dry.result.status, "proposal_required");
  assert.doesNotMatch(JSON.stringify([card, disabled, dry]), /new_model/);
  assert.equal(calls.length, 0);
  assert.deepEqual((await mcp("propose_retl_query", { ...args, confirm: true }, true)).structuredContent.draft, querySubmission);
  assert.deepEqual((await cli(...submitQuery, "--confirm")).result.draft, querySubmission);
  assert.deepEqual(calls, Array(2).fill({ method: "POST", url: collection, body: proposedQuery }));
});

it("only reveals SQL after an explicit detail read matching both digests and the reviewed draft", async () => {
  const { mcp, cli, calls } = fixture(url => Response.json(url.endsWith("/query") ? query : { ...queryDraft, query_sql: "private-value" }));
  assert.deepEqual((await mcp("get_retl_draft", target)).structuredContent, queryDraft);
  assert.deepEqual((await mcp("get_retl_draft_query", target)).structuredContent, query);
  assert.deepEqual(await cli("draft-query", sync.workspace, sync.sync_id, target.draft_id), { code: 0, result: query });
  assert.deepEqual(calls.map(c => c.url), [detail, detail, detail + "/query", detail, detail + "/query"]);
  for (const override of [
    { id: sync.sync_id }, { sync_id: target.draft_id }, { draft_version: versions.resource_version },
    { before_sql: "private-value" }, { after_sql: "private-value" }, { extra: "private-value" },
  ]) {
    const bad = fixture(url => Response.json(url.endsWith("/query") ? { ...query, ...override } : queryDraft));
    const response = await bad.mcp("get_retl_draft_query", target);
    assert.equal(response.isError, true);
    assert.doesNotMatch(JSON.stringify(response), /old_model|new_model/);
  }
  const other = fixture(() => Response.json(pending));
  assert.equal((await other.mcp("get_retl_draft_query", target)).isError, true);
  assert.equal(other.calls.length, 1);
});

it("keeps malformed UTF-8, oversized streams and unreadable paths out of requests and diagnostics", async () => {
  for (const source of [Buffer.from([0x53, 0xff]), " ".repeat(70_000) + query.after_sql]) {
    const { cli, calls } = fixture(undefined, source);
    assert.equal((await cli(...submitQuery, "--confirm")).code, 2);
    assert.equal(calls.length, 0);
  }
  const { cli, calls } = fixture();
  assert.equal((await cli(...submitQuery.slice(0, -1), "/dev/null/private-value", "--confirm")).code, 2);
  assert.equal(calls.length, 0);
});

it("requires a matching SQL digest on all decisions and keeps approval separate from schedule changes", async () => {
  for (const [action, status] of [["approve", "approved"], ["reject", "rejected"], ["withdraw", "withdrawn"]] as const) {
    const receipt = { ...queryDraft, status, is_author: action === "withdraw", decided_at: approved.decided_at,
      can_approve: false, can_reject: false };
    const { calls, mcp, cli } = fixture(() => Response.json(receipt));
    const args = { ...target, ...queryVersions };
    const flags = [action, sync.workspace, sync.sync_id, target.draft_id, "--draft-version", versions.draft_version,
      "--resource-version", versions.resource_version, "--query-sha256", query_change.after_sha256];
    const dry = (await cli(...flags, "--confirm", "--dry-run")).result.decision_card;
    assert.equal(dry.impact.changes_schedule, false);
    assert.equal(dry.impact.changes_query, action === "approve");
    assert.deepEqual(dry.payload, { sync_id: sync.sync_id, draft_id: target.draft_id, ...queryVersions });
    assert.equal((await cli(...flags, "--confirm", "--field", "city", "--remove")).code, 2);
    const tool = action + "_retl_draft";
    assert.equal((await mcp(tool, { ...args, mapping_change: mapping, confirm: true }, true)).isError, true);
    assert.equal(calls.length, 0);
    assert.deepEqual((await mcp(tool, { ...args, confirm: true }, true)).structuredContent.draft, receipt);
    assert.deepEqual((await cli(...flags, "--confirm")).result.draft, receipt);
    assert.deepEqual(calls, Array(2).fill({ method: "POST", url: detail + "/" + action, body: queryVersions }));
    for (const query_sha256 of [undefined, "a".repeat(64)]) {
      assert.equal((await mcp(tool, { ...args, query_sha256, confirm: true }, true)).isError, true);
    }
  }
});

it("refuses missing, mixed or malformed query inputs, incorrect receipts and unconfirmed HTTP responses", async () => {
  const { mcp, cli, calls } = fixture();
  for (const query_sql of [" ", "\0", "x".repeat(16_385), null]) {
    assert.equal((await mcp("propose_retl_query", { ...sync, ...proposedQuery, query_sql, confirm: true }, true)).isError, true);
  }
  for (const flags of [submitQuery.slice(0, -2), [...submitQuery, "--query-file", "-"], [...submitQuery, "--remove"],
    [...submitQuery, "--schedule-minutes", "5"], [...submitQuery, "unexpected"], ["draft", sync.workspace, sync.sync_id,
      target.draft_id, "--query-sha256", query_change.after_sha256]]) {
    assert.equal((await cli(...flags, "--confirm")).code, 2);
  }
  assert.equal(calls.length, 0);
  for (const response of [
    Response.json(querySubmission, { status: 202 }), Response.json(submitted),
    Response.json({ ...querySubmission, before_schedule_minutes: 30 }),
    Response.json({ ...querySubmission, mapping_change: mappingDraft.mapping_change }),
    Response.json({ ...querySubmission, query_change: { ...query_change, before_sha256: query_change.after_sha256 } }),
    Response.json({ ...querySubmission, query_change: { ...query_change, after_sha256: "f".repeat(64) } }),
    Response.json({ ...querySubmission, query_change: { ...query_change, held: 16 } }),
    Response.json({ ...querySubmission, query_change: { ...query_change, changed: -1 } }),
    Response.json({ error: "private-value" }, { status: 400 }),
  ]) {
    const bad = fixture(() => response);
    const reply = await bad.mcp("propose_retl_query", { ...sync, ...proposedQuery, confirm: true }, true);
    assert.equal(reply.isError, true);
    assert.doesNotMatch(JSON.stringify(reply), /old_model|new_model/);
  }
});
