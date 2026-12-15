import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { ConnectionsAdminClient, ConnectionsMcpServer } from "../../mcp/src/index.ts";
import { ADMIN_KEY, createTestApp, evt, seedWorkspace } from "./helpers.ts";

it("composable clients read and approve exact mutations against the real admin API", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing" });
  const fetch = ((url: string | URL | Request, init?: RequestInit) => t.app.request(String(url), init)) as typeof globalThis.fetch;
  const client = new ConnectionsAdminClient({ baseUrl: "http://localhost", adminKey: ADMIN_KEY, fetch });
  const server = (allowMutations: boolean) => new ConnectionsMcpServer({ ctx: { client, allowMutations, env: {}, now: () => new Date() } });
  const call = async (name: string, args: Record<string, unknown>, enabled = false) => {
    const response = await server(enabled).handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const result = response?.result as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: unknown };
    assert.ok(result?.structuredContent, JSON.stringify(response));
    return result.structuredContent;
  };
  const execute = async (name: string, args: Record<string, unknown>) => {
    const proposal = await call(name, args);
    assert.equal(proposal.status, "proposal_required");
    const card = proposal.decision_card as { payload: { digest: string } };
    const confirmed = { ...args, confirm: true, approval_digest: card.payload.digest };
    assert.equal((await call(name, confirmed)).status, "mutations_disabled");
    assert.equal((await call(name, confirmed, true)).status, "executed");
  };
  const workspace = w.slug;
  const plan = { name: "events", status: "active", enforcement_mode: "observe", rules_json: { events: {} } };
  await execute("connections_put_tracking_plan", { workspace, ...plan });
  assert.deepEqual(await call("connections_get_tracking_plan", { workspace }), await client.getTrackingPlan(workspace));
  assert.deepEqual(await call("connections_list_contract_violations", { workspace }), await client.listContractViolations(workspace));
  const graph = (await client.getCdpDataGraph(workspace) as { graph: Record<string, unknown> }).graph;
  assert.deepEqual(await call("cdp_get_data_graph", { workspace }), await client.getCdpDataGraph(workspace));
  await execute("cdp_put_data_graph", { workspace, graph });
  await execute("cdp_put_idr_policy", { workspace, policy: { strict_auth: true } });
  assert.deepEqual(await call("cdp_get_idr_policy", { workspace }), await client.getCdpIdrPolicy(workspace));
  assert.deepEqual(await call("cdp_list_idr_conflicts", { workspace }), await client.listCdpIdrConflicts(workspace));
  assert.deepEqual(await call("cdp_list_accounts", { workspace }), await client.listCdpAccounts(workspace));
  const profile = randomUUID();
  const ingest = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [
    evt({ identity: { user_id: profile, instance_id: "device_one" } }),
    evt({ type: "group", event_name: "group", groupId: "company-one", identity: { user_id: profile } }),
  ] } });
  assert.equal(ingest.status, 202, ingest.text);
  const accounts = await client.listCdpAccounts(workspace) as { accounts: Array<{ account_id: string }> };
  assert.equal(accounts.accounts.length, 1);
  const accountId = accounts.accounts[0]!.account_id;
  assert.deepEqual(await call("cdp_get_account", { workspace, account_id: accountId }), await client.getCdpAccount(workspace, accountId));
  await execute("cdp_split_profile", { workspace, profile_id: profile, id_type: "instance_id", id_value_norm: "device_one", reason: "incorrect link" });
});
