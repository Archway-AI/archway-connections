import assert from "node:assert/strict";
import { createServer } from "node:http";
import { it, type TestContext } from "node:test";
import { createTestApp, seedWorkspace } from "./helpers.ts";

const endpoint = "https://a.klaviyo.com/api/lists/Fix123/relationships/profiles";
const first = endpoint + "?page%5Bsize%5D=100";
const second = first + "&page%5Bcursor%5D=next%2B%2F%3D";
const profile = (id: string) => ({ type: "profile", id });
const page = (self: string, ids: string[], next: string | null = null) => ({
  data: ids.map(profile), links: { self, next },
});

async function fixture(ctx: TestContext) {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing" });
  const other = await seedWorkspace(t, { slug: "other" });
  const calls: string[] = [];
  const receiver = {
    answer: async (_url: string): Promise<unknown> => page(first, []),
    status: 200,
    format: "application/vnd.api+json",
  };
  const server = createServer(async (req, res) => {
    if (req.method !== "GET" || req.headers.authorization !== "Klaviyo-API-Key fixture-only" ||
        req.headers.revision !== "2026-10-15" || req.headers.accept !== "application/vnd.api+json") {
      res.writeHead(400).end();
      return;
    }
    const url = new URL(req.url!, endpoint).href;
    calls.push(url);
    const value = await receiver.answer(url);
    res.writeHead(receiver.status, {
      "content-type": receiver.format,
      ...(receiver.status === 302 ? { location: "/should-not-follow" } : {}),
    }).end(JSON.stringify(value));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  ctx.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  t.deps.cohortLoopbackOrigin = "http://127.0.0.1:" + addr.port;

  const api = (method: string, path: string, body?: unknown, slug = w.slug) =>
    t.call(method, `/admin/v1/workspaces/${slug}/cdp/${path}`, { admin: true, body });
  const profiles: string[] = [];
  for (const [i, tier] of ["A", "B", "B", "DENIED"].entries()) {
    const p = await api("POST", "profiles", {
      email: `member${i}@example.test`, attributes: { country: "US", tier },
      consent: [{ channel: "email", purpose: "marketing", status: i === 3 ? "unsubscribed" : "subscribed" }],
    });
    assert.equal(p.status, 201);
    profiles.push(p.json.profile_id);
  }
  const audience = await api("POST", "audiences", {
    name: "US", ir: {
      version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
      root: { kind: "property", property: "country", op: "eq", value: "US" },
    },
  });
  assert.equal(audience.status, 201);
  const created = await api("POST", "audience-syncs", {
    audience_id: audience.json.audience_id, name: "Klaviyo", destination_type: "klaviyo_list",
    config: { external_id_field: "tier", list_id: "Fix123" }, credentials: { token: "fixture-only" },
  });
  assert.equal(created.status, 201);
  assert.equal((await api("POST", "materialize", { emit_cohort_events: false })).status, 200);
  const id = created.json.sync_id as string;
  const sync = "audience-syncs/" + id;
  const path = sync + "/klaviyo-membership";
  const read = () => api("GET", path);
  const db = t.db.$client;
  return { t, read, api, other, sync, path, calls, receiver, db, id, profiles };
}

it("compares distinct intended and actual list members across pages without affecting delivery or consent", async ctx => {
  const { read, calls, receiver, db, id, api, sync, profiles } = await fixture(ctx);
  const pending = () => db.query("SELECT * FROM cdp_cohort_outbox WHERE sync_id=$1 ORDER BY id", [id]);
  const before = (await pending()).rows;
  assert.equal(before.length, 3);
  receiver.answer = async url => url === first ? page(first, ["UNRELATED"], second) : page(second, ["A"]);
  const r = await read();
  assert.equal(r.status, 200);
  assert.match(r.headers.get("cache-control")!, /no-store/);
  assert.deepEqual(calls, [first, second]);
  assert.deepEqual(r.json, {
    sync_id: id, checked_at: new Date(r.json.checked_at).toISOString(), expected: 2, observed: 2,
    matched: 1, missing: 1, other: 1, pending: 3, dead_letter: 0, pages: 2,
  });
  assert.deepEqual((await pending()).rows, before);
  const withdrawn = await api("POST", "profiles/" + profiles[0] + "/consent", {
    channel: "email", purpose: "marketing", status: "unsubscribed",
  });
  assert.equal(withdrawn.status, 201);
  const after = await read();
  assert.deepEqual([after.json.expected, after.json.matched, after.json.other], [1, 0, 2]);
  assert.equal((await api("PATCH", sync, { enabled: false })).status, 200);
  const paused = await read();
  assert.deepEqual([paused.json.expected, paused.json.observed, paused.json.other], [0, 2, 2]);
});

it("does not contact Klaviyo for an unrelated workspace, unsupported read, shadow fence or invalid configuration", async ctx => {
  const { t, read, api, other, path, db, id, calls } = await fixture(ctx);
  assert.equal((await t.call("GET", `/admin/v1/workspaces/${other.slug}/cdp/${path}`)).status, 401);
  assert.equal((await api("GET", path, undefined, other.slug)).status, 404);
  assert.equal((await api("GET", path, undefined, "absent")).status, 404);
  assert.equal((await api("HEAD", path)).status, 400);
  assert.equal((await api("GET", path + "?page=1")).status, 400);
  assert.equal((await t.call("GET", `/admin/v1/workspaces/${other.slug}/cdp/${path}`, {
    admin: true, headers: { "content-length": "9" },
  })).status, 400);
  t.deps.shadowFence = { dryRunAll: true, keepClickHouse: true };
  assert.deepEqual((await read()).json, { error: "membership_unavailable" });
  t.deps.shadowFence = { dryRunAll: false, keepClickHouse: true };
  await db.query("UPDATE cdp_audience_syncs SET config_json='{}' WHERE id=$1", [id]);
  assert.deepEqual((await read()).json, { error: "membership_unavailable" });
  await db.query("UPDATE cdp_audience_syncs SET destination_type='hubspot_list' WHERE id=$1", [id]);
  assert.equal((await read()).status, 404);
  assert.equal(calls.length, 0);
});

it("keeps a local change during pagination, discards the obsolete comparison and reports fresh outbox counts", async ctx => {
  const { read, receiver, api, sync, db, id } = await fixture(ctx);
  receiver.answer = async url => {
    if (url === first) return page(first, ["A"], second);
    assert.equal((await api("PATCH", sync, { credentials: { token: "fixture-only" } })).status, 200);
    return page(second, ["B"]);
  };
  const stale = await read();
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.json, { error: "membership_changed" });
  receiver.answer = async () => {
    await db.query("UPDATE cdp_cohort_outbox SET status='dead_letter' WHERE sync_id=$1", [id]);
    return page(first, []);
  };
  assert.deepEqual((await read()).json, { error: "membership_changed" });
  receiver.answer = async () => page(first, []);
  const again = await read();
  assert.deepEqual([again.json.pending, again.json.dead_letter], [0, 3]);
  await db.query("UPDATE cdp_sync_members SET sealed_payload='broken' WHERE sync_id=$1", [id]);
  assert.deepEqual((await read()).json, { error: "membership_unavailable" });
});

it("accepts omitted next on a terminal Klaviyo page with its matching self link", async ctx => {
  const { read, calls, receiver } = await fixture(ctx);
  receiver.answer = async url => url === first
    ? page(first, ["UNRELATED"], second)
    : { data: [profile("A")], links: { self: second } };
  const response = await read();
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [first, second]);
  assert.deepEqual([response.json.matched, response.json.other, response.json.pages], [1, 1, 2]);
});

it("refuses incomplete, redirected, filtered, repeated and malformed pages without returning provider details", async ctx => {
  const { read, calls, receiver } = await fixture(ctx);
  receiver.format = "text/html";
  assert.deepEqual((await read()).json, { error: "membership_read_failed" });
  receiver.format = "application/json; charset=utf-8";
  for (const [status, result] of [
    [302, {}], [429, { detail: "sensitive" }], [206, page(first, [])],
    [200, { ...page(first, []), errors: [{ detail: "sensitive" }] }],
    [200, { data: [], links: { self: first, next: "" } }],
    [200, { data: [] }], [200, { data: null, links: { self: first, next: null } }],
    [200, { ...page(first, []), data: [{ type: "list", id: "wrong" }] }],
    [200, page(first, ["foo@example.test"])], [200, page(first, ["A", "A"])],
    [200, page(second, ["A"])], [200, page(first, ["A"], second.replace("Fix123", "Other"))],
    [200, page(first, ["A"], second.replace("a.klaviyo.com", "example.test"))],
    [200, page(first, ["A"], second + "&filter=select")],
    [200, page(first, ["A"], second + "&page%5Bcursor%5D=ambiguous")],
  ] as const) {
    receiver.status = status;
    receiver.answer = async () => result;
    const before = calls.length;
    const r = await read();
    assert.equal(r.status, 502);
    assert.deepEqual(r.json, { error: "membership_read_failed" });
    assert.equal(calls.length, before + 1);
  }
  receiver.answer = async url => page(url, [url === first ? "A" : "B"], second);
  assert.deepEqual((await read()).json, { error: "membership_read_failed" });
  receiver.answer = async url => page(url, ["A"], url === first ? second : null);
  assert.deepEqual((await read()).json, { error: "membership_read_failed" });
  receiver.answer = async url => page(url, ["p" + calls.length], first + "&page%5Bcursor%5D=" + calls.length);
  const start = calls.length;
  const limited = await read();
  assert.equal(limited.status, 422);
  assert.deepEqual(limited.json, { error: "membership_limit" });
  assert.equal(calls.length, start + 100);
});

it("includes leased work and refuses more than 10,000 local rows before a provider read", async ctx => {
  const { db, id, calls, read } = await fixture(ctx);
  await db.query("UPDATE cdp_cohort_outbox SET status='leased' WHERE sync_id=$1", [id]);
  assert.equal((await read()).json.pending, 3);
  await db.query(`
    INSERT INTO cdp_sync_members (workspace_id, sync_id, audience_id, profile_id, sealed_payload, payload_digest)
    SELECT workspace_id, id, audience_id, uuidv7(), 'unused', 'unused'
    FROM cdp_audience_syncs CROSS JOIN generate_series(1,9998) WHERE id=$1`, [id]);
  const limited = await read();
  assert.equal(limited.status, 422);
  assert.deepEqual(limited.json, { error: "membership_limit" });
  assert.equal(calls.length, 1);
});
