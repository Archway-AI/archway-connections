import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { createApp } from "../src/app.ts";
import { depsFromEnv } from "../src/config.ts";
import { retlSyncRuns, retlSyncs, sources, workspaces } from "../src/db/schema.ts";
import { ADMIN_KEY, SECRET_KEY } from "./helpers.ts";
import { setup } from "./retl-studio-fixture.ts";

const endpoint = (id: string) => "/admin/v1/workspaces/" + id + "/mcp";
const discover = { jsonrpc: "2.0", id: 1, method: "tools/list" };
function request(app: ReturnType<typeof createApp>, id: string, body: object = discover, token = "viewer", headers = {}) {
  return app.request(endpoint(id), {
    method: "POST",
    headers: {
      authorization: "Bearer " + token, accept: "application/json, text/event-stream",
      "content-type": "application/json", "mcp-protocol-version": "2025-11-25", ...headers,
    },
    body: JSON.stringify(body),
  });
}

it("requires explicit host opt-in and Console access even for MCP discovery", async ctx => {
  const { t, workspaceId, server } = await setup(ctx);
  const env = { DATABASE_URL: t.runtimeUrl, CONNECTIONS_SECRET_KEY: SECRET_KEY, CONNECTIONS_MIGRATE: "0" };
  const oidc = {
    ...env, CONSOLE_OIDC_ENABLED: "true", CONSOLE_OIDC_ISSUER: "https://console.example.test",
    CONSOLE_OIDC_AUDIENCE: "https://api.connections.example.test", CONSOLE_OIDC_CLIENT_ID: "archway-connections-test",
    CONSOLE_ORG_GRANTS_JSON: JSON.stringify({ org_example: [workspaceId] }),
  };
  const off = await depsFromEnv(oidc);
  ctx.after(() => off.close());
  assert.ok(!off.deps.workspaceMcpEnabled);
  assert.equal((await request(server(), workspaceId, discover, "author")).status, 404);
  const on = await depsFromEnv({ ...oidc, CONNECTIONS_WORKSPACE_MCP_ENABLED: "1" });
  ctx.after(() => on.close());
  assert.equal(on.deps.workspaceMcpEnabled, true);
  const staticOnly = await depsFromEnv({ ...env, CONNECTIONS_ADMIN_KEY: ADMIN_KEY, CONNECTIONS_WORKSPACE_MCP_ENABLED: "1" });
  ctx.after(() => staticOnly.close());
  assert.ok(!staticOnly.deps.workspaceMcpEnabled);
  const keyed = createApp({ ...t.deps, workspaceMcpEnabled: true, reportKey: "reports-only" });
  assert.equal((await request(keyed, workspaceId, discover, ADMIN_KEY)).status, 403);
  assert.equal((await request(keyed, workspaceId, discover, "reports-only")).status, 401);
  const app = server(false, { ...t.deps, workspaceMcpEnabled: true });
  assert.equal((await app.request(endpoint(workspaceId), { method: "POST" })).status, 401);
  const get = await app.request(endpoint(workspaceId), { headers: { authorization: "Bearer viewer" } });
  assert.equal(get.status, 405);
  assert.equal((await request(app, workspaceId, discover, "viewer", { origin: "https://other.example.test" })).status, 403);
  assert.equal((await request(app, "drafts")).status, 403);
  assert.equal((await request(app, "drafts", discover, "author")).status, 403);
  assert.equal((await request(app, workspaceId, discover, "author")).status, 200);
  assert.equal((await request(app, workspaceId.toUpperCase())).status, 200);
  assert.equal((await request(app, randomUUID())).status, 403);
  assert.equal((await request(app, workspaceId, discover, "viewer", { "x-workspace-id": randomUUID() })).status, 403);
  assert.equal((await app.request("/admin/v1/workspaces/" + workspaceId + "/retl/syncs", {
    method: "POST", headers: { authorization: "Bearer viewer" },
  })).status, 403);
});

it("rechecks membership when the same viewer repeats a request", async ctx => {
  const { t, workspaceId } = await setup(ctx);
  let role = "read_only";
  const { adminKey: _unused, ...common } = t.deps;
  const app = createApp({
    ...common, workspaceMcpEnabled: true,
    consoleOidcVerifier: {
      async verify() {
        if (!role) return { ok: false, status: 403, error: "forbidden" };
        return { ok: true, principal: {
          authSource: "console_oidc", actorKind: "person", actor: "console:reader", subject: "reader",
          orgId: "draft-org", orgRole: "viewer", localRole: role, scope: "org",
          tenantId: workspaceId, allowedTenantIds: [workspaceId], storeId: null, storeRole: null,
          commerceOrgId: null, jti: null, issuedAt: 1, expiresAt: 2,
        } };
      },
    },
  });
  const list = await request(app, workspaceId);
  assert.equal(list.status, 200);
  assert.match(list.headers.get("cache-control") ?? "", /no-store/);
  const { tools } = (await list.json()).result;
  assert.deepEqual(tools.map((tool: {name: string}) => tool.name).sort(), [
    "connections_explain_retl_sync", "connections_find_retl_syncs", "connections_get_retl_run", "connections_list_retl_runs",
  ]);
  role = "unmapped";
  assert.equal((await request(app, workspaceId)).status, 403);
  role = "";
  assert.equal((await request(app, workspaceId, {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "connections_find_retl_syncs", arguments: {} },
  })).status, 403);
});

it("pages only the bound workspace and matches native diagnosis and cancellation receipts", async ctx => {
  const { t, id, now, seed, workspaceId, server, call } = await setup(ctx);
  const other = await seed("Second");
  const foreign = randomUUID(), sourceId = randomUUID(), foreignSync = randomUUID();
  await t.db.insert(workspaces).values({ id: foreign, name: "Other", slug: "other" });
  await t.db.insert(sources).values({ id: sourceId, workspaceId: foreign, kind: "reverse_etl", environment: "test", name: "Elsewhere" });
  await t.db.insert(retlSyncs).values({
    id: foreignSync, sourceId, workspaceId: foreign, name: "Elsewhere", driver: "postgres",
    querySql: "SELECT id FROM other_rows", connectionRef: "other_warehouse", primaryKeyColumn: "id", columnMapping: {},
  });
  const runId = randomUUID(), olderId = randomUUID();
  const summary = {
    as_of: now.toISOString(), dry_run: false, rows_scanned: 2, added: 2, updated: 0, removed: 0, unchanged: 0,
    events_emitted: 1, events_accepted: 1, events_rejected: 0, held_by_consent: 1, queued_for_test: 1, duration_ms: 3,
  };
  const storedSummary = { ...summary, query_sql: "SELECT email FROM private_profiles", customer: "private_customer" };
  const attempt = { syncId: id, workspaceId, trigger: "manual" as const, startedAt: now, finishedAt: now };
  await t.db.insert(retlSyncRuns).values([
    { ...attempt, id: olderId, leaseToken: randomUUID(), status: "completed", summary: storedSummary },
    { ...attempt, id: runId, leaseToken: randomUUID(), status: "cancelled", warehouseStop: "stopped" },
  ]);
  const app = server(false, { ...t.deps, workspaceMcpEnabled: true });
  async function read(tool: string, args: object, success = true) {
    const response = await request(app, workspaceId, {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "connections_" + tool, arguments: args },
    });
    assert.equal(response.status, 200);
    const raw = await response.text();
    assert.doesNotMatch(raw, /Elsewhere|private_profiles|test_warehouse|query_sql|column_mapping|lease_token|running_token|private_customer/);
    const rpc = JSON.parse(raw);
    assert.equal(!rpc.error && !rpc.result?.isError, success);
    if (success) return rpc.result.structuredContent;
  }
  const ids = [id, other].sort();
  const first = await read("find_retl_syncs", { limit: 1 });
  assert.equal(first.next_cursor, ids[0]);
  assert.deepEqual(first.syncs.map((row: { id: string }) => row.id), [ids[0]]);
  assert.deepEqual(Object.keys(first.syncs[0]).sort(), ["driver", "enabled", "id", "last_run_at", "last_run_status", "name"]);
  const page = await read("find_retl_syncs", { cursor: first.next_cursor.toUpperCase() });
  assert.equal(page.next_cursor, null);
  assert.deepEqual(page.syncs.map((row: { id: string }) => row.id), [ids[1]]);
  await read("find_retl_syncs", { cursor: foreignSync }, false);
  await read("find_retl_syncs", { workspace: foreign }, false);
  await read("list_retl_runs", { sync_id: foreignSync }, false);
  await read("explain_retl_sync", { sync_id: foreignSync }, false);
  await read("get_retl_run", { sync_id: other, run_id: runId }, false);
  await read("list_retl_runs", { sync_id: other, cursor: runId }, false);
  const history = await read("list_retl_runs", { sync_id: id, limit: 1 });
  assert.equal(history.next_cursor, runId);
  const previous = await read("list_retl_runs", { sync_id: id, cursor: runId });
  assert.equal(previous.runs[0].id, olderId);
  assert.deepEqual(previous.runs[0].summary, summary);
  assert.deepEqual(await read("get_retl_run", { sync_id: id, run_id: olderId }), previous.runs[0]);
  assert.equal(previous.next_cursor, null);
  const details = await read("get_retl_run", { sync_id: id, run_id: runId });
  assert.equal(details.warehouse_stop, "stopped");
  assert.deepEqual(history.runs, [details]);
  assert.deepEqual(details, (await call("viewer", "/syncs/" + id + "/runs/" + runId)).json);
  assert.deepEqual(await read("explain_retl_sync", { sync_id: id }), (await call("viewer", "/syncs/" + id + "/diagnosis")).json);
  await read("cancel_retl_run", { sync_id: id, run_id: runId, confirm: true }, false);
});
