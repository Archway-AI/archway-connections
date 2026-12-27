import assert from "node:assert/strict";
import { it } from "node:test";
import { PassThrough } from "node:stream";
import { buildContextFromEnv, ConnectionsMcpServer, runCli } from "./index.ts";

const ref = { workspace: "studio", profile_id: "00000000-0000-4000-8000-000000000001" };
const change = { ...ref, revision: "c".repeat(64), channel: "email", action: "subscribe" };
const read = "cdp_klaviyo_subscriptions";
const write = "cdp_test_klaviyo_subscription";
const state = {
  test_mode: true, extra: "sensitive-marker",
  channels: [
    { channel: "email", consent: "subscribed", provider: "never_subscribed", action: "subscribe",
      state: "ready", reason: null, revision: change.revision, email: "sensitive-marker" },
    { channel: "sms", consent: "unknown", provider: "unknown", action: null,
      state: "blocked", reason: "no_consent", revision: "a".repeat(64) },
  ],
};

function fixture(respond: () => Response) {
  const calls: { method?: string; path: string; body?: unknown }[] = [];
  const env = { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "local-fixture" };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({ method: init?.method, path: String(url), body: init?.body && JSON.parse(String(init.body)) });
    return respond();
  };
  async function mcp(name: string, args: object, enabled = true) {
    const ctx = buildContextFromEnv({ ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: enabled ? "1" : "0" }, { fetch });
    const res = await new ConnectionsMcpServer({ ctx }).handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    });
    assert.ok(res?.result);
    assert.doesNotMatch(JSON.stringify(res), /sensitive-marker/);
    return res.result as {
      isError?: boolean;
      structuredContent: { status: string; decision_card: { payload: { digest: string } }; channels: unknown[] };
    };
  }
  async function cli(...args: string[]) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runCli(["cdp", ...args, "--json"], {
      stdin: new PassThrough(), stdout, stderr, env: { ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" }, fetch,
    });
    assert.equal(code, 0);
    const text = stdout.read().toString();
    assert.doesNotMatch(text, /sensitive-marker/);
    return JSON.parse(text);
  }
  return { calls, mcp, cli };
}

it("exposes both test channels without propagating identifiers or provider messages", async () => {
  const { calls, cli, mcp } = fixture(() => Response.json(state));
  const view = await cli("klaviyo-subscriptions", ref.workspace, ref.profile_id);
  assert.deepEqual(view, (await mcp(read, ref)).structuredContent);
  assert.equal(view.channels.length, 2);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.method === "GET" && c.path ===
    "https://api.example.com/admin/v1/workspaces/studio/cdp/profiles/" + ref.profile_id + "/klaviyo-subscriptions"));
});

it("binds test changes to one workspace, profile, channel, action and revision with explicit approval", async () => {
  const { calls, cli, mcp } = fixture(() => Response.json({
    ...state, channels: [{ ...state.channels[0], state: "uncertain", action: null, reason: "job_uncertain", revision: "e".repeat(64) }, state.channels[1]],
  }));
  const args = ["test-klaviyo-subscription", ref.workspace, ref.profile_id, change.channel, change.action, "--revision", change.revision];
  const proposal = await cli(...args);
  assert.equal(proposal.status, "proposal_required");
  const digest = proposal.decision_card.payload.digest;
  const approved = { ...change, approval_digest: digest, confirm: true };
  await mcp(write, approved, false);
  for (const edit of [{ workspace: "elsewhere" }, { channel: "sms" }, { action: "unsubscribe" },
    { profile_id: ref.profile_id.replace(/1$/, "2") }, { revision: "1".repeat(64) }]) {
    assert.equal((await mcp(write, { ...approved, ...edit })).structuredContent.status, "approval_mismatch");
  }
  await cli(...args, "--approval-digest", digest, "--confirm", "--dry-run");
  assert.equal(calls.length, 0);
  const actual = await mcp(write, approved);
  assert.equal(actual.structuredContent.status, "uncertain");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "POST");
  assert.deepEqual(calls[0]?.body, { channel: "email", action: "subscribe", revision: change.revision, confirm: true });
});

it("refuses missing or duplicated channels, live responses and malformed requests", async () => {
  for (const invalid of [{ test_mode: false },
    { channels: [state.channels[0], { ...state.channels[1], reason: "internal_note" }] }, { channels: [state.channels[0]] }, { channels: Array(2).fill(state.channels[0]) }]) {
    const { mcp } = fixture(() => Response.json({ ...state, ...invalid }));
    assert.ok((await mcp(read, ref)).isError);
  }
  const { calls, mcp } = fixture(() => Response.json({ detail: "sensitive-marker" }, { status: 409 }));
  const proposal = await mcp(write, change);
  const approved = { ...change, confirm: true, approval_digest: proposal.structuredContent.decision_card.payload.digest };
  assert.ok((await mcp(write, { ...approved, address: "unexpected" })).isError);
  assert.equal(calls.length, 0);
  assert.ok((await mcp(write, approved)).isError);
  assert.equal(calls.length, 1);
});
