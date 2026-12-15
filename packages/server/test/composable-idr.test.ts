import { CDP_OPTIONAL_SQL } from "@archwayai/connections-cdp";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { it } from "node:test";
import type { TestContext } from "node:test";
import { runCdpMigrations, runMigrations } from "../src/db/client.ts";
import { erasePerson, erasureHashOf, pruneOnce } from "../src/lifecycle.ts";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

async function fixture(ctx: TestContext) {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing" });
  const base = `/admin/v1/workspaces/${w.slug}/cdp`;
  const request = (method: string, path: string, body?: unknown) => t.call(method, base + path, { admin: true, body });
  const send = async (...events: unknown[]) => {
    const r = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events } });
    assert.equal(r.status, 202, r.text);
    assert.equal(r.json.accepted, events.length);
  };
  return { t, w, request, send, pool: t.db.$client };
}

it("keeps tracking plans in core, installs the graph only with CDP and backfills active edges once", async (ctx) => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const pool = t.db.$client;
  await runMigrations(t.db);
  const tables = (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).rows.map(r => r.tablename);
  assert.ok(tables.includes("tracking_plans") && tables.includes("tracking_plan_violations"));
  assert.equal(tables.some(x => x.startsWith("cdp_")), false);
  const w = await seedWorkspace(t);
  assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/idr-policy`, { admin: true })).status, 404);
  await pool.query(CDP_OPTIONAL_SQL);
  const profile = randomUUID();
  await pool.query("INSERT INTO cdp_profiles(workspace_id,profile_id) VALUES ($1,$2)", [w.workspaceId, profile]);
  await pool.query("INSERT INTO cdp_identities(workspace_id,profile_id,id_type,id_value_norm,priority) VALUES ($1,$2,'instance_id','legacy_iid',40)", [w.workspaceId, profile]);
  assert.equal((await pool.query("SELECT to_regclass('cdp_identity_edges') AS edges")).rows[0].edges, null);
  await runCdpMigrations(t.db);
  await runCdpMigrations(t.db);
  const edges = await pool.query("SELECT profile_id FROM cdp_identity_edges WHERE revoked_at IS NULL");
  assert.deepEqual(edges.rows, [{ profile_id: profile }]);
});

it("prevents strict collisions, enforces caps and audits denylisted keys even on the batch fast path", async (ctx) => {
  const { request, send, pool, w } = await fixture(ctx);
  const defaults = await request("GET", "/idr-policy");
  assert.equal(defaults.status, 200);
  assert.equal(defaults.json.max_instance_ids, 50);
  assert.equal(defaults.json.enable_household_graph, false);
  assert.equal((await request("PUT", "/idr-policy", { max_instance_ids: -1 })).status, 400);
  const policy = { strict_auth: true, max_instance_ids: 1, max_email_hashes: 1, denylist_values: ["unsafe_shared_id"] };
  assert.equal((await request("PUT", "/idr-policy", policy)).status, 200);
  const a = randomUUID(), b = randomUUID();
  await send(evt({ identity: { user_id: a, instance_id: "safe_one" }, traits: { email: "one@example.test" } }));
  await send(evt({ identity: { user_id: b, instance_id: "safe_one" } }),
    evt({ identity: { user_id: a, instance_id: "second_device" } }),
    evt({ identity: { user_id: a }, traits: { email: "private@example.test" } }));
  await send(evt({ identity: { instance_id: "unsafe_shared_id" } }), evt({ identity: { instance_id: "clean_neighbor" } }));
  await send(evt({ identity: { user_id: "null" } }), evt({ identity: { instance_id: "0000000000" } }),
    evt({ traits: { email: "test@test.com" } }));
  const conflicts = await request("GET", "/idr-conflicts");
  assert.equal(conflicts.status, 200);
  assert.doesNotMatch(conflicts.text, /private@|test@test|safe_one|unsafe_shared_id|second_device/);
  const reasons = conflicts.json.conflicts.map((x: { reason: string }) => x.reason).sort();
  assert.deepEqual(reasons, ["cardinality_cap", "cardinality_cap", ...Array(4).fill("denylisted_identifier"), "strict_auth_collision"]);
  const ids = await pool.query("SELECT id_value_norm FROM cdp_identities WHERE workspace_id=$1", [w.workspaceId]);
  assert.deepEqual(ids.rows.map(x => x.id_value_norm).sort(), [a, "safe_one", "clean_neighbor", hash("one@example.test")].sort());
  assert.equal((await pool.query("SELECT * FROM cdp_identity_edges WHERE graph_type='person' AND revoked_at IS NULL")).rowCount, 4);
});

it("isolates account and opt-in household membership from personal traits, consent and erasure", async (ctx) => {
  const { request, send, pool, t, w } = await fixture(ctx);
  const a = randomUUID(), b = randomUUID();
  const group = (uid: string) => evt({ type: "group", event_name: "group", groupId: "company-one", identity: { user_id: uid },
    properties: { household_id: "house-one" }, traits: { email: "billing@example.test", extra: { tier: "corporate" } } });
  await send(group(a));
  assert.equal((await pool.query("SELECT * FROM cdp_household_memberships")).rowCount, 0);
  assert.equal((await request("PUT", "/idr-policy", { enable_household_graph: true })).status, 200);
  await send(group(a), group(b));
  const list = await request("GET", "/accounts");
  assert.equal(list.status, 200);
  assert.equal(list.json.accounts.length, 1);
  const account = list.json.accounts[0].account_id;
  const details = await request("GET", "/accounts/" + account);
  assert.equal(details.status, 200);
  assert.deepEqual(details.json.members.map((x: { profile_id: string }) => x.profile_id).sort(), [a, b].sort());
  assert.doesNotMatch(details.text, /billing@/);
  assert.equal((await pool.query("SELECT * FROM cdp_channel_endpoints")).rowCount, 0);
  assert.equal((await pool.query("SELECT * FROM cdp_profiles WHERE attributes <> '{}'::jsonb")).rowCount, 0);
  assert.equal((await pool.query("SELECT * FROM cdp_household_memberships")).rowCount, 2);
  const other = await seedWorkspace(t, { slug: "tenant-b" });
  assert.equal((await t.call("GET", `/admin/v1/workspaces/${other.slug}/cdp/accounts/${account}`, { admin: true })).status, 404);
  await erasePerson(t.deps, w.workspaceId, { user_id: a });
  assert.deepEqual((await pool.query("SELECT profile_id FROM cdp_account_memberships")).rows, [{ profile_id: b }]);
  assert.deepEqual((await pool.query("SELECT profile_id FROM cdp_household_memberships")).rows, [{ profile_id: b }]);
  assert.equal((await pool.query("SELECT * FROM cdp_identity_edges WHERE profile_id=$1", [a])).rowCount, 0);
});

it("serializes split retries, revokes the original edge and never transfers positive consent", async (ctx) => {
  const { request, send, pool, w, t } = await fixture(ctx);
  const pid = randomUUID();
  await send(evt({ identity: { user_id: pid, instance_id: "safe_device" }, traits: { email: "member@example.test" } }));
  await pool.query("UPDATE cdp_profiles SET suppressed_at=now() WHERE profile_id=$1", [pid]);
  const body = { id_type: "email_hash", id_value_norm: hash("member@example.test"), reason: "incorrect association" };
  const path = `/profiles/${pid}/split`;
  assert.equal((await request("POST", path, { ...body, reason: "  " })).status, 400);
  const other = await seedWorkspace(t, { slug: "another" });
  assert.equal((await t.call("POST", `/admin/v1/workspaces/${other.slug}/cdp${path}`, { admin: true, body })).status, 404);
  const results = await Promise.all([request("POST", path, body), request("POST", path, body)]);
  assert.deepEqual(results.map(x => x.status).sort(), [200, 404]);
  const split = results.find(x => x.status === 200)!.json;
  assert.equal(split.source_profile_id, pid);
  assert.equal(split.revoked_edge_ids.length, 1);
  assert.ok(split.audit_id);
  const target = split.split_profile_id;
  assert.notEqual(target, pid);
  assert.deepEqual((await pool.query("SELECT profile_id FROM cdp_identities WHERE id_type='email_hash'")).rows, [{ profile_id: target }]);
  assert.equal((await pool.query("SELECT * FROM cdp_identity_edges WHERE edge_id=$1 AND revoked_at IS NOT NULL", [split.revoked_edge_ids[0]])).rowCount, 1);
  assert.equal((await pool.query("SELECT * FROM cdp_channel_endpoints WHERE profile_id=$1 AND status='active'", [pid])).rowCount, 0);
  const recipient = await request("GET", `/profiles/${target}/recipient`);
  assert.equal(recipient.json.suppressed, true);
  assert.equal(recipient.json.has_marketing_consent, false);
  await pool.query("INSERT INTO privacy_erasure_tombstones(workspace_id,person_key_hash,request_id) VALUES ($1,$2,'privacy')", [w.workspaceId, erasureHashOf("profile:"+pid)]);
  assert.equal((await request("POST", path, { ...body, id_type: "instance_id", id_value_norm: "safe_device" })).status, 410);
});

it("enforces policy for admin links and concurrent projections, including manual merges", async (ctx) => {
  const { request, send, pool } = await fixture(ctx);
  const a = randomUUID(), b = randomUUID();
  await request("PUT", "/idr-policy", { strict_auth: true, max_email_hashes: 1, max_instance_ids: 1 });
  assert.equal((await request("POST", "/profiles", { email: "test@test.com" })).status, 409);
  await send(evt({ identity: { user_id: a }, traits: { email: "initial@example.test" } }), evt({ identity: { user_id: b } }));
  const endpoint = { channel: "email", address_or_token: "another@example.test" };
  assert.equal((await request("POST", "/profiles/" + a + "/endpoints", endpoint)).status, 409);
  assert.equal((await request("POST", "/profiles/merge", { from_profile_id: a, to_profile_id: b })).status, 409);
  await Promise.all(["a","b"].map(i => send(evt({ identity: { user_id: a, instance_id: "device_" + i } }))));
  assert.equal((await pool.query("SELECT * FROM cdp_profiles")).rowCount, 2);
  assert.equal((await pool.query("SELECT * FROM cdp_identities WHERE id_type='instance_id'")).rowCount, 1);
  assert.equal((await pool.query("SELECT * FROM cdp_idr_conflicts")).rowCount, 4);
});

it("keeps a detached anonymous key separate after identify and erases its revoked history", async ctx => {
  const { request, send, pool, w, t } = await fixture(ctx);
  const pid = randomUUID();
  const identity = { user_id: pid, instance_id: "shared_tablet" };
  await send(evt({ identity }));
  const split = await request("POST", "/profiles/" + pid + "/split", { id_type: "instance_id", id_value_norm: identity.instance_id, reason: "shared" });
  assert.equal(split.status, 200);
  await send(evt({ type: "identify", identity }));
  const ids = await pool.query("SELECT profile_id FROM cdp_identities WHERE id_type='instance_id'");
  assert.equal(ids.rows[0].profile_id, split.json.split_profile_id);
  await erasePerson(t.deps, w.workspaceId, { instance_id: identity.instance_id });
  assert.equal((await pool.query("SELECT * FROM cdp_identity_edges WHERE id_value_norm='shared_tablet'")).rowCount, 0);
  assert.equal((await pool.query("SELECT * FROM cdp_profile_splits")).rowCount, 0);
});

it("prevents identify replay from absorbing the original anonymous side of a split", async ctx => {
  const { request, send, pool } = await fixture(ctx);
  const identity = { user_id: "shopper_42", instance_id: "device_42" };
  await send(evt({ identity }));
  const source = (await pool.query("SELECT profile_id FROM cdp_profiles")).rows[0].profile_id;
  const split = await request("POST", "/profiles/" + source + "/split", {
    id_type: "customer_id", id_value_norm: identity.user_id, reason: "shared device",
  });
  assert.equal(split.status, 200);
  await send(evt({ type: "identify", identity }));
  assert.equal((await pool.query("SELECT profile_id FROM cdp_identities WHERE id_type='instance_id'")).rows[0].profile_id, source);
  assert.equal((await pool.query("SELECT * FROM cdp_profiles WHERE suppressed_at IS NOT NULL")).rowCount, 2);
});

it("refuses to put one erasure key or a merged UUID lineage on two profiles", async ctx => {
  const { request, pool } = await fixture(ctx);
  const a = randomUUID(), b = randomUUID();
  await request("POST", "/profiles", { profile_id: a, customer_id: a });
  await request("POST", "/profiles", { profile_id: b, customer_id: "same_key", external_id: "same_key" });
  assert.equal((await request("POST", "/profiles/merge", { from_profile_id: a, to_profile_id: b })).status, 201);
  for (const value of [a, "same_key"]) {
    const result = await request("POST", "/profiles/" + b + "/split", { id_type: "customer_id", id_value_norm: value, reason: "shared" });
    assert.equal(result.status, 409, result.text);
  }
  assert.equal((await pool.query("SELECT * FROM cdp_profile_splits")).rowCount, 0);
});

it("accepts an explicit account_id without requiring a Segment groupId and respects graph opt-out", async ctx => {
  const { request, send, pool } = await fixture(ctx);
  const group = { type: "group", event_name: "group", identity: { user_id: randomUUID() } };
  await send(evt({ ...group, account_id: "org_one" }));
  assert.equal((await request("GET", "/accounts")).json.accounts[0]?.external_id, "org_one");
  await request("PUT", "/idr-policy", { enable_account_graph: false });
  await send(evt({ ...group, account_id: "org_two" }));
  assert.equal((await request("GET", "/accounts")).json.accounts.length, 0);
  assert.equal((await pool.query("SELECT * FROM cdp_accounts")).rowCount, 1);
});

it("does not revive a pre-split grant when manual suppression is cleared", async ctx => {
  const { request } = await fixture(ctx);
  const profile = randomUUID();
  const created = await request("POST", "/profiles", {
    profile_id: profile, instance_id: "one_device", email: "reauthorize@example.test",
    consent: [{ channel: "email", status: "subscribed" }],
  });
  assert.equal(created.status, 201);
  const path = "/profiles/" + profile;
  assert.equal((await request("GET", path + "/recipient")).json.has_marketing_consent, true);
  assert.equal((await request("POST", path + "/split", { id_type: "instance_id", id_value_norm: "one_device", reason: "kiosk" })).status, 200);
  assert.equal((await request("PATCH", path, { suppressed: false })).status, 200);
  assert.equal((await request("GET", path + "/recipient")).json.has_marketing_consent, false);
});

it("counts only keys the proposed owner would link on a shared device", async ctx => {
  const { request, send, pool } = await fixture(ctx);
  await request("PUT", "/idr-policy", { max_email_hashes: 1 });
  const shared = (email: string) => evt({ identity: { instance_id: "shared" }, traits: { email } });
  await send(shared("first@example.test"), shared("second@example.test"));
  assert.equal((await pool.query("SELECT * FROM cdp_profiles")).rowCount, 2);
  assert.equal((await pool.query("SELECT * FROM cdp_idr_conflicts")).rowCount, 0);
});

it("applies contracts to inbox telemetry without blocking the inbox operation", async ctx => {
  const { request, pool, t, w } = await fixture(ctx);
  const pid = randomUUID();
  await request("POST", "/profiles", { profile_id: pid });
  const plan = await t.call("PUT", "/admin/v1/workspaces/" + w.slug + "/tracking-plans", {
    admin: true, body: { name: "quiet", enforcement_mode: "drop", rules: { allow_unlisted_events: false, events: {} } },
  });
  assert.equal(plan.status, 200);
  const result = await request("POST", "/in-app/messages", { profile_id: pid, source_module: "campaigns", payload: { title: "Test" } });
  assert.equal(result.status, 201, result.text);
  assert.equal((await pool.query("SELECT * FROM events")).rowCount, 0);
  assert.equal((await pool.query("SELECT * FROM tracking_plan_violations")).rowCount, 1);
});

it("expires contract telemetry and old cap windows in bounded batches on a routing-only install", async ctx => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const base = "/admin/v1/workspaces/" + w.slug + "/tracking-plans";
  const plan = await t.call("PUT", base, { admin: true, body: {
    name: "bounded", enforcement_mode: "observe", rules: { events: { page_view: { max_per_minute: 1 } } },
  } });
  assert.equal(plan.status, 200);
  const batch = await t.call("POST", "/v1/batch", { key: w.writeKey,
    body: { events: [evt(), evt(), evt()].map(e => ({ ...e, event_name: "page_view" })) } });
  assert.equal(batch.status, 202);
  const pool = t.db.$client;
  assert.equal((await pool.query("UPDATE tracking_plan_violations SET occurred_at='2000-01-01'")).rowCount, 2);
  assert.equal((await pool.query("UPDATE tracking_plan_windows SET minute='2000-01-01'")).rowCount, 1);
  await pruneOnce(t.deps, undefined, { batch: 1, maxBatches: 1 });
  assert.equal((await pool.query("SELECT * FROM tracking_plan_windows")).rowCount, 0);
  assert.equal((await pool.query("SELECT * FROM tracking_plan_violations")).rowCount, 1);
});

it("applies the same policy to passive single and batch events when a sibling key becomes blocked", async ctx => {
  const { request, send, pool } = await fixture(ctx);
  const user_id = randomUUID();
  await send(evt({ identity: { user_id, instance_id: "first_device" } }), evt({ identity: { user_id, instance_id: "other_device" } }));
  await request("PUT", "/idr-policy", { max_instance_ids: 1, denylist_values: ["first_device"] });
  const allowed = () => evt({ identity: { instance_id: "other_device" } });
  await send(allowed());
  await send(allowed(), allowed());
  assert.equal((await pool.query("SELECT * FROM cdp_events")).rowCount, 5);
  assert.equal((await pool.query("SELECT * FROM cdp_idr_conflicts")).rowCount, 0);
});

it("does not count an explicitly detached device toward a former owner's cap", async ctx => {
  const { request, send, pool } = await fixture(ctx);
  const user_id = randomUUID();
  await send(...["retained", "detached"].map(instance_id => evt({ identity: { user_id, instance_id } })));
  const split = await request("POST", "/profiles/" + user_id + "/split", {
    id_type: "instance_id", id_value_norm: "detached", reason: "kiosk",
  });
  assert.equal(split.status, 200);
  await request("PUT", "/idr-policy", { max_instance_ids: 1 });
  await send(evt({ type: "identify", identity: { user_id, instance_id: "detached" } }));
  assert.equal((await pool.query("SELECT * FROM cdp_idr_conflicts")).rowCount, 0);
  assert.equal((await pool.query("SELECT * FROM cdp_identities WHERE profile_id=$1", [split.json.split_profile_id])).rowCount, 1);
});

it("removes household links below analytics without changing the legacy group identifier", async ctx => {
  const { send, pool } = await fixture(ctx);
  await send(evt({ type: "group", event_name: "group", groupId: "legacy", household_id: "private_home", consent: { scope: "denied" } }));
  const stored = (await pool.query("SELECT payload FROM events")).rows[0].payload;
  assert.equal(stored.properties.group_id, "legacy");
  assert.doesNotMatch(JSON.stringify(stored), /private_home/);
});
