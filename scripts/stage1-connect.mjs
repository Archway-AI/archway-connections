// Exercise Connect's actual client and catalog policy with the local Console test issuer.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const find = "connections_find_retl_syncs";
const list = "connections_list_retl_runs";
const get = "connections_get_retl_run";
const explain = "connections_explain_retl_sync";
const allowedReadTools = [find, list, get, explain];

export async function connectInspector({ apiBaseUrl, workspaceId }, key) {
  assert.match(apiBaseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(key && workspaceId);
  const load = name => import(pathToFileURL(resolve(process.env.ARCHWAY_CONNECT_MODULES, name)).href);
  const { createUpstreamMcpClient } = await load("federation/upstream-client.js");
  const { compileFederatedCatalog } = await load("federation/namespace.js");
  const { searchTools, describeTools, planRoutedCall } = await load("front-door/meta-tools.js");
  const client = createUpstreamMcpClient({
    endpointUrl: apiBaseUrl + "/admin/v1/workspaces/" + workspaceId + "/mcp",
    auth: { kind: "bearer", accessToken: key }, allowLoopback: true,
  });
  const raw = await client.listTools();
  assert.deepEqual(raw.map(tool => tool.name).sort(), [...allowedReadTools].sort());
  const policy = { serverSlug: "connections", allowedReadTools, allowedWriteTools: [] };
  const entries = compileFederatedCatalog(raw, policy);
  assert.equal(entries.length, 4);
  assert.ok(entries.every(entry => entry.access === "read"));
  const catalog = entries.map(entry => entry.tool);
  const search = searchTools(catalog, { query: "retl", scope: "read" }).structuredContent;
  assert.equal(search.totalMatches, 4);
  const namespaced = name => "connections__" + name;
  const description = describeTools(catalog, { tools: [namespaced(get)] }).structuredContent;
  assert.equal(description.tools[0].access, "read");
  assert.deepEqual(description.tools[0].inputSchema.required.sort(), ["run_id", "sync_id"]);
  const narrow = compileFederatedCatalog(raw, { ...policy, grantAllowedTools: [find] });
  assert.deepEqual(narrow.map(entry => entry.upstreamName), [find]);
  assert.equal(planRoutedCall("read", narrow.map(e => e.tool), { tool: namespaced(get) }).ok, false);
  assert.equal(planRoutedCall("read", catalog, { tool: namespaced("connections_cancel_retl_run") }).ok, false);

  async function read(name, args = {}) {
    const plan = planRoutedCall("read", catalog, { tool: namespaced(name), arguments: args });
    assert.ok(plan.ok);
    const entry = entries.find(e => e.tool.name === plan.tool);
    const response = await client.callTool(entry.upstreamName, plan.arguments);
    assert.ok(!response.isError);
    const result = JSON.parse(response.content[0].text);
    assert.doesNotMatch(response.content[0].text, /warehouse_profiles|test_warehouse|lease_token|query_sql|connection_ref|active-job|example\.test/);
    assert.ok(isDeepStrictEqual(result, response.structuredContent));
    return result;
  }
  return { client, read };
}

export const denied = error => error.code === "UPSTREAM_PERMISSION_DENIED" && error.httpStatus === 403;

export async function verifyConnectRuns(fixture, id, attempts) {
  const { read } = await connectInspector(fixture, fixture.viewerKey);
  const discovered = await read(find);
  assert.deepEqual(discovered.syncs.map(sync => sync.id), [id]);
  assert.equal(discovered.next_cursor, null);
  const sync = { sync_id: id };
  const recent = await read(list, sync);
  assert.equal(recent.runs.length, 10);
  assert.ok(recent.next_cursor);
  const older = await read(list, { ...sync, cursor: recent.next_cursor });
  assert.equal(older.next_cursor, null);
  assert.ok(isDeepStrictEqual([...recent.runs, ...older.runs], attempts), "Connect run history differs from the API");
  const cancelled = attempts.at(-1);
  const detail = await read(get, { ...sync, run_id: cancelled.id });
  assert.ok(isDeepStrictEqual(detail, cancelled), "Connect cancellation differs from the API");
  const response = await fetch(fixture.apiBaseUrl + "/admin/v1/workspaces/studio/retl/syncs/" + id + "/diagnosis", {
    headers: { authorization: "Bearer " + fixture.viewerKey }, redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200);
  const diagnosis = await read(explain, sync);
  assert.ok(isDeepStrictEqual(diagnosis, await response.json()), "Connect diagnosis differs from the API");
  assert.equal(diagnosis.sync_id, id);
  assert.equal(diagnosis.activation_allowed, false);
  assert.equal(diagnosis.current.events_accepted, recent.runs[0].summary.events_accepted);
  await assert.rejects(connectInspector(fixture, fixture.otherKey), denied);
}
