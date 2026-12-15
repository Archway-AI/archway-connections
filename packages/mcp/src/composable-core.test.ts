import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { ConnectionsAdminClient, ConnectionsMcpServer, runCli } from "./index.ts";

it("routes composable reads and gated writes without leaking payloads", async () => {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ value: "read-through" }));
  }) as typeof globalThis.fetch;
  const client = new ConnectionsAdminClient({ baseUrl: "http://localhost", adminKey: "key", fetch });
  const server = (allowMutations: boolean) => new ConnectionsMcpServer({ ctx: { client, allowMutations, env: {}, now: () => new Date() } });
  const invoke = async (name: string, args: object, enabled = false) => {
    const reply = await server(enabled).handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return (reply?.result as { structuredContent: unknown }).structuredContent;
  };
  const reads = [
    ["connections_get_tracking_plan", "/tracking-plans"], ["connections_list_contract_violations", "/tracking-plans/violations"],
    ["cdp_get_data_graph", "/cdp/data-graph"], ["cdp_get_idr_policy", "/cdp/idr-policy"],
    ["cdp_list_idr_conflicts", "/cdp/idr-conflicts"], ["cdp_list_accounts", "/cdp/accounts"], ["cdp_get_account", "/cdp/accounts/a1"],
  ];
  for (const [name, path] of reads) {
    assert.deepEqual(await invoke(name!, { workspace: "ws", account_id: "a1" }), { value: "read-through" });
    assert.equal(calls.at(-1)?.url, `http://localhost/admin/v1/workspaces/ws${path}`);
  }
  const originalProposal = await invoke("cdp_put_idr_policy", { workspace: "ws", policy: { strict_auth: true } });
  const targetDigest = (originalProposal as { decision_card: { payload: { digest: string } } }).decision_card.payload.digest;
  const equivalentClient = new ConnectionsAdminClient({ baseUrl: "http://localhost/", adminKey: "key", fetch });
  assert.equal(equivalentClient.approvalDigest("cdp_put_idr_policy", { workspace: "ws", policy: { strict_auth: true } }), targetDigest);
  const otherClient = new ConnectionsAdminClient({ baseUrl: "http://other-server", adminKey: "key", fetch });
  const otherServer = new ConnectionsMcpServer({ ctx: { client: otherClient, allowMutations: true, env: {}, now: () => new Date() } });
  const crossTarget = await otherServer.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cdp_put_idr_policy", arguments: { workspace: "ws", policy: { strict_auth: true }, confirm: true, approval_digest: targetDigest } } });
  assert.equal((crossTarget?.result as { structuredContent: { status: string } }).structuredContent.status, "approval_mismatch");
  const writes = [
    ["connections_put_tracking_plan", { name: "n", status: "active", enforcement_mode: "observe", rules_json: { token: "private-value" } }, "/tracking-plans", "PUT"],
    ["cdp_put_data_graph", { graph: { secret: "private-value" } }, "/cdp/data-graph", "PUT"],
    ["cdp_put_idr_policy", { policy: { strict_auth: true, denylist_values: ["private-value"] } }, "/cdp/idr-policy", "PUT"],
    ["cdp_split_profile", { profile_id: "p1", id_type: "email", id_value_norm: "private-value", reason: "private-reason" }, "/cdp/profiles/p1/split", "POST"],
  ] as const;
  for (const [name, payload, path, method] of writes) {
    const count = calls.length;
    const proposal = await invoke(name, { workspace: "ws", ...payload });
    assert.equal((proposal as { status: string }).status, "proposal_required");
    assert.doesNotMatch(JSON.stringify(proposal), /private-value|private-reason/);
    const digest = (proposal as { decision_card: { payload: { digest: string } } }).decision_card.payload.digest;
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.equal((await invoke(name, { workspace: "ws", ...payload, confirm: true, approval_digest: digest }) as { status: string }).status, "mutations_disabled");
    assert.equal((await invoke(name, { workspace: "ws", ...payload, confirm: true, approval_digest: "0".repeat(64) }, true) as { status: string }).status, "approval_mismatch");
    if (name === "cdp_split_profile") assert.equal((await invoke(name, { workspace: "ws", ...payload, reason: "changed", confirm: true, approval_digest: digest }, true) as { status: string }).status, "approval_mismatch");
    assert.equal(calls.length, count);
    assert.equal((await invoke(name, { workspace: "ws", ...payload, confirm: true, approval_digest: digest }, true) as { status: string }).status, "executed");
    assert.equal(calls.at(-1)?.url, `http://localhost/admin/v1/workspaces/ws${path}`);
    assert.equal(calls.at(-1)?.method, method);
    const expected = name === "cdp_put_idr_policy" ? payload.policy : name === "cdp_split_profile" ? { id_type: "email", id_value_norm: "private-value", reason: "private-reason" } : payload;
    assert.deepEqual(calls.at(-1)?.body, expected);
  }
  const noReason = await server(true).handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cdp_split_profile", arguments: { workspace: "ws", profile_id: "p1", id_type: "email", id_value_norm: "x", confirm: true } } });
  assert.ok((noReason?.result as { isError: boolean }).isError);
});

it("CLI exposes reads and gates writes; sensitive server errors remain redacted", async () => {
  const calls: string[] = [];
  const fetch = (async (url: string | URL | Request) => { calls.push(String(url)); return new Response(JSON.stringify({ detail: "private-value" }), { status: 400 }); }) as typeof globalThis.fetch;
  const env = { CONNECTIONS_URL: "http://localhost", CONNECTIONS_ADMIN_KEY: "key", CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const run = async (args: string[], runEnv: Record<string, string> = env) => {
    const stdout = new PassThrough(); const stderr = new PassThrough(); let out = ""; let err = "";
    stdout.on("data", x => { out += String(x); }); stderr.on("data", x => { err += String(x); });
    const code = await runCli(args, { stdin: new PassThrough(), stdout, stderr, env: runEnv, fetch });
    return { code, out, err };
  };
  const proposal = await run(["cdp", "split-profile", "ws", "p1", "--id-type", "email", "--id-value", "private-value", "--reason", "reason"]);
  assert.equal(proposal.code, 0); assert.doesNotMatch(proposal.out, /private-value/); assert.equal(calls.length, 0);
  const digest = (JSON.parse(proposal.out) as { decision_card: { payload: { digest: string } } }).decision_card.payload.digest;
  const disabled = await run(["cdp", "split-profile", "ws", "p1", "--id-type", "email", "--id-value", "private-value", "--reason", "reason", "--confirm", "--approval-digest", digest], { ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: "0" });
  assert.equal(disabled.code, 1); assert.equal((JSON.parse(disabled.out) as { status: string }).status, "mutations_disabled"); assert.equal(calls.length, 0);
  const noDigest = await run(["cdp", "split-profile", "ws", "p1", "--id-type", "email", "--id-value", "private-value", "--reason", "reason", "--confirm"]);
  assert.equal(noDigest.code, 1); assert.equal(calls.length, 0);
  const denied = await run(["cdp", "split-profile", "ws", "p1", "--id-type", "email", "--id-value", "private-value", "--reason", "reason", "--confirm", "--approval-digest", digest]);
  assert.equal(denied.code, 1); assert.doesNotMatch(denied.err, /private-value/);
  assert.equal(calls.length, 1);
});

it("CLI maps each composable command to the expected endpoint and request body", async () => {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ ok: true }));
  }) as typeof globalThis.fetch;
  const env = { CONNECTIONS_URL: "http://localhost", CONNECTIONS_ADMIN_KEY: "key", CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const cases: Array<[string[], string, string, unknown?]> = [
    [["tracking-plans", "ws"], "/tracking-plans", "GET"],
    [["tracking-violations", "ws"], "/tracking-plans/violations", "GET"],
    [["cdp", "data-graph", "ws"], "/cdp/data-graph", "GET"],
    [["cdp", "idr-policy", "ws"], "/cdp/idr-policy", "GET"],
    [["cdp", "idr-conflicts", "ws"], "/cdp/idr-conflicts", "GET"],
    [["cdp", "accounts", "ws"], "/cdp/accounts", "GET"],
    [["cdp", "account", "ws", "a1"], "/cdp/accounts/a1", "GET"],
    [["tracking-plan-put", "ws", "--plan-json", '{"name":"plan","status":"active","enforcement_mode":"observe","rules_json":{}}', "--confirm"], "/tracking-plans", "PUT", { name: "plan", status: "active", enforcement_mode: "observe", rules_json: {} }],
    [["cdp", "put-data-graph", "ws", "--graph-json", '{"entities":{}}', "--confirm"], "/cdp/data-graph", "PUT", { graph: { entities: {} } }],
    [["cdp", "put-idr-policy", "ws", "--policy-json", '{"strict_auth":true,"max_instance_ids":10}', "--confirm"], "/cdp/idr-policy", "PUT", { strict_auth: true, max_instance_ids: 10 }],
  ];
  for (const [caseArgs, path, method, body] of cases) {
    let args = caseArgs;
    const stdout = new PassThrough(); const stderr = new PassThrough(); let err = "";
    stderr.on("data", chunk => { err += String(chunk); });
    if (args.includes("--confirm")) {
      let out = ""; stdout.on("data", chunk => { out += String(chunk); });
      assert.equal(await runCli(args.filter(arg => arg !== "--confirm"), { stdin: new PassThrough(), stdout, stderr, env, fetch }), 0, err);
      args = [...args, "--approval-digest", (JSON.parse(out) as { decision_card: { payload: { digest: string } } }).decision_card.payload.digest];
    }
    assert.equal(await runCli(args, { stdin: new PassThrough(), stdout, stderr, env, fetch }), 0, err);
    assert.deepEqual(calls.at(-1), { url: `http://localhost/admin/v1/workspaces/ws${path}`, method, body });
  }
});
