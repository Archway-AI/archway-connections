import assert from "node:assert/strict";
import { createServer } from "node:http";
import { it } from "node:test";
import { decideProfile, ProfileDecisionRequestSchema } from "../src/cdp/decision-api.ts";
import { materializeWorkspaceCdp } from "../src/cdp/materializer.ts";
import { createDb } from "../src/db/client.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, fakeAdapter, seedWorkspace, type TestApp } from "./helpers.ts";

const start = Date.parse("2026-12-20T10:00:00Z");
const day = 86_400_000;
type Workspace = Awaited<ReturnType<typeof seedWorkspace>>;

function admin(t: TestApp, w: Workspace) {
  return (path: string, body: object) => t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/${path}`, { admin: true, body });
}

async function audience(t: TestApp, w: Workspace, root: object): Promise<string> {
  const res = await admin(t, w)("audiences", {
    name: "Golden members",
    ir: { version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers", root },
  });
  assert.equal(res.status, 201, res.text);
  return res.json.audience_id;
}

it("a withdrawal committed during a warm decision's tombstone read supersedes the cached grant", async (ctx) => {
  let clock = new Date(start);
  const t = await createTestApp({ cdpEnabled: true, now: () => clock });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const api = admin(t, w);
  const profile = await api("profiles", {
    customer_id: "member-1", email: "member@example.test",
    consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
  });
  assert.equal(profile.status, 201, profile.text);
  const input = ProfileDecisionRequestSchema.parse({ customer_id: "member-1", fields: ["consent"] });
  await decideProfile(t.deps, w.workspaceId, input);
  const before = await decideProfile(t.deps, w.workspaceId, input);
  assert.equal(before.cache, "HIT");
  assert.equal(before.state.status, "resolved");
  assert.equal(before.state.consent?.["email:marketing"], "subscribed");

  // Keep the cache hit waiting for its database read while a separate connection commits the opt-out.
  const slow = createDb(t.runtimeUrl, { max: 1 });
  const held = await slow.pool.connect();
  const pending = decideProfile({ ...t.deps, db: slow.db, pool: slow.pool }, w.workspaceId, input);
  try {
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(slow.pool.waitingCount, 1);
      clock = new Date(start + 60_000);
      const withdrawal = await api(`profiles/${profile.json.profile_id}/consent`, { channel: "email", status: "unsubscribed" });
      assert.equal(withdrawal.status, 201, withdrawal.text);
    } finally {
      held.release();
    }
    const after = await pending;
    assert.equal(after.state.status, "resolved");
    assert.equal(after.state.consent?.["email:marketing"], "unsubscribed");
    assert.equal(after.cache, "MISS");
    assert.notEqual(after.etag, before.etag);
  } finally {
    await slow.pool.end();
  }
});

// A peer server commits in the same database without changing this process's cache generation.
async function peerWithdrawal(t: TestApp, w: Workspace, id: string) {
  await t.pool.query(`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
    VALUES (gen_random_uuid(), $1, $2, 'email', 'marketing', 'unsubscribed', 'test', $3)`,
  [w.workspaceId, id, new Date(start)]);
}

it("a peer withdrawal overrides a warm public decision and its conditional ETag", async ctx => {
  const t = await createTestApp({ cdpEnabled: true, now: () => new Date(start + 1000) });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const profile = await admin(t, w)("profiles", {
    customer_id: "member-peer", email: "peer@example.test",
    consent: [{ channel: "email", purpose: "marketing", status: "subscribed", effective_at: new Date(start - day).toISOString() }],
  });
  assert.equal(profile.status, 201);
  const read = (etag?: string) => t.call("POST", "/v1/profiles/decision", {
    key: w.writeKey, body: { customer_id: "member-peer", fields: ["consent", "holdouts"] },
    headers: etag ? { "if-none-match": etag } : {},
  });
  const before = await read();
  assert.equal(before.status, 200);
  const etag = before.headers.get("etag")!;
  assert.equal(before.json.consent["email:marketing"], "subscribed");
  const warm = await read(etag);
  assert.equal(warm.status, 304);
  assert.equal(warm.headers.get("x-decision-cache"), "HIT");
  await peerWithdrawal(t, w, profile.json.profile_id);
  const after = await read(etag);
  assert.equal(after.status, 200);
  assert.equal(after.json.consent["email:marketing"], "unsubscribed");
  assert.equal(after.headers.get("x-decision-cache"), "MISS");
  assert.notEqual(after.headers.get("etag"), etag);
  assert.equal(after.headers.get("cache-control"), "private, no-store");
  assert.equal(warm.headers.get("cache-control"), "private, no-store");
});

for (const writer of ["local", "peer"]) {
  it("a " + writer + " withdrawal during holdout lookup supersedes the cold decision", async ctx => {
    const t = await createTestApp({ cdpEnabled: true, now: () => new Date(start + 1000) });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t);
    const api = admin(t, w);
    const profile = await api("profiles", {
      customer_id: "member-cold", email: "cold@example.test",
      consent: [{ channel: "email", purpose: "marketing", status: "subscribed", effective_at: new Date(start - day).toISOString() }],
    });
    assert.equal(profile.status, 201);
    const input = ProfileDecisionRequestSchema.parse({ customer_id: "member-cold", fields: ["consent", "holdouts"] });
    const lock = await t.pool.connect();
    await lock.query("BEGIN");
    await lock.query("LOCK TABLE journey_run_steps IN ACCESS EXCLUSIVE MODE");
    const pending = decideProfile(t.deps, w.workspaceId, input);
    try {
      const deadline = Date.now() + 2500;
      while (!(await lock.query("SELECT 1 FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND relation='journey_run_steps'::regclass AND NOT granted")).rowCount) {
        assert.ok(Date.now() < deadline, "holdout query must be waiting");
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      if (writer === "peer") {
        await peerWithdrawal(t, w, profile.json.profile_id);
      } else {
        const withdrawal = await api(`profiles/${profile.json.profile_id}/consent`, { channel: "email", status: "unsubscribed" });
        assert.equal(withdrawal.status, 201);
      }
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    const { state } = await pending;
    assert.equal(state.status, "resolved");
    assert.equal(state.consent?.["email:marketing"], "unsubscribed");
  });
}

it("incremental and batch membership agree after late and duplicate events, then expire a warm decision on rebuild", async (ctx) => {
  let clock = new Date(start);
  const t = await createTestApp({ cdpEnabled: true, now: () => clock });
  ctx.after(() => t.drop());
  const runs = [];
  for (const slug of ["incremental", "batch"]) {
    if (slug === "incremental") t.deps.cdpRealtime = { emitCohortEvents: true };
    else delete t.deps.cdpRealtime;
    const w = await seedWorkspace(t, { slug, scope: "marketing" });
    const id = await audience(t, w, {
      kind: "event", eventName: "pricing_viewed", quantifier: { op: ">=", value: 1 }, window: { kind: "last_days", days: 7 },
    });
    const members = async () => (await t.pool.query(
      `SELECT i.id_value_norm AS name FROM cdp_profiles p JOIN cdp_identities i USING (workspace_id, profile_id)
       WHERE p.workspace_id=$1 AND i.id_type='customer_id' AND p.audiences_cache->>$2='true' ORDER BY 1`,
      [w.workspaceId, id],
    )).rows.map((r) => r.name);
    for (const [user, age] of [["alice", 1], ["bob", 8], ["alice", 5], ["alice", 5]] as const) {
      const res = await t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: {
          event_id: `evt_pricing_${user}_${age}`, event_name: "pricing_viewed", occurred_at: new Date(start - age * day).toISOString(),
          identity: { user_id: user }, consent: { scope: "marketing" },
        },
      });
      assert.equal(res.status, 202, res.text);
    }
    assert.deepEqual(await members(), slug === "incremental" ? ["alice"] : []);
    const rebuild = () => materializeWorkspaceCdp(t.deps, w.workspaceId);
    const first = await rebuild();
    assert.equal(first.audience_entries, slug === "incremental" ? 0 : 1);
    assert.equal(first.audience_exits, 0);
    assert.deepEqual(await members(), ["alice"]);
    const repeat = await rebuild();
    assert.equal(repeat.audience_entries + repeat.audience_exits, 0);
    const decide = (headers?: Record<string, string>) => t.call("POST", "/v1/profiles/decision", {
      key: w.writeKey, body: { customer_id: "alice", fields: ["audiences"] }, headers,
    });
    const decision = await decide();
    assert.equal(decision.status, 200, decision.text);
    assert.deepEqual(decision.json.audiences, [{ audience_id: id, name: "Golden members" }]);
    const etag = decision.headers.get("etag");
    assert.ok(etag);
    const conditional = () => decide({ "if-none-match": etag });
    assert.equal((await conditional()).status, 304);
    runs.push({ members, rebuild, conditional });
  }

  clock = new Date(start + 8 * day);
  for (const { members, rebuild, conditional } of runs) {
    const expired = await rebuild();
    assert.equal(expired.audience_exits, 1);
    assert.deepEqual(await members(), []);
    const decision = await conditional();
    assert.equal(decision.status, 200, decision.text);
    assert.deepEqual(decision.json.audiences, []);
    assert.equal((await rebuild()).audience_exits, 0);
  }
});

it("the optional CDP preserves core delivery, deduplication and queued withdrawal on a shared device", async (ctx) => {
  for (const cdpEnabled of [false, true]) {
    let clock = new Date(start);
    const t = await createTestApp({
      cdpEnabled, now: () => clock, adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") },
    });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { scope: "unknown", destinations: [{ type: "fake_marketing", name: "fixture" }] });
    const track = async (user: string, scope: string, shared: boolean) => {
      const res = await t.call("POST", "/v1/track", {
        key: w.writeKey, body: {
          event_id: `evt_${user}_${scope}`, event_name: "pricing_viewed", occurred_at: clock.toISOString(),
          identity: { user_id: user, ...(shared ? { instance_id: "shared_tablet" } : {}) }, consent: { scope },
        },
      });
      assert.equal(res.status, 202, res.text);
    };
    await track("alice", "marketing", true);
    await track("alice", "marketing", true);
    clock = new Date(start + 60_000);
    await track("bob", "marketing", true);
    await track("carol", "denied", false);
    clock = new Date(start + 120_000);
    await track("bob", "denied", false);
    await runWorkerOnce(t.deps);
    await runWorkerOnce(t.deps);
    assert.deepEqual([...t.vendor.received], [["evt_alice_marketing", 1]]);
    const decide = (user: string) => t.call("POST", "/v1/profiles/decision", {
      key: w.writeKey, body: { customer_id: user, fields: ["consent"] },
    });
    const alice = await decide("alice");
    if (!cdpEnabled) {
      assert.equal(alice.status, 404);
      assert.equal(alice.json.error, "cdp_disabled");
      assert.equal((await t.pool.query("SELECT to_regclass('cdp_profiles') AS profiles")).rows[0].profiles, null);
      continue;
    }
    const bob = await decide("bob");
    assert.equal(alice.json.status, "resolved", alice.text);
    assert.equal(bob.json.status, "resolved", bob.text);
    assert.notEqual(alice.json.profile_id, bob.json.profile_id);
    const owners = await t.pool.query(
      "SELECT event_id, profile_id FROM cdp_events WHERE workspace_id=$1 AND event_name='pricing_viewed' ORDER BY event_id",
      [w.workspaceId],
    );
    assert.deepEqual(owners.rows, [
      { event_id: "evt_alice_marketing", profile_id: alice.json.profile_id },
      { event_id: "evt_bob_marketing", profile_id: bob.json.profile_id },
    ]);
  }
});

it("an opt-out removes a delivered membership and cancels another destination's pending add before either sync runs again", async (ctx) => {
  let clock = new Date(start);
  const t = await createTestApp({ cdpEnabled: true, now: () => clock });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const api = admin(t, w);
  const receipts: { path: string; action: string; raw: string }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    receipts.push({ path: req.url!, action: JSON.parse(raw).action, raw });
    res.writeHead(200).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  ctx.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = `http://127.0.0.1:${addr.port}`;
  t.deps.cohortLoopbackOrigin = origin;
  const id = await audience(t, w, { kind: "property", property: "country", op: "eq", value: "US" });
  const sync = async (name: string) => {
    const created = await api("audience-syncs", {
      name, audience_id: id, destination_type: "signed_webhook", config: { url: origin + "/" + name },
      credentials: { secret: "fixture-signing-key-000000000000000000000" },
    });
    assert.equal(created.status, 201, created.text);
    return async () => {
      const result = await api(`audience-syncs/${created.json.sync_id}/run`, {});
      assert.equal(result.status, 200, result.text);
    };
  };
  const a = await sync("first");
  const b = await sync("second");
  const profile = await api("profiles", {
    email: "member@example.test", attributes: { country: "US" },
    consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
  });
  assert.equal(profile.status, 201, profile.text);
  await materializeWorkspaceCdp(t.deps, w.workspaceId);
  assert.equal((await t.pool.query(
    "SELECT count(*)::int AS n FROM cdp_cohort_outbox WHERE workspace_id=$1 AND action='add' AND status='pending'", [w.workspaceId],
  )).rows[0].n, 2);
  await a();
  clock = new Date(start + 60_000);
  const withdrawal = await api(`profiles/${profile.json.profile_id}/consent`, { channel: "email", status: "unsubscribed" });
  assert.equal(withdrawal.status, 201, withdrawal.text);
  await b();
  await a();
  await materializeWorkspaceCdp(t.deps, w.workspaceId);
  await b();
  await a();
  assert.deepEqual(receipts.map(({ path, action }) => [path, action]), [
    ["/first", "add"], ["/second", "remove"], ["/first", "remove"],
  ]);
  for (const { raw } of receipts) {
    assert.ok(!raw.includes(profile.json.profile_id));
    assert.doesNotMatch(raw, /@/);
  }
});

it("changes to data graph permissions hide previously cached traits before the next rebuild", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const graph = async (uses: string[]) => {
    const set = await t.call("PUT", `/admin/v1/workspaces/${w.slug}/cdp/data-graph`, {
      admin: true, body: { graph: { parentModel: "person", models: { person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: {
          profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "public", allowed_uses: ["segmentation", "personalization"] },
          nickname: { name: "nickname", valueType: "string", sensitivity: "public", allowed_uses: uses },
        },
      } } } },
    });
    assert.equal(set.status, 200, set.text);
  };
  await graph(["segmentation", "personalization"]);
  const profile = await admin(t, w)("profiles", { customer_id: "member", attributes: { nickname: "River" } });
  assert.equal(profile.status, 201, profile.text);
  const decide = (key = w.writeKey, customer_id = "member") => t.call("POST", "/v1/profiles/decision", {
    key, body: { customer_id, fields: ["traits", "audiences"] },
  });
  assert.deepEqual((await decide()).json.traits, { nickname: "River" });
  assert.equal((await decide()).headers.get("x-decision-cache"), "HIT");
  await graph(["segmentation"]);
  const restricted = await decide();
  assert.equal(restricted.json.status, "resolved");
  assert.deepEqual(restricted.json.traits, {});
  assert.equal((await decide(w.writeKey, "nobody")).json.status, "not_found");
  const pixel = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, {
    admin: true, body: { kind: "pixel", name: "browser" },
  });
  assert.equal(pixel.status, 201, pixel.text);
  assert.equal((await decide(pixel.json.write_key)).status, 403);

  // A graph rebuild can restore a valid membership without recording a new entry.
  await graph(["segmentation", "personalization"]);
  const save = (name: string, audience_id?: string) => admin(t, w)("audiences", {
    audience_id, name, ir: {
      version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "person",
      root: { kind: "property", property: "nickname", op: "eq", value: "River" },
    },
  });
  const created = await save("First");
  assert.equal(created.status, 201, created.text);
  const audience_id = created.json.audience_id;
  await materializeWorkspaceCdp(t.deps, w.workspaceId);
  assert.deepEqual((await decide()).json.audiences, [{ audience_id, name: "First" }]);
  const renamed = await save("Second", audience_id);
  assert.equal(renamed.status, 201, renamed.text);
  assert.deepEqual((await decide()).json.audiences, []);
  assert.equal((await materializeWorkspaceCdp(t.deps, w.workspaceId)).audience_entries, 0);
  assert.deepEqual((await decide()).json.audiences, [{ audience_id, name: "Second" }]);
  const removed = await t.call("DELETE", `/admin/v1/workspaces/${w.slug}/cdp/audiences/${audience_id}`, { admin: true });
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual((await decide()).json.audiences, []);
});

it("successive rolling trait refreshes and a clean rebuild agree after duplicate orders and a late refund across DST", async (ctx) => {
  const clock = new Date("2026-11-03T12:00:00Z");
  const t = await createTestApp({ cdpEnabled: true, now: () => clock });
  ctx.after(() => t.drop());
  const changes = [
    { id: "first_order", at: "2026-10-30T19:00:00-04:00", amount: 1000 },
    { id: "first_order", at: "2026-10-30T19:00:00-04:00", amount: 1000 },
    { id: "next_order", at: "2026-11-01T01:10:00-05:00", amount: 500 },
    { id: "late_refund", at: "2026-11-01T01:30:00-04:00", amount: -250 },
  ];
  for (const slug of ["successive", "rebuild"]) {
    const w = await seedWorkspace(t, { slug });
    const api = admin(t, w);
    const saved = await api("traits", {
      key: "net_seven_days", name: "Net amount", source_kind: "events",
      event_name: "order_adjustment", property_path: "value_minor", aggregation: "sum", window: "7d",
    });
    assert.equal(saved.status, 200, saved.text);
    const refresh = async () => {
      const result = await api("traits/compute", {});
      assert.equal(result.status, 200, result.text);
      assert.equal(result.json.as_of, clock.toISOString());
      const { rows } = await t.pool.query(
        `SELECT c.value_json AS saved, p.traits_cache->c.trait_key AS cached, c.computed_at
         FROM cdp_profile_computed_traits c JOIN cdp_profiles p USING (workspace_id, profile_id)
         WHERE c.workspace_id=$1 AND c.trait_key='net_seven_days'`, [w.workspaceId],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0].computed_at.toISOString(), result.json.computed_at);
      assert.equal(rows[0].saved, rows[0].cached);
      return rows[0].saved;
    };
    const totals = [];
    for (const { id, at, amount } of changes) {
      const event = await t.call("POST", "/v1/track", {
        key: w.writeKey, body: {
          event_id: "evt_" + id, event_name: "order_adjustment", occurred_at: at,
          identity: { user_id: "buyer" }, consent: { scope: "marketing" }, properties: { value_minor: amount },
        },
      });
      assert.equal(event.status, 202, event.text);
      if (slug === "successive") totals.push(await refresh());
    }
    if (slug === "successive") assert.deepEqual(totals, [1000, 1000, 1500, 1250]);
    assert.equal(await refresh(), 1250);
    const id = await audience(t, w, { kind: "trait", trait: "net_seven_days", op: "gt", value: 1200 });
    await materializeWorkspaceCdp(t.deps, w.workspaceId);
    const decide = async () => (await t.call("POST", "/v1/profiles/decision", {
      key: w.writeKey, body: { customer_id: "buyer", fields: ["audiences"] },
    })).json.audiences;
    assert.deepEqual(await decide(), [{ audience_id: id, name: "Golden members" }]);
    const removed = await t.call("DELETE", `/admin/v1/workspaces/${w.slug}/cdp/traits/net_seven_days`, { admin: true });
    assert.equal(removed.status, 200, removed.text);
    assert.deepEqual(await decide(), []);
  }
});

it("a shared address and tablet never move a verified identity or restore its cached grant after a split", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing" });
  const api = admin(t, w);
  const base = `/admin/v1/workspaces/${w.slug}/cdp`;
  const policy = await t.call("PUT", base + "/idr-policy", { admin: true, body: { strict_auth: true } });
  assert.equal(policy.status, 200, policy.text);
  const email = "household@example.test";
  const tablet = "shared_tablet";
  const alice = await api("profiles", {
    customer_id: "alice", email, instance_id: tablet,
    consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
  });
  assert.equal(alice.status, 201, alice.text);
  const bob = await api("profiles", { customer_id: "bob" });
  assert.equal(bob.status, 201, bob.text);
  const identify = async (event_id: string, user_id: string) => {
    const event = await t.call("POST", "/v1/track", {
      key: w.writeKey, body: {
        event_id, type: "identify", event_name: "identify", occurred_at: new Date().toISOString(),
        identity: { user_id, instance_id: tablet }, traits: { email }, consent: { scope: "marketing" },
      },
    });
    assert.equal(event.status, 202, event.text);
  };
  await identify("evt_bob_shared", "bob");
  const conflicts = await t.call("GET", base + "/idr-conflicts", { admin: true });
  assert.equal(conflicts.status, 200, conflicts.text);
  assert.equal(conflicts.json.conflicts[0].reason, "strict_auth_collision");
  assert.doesNotMatch(conflicts.text, /household@|shared_tablet/);
  const decide = async (key: object) => {
    const res = await t.call("POST", "/v1/profiles/decision", {
      key: w.writeKey, body: { ...key, fields: ["consent"] },
    });
    assert.equal(res.json.status, "resolved", res.text);
    return res.json;
  };
  const warm = await decide({ instance_id: tablet });
  assert.equal(warm.profile_id, alice.json.profile_id);
  assert.equal(warm.consent["email:marketing"], "subscribed");
  const split = await api(`profiles/${alice.json.profile_id}/split`, {
    id_type: "instance_id", id_value_norm: tablet, reason: "shared tablet",
  });
  assert.equal(split.status, 200, split.text);
  assert.equal(split.json.revoked_edge_ids.length, 1);
  const detached = await decide({ instance_id: tablet });
  assert.equal(detached.profile_id, split.json.split_profile_id);
  assert.notEqual(detached.consent["email:marketing"], "subscribed");
  await identify("evt_alice_replay", "alice");
  await identify("evt_bob_replay", "bob");
  assert.equal((await decide({ instance_id: tablet })).profile_id, split.json.split_profile_id);
  for (const [customer_id, profile] of [["alice", alice], ["bob", bob]] as const) {
    const decision = await decide({ customer_id });
    assert.equal(decision.profile_id, profile.json.profile_id);
    assert.notEqual(decision.consent["email:marketing"], "subscribed");
  }
});
