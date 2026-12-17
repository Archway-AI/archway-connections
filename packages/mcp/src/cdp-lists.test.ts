import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { validateConnectionsAsset } from "@archwayai/connections-sdk";
import { ConnectionsAdminClient, ConnectionsMcpServer, runCli } from "./index.ts";

const listId = "002e2794-6607-4e47-aaec-5b887fd19921";
const profileId = "36daf8df-8566-420a-9098-a62945fa84ba";
const listPath = `/lists/${listId}`;
const metadata = { name: "Newsletter", description: "Weekly" };
const members = { profile_ids: [profileId] };
const revision = "a".repeat(64);
const listAsset = { schemaVersion: "archway.list/1", list: metadata };

type RequestRecord = { path: string; method?: string; body?: unknown };
type Proposal = { status: string; decision_card: { payload: { digest: string }; impact: Record<string, unknown> } };

function harness(respond: (req: RequestRecord) => Response = () => Response.json({ list_id: listId })) {
  const calls: RequestRecord[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    const path = pathname + search;
    const req = {
      path: path.replace(/^\/admin\/v1\/workspaces\/ws\/cdp/, ""),
      method: init?.method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(req);
    return respond(req);
  }) as typeof globalThis.fetch;
  const env = { CONNECTIONS_URL: "http://localhost", CONNECTIONS_ADMIN_KEY: "test-key", CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const client = new ConnectionsAdminClient({ baseUrl: env.CONNECTIONS_URL, adminKey: env.CONNECTIONS_ADMIN_KEY, fetch });
  async function invoke(name: string, args: object, allowMutations = false) {
    const server = new ConnectionsMcpServer({ ctx: { client, allowMutations, env, now: () => new Date() } });
    const response = await server.handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { workspace: "ws", ...args } },
    });
    assert.ok(response?.result, name);
    return response.result as { structuredContent?: Proposal; isError?: boolean };
  }
  async function run(...args: string[]) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let err = "";
    stdout.on("data", chunk => { out += String(chunk); });
    stderr.on("data", chunk => { err += String(chunk); });
    const code = await runCli(args, { stdin: new PassThrough(), stdout, stderr, env, fetch });
    return { code, out, err };
  }
  return { client, calls, invoke, cli: (...args: string[]) => run("cdp", ...args), run };
}

it("reads static list definitions and resolves mixed audience and list selectors through MCP and CLI", async () => {
  const { calls, invoke, cli } = harness(() => Response.json({ ...members, lists_resolved: true, as_of: "2026-12-15T00:00:00Z" }));
  const mixed = { include_list_ids: [listId], exclude_audience_ids: [profileId] };
  for (const [name, args, command, path, method, body] of [
    ["cdp_list_lists", {}, ["lists", "ws"], "/lists", "GET"],
    ["cdp_get_list", { list_id: listId }, ["list", "ws", listId], listPath, "GET"],
    ["cdp_list_members", { list_id: listId }, ["list-members", "ws", listId], `${listPath}/members`, "GET"],
    ["cdp_resolve_list", { list_id: listId }, ["resolve-list", "ws", listId], `${listPath}/resolve`, "POST"],
    ["cdp_resolve_audiences", mixed, ["resolve-audiences", "ws", "--include-list-ids", listId,
      "--exclude-audience-ids", profileId], "/audiences/resolve", "POST", mixed],
  ] as const) {
    const read = await invoke(name, args);
    assert.ok(!read.isError);
    assert.deepEqual(calls.at(-1), { path, method, body });
    const result = await cli(...command);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(calls.at(-1), { path, method, body });
    if (name.startsWith("cdp_resolve")) assert.deepEqual(JSON.parse(result.out).profile_ids, [profileId]);
  }
  assert.equal(calls.length, 10);
});

it("binds each approval to the list operation, members, and workspace across MCP and CLI", async () => {
  const { calls, invoke, cli } = harness(() => Response.json({ list_id: listId, added: 1, ...members }));
  for (const [name, input, command, path, method, body] of [
    ["cdp_create_list", metadata, ["create-list", "ws", "--name", metadata.name, "--description", metadata.description], "/lists", "POST", metadata],
    ["cdp_update_list", { list_id: listId, description: null }, ["update-list", "ws", listId, "--clear-description"], listPath, "PATCH", { description: null }],
    ["cdp_delete_list", { list_id: listId }, ["delete-list", "ws", listId], listPath, "DELETE"],
    ["cdp_add_list_members", { list_id: listId, ...members }, ["add-list-members", "ws", listId, "--profile-ids", profileId], `${listPath}/members/add`, "POST", members],
    ["cdp_remove_list_members", { list_id: listId, ...members }, ["remove-list-members", "ws", listId, "--profile-ids", profileId], `${listPath}/members/remove`, "POST", members],
  ] as const) {
    const before = calls.length;
    const proposal = (await invoke(name, input)).structuredContent!;
    assert.equal(proposal.status, "proposal_required");
    if ("list_id" in input) assert.equal(proposal.decision_card.impact.list_id, listId);
    if ("name" in input) assert.equal(proposal.decision_card.impact.name, metadata.name);
    if ("profile_ids" in input) assert.equal(proposal.decision_card.impact.submitted_profiles, 1);
    assert.doesNotMatch(JSON.stringify(proposal), new RegExp(profileId));
    const digest = proposal.decision_card.payload.digest;
    const approved = { ...input, confirm: true, approval_digest: digest };
    assert.equal((await invoke(name, approved)).structuredContent?.status, "mutations_disabled");
    assert.equal((await invoke(name, { ...approved, workspace: "another" }, true)).structuredContent?.status, "approval_mismatch");
    if ("profile_ids" in input) {
      assert.equal((await invoke(name, { ...approved, profile_ids: [listId] }, true)).structuredContent?.status, "approval_mismatch");
      assert.equal((await invoke(name, { ...approved, list_id: profileId }, true)).structuredContent?.status, "approval_mismatch");
    }
    const confirmation = ["--confirm", "--approval-digest", digest];
    assert.notEqual((await cli(...command, ...confirmation, "--dry-run")).code, 0);
    assert.equal(calls.length, before);
    const result = await cli(...command, ...confirmation);
    assert.equal(result.code, 0, result.err);
    assert.equal(JSON.parse(result.out).status, "executed");
    assert.ok(!result.out.includes(profileId));
    assert.deepEqual(calls.at(-1), { path, method, body });
  }
});

it("identifies distinct list deletion targets without fetching members", async () => {
  const { cli, calls } = harness();
  for (const id of [listId, "13b5c3db-9756-43f6-b285-0d6bdd4f5752"]) {
    const result = await cli("delete-list", "ws", id);
    assert.equal(result.code, 0, result.err);
    assert.equal(JSON.parse(result.out).decision_card.impact.list_id, id);
  }
  assert.equal(calls.length, 0);
});

it("rejects malformed list operations before HTTP and suppresses sensitive failure details", async () => {
  const { invoke, calls, cli } = harness(() => Response.json({ detail: profileId }, { status: 400 }));
  for (const ids of [[], ["bad"], Array(1001).fill(profileId)]) {
    assert.equal((await invoke("cdp_add_list_members", { list_id: listId, profile_ids: ids })).isError, true);
  }
  assert.equal((await invoke("cdp_create_list", { name: "  " })).isError, true);
  assert.equal((await invoke("cdp_update_list", { list_id: listId })).isError, true);
  assert.equal((await invoke("cdp_delete_list", { list_id: ".." })).isError, true);
  assert.equal((await invoke("cdp_resolve_audiences", { include_list_ids: Array(51).fill(listId) })).isError, true);
  assert.equal(calls.length, 0);
  const result = await cli("resolve-list", "ws", listId);
  assert.equal(result.code, 1);
  assert.match(result.err, /HTTP 400/);
  assert.ok(!result.err.includes(profileId));
});

it("round-trips all portable asset files with a separate approval digest and read-only preview", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connections-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [kind, asset] of [
    ["list", listAsset],
    ["segment", { schemaVersion: "archway.segment/1", segment: { name: "Active", ir: { version: "audience-ir/1" } } }],
    ["journey", { schemaVersion: "archway.journey/1", journey: { name: "Welcome", graph: { nodes: [] } } }],
  ] as const) {
    const parsed = validateConnectionsAsset(asset);
    assert.ok(parsed.valid);
    const envelope = { asset: parsed.normalized, digest: parsed.digest };
    const { calls, invoke, cli } = harness(({ method, body }) => {
      if (method === "GET") return Response.json(envelope);
      const dry_run = (body as { dry_run: boolean }).dry_run;
      return Response.json({ revision, id: dry_run ? null : listId, digest: envelope.digest, action: "create", applied: !dry_run, dry_run });
    });
    const file = join(dir, `${kind}.json`);
    const exported = await cli(`export-${kind}`, "ws", listId, "--out", file);
    assert.equal(exported.code, 0, exported.err);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), envelope);
    assert.deepEqual(calls.shift(), { path: `/${kind}s/${listId}/export`, method: "GET", body: undefined });
    const command = [`import-${kind}`, "ws", "--asset-file", file];
    const previewCall = { path: `/${kind}s/import`, method: "POST", body: { ...envelope, dry_run: true } };
    const proposal = await cli(...command);
    assert.equal(proposal.code, 0, proposal.err);
    const card = JSON.parse(proposal.out).decision_card;
    assert.equal(card.preview.revision, revision);
    assert.equal(card.preview.action, "create");
    assert.deepEqual(calls.shift(), previewCall);
    const digest = card.payload.digest;
    assert.notEqual(digest, parsed.digest);
    const name = `cdp_import_${kind}`;
    const confirm = { asset, confirm: true, approval_digest: digest };
    assert.equal((await invoke(name, confirm)).structuredContent?.status, "mutations_disabled");
    assert.equal((await invoke(name, { ...confirm, approval_digest: parsed.digest }, true)).structuredContent?.status, "approval_mismatch");
    assert.deepEqual(calls.splice(0), [previewCall, previewCall]);
    const preview = await cli(...command, "--dry-run", "--confirm", "--approval-digest", digest);
    assert.equal(preview.code, 0, preview.err);
    assert.equal(JSON.parse(preview.out).dry_run, true);
    assert.deepEqual(calls.splice(0), [previewCall]);
    assert.equal((await invoke(name, confirm, true)).structuredContent?.status, "executed");
    assert.deepEqual(calls, [previewCall, {
      path: `/${kind}s/import`, method: "POST", body: { ...envelope, dry_run: false, expected_revision: revision },
    }]);
  }
});

it("privately replaces public exports without modifying other links to the old file", async t => {
  const dir = mkdtempSync(join(tmpdir(), "connections-overwrite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parsed = validateConnectionsAsset(listAsset);
  assert.ok(parsed.valid);
  const envelope = { asset: parsed.normalized, digest: parsed.digest };
  const { cli } = harness(() => Response.json(envelope));
  const file = join(dir, "list.json");
  const original = join(dir, "previous.json");
  writeFileSync(file, "old");
  chmodSync(file, 0o644);
  linkSync(file, original);

  const result = await cli("export-list", "ws", listId, "--out", file);
  assert.equal(result.code, 0, result.err);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), envelope);
  assert.equal(readFileSync(original, "utf8"), "old");
  assert.equal(statSync(original).mode & 0o777, 0o644);

  const folder = join(dir, "folder");
  mkdirSync(folder);
  const failed = await cli("export-list", "ws", listId, "--out", folder);
  assert.equal(failed.code, 1);
  assert.equal(failed.out, "");
  assert.deepEqual(readdirSync(dir).sort(), ["folder", "list.json", "previous.json"]);
});

it("rejects wrong kinds, exposed secrets and tampered payloads before import or file output", async t => {
  const { cli, calls, invoke } = harness(() => Response.json({ asset: listAsset, digest: "0".repeat(64) }));
  const bad = { ...listAsset, list: { ...metadata, password: "private-value" } };
  for (const asset of [bad, { asset: listAsset, digest: "0".repeat(64) }, { asset: listAsset, confirm: true }]) {
    const result = await cli("import-list", "ws", "--asset-json", JSON.stringify(asset), "--dry-run");
    assert.notEqual(result.code, 0);
    assert.doesNotMatch(result.err + result.out, /private-value/);
  }
  assert.equal((await invoke("cdp_import_segment", { asset: listAsset, dry_run: true })).isError, true);
  assert.equal(calls.length, 0);
  const dir = mkdtempSync(join(tmpdir(), "connections-export-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "existing.json");
  writeFileSync(file, "{}");
  const exported = await cli("export-list", "ws", listId, "--out", file);
  assert.equal(exported.code, 1);
  assert.equal(readFileSync(file, "utf8"), "{}");
  assert.doesNotMatch(exported.out + exported.err, /Newsletter/);
});

it("reads member IDs from a JSON array without echoing their values into proposals or errors", async t => {
  const dir = mkdtempSync(join(tmpdir(), "connections-members-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "members.json");
  const { cli, calls } = harness(() => Response.json({ list_id: listId, added: 1 }));
  const command = ["add-list-members", "ws", listId, "--profile-ids-file", file];
  writeFileSync(file, JSON.stringify([profileId]));
  const proposal = await cli(...command);
  assert.equal(proposal.code, 0);
  assert.ok(!proposal.out.includes(profileId));
  const digest = JSON.parse(proposal.out).decision_card.payload.digest;
  assert.equal((await cli(...command, "--confirm", "--approval-digest", digest)).code, 0);
  assert.deepEqual(calls.shift()?.body, members);
  writeFileSync(file, `["${profileId}"`);
  const invalid = await cli(...command);
  assert.notEqual(invalid.code, 0);
  assert.ok(!invalid.err.includes(profileId));
  assert.equal(calls.length, 0);
});

it("keeps omitted list fields unchanged and rejects conflicting description flags", async () => {
  const { cli, calls } = harness();
  const rename = ["update-list", "ws", listId, "--name", "Rename"];
  const proposal = await cli(...rename);
  assert.equal(proposal.code, 0);
  assert.deepEqual(JSON.parse(proposal.out).decision_card.impact, { list_id: listId, name: "Rename" });
  const digest = JSON.parse(proposal.out).decision_card.payload.digest;
  assert.equal((await cli(...rename, "--confirm", "--approval-digest", digest)).code, 0);
  assert.deepEqual(calls.shift()?.body, { name: "Rename" });
  assert.notEqual((await cli(...rename, "--description", "About", "--clear-description")).code, 0);
  assert.equal(calls.length, 0);
});

it("reports the effective journey digest when the server applies graph defaults", async () => {
  const entry = { id: "entry", type: "entry", triggerKind: "event", eventName: "signup", next: null };
  const graph = { entryNodeId: "entry", nodes: [entry] };
  const asset = { schemaVersion: "archway.journey/1", journey: { name: "Welcome", graph } };
  const effective = validateConnectionsAsset({ ...asset, journey: { ...asset.journey, graph: { ...graph, exitRules: [] } } });
  assert.ok(effective.valid);
  const receipt = { revision, action: "create", id: null, digest: effective.digest, applied: false, dry_run: true };
  const { cli } = harness(() => Response.json(receipt));
  const preview = await cli("import-journey", "ws", "--asset-json", JSON.stringify(asset), "--dry-run");
  assert.equal(preview.code, 0, preview.err);
  assert.deepEqual(JSON.parse(preview.out), receipt);
});

it("counts list definitions in the whole-workspace proposal", async () => {
  const { invoke } = harness(() => Response.json({ changes: [] }));
  const config = { schemaVersion: "archway.connections.config/1", cdp: { lists: [metadata] } };
  const proposal = await invoke("connections_apply_config", { config });
  assert.equal(proposal.structuredContent?.decision_card.impact.cdp_lists, 1);
});

it("preserves plain config file round-trips for older workspaces and new lists", async t => {
  const dir = mkdtempSync(join(tmpdir(), "connections-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "workspace.json");
  for (const cdp of [{}, { lists: [metadata] }]) {
    const config = { schemaVersion: "archway.connections.config/1", cdp };
    const { run } = harness(() => Response.json({ config, digest: "0".repeat(64) }));
    const exported = await run("config", "export", "ws", "--out", file);
    assert.equal(exported.code, 0);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), config);
    chmodSync(file, 0o644);
    const checked = await run("config", "validate", "--config-file", file);
    assert.equal(checked.code, 0, checked.err);
    assert.equal(JSON.parse(checked.out).valid, true);
  }
});

const previewReceipt = { revision, id: null, action: "create", digest: "1".repeat(64), applied: false, dry_run: true };
const importList = ["import-list", "ws", "--asset-json", JSON.stringify(listAsset)];

it("shows the proposed list name and any existing target ID on import cards", async () => {
  for (const id of [null, listId]) {
    const { invoke } = harness(() => Response.json({ ...previewReceipt, id, action: id ? "update" : "create" }));
    const proposal = (await invoke("cdp_import_list", { asset: listAsset })).structuredContent!;
    const { impact } = proposal.decision_card;
    assert.equal(impact.name, metadata.name);
    assert.equal(impact.list_id, id ?? undefined);
    assert.ok(impact.asset_digest);
  }
});

it("does not report unconfirmed writes as executed when the receipt contradicts the request", async () => {
  const live = { ...previewReceipt, applied: true, dry_run: false, id: listId };
  for (const overrides of [{ applied: false }, { dry_run: true }, { id: null }, { digest: "0".repeat(64) }, { action: "update" },
    { revision: undefined }, { revision: "b".repeat(64) }]) {
    const { cli } = harness(({ body }) => Response.json(
      (body as { dry_run: boolean }).dry_run ? previewReceipt : { ...live, ...overrides },
    ));
    const proposal = await cli(...importList);
    const digest = JSON.parse(proposal.out).decision_card.payload.digest;
    const result = await cli(...importList, "--confirm", "--approval-digest", digest);
    assert.notEqual(result.code, 0);
    assert.ok(!result.out.includes("executed"));
  }
});

it("requires the reviewed revision, action and effective digest to match a fresh preview", async () => {
  for (const changes of [{ revision: "b".repeat(64) }, { action: "update", id: listId }, { digest: "c".repeat(64) }]) {
    let current: object = previewReceipt;
    const { cli, calls } = harness(() => Response.json(current));
    const proposal = await cli(...importList);
    const digest = JSON.parse(proposal.out).decision_card.payload.digest;
    current = { ...previewReceipt, ...changes };
    const result = await cli(...importList, "--confirm", "--approval-digest", digest);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.out).status, "approval_mismatch");
    assert.deepEqual(calls.map(({ body }) => (body as { dry_run: boolean }).dry_run), [true, true]);
  }
});

it("rejects mixed resolution on older servers without exposing unfiltered profile IDs", async () => {
  const { client, cli, invoke } = harness(() => Response.json(members));
  const audience = { include_audience_ids: [listId] };
  assert.deepEqual(await client.resolveCdpAudiences("ws", audience), members);
  for (const key of ["include_list_ids", "exclude_list_ids"]) {
    const selectors = { ...audience, [key]: [listId] };
    await assert.rejects(client.resolveCdpAudiences("ws", selectors), /list resolution/i);
    const failed = await invoke("cdp_resolve_audiences", selectors);
    assert.equal(failed.isError, true);
    assert.ok(!JSON.stringify(failed).includes(profileId));
  }
  const result = await cli("resolve-audiences", "ws", "--include-audience-ids", listId, "--exclude-list-ids", listId);
  assert.equal(result.code, 1);
  assert.ok(!(result.out + result.err).includes(profileId));
});

it("forwards the use context to list members, list resolution and mixed selectors", async () => {
  const { cli, invoke, calls } = harness(() => Response.json({ ...members, lists_resolved: true }));
  const context = "external_sync";
  assert.equal((await cli("list-members", "ws", listId, "--context", context)).code, 0);
  assert.equal(calls.shift()?.path, `${listPath}/members?context=${context}`);
  assert.equal((await cli("resolve-list", "ws", listId, "--context", context)).code, 0);
  assert.deepEqual(calls.shift()?.body, { context });
  assert.equal((await cli("resolve-audiences", "ws", "--include-list-ids", listId, "--context", context)).code, 0);
  assert.deepEqual(calls.shift()?.body, { context, include_list_ids: [listId] });
  assert.equal((await invoke("cdp_resolve_list", { list_id: listId, context: "unknown" })).isError, true);
  assert.equal(calls.length, 0);
});
