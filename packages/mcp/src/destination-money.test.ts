import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { buildContextFromEnv, ConnectionsMcpServer, runCli } from "./index.ts";

const money = { purchase: "revenue", refund: "refund" };
const args = { workspace: "shop", destination_id: "dest_1", money };
const revision = "ab".repeat(32);
const preview = {
  destination_id: args.destination_id, type: "ga4",
  before: { purchase: "legacy", refund: "legacy" }, after: money,
  revision, unsettled: 0, applied: false,
  sample: { examined: 7, changed: 4, missing: 1, unchanged: 2 },
};
const env = { CONNECTIONS_URL: "https://api.example.com", CONNECTIONS_ADMIN_KEY: "test-only" };
const endpoint = env.CONNECTIONS_URL + "/admin/v1/workspaces/shop/destinations/dest_1/money";

function fixture(respond?: () => Response) {
  const requests: { method: string | undefined; url: string; body: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push({ method: init?.method, url: String(url), body });
    if (respond) return respond();
    if (body.revision && body.revision !== revision) {
      return Response.json({ detail: "private-value" }, { status: 409 });
    }
    return Response.json({ ...preview, applied: Boolean(body.revision), secret_hint: "private-value" });
  };
  const call = async (input: object, enabled = false) => {
    const ctx = buildContextFromEnv({ ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: enabled ? "1" : "0" }, { fetch });
    const reply = await new ConnectionsMcpServer({ ctx }).handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "connections_update_destination_money", arguments: input },
    });
    assert.ok(reply?.result);
    assert.doesNotMatch(JSON.stringify(reply), /private-value|secret_hint/);
    return reply.result as {
      isError?: boolean;
      structuredContent: {
        status: string;
        decision_card: { preview: typeof preview; payload: { revision: string }; how_to_approve: string };
        result: typeof preview;
      };
    };
  };
  return { requests, fetch, call };
}

it("previews without sending a revision and only applies the reviewed revision when both gates allow it", async () => {
  const { requests, call } = fixture();
  const proposal = await call(args);
  assert.equal(proposal.structuredContent.status, "proposal_required");
  const card = proposal.structuredContent.decision_card;
  assert.deepEqual(card.preview, preview);
  assert.equal(card.payload.revision, revision);
  assert.match(card.how_to_approve, /revision/);
  const reviewed = { ...args, revision: card.payload.revision };
  assert.equal((await call(reviewed, true)).structuredContent.status, "proposal_required");
  const denied = await call({ ...reviewed, confirm: true });
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.status, "mutations_disabled");
  const applied = await call({ ...reviewed, confirm: true }, true);
  assert.equal(applied.structuredContent.status, "executed");
  assert.deepEqual(applied.structuredContent.result, { ...preview, applied: true });
  assert.deepEqual(requests, [
    { method: "POST", url: endpoint, body: { money } },
    { method: "POST", url: endpoint, body: { money } },
    { method: "POST", url: endpoint, body: { money, revision } },
  ]);
});

it("rejects missing or malformed approvals and invalid mappings before contacting the server", async () => {
  const { requests, call } = fixture();
  for (const invalid of [
    { confirm: true }, { confirm: true, revision: revision.toUpperCase() }, { confirm: true, revision: revision.slice(1) },
    { money: { purchase: "revenue" } }, { money: { ...money, refund: "cumulative_refund" } },
    { workspace: ".." }, { destination_id: "../dest_2" },
  ]) {
    assert.equal((await call({ ...args, ...invalid }, true)).isError, true);
  }
  assert.deepEqual(requests, []);
});

it("reports a stale revision without retrying or fetching a replacement", async () => {
  const { requests, call } = fixture();
  const stale = "c".repeat(64);
  const reply = await call({ ...args, revision: stale, confirm: true }, true);
  assert.equal(reply.isError, true);
  assert.match(JSON.stringify(reply), /409/);
  assert.deepEqual(requests, [{ method: "POST", url: endpoint, body: { money, revision: stale } }]);
});

it("rejects mismatched approval responses and previews for a different destination or mapping", async () => {
  const { call } = fixture(() => Response.json(preview));
  assert.equal((await call({ ...args, revision, confirm: true }, true)).isError, true);
  assert.equal((await call({ ...args, destination_id: "dest_2" })).isError, true);
  assert.equal((await call({ ...args, money: { ...money, purchase: "order_total" } })).isError, true);
  const mismatch = fixture(() => Response.json({ ...preview, applied: true, revision: "1".repeat(64) }));
  assert.equal((await mismatch.call({ ...args, revision, confirm: true }, true)).isError, true);
});

it("destination-money CLI passes the preview revision through the same approval gate", async () => {
  const { fetch, requests } = fixture();
  const run = async (extra: string[], enabled = false) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runCli(["destination-money", "shop", "dest_1", "--purchase", "revenue", "--refund", "refund", ...extra], {
      stdin: new PassThrough(), stdout, stderr, fetch,
      env: { ...env, CONNECTIONS_MCP_ALLOW_MUTATIONS: enabled ? "1" : "0" },
    });
    return { code, out: stdout.read()?.toString(), err: stderr.read()?.toString() };
  };
  const proposal = await run([]);
  assert.equal(proposal.code, 0, proposal.err);
  const reviewed = JSON.parse(proposal.out).decision_card.payload.revision;
  assert.equal(reviewed, revision);
  assert.equal((await run(["--confirm"], true)).code, 1);
  const confirm = ["--confirm", "--revision", reviewed];
  assert.equal((await run(confirm)).code, 1);
  const apply = await run(confirm, true);
  assert.equal(apply.code, 0, apply.err);
  assert.equal(JSON.parse(apply.out).status, "executed");
  assert.deepEqual(requests.map(r => r.body), [{ money }, { money, revision }]);
});
