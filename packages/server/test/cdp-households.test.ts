import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { RESOLVED_HOUSEHOLD_MEMBERS } from "../src/cdp/profile-resolve.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("CDP household routes and resolved household summary (real Postgres 18)", () => {
  let t: TestApp;
  let ws: Awaited<ReturnType<typeof seedWorkspace>>;
  let other: Awaited<ReturnType<typeof seedWorkspace>>;
  let alice: string;
  let bob: string;
  let carol: string;

  const profileOf = async (userId: string, email: string, w = ws): Promise<string> => {
    const res = await t.call("POST", "/v1/identify", {
      key: w.writeKey,
      body: { userId, traits: { email }, context: { consent: { categoryPreferences: { Analytics: true, Advertising: true } } } },
    });
    assert.equal(res.status, 202, res.text);
    const row = await t.db.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_identities WHERE workspace_id = ${w.workspaceId}::uuid AND id_type = 'customer_id' AND id_value_norm = ${userId}`,
    );
    return String(row.rows[0]!.profile_id);
  };
  const policy = async (body: Record<string, unknown>, w = ws) => {
    const res = await t.call("PUT", `/admin/v1/workspaces/${w.slug}/cdp/idr-policy`, { admin: true, body });
    assert.equal(res.status, 200, res.text);
  };
  const base = (w = ws) => `/admin/v1/workspaces/${w.slug}/cdp/households`;
  const add = (household: string, profile: string, w = ws) =>
    t.call("POST", `${base(w)}/${encodeURIComponent(household)}/members`, { admin: true, body: { profile_id: profile } });
  const remove = (household: string, profile: string) =>
    t.call("DELETE", `${base()}/${encodeURIComponent(household)}/members/${profile}`, { admin: true });
  const get = (household: string, w = ws) => t.call("GET", `${base(w)}/${encodeURIComponent(household)}`, { admin: true });
  const resolve = async (profile: string) => {
    const res = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/resolve`, { admin: true, body: { profile_id: profile } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.status, "resolved", res.text);
    return res.json.profile as Record<string, unknown>;
  };

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    ws = await seedWorkspace(t, { slug: "households" });
    other = await seedWorkspace(t, { slug: "households-other" });
    alice = await profileOf("hh_alice", "alice@hh.example");
    bob = await profileOf("hh_bob", "bob@hh.example");
    carol = await profileOf("hh_carol", "carol@hh.example");
  });
  after(async () => {
    await t.drop();
  });

  it("answers 409 on every household route while the household graph is disabled, and resolves without household fields", async () => {
    for (const res of [await get("fam-1"), await add("fam-1", alice), await remove("fam-1", alice)]) {
      assert.equal(res.status, 409, res.text);
      assert.deepEqual(res.json, { error: "household_graph_disabled" });
    }
    const households = await t.db.execute(sql`SELECT 1 FROM cdp_households WHERE workspace_id = ${ws.workspaceId}::uuid`);
    assert.equal(households.rowCount, 0);
    const profile = await resolve(alice);
    assert.equal("household_id" in profile, false);
    assert.equal("household" in profile, false);
  });

  it("adds members (creating the household once), reads it back, and summarises it on the resolved profile", async () => {
    await policy({ enable_household_graph: true });
    const first = await add("fam-1", alice);
    assert.equal(first.status, 201, first.text);
    assert.equal(first.json.external_id, "fam-1");
    assert.equal(first.json.member_count, 1);
    assert.deepEqual(first.json.members.map((m: { profile_id: string }) => m.profile_id), [alice]);
    const householdId = String(first.json.household_id);

    const again = await add("fam-1", alice.toUpperCase());
    assert.equal(again.status, 200, "adding a member twice changes nothing");
    assert.equal(again.json.member_count, 1);

    const second = await add("fam-1", bob);
    assert.equal(second.status, 201);
    assert.equal(second.json.household_id, householdId);

    const view = await get("fam-1");
    assert.equal(view.status, 200, view.text);
    assert.equal(view.json.member_count, 2);
    assert.deepEqual(view.json.members.map((m: { profile_id: string }) => m.profile_id), [alice, bob]);
    const edges = await t.db.execute(
      sql`SELECT 1 FROM cdp_identity_edges WHERE workspace_id = ${ws.workspaceId}::uuid AND graph_type = 'household' AND id_value_norm = 'fam-1' AND revoked_at IS NULL`,
    );
    assert.equal(edges.rowCount, 1, "the household's identity edge is written once, as an event would write it");

    const resolved = await resolve(alice);
    assert.equal(resolved.household_id, householdId);
    const summary = resolved.household as { household_id: string; external_id: string; member_count: number; members: { profile_id: string }[] };
    assert.equal(summary.household_id, householdId);
    assert.equal(summary.external_id, "fam-1");
    assert.equal(summary.member_count, 2);
    assert.deepEqual(summary.members.map((m) => m.profile_id), [alice, bob]);

    const outsider = await resolve(carol);
    assert.equal(outsider.household_id, null);
    assert.equal(outsider.household, null);
  });

  it("removes a member and reports a missing one", async () => {
    const removed = await remove("fam-1", alice);
    assert.equal(removed.status, 200, removed.text);
    assert.equal(removed.json.member_count, 1);
    assert.deepEqual(removed.json.members.map((m: { profile_id: string }) => m.profile_id), [bob]);
    const again = await remove("fam-1", alice);
    assert.equal(again.status, 404);
    assert.deepEqual(again.json, { error: "member_not_found" });
    assert.equal((await resolve(alice)).household, null);
    assert.equal((await remove("no-such-house", bob)).status, 404);
  });

  it("validates input, refuses unknown, erased and other-workspace profiles, and denylisted household ids", async () => {
    assert.equal((await get("no-such-house")).status, 404);
    assert.equal((await add("fam-1", "not-a-uuid")).status, 400);
    assert.equal((await t.call("POST", `${base()}/fam-1/members`, { admin: true, body: { profile_id: alice, extra: 1 } })).status, 400);
    assert.equal((await get("x".repeat(257))).status, 400);
    assert.equal((await get("anonymous")).status, 400, "a poison id is never a household");

    const unknown = await add("fam-1", randomUUID());
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.json, { error: "profile_not_found" });

    const foreign = await profileOf("hh_foreign", "foreign@hh.example", other);
    assert.deepEqual((await add("fam-1", foreign)).json, { error: "profile_not_found" });
    await policy({ enable_household_graph: true }, other);
    assert.equal((await get("fam-1", other)).status, 404, "another workspace never sees this household");

    const erased = await profileOf("hh_erased", "erased@hh.example");
    await erasePerson(t.deps, ws.workspaceId, { email: "erased@hh.example" }, "hh-test");
    const gone = await add("fam-1", erased);
    assert.equal(gone.status, 410);
    assert.deepEqual(gone.json, { error: "profile_erased" });

    await policy({ denylist_values: ["shared-house"] });
    try {
      const denied = await add("Shared-House", carol);
      assert.equal(denied.status, 400);
      assert.deepEqual(denied.json, { error: "household_id_denylisted" });
    } finally {
      await policy({ denylist_values: [] });
    }
  });

  it("caps the members a resolved profile lists and keeps the full count", async () => {
    const big = await add("fam-big", carol);
    assert.equal(big.status, 201);
    const householdId = String(big.json.household_id);
    const extra = Array.from({ length: RESOLVED_HOUSEHOLD_MEMBERS + 1 }, () => randomUUID());
    await t.db.execute(sql`INSERT INTO cdp_profiles (workspace_id, profile_id) SELECT ${ws.workspaceId}::uuid, unnest(${sql.param(extra)}::uuid[])`);
    await t.db.execute(sql`INSERT INTO cdp_household_memberships (workspace_id, household_id, profile_id, linked_at)
      SELECT ${ws.workspaceId}::uuid, ${householdId}::uuid, unnest(${sql.param(extra)}::uuid[]), now() + interval '1 minute'`);
    const summary = (await resolve(carol)).household as { member_count: number; members: { profile_id: string }[] };
    assert.equal(summary.member_count, RESOLVED_HOUSEHOLD_MEMBERS + 2);
    assert.equal(summary.members.length, RESOLVED_HOUSEHOLD_MEMBERS);
    assert.equal(summary.members[0]!.profile_id, carol, "the oldest link comes first");
  });

  it("hides household fields again once the graph is disabled", async () => {
    await policy({ enable_household_graph: false });
    assert.equal((await get("fam-1")).status, 409);
    const profile = await resolve(bob);
    assert.equal("household_id" in profile, false);
    assert.equal("household" in profile, false);
  });
});
