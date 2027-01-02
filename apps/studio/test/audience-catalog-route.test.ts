import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { GET } from "../src/app/api/studio/audiences/route.ts";
import { clearCachedStudioVerifier, getOrCreateStudioVerifier } from "../src/lib/studio-backend.ts";

const workspace = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const endpoint = "http://localhost:4450/api/studio/audiences";

function catalog(t: TestContext, respond: (url: URL) => Response) {
  const original = process.env;
  process.env = {
    NODE_ENV: "test",
    CONSOLE_OIDC_ISSUER: "https://console.example.test",
    CONSOLE_OIDC_AUDIENCE: "https://studio.example.test",
    CONSOLE_OIDC_CLIENT_ID: "connections-studio",
    CONSOLE_STORE_BINDINGS_JSON: JSON.stringify([{ orgId: "org_demo", storeId: "store_demo", tenantId: workspace }]),
    CONNECTIONS_BACKEND_AUTH_MODE: "oidc",
    CONNECTIONS_API_URL: "http://127.0.0.1:8787",
  };
  t.after(() => {
    clearCachedStudioVerifier();
    process.env = original;
  });
  const verifier = getOrCreateStudioVerifier();
  assert.ok(verifier);
  t.mock.method(verifier, "verify", async () => ({
    ok: true, principal: { scope: "store", tenantId: workspace, allowedTenantIds: [workspace] },
  }));
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    calls.push(url.pathname + url.search);
    return respond(url);
  });
  return {
    calls,
    get: (query = "") => GET(new Request(endpoint + query, { headers: { authorization: "Bearer catalog.fixture.token" } })),
  };
}

it("returns both cursors, then fetches just the requested collection and keeps rule metadata", async t => {
  const group = { name: "Group 201", revision: "rev", text_equality_field: "country", name_conflict_off_page: true };
  const list = { name: "List 201" };
  const { calls, get } = catalog(t, url => {
    const cursor = url.searchParams.get("cursor");
    if (url.pathname.endsWith("/audiences")) {
      return Response.json(cursor
        ? { audiences: [group], next_cursor: "groups-3", workspace_id: workspace }
        : { audiences: [], next_cursor: "groups-2" });
    }
    if (url.pathname.endsWith("/lists")) {
      return Response.json(cursor ? { lists: [list] } : { lists: [], next_cursor: "lists-2" });
    }
    return Response.json({ error: "unavailable" }, { status: url.pathname.endsWith("/journeys") ? 503 : 404 });
  });
  const first = await get();
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    audiences: [], audiences_next_cursor: "groups-2", lists: [], lists_next_cursor: "lists-2",
    cdpDisabled: false, journeys: [], journeysUnavailable: true, cohort_outbox: null,
  });
  assert.equal(calls.length, 4);
  const groups = await get("?audiences_cursor=groups-2&editor=other&limit=9");
  assert.deepEqual(await groups.json(), { audiences: [group], audiences_next_cursor: "groups-3" });
  const lists = await get("?lists_cursor=lists-2&editor=other");
  assert.deepEqual(await lists.json(), { lists: [list] });
  const prefix = `/admin/v1/workspaces/${workspace}/cdp`;
  assert.deepEqual(calls.slice(4), [
    `${prefix}/audiences?editor=single_rule&cursor=groups-2`, `${prefix}/lists?cursor=lists-2`,
  ]);
});

it("authorizes before cursor validation and rejects ambiguous or empty page requests locally", async t => {
  const { calls, get } = catalog(t, () => Response.json({}));
  assert.equal((await GET(new Request(endpoint + "?lists_cursor="))).status, 401);
  for (const query of [
    "?lists_cursor=", "?audiences_cursor=%20", "?lists_cursor=a&lists_cursor=a",
    "?audiences_cursor=a&audiences_cursor=b", "?lists_cursor=a&audiences_cursor=b",
    "?audiences_cursor=" + "a".repeat(401),
  ]) {
    assert.equal((await get(query)).status, 400, query);
  }
  assert.deepEqual(calls, []);
});

it("treats 404 as disabled only on the initial load and reports failed or stalled pages", async t => {
  const { get } = catalog(t, url => {
    if (url.searchParams.get("cursor") === "stuck") return Response.json({ lists: [], next_cursor: "stuck" });
    if (url.searchParams.get("cursor") === "wrong") return Response.json({ lists: [] });
    if (url.searchParams.get("cursor") === "empty") return Response.json({ lists: [], next_cursor: "" });
    return Response.json({ error: "not_found" }, { status: 404 });
  });
  assert.deepEqual(await (await get()).json(), {
    cdpDisabled: true, audiences: [], lists: [], journeys: [], cohort_outbox: null,
  });
  assert.equal((await get("?audiences_cursor=gone")).status, 404);
  assert.equal((await get("?lists_cursor=stuck")).status, 502);
  assert.equal((await get("?audiences_cursor=wrong")).status, 502);
  assert.equal((await get("?lists_cursor=empty")).status, 502);
});

it("keeps groups available for syncing when lists are temporarily down", async t => {
  const group = { name: "Weekly", graph_usable: true };
  const { get } = catalog(t, url => {
    if (url.pathname.endsWith("/audiences")) return Response.json({ audiences: [group], next_cursor: "second" });
    if (url.pathname.endsWith("/lists")) return Response.json({ error: "unavailable" }, { status: 503 });
    return Response.json({ error: "not_found" }, { status: 404 });
  });
  const result = await get();
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.deepEqual(body.audiences, [group]);
  assert.equal(body.audiences_next_cursor, "second");
  assert.equal(body.listsUnavailable, true);
  assert.equal((await get("?lists_cursor=second")).status, 503);
});

it("still reports an access refusal for lists even with a healthy group catalog", async t => {
  const { get } = catalog(t, url => url.pathname.endsWith("/lists")
    ? Response.json({ error: "forbidden" }, { status: 403 })
    : Response.json({ audiences: [] }));
  assert.equal((await get()).status, 403);
});
