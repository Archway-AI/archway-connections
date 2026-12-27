// Profile & Decisioning API: migration 0028, privacy firewall, journey holdouts, cache + ETag, invalidation, public auth, and FORCE RLS.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { pickRandomSplitArm } from "@archwayai/connections-cdp";
import type { JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { createApp } from "../src/app.ts";
import { HttpCampaignsChannelActionPort } from "../src/cdp/campaigns-channel-port.ts";
import { DecisionCache, HOLDOUTS_SQL, scrubRawPii } from "../src/cdp/decision-api.ts";
import { PROFILE_RESOLVE_SQL } from "../src/cdp/profile-resolve.ts";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { createDb, runCdpMigrations, runMigrations } from "../src/db/client.ts";
import type { Deps } from "../src/deps.ts";
import { eraseOrders, erasureHashOf } from "../src/lifecycle.ts";
import { ADMIN_KEY, SECRET_KEY, createTestApp, createTestDb, fixtureCredentials, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";
import { rewindConnectionsTables } from "./upgrade-fixture.ts";

const sha256Hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const INDEX = "cdp_identities_lower_uuid_ix";
const RUNS_INDEX = "journey_runs_workspace_profile_ix";
const STEPS_INDEX = "journey_run_steps_workspace_run_split_ix";
const JOURNAL = JSON.parse(readFileSync(new URL("../migrations/meta/_journal.json", import.meta.url), "utf8")) as {
  entries: { idx: number; when: number; tag: string }[];
};
const MIGRATION_0027_SQL = readFileSync(new URL("../migrations/0027_cdp_campaigns_parity.sql", import.meta.url), "utf8");

type PlanNode = { "Node Type": string; "Index Name"?: string; Plans?: PlanNode[] };
const planNodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(planNodes)];

async function indexDef(pool: pg.Pool, name: string = INDEX): Promise<string | undefined> {
  const res = await pool.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1", [name]);
  return res.rows[0]?.indexdef;
}

async function rlsState(pool: pg.Pool): Promise<{ rls: number; forced: number }> {
  const res = await pool.query<{ rls: number; forced: number }>(`
    SELECT count(*) FILTER (WHERE c.relrowsecurity)::int AS rls,
           count(*) FILTER (WHERE c.relrowsecurity AND c.relforcerowsecurity)::int AS forced
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`);
  return res.rows[0]!;
}

function assertIndexShape(def: string | undefined): void {
  assert.ok(def, `${INDEX} must exist`);
  assert.match(def, /\(workspace_id, id_type, id_value_norm COLLATE (?:public\.)?archway_ci\)/);
  assert.match(def, /WHERE \(id_type = ANY \(ARRAY\['customer_id'::text, 'external_id'::text\]\)\)/);
}

describe("migration 0028_cdp_identities_lower_uuid_idx", () => {
  it("is journaled after 0027_cdp_campaigns_parity with a strictly later timestamp", () => {
    const e27 = JOURNAL.entries.find((e) => e.tag === "0027_cdp_campaigns_parity")!;
    const e28 = JOURNAL.entries.find((e) => e.tag === "0028_cdp_identities_lower_uuid_idx");
    const e29 = JOURNAL.entries.find((e) => e.tag === "0029_frequency_caps_and_stripe_idx");
    assert.ok(e27);
    assert.ok(e28);
    assert.ok(e29);
    assert.equal(e28.idx, 23);
    assert.equal(e28.when, 1798344000000);
    assert.ok(e28.when > e27.when);
    assert.ok(e29.when > e28.when);
    const e30 = JOURNAL.entries.find((e) => e.tag === "0030_creator_codes");
    const e31 = JOURNAL.entries.find((e) => e.tag === "0031_attribution_links_key");
    assert.ok(e30);
    assert.ok(e31);
    assert.equal(e30.idx, 25);
    assert.equal(e31.idx, 26);
    assert.equal(e31.when, 1798516800001);
    assert.ok(e30.when > e29.when);
    assert.ok(e31.when > e30.when);
    const after = JOURNAL.entries.slice(JOURNAL.entries.indexOf(e31) + 1);
    assert.deepEqual(after.slice(0, 2).map(e => e.tag), ["0032_retl_dependencies", "0033_contract_review"]);
    let prior = e31;
    for (const entry of after) {
      assert.equal(entry.idx, prior.idx + 1);
      assert.ok(entry.when > prior.when);
      prior = entry;
    }
  });

  it("creates the indexes on a fresh CDP database and on upgrade from main's 0027_cdp_campaigns_parity, keeping every RLS table FORCE RLS", async (ctx) => {
    const t = await createTestDb({ cdpEnabled: true });
    ctx.after(() => t.drop());
    assertIndexShape(await indexDef(t.pool));
    assert.ok(await indexDef(t.pool, RUNS_INDEX), `${RUNS_INDEX} must exist`);
    assert.ok(await indexDef(t.pool, STEPS_INDEX), `${STEPS_INDEX} must exist`);
    const fresh = await rlsState(t.pool);
    assert.ok(fresh.rls >= 70, `expected at least 70 RLS tables (including 0027 W0-D tables), got ${fresh.rls}`);
    assert.equal(fresh.forced, fresh.rls);

    await rewindConnectionsTables(t);
    assert.equal(await indexDef(t.pool, "tracking_plan_review_ix"), undefined);
    assert.equal(await indexDef(t.pool, "retl_syncs_dependency_ix"), undefined);
    await t.pool.query(`DROP INDEX ${INDEX}`);
    await t.pool.query(`DROP INDEX ${RUNS_INDEX}`);
    await t.pool.query(`DROP INDEX ${STEPS_INDEX}`);
    await t.pool.query("DROP COLLATION IF EXISTS public.archway_ci");
    for (const stmt of MIGRATION_0027_SQL.split("--> statement-breakpoint")) if (stmt.trim()) await t.pool.query(stmt);
    await t.pool.query("DELETE FROM drizzle.__drizzle_migrations WHERE created_at >= $1", [1798344000000]);
    assert.equal(await indexDef(t.pool), undefined);
    const hasCustomObjects = await t.pool.query<{ t: string | null }>("SELECT to_regclass('public.cdp_custom_object_types')::text AS t");
    assert.equal(hasCustomObjects.rows[0]!.t, "cdp_custom_object_types");

    await runMigrations(t.runtimeDb);
    assertIndexShape(await indexDef(t.pool));
    assert.ok(await indexDef(t.pool, RUNS_INDEX), `${RUNS_INDEX} must be restored on upgrade from 0027`);
    assert.ok(await indexDef(t.pool, STEPS_INDEX), `${STEPS_INDEX} must be restored on upgrade from 0027`);
    assert.ok(await indexDef(t.pool, "tracking_plan_review_ix"));
    assert.ok(await indexDef(t.pool, "retl_syncs_dependency_ix"));
    const upgraded = await rlsState(t.pool);
    assert.deepEqual(upgraded, fresh);
    const applied = await t.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations");
    assert.equal(applied.rows[0]!.n, JOURNAL.entries.length);
  });

  it("migrates a core-only database cleanly and creates the index when CDP is installed later", async (ctx) => {
    const t = await createTestDb({ cdpEnabled: false });
    ctx.after(() => t.drop());
    const applied = await t.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations");
    assert.equal(applied.rows[0]!.n, JOURNAL.entries.length);
    assert.equal(await indexDef(t.pool), undefined);

    await runCdpMigrations(t.runtimeDb);
    assertIndexShape(await indexDef(t.pool));
    assert.ok(await indexDef(t.pool, RUNS_INDEX), `${RUNS_INDEX} must exist after deferred CDP install`);
    assert.ok(await indexDef(t.pool, STEPS_INDEX), `${STEPS_INDEX} must exist after deferred CDP install`);
    const state = await rlsState(t.pool);
    assert.equal(state.forced, state.rls);
  });
});

describe("DecisionCache", () => {
  it("evicts the least recently used entry, expires by TTL, and refuses stale generations and reads inside the settle window", () => {
    let now = 100_000;
    const cache = new DecisionCache({ maxEntries: 2, ttlMs: 1_000, settleMs: 500, clock: () => now });
    const entry = (id: string) => ({
      state: { status: "resolved" as const, profile_id: id, matched_by: { id_type: "profile_id" as const, id_value_norm: id } },
      etag: `"${id}"`,
      tombstoneHashes: [],
    });
    const ws = "ws";
    cache.set(ws, cache.token(ws), now, "a", entry("a"));
    cache.set(ws, cache.token(ws), now, "b", entry("b"));
    assert.ok(cache.get("a"));
    cache.set(ws, cache.token(ws), now, "c", entry("c"));
    assert.equal(cache.size, 2);
    assert.equal(cache.get("b"), undefined, "b was least recently used");
    assert.ok(cache.get("a"));

    now += 1_001;
    assert.equal(cache.get("a"), undefined, "expired");

    const before = cache.token(ws);
    const startedAt = now;
    cache.invalidate(ws);
    cache.set(ws, before, startedAt, "d", entry("d"));
    assert.equal(cache.get("d"), undefined, "a read that began before the invalidation is not stored");
    cache.set(ws, cache.token(ws), now + 100, "e", entry("e"));
    assert.equal(cache.get("e"), undefined, "a read inside the settle window is not stored");
    now += 600;
    cache.set(ws, cache.token(ws), now, "f", entry("f"));
    assert.ok(cache.get("f"));
    cache.invalidate();
    assert.equal(cache.size, 0);
  });
});

describe("Profile & Decisioning API", () => {
  const clock = new Date("2026-12-20T12:00:00.000Z");
  let t: TestApp;
  let a: Awaited<ReturnType<typeof seedWorkspace>>;
  let b: Awaited<ReturnType<typeof seedWorkspace>>;
  let profileA: string;
  let profileB: string;
  let audienceId: string;
  let journeyId: string;
  const splitNode: Extract<JourneyGraph["nodes"][number], { type: "random_split" }> = {
    id: "split_exp",
    type: "random_split",
    salt: "decision_salt_v1",
    arms: [
      { key: "control", weightPct: 50, isHoldout: true, next: null },
      { key: "variant", weightPct: 50, isHoldout: false, next: null },
    ],
  };
  const email = "Ada.Decision@Example.test";
  const phone = "+1 (512) 555-0142";
  const decide = (slug: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    t.call("POST", `/admin/v1/workspaces/${slug}/cdp/profiles/decision`, { admin: true, body, headers });

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => clock });
    a = await seedWorkspace(t, { slug: "decision-a", scope: "marketing" });
    b = await seedWorkspace(t, { slug: "decision-b", scope: "marketing" });
    const base = `/admin/v1/workspaces/${a.slug}/cdp`;

    const created = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        customer_id: "dec_cust_1",
        email,
        phone,
        attributes: {
          first_name: "Ada",
          country: "US",
          tier: "platinum",
          ssn_last4: "4321",
          raw_email: "ada.decision@example.test",
          email: "ada.decision@example.test",
          phone: "15125550142",
        },
        consent: [
          { channel: "email", purpose: "marketing", status: "subscribed", effective_at: "2026-12-01T00:00:00.000Z" },
          { channel: "sms", purpose: "marketing", status: "unsubscribed", effective_at: "2026-12-01T00:00:00.000Z" },
        ],
      },
    });
    assert.equal(created.status, 201, created.text);
    profileA = created.json.profile_id;

    await t.db.execute(sql`
      INSERT INTO commerce_orders (workspace_id, order_id, profile_id, status, currency, total_minor, created_at)
      VALUES (${a.workspaceId}::uuid, 'dec_ord_1', ${profileA}::uuid, 'paid', 'USD', 9000, '2026-10-01T14:00:00Z'),
             (${a.workspaceId}::uuid, 'dec_ord_2', ${profileA}::uuid, 'paid', 'USD', 11000, '2026-12-10T14:00:00Z')`);
    const scores = await t.call("POST", `${base}/scores/compute`, { admin: true, body: { asOf: clock.toISOString(), currency: "USD" } });
    assert.equal(scores.status, 200, scores.text);

    const audience = await t.call("POST", `${base}/audiences`, {
      admin: true,
      body: {
        name: "US Platinum",
        ir: {
          version: "audience-ir/1",
          workspaceId: a.workspaceId,
          parentModel: "customers",
          root: { kind: "group", op: "and", children: [
            { kind: "property", property: "country", op: "eq", value: "US" },
            { kind: "property", property: "tier", op: "eq", value: "platinum" },
          ] },
        },
      },
    });
    assert.equal(audience.status, 201, audience.text);
    audienceId = audience.json.audience_id;
    const mat = await t.call("POST", `${base}/materialize`, { admin: true, body: { emit_cohort_events: false } });
    assert.equal(mat.status, 200, mat.text);

    // A real journey: the trigger event enrolls the profile and the worker assigns its random_split arm.
    journeyId = randomUUID();
    const graph: JourneyGraph = {
      journeyId,
      versionId: randomUUID(),
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "decision_started", next: "split_exp" },
        splitNode,
      ],
    };
    const journey = await t.call("POST", `${base}/journeys`, {
      admin: true,
      body: { journey_id: journeyId, name: "Decision Holdout", status: "active", graph },
    });
    assert.equal(journey.status, 201, journey.text);
    const trigger = await t.call("POST", "/v1/track", {
      key: a.writeKey,
      body: { event_id: "ev_decision_start", event_name: "decision_started", occurred_at: clock.toISOString(), identity: { user_id: "dec_cust_1" }, consent: { scope: "marketing" } },
    });
    assert.equal(trigger.status, 202, trigger.text);
    const cycle = await runJourneyWorkerCycle(t.deps, { workerId: "jw-decision", channelPort: new HttpCampaignsChannelActionPort({ db: t.deps.db, now: () => clock }) });
    assert.equal(cycle.completed, 1);

    const other = await t.call("POST", `/admin/v1/workspaces/${b.slug}/cdp/profiles`, {
      admin: true,
      body: { customer_id: "dec_cust_1", attributes: { country: "CA", tier: "bronze" } },
    });
    assert.equal(other.status, 201, other.text);
    profileB = other.json.profile_id;
  });

  after(() => t.drop());

  it("returns traits, audiences, scores, the real journey holdout arm and consent, and honors fields and trait_keys", async () => {
    const res = await decide(a.slug, { customer_id: "dec_cust_1" });
    assert.equal(res.status, 200, res.text);
    const body = res.json;
    assert.deepEqual(Object.keys(body).sort(), ["as_of", "audiences", "cache", "consent", "holdouts", "matched_by", "profile_id", "scores", "status", "traits"]);
    assert.equal(body.status, "resolved");
    assert.equal(body.as_of, clock.toISOString());
    assert.equal(body.profile_id, profileA);
    assert.deepEqual(body.matched_by, { id_type: "customer_id", id_value_norm: "dec_cust_1" });
    assert.deepEqual(body.traits, { first_name: "Ada", country: "US", tier: "platinum" });
    assert.deepEqual(body.audiences, [{ audience_id: audienceId, name: "US Platinum" }]);
    assert.equal(body.scores.engagement_status, "active");
    assert.ok(Number(body.scores.predicted_clv_365d) > 0);
    assert.deepEqual(body.consent, { "email:marketing": "subscribed", "sms:marketing": "unsubscribed" });

    const expected = pickRandomSplitArm(splitNode, profileA);
    const step = await t.db.execute<{ executed_at: Date }>(sql`
      SELECT s.executed_at FROM journey_run_steps s JOIN journey_runs r ON r.workspace_id = s.workspace_id AND r.run_id = s.run_id
      WHERE r.workspace_id = ${a.workspaceId}::uuid AND r.journey_id = ${journeyId}::uuid AND s.outcome = 'random_split'`);
    assert.equal(step.rows.length, 1);
    assert.deepEqual(body.holdouts, [{
      journey_id: journeyId,
      split_node_id: "split_exp",
      arm: expected.key,
      is_holdout: expected.isHoldout,
      assigned_at: new Date(step.rows[0]!.executed_at).toISOString(),
    }]);

    // The resolve endpoint and the decision agree on scores.
    const resolved = await t.call("POST", `/admin/v1/workspaces/${a.slug}/cdp/profiles/resolve`, { admin: true, body: { customer_id: "dec_cust_1" } });
    assert.deepEqual(body.scores, resolved.json.profile.scores);

    const narrow = await decide(a.slug, { customer_id: "dec_cust_1", fields: ["traits"], trait_keys: ["tier", "missing_key", "tier"] });
    assert.equal(narrow.status, 200, narrow.text);
    assert.deepEqual(Object.keys(narrow.json).sort(), ["as_of", "cache", "matched_by", "profile_id", "status", "traits"]);
    assert.deepEqual(narrow.json.traits, { tier: "platinum" });

    const holdoutsOnly = await decide(a.slug, { profile_id: profileA.toUpperCase(), fields: ["holdouts"] });
    assert.deepEqual(holdoutsOnly.json.holdouts, body.holdouts);
    assert.deepEqual(holdoutsOnly.json.matched_by, { id_type: "profile_id", id_value_norm: profileA });

    // Only active journeys count.
    await t.db.execute(sql`UPDATE journeys SET status = 'paused' WHERE workspace_id = ${a.workspaceId}::uuid AND journey_id = ${journeyId}::uuid`);
    const paused = await decide(a.slug, { profile_id: profileA, fields: ["holdouts"], bypass_cache: true });
    assert.deepEqual(paused.json.holdouts, []);
    await t.db.execute(sql`UPDATE journeys SET status = 'active' WHERE workspace_id = ${a.workspaceId}::uuid AND journey_id = ${journeyId}::uuid`);
  });

  it("never returns raw email, phone or the identity list, even when the request carries them", async () => {
    const byEmail = await decide(a.slug, { email: `  ${email.toUpperCase()}  ` });
    assert.equal(byEmail.status, 200, byEmail.text);
    assert.equal(byEmail.json.profile_id, profileA);
    assert.deepEqual(byEmail.json.matched_by, { id_type: "email_hash", id_value_norm: sha256Hex(email.toLowerCase()) });
    const byPhone = await decide(a.slug, { phone, email });
    assert.equal(byPhone.json.profile_id, profileA);
    for (const res of [byEmail, byPhone]) {
      assert.equal("identities" in res.json, false);
      assert.doesNotMatch(res.text, /@|ada\.decision|5125550142|555-0142/i);
      assert.equal("email" in res.json.traits, false);
      assert.equal("phone" in res.json.traits, false);
      assert.equal("raw_email" in res.json.traits, false);
      assert.equal("ssn_last4" in res.json.traits, false);
    }

    // A Data Graph that allows raw contact columns for personalization still cannot push them through the Decision API.
    const g = await seedWorkspace(t, { slug: "decision-graph", scope: "marketing" });
    const col = (name: string, valueType: string, sensitivity: string) => ({ name, valueType, sensitivity, allowed_uses: ["segmentation", "personalization"] });
    const put = await t.call("PUT", `/admin/v1/workspaces/${g.slug}/cdp/data-graph`, {
      admin: true,
      body: { graph: { parentModel: "person", models: { person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: {
          profile_id: col("profile_id", "uuid", "public"),
          nickname: col("nickname", "string", "public"),
          email: col("email", "string", "pii"),
          mobile_phone: col("mobile_phone", "string", "pii"),
          telephone: col("telephone", "string", "pii"),
          ip_address: col("ip_address", "string", "internal"),
          contact_line: col("contact_line", "string", "pii"),
          email_opt_in: col("email_opt_in", "boolean", "public"),
        },
      } } } },
    });
    assert.equal(put.status, 200, put.text);
    const gp = await t.call("POST", `/admin/v1/workspaces/${g.slug}/cdp/profiles`, {
      admin: true,
      body: { customer_id: "graph_1", attributes: { nickname: "Ace", email: "ace@example.test", mobile_phone: "15125550000", telephone: "15125550001", ip_address: "203.0.113.7", contact_line: "write to ace@example.test", email_opt_in: true } },
    });
    assert.equal(gp.status, 201, gp.text);
    const viaResolve = await t.call("POST", `/admin/v1/workspaces/${g.slug}/cdp/profiles/resolve`, { admin: true, body: { customer_id: "graph_1" } });
    assert.equal(viaResolve.json.profile.attributes.email, "ace@example.test", "the graph itself allows the column");
    const viaDecision = await decide(g.slug, { customer_id: "graph_1", fields: ["traits"] });
    assert.deepEqual(viaDecision.json.traits, { nickname: "Ace", email_opt_in: true });
    assert.doesNotMatch(viaDecision.text, /@|203\.0\.113\.7|15125550000|15125550001/);
    assert.deepEqual(
      scrubRawPii({ nickname: "Ace", phoneNumber: "15125550002", mobileNumber: "15125550003", metadata: { homePhone: "15125550004", workEmail: "ace@example.test", tier: "gold" } }),
      { keep: true, value: { nickname: "Ace", metadata: { tier: "gold" } } },
    );
  });

  it("validates the request and never caches not_found", async () => {
    for (const body of [
      {},
      { fields: ["traits"] },
      { customer_id: "x", trait_keys: ["__proto__"] },
      { customer_id: "x", trait_keys: ["constructor"] },
      { customer_id: "x", trait_keys: Array.from({ length: 51 }, (_, i) => `k${i}`) },
      { customer_id: "x", fields: ["identities"] },
      { customer_id: "x\u0000y" },
      { customer_id: "x", include_events: true },
    ]) {
      const res = await decide(a.slug, body);
      assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.text}`);
      assert.equal(res.json.error, "invalid_body");
    }
    for (let i = 0; i < 2; i++) {
      const missing = await decide(a.slug, { email: "nobody@example.test" });
      assert.equal(missing.status, 200);
      assert.deepEqual(missing.json, { status: "not_found", as_of: clock.toISOString() });
      assert.equal(missing.headers.get("x-decision-cache"), "MISS");
    }
  });

  it("serves a second read from the workspace cache, answers If-None-Match with 304, and honors bypass_cache", async () => {
    const req = { customer_id: "dec_cust_1", fields: ["consent", "audiences", "traits"] };
    const first = await decide(a.slug, req);
    assert.equal(first.headers.get("x-decision-cache"), "MISS");
    assert.equal(first.json.cache.hit, false);
    const etag = first.headers.get("etag")!;
    assert.match(etag, /^"[0-9a-f]{32}"$/);
    // Every admin response keeps the console's `private, no-store`. The public route below carries `max-age=10`.
    assert.equal(first.headers.get("cache-control"), "private, no-store");
    assert.match(first.headers.get("vary") ?? "", /Authorization/i);

    const second = await decide(a.slug, { fields: ["traits", "audiences", "consent"], customer_id: "dec_cust_1" });
    assert.equal(second.headers.get("x-decision-cache"), "HIT");
    assert.equal(second.json.cache.hit, true);
    assert.equal(second.headers.get("etag"), etag, "the ETag ignores cache.hit and as_of");
    const { cache: _c1, ...firstState } = first.json;
    const { cache: _c2, ...secondState } = second.json;
    assert.deepEqual(secondState, firstState);

    const notModified = await decide(a.slug, req, { "if-none-match": `W/"0000", ${etag}` });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.text, "");
    assert.equal(notModified.headers.get("etag"), etag);
    assert.equal(notModified.headers.get("x-decision-cache"), "HIT");

    const stale = await decide(a.slug, req, { "if-none-match": '"00000000000000000000000000000000"' });
    assert.equal(stale.status, 200);

    const bypass = await decide(a.slug, { ...req, bypass_cache: true });
    assert.equal(bypass.headers.get("x-decision-cache"), "MISS");
    assert.equal(bypass.headers.get("etag"), etag);

    // Same identifier in another workspace: never the other workspace's cached profile.
    const other = await decide(b.slug, req);
    assert.equal(other.json.profile_id, profileB);
    assert.deepEqual(other.json.traits, { country: "CA", tier: "bronze" });
    assert.notEqual(other.headers.get("etag"), etag);
  });

  it("drops cached decisions at once after the erasure of an order", async () => {
    const w = await seedWorkspace(t, { slug: "decision-order-erasure", scope: "marketing" });
    const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, { admin: true, body: { customer_id: "or_cust" } });
    assert.equal(created.status, 201, created.text);
    const cached = async () => (await decide(w.slug, { customer_id: "or_cust" })).headers.get("x-decision-cache");
    assert.deepEqual([await cached(), await cached()], ["MISS", "HIT"]);
    await eraseOrders(t.deps, w.workspaceId, ["order_1"]);
    assert.equal(await cached(), "MISS");
  });

  it("drops cached decisions at once after a consent withdrawal and after an erasure", async () => {
    const w = await seedWorkspace(t, { slug: "decision-invalidate", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;
    for (const customer of ["wd_cust", "er_cust"]) {
      const res = await t.call("POST", `${base}/profiles`, {
        admin: true,
        body: { customer_id: customer, email: `${customer}@example.test`, consent: [{ channel: "email", purpose: "marketing", status: "subscribed", effective_at: "2026-12-01T00:00:00.000Z" }] },
      });
      assert.equal(res.status, 201, res.text);
    }
    const warm = async (customer: string) => {
      assert.equal((await decide(w.slug, { customer_id: customer })).headers.get("x-decision-cache"), "MISS");
      const hit = await decide(w.slug, { customer_id: customer });
      assert.equal(hit.headers.get("x-decision-cache"), "HIT");
      return hit;
    };
    const wdHit = await warm("wd_cust");
    assert.equal(wdHit.json.consent["email:marketing"], "subscribed");
    const erHit = await warm("er_cust");
    const erProfile = erHit.json.profile_id;

    const withdrawal = await t.call("POST", "/v1/batch", {
      key: w.writeKey,
      body: { batch: [{ event_id: "ev_withdraw_0001", event_name: "page_view", occurred_at: clock.toISOString(), identity: { user_id: "wd_cust" }, consent: { scope: "denied" } }] },
    });
    assert.equal(withdrawal.status, 202, withdrawal.text);
    const afterWithdrawal = await decide(w.slug, { customer_id: "wd_cust" });
    assert.equal(afterWithdrawal.headers.get("x-decision-cache"), "MISS");
    assert.equal(afterWithdrawal.json.consent["email:marketing"], "unsubscribed");
    assert.notEqual(afterWithdrawal.headers.get("etag"), wdHit.headers.get("etag"));

    const erase = await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, { admin: true, body: { user_id: "er_cust" } });
    assert.equal(erase.status, 200, erase.text);
    for (let i = 0; i < 2; i++) {
      const erased = await decide(w.slug, { customer_id: "er_cust" });
      assert.equal(erased.status, 200);
      // The erasure deleted the identities, so the lookup is refused by its input tombstone and names no profile.
      assert.deepEqual(erased.json, { status: "erased", as_of: clock.toISOString(), profile_id: null });
      assert.doesNotMatch(erased.text, new RegExp(erProfile));
      assert.equal(erased.headers.get("x-decision-cache"), "MISS");
    }

    // PR #54 batch profile upsert and confirm-doi invalidate the Decision API cache immediately without a settle freeze,
    // and custom object records linked to a profile never leak onto Decision API responses.
    const wb = await seedWorkspace(t, { slug: "decision-batch-doi", scope: "marketing" });
    const baseB = `/admin/v1/workspaces/${wb.slug}/cdp`;
    const doiCreated = await t.call("POST", `${baseB}/profiles`, {
      admin: true,
      body: {
        customer_id: "doi_cust",
        email: "doi@example.test",
        attributes: { tier: "silver" },
        consent: [{ channel: "email", purpose: "marketing", status: "pending_double_opt_in", effective_at: "2026-12-01T00:00:00.000Z" }],
      },
    });
    assert.equal(doiCreated.status, 201, doiCreated.text);
    const doiProfileId = doiCreated.json.profile_id as string;
    assert.equal((await decide(wb.slug, { customer_id: "doi_cust" })).headers.get("x-decision-cache"), "MISS");
    const warmDoi = await decide(wb.slug, { customer_id: "doi_cust" });
    assert.equal(warmDoi.headers.get("x-decision-cache"), "HIT");
    assert.equal(warmDoi.json.consent["email:marketing"], "pending_double_opt_in");
    assert.equal(warmDoi.json.traits.tier, "silver");

    const batchUpsert = await t.call("POST", `${baseB}/profiles/batch`, {
      admin: true,
      body: { profiles: [{ profile_id: doiProfileId, customer_id: "doi_cust", attributes: { tier: "gold" } }] },
    });
    assert.equal(batchUpsert.status, 200, batchUpsert.text);
    const afterBatch = await decide(wb.slug, { customer_id: "doi_cust" });
    assert.equal(afterBatch.headers.get("x-decision-cache"), "MISS");
    assert.equal(afterBatch.json.traits.tier, "gold");
    assert.equal((await decide(wb.slug, { customer_id: "doi_cust" })).headers.get("x-decision-cache"), "HIT");

    const confirmed = await t.call("POST", `${baseB}/profiles/${doiProfileId}/consent/confirm-doi`, {
      admin: true,
      body: { channel: "email", purpose: "marketing" },
    });
    assert.equal(confirmed.status, 201, confirmed.text);
    const afterDoi = await decide(wb.slug, { customer_id: "doi_cust" });
    assert.equal(afterDoi.headers.get("x-decision-cache"), "MISS");
    assert.equal(afterDoi.json.consent["email:marketing"], "subscribed");
    assert.equal("objects" in afterDoi.json, false);

    // Seed a real linked custom-object record: /cdp/profiles/resolve returns it, while Decision API omits it and skips scanning it.
    const petTypeId = randomUUID();
    await t.pool.query(
      "INSERT INTO cdp_custom_object_types (workspace_id, object_type_id, slug, name) VALUES ($1, $2, 'pets', 'Pets')",
      [wb.workspaceId, petTypeId],
    );
    await t.pool.query(
      "INSERT INTO cdp_custom_object_records (workspace_id, object_type_id, record_id, profile_id, attributes) VALUES ($1, $2, 'pet-1', $3, $4::jsonb)",
      [wb.workspaceId, petTypeId, doiProfileId, JSON.stringify({ pet_name: "Mochi", species: "dog" })],
    );
    const resolvedWithObj = await t.call("POST", `${baseB}/profiles/resolve`, { admin: true, body: { customer_id: "doi_cust" } });
    assert.equal(resolvedWithObj.status, 200, resolvedWithObj.text);
    assert.equal(resolvedWithObj.json.profile.objects.pets[0].attributes.pet_name, "Mochi");
    const decisionWithSeededObj = await decide(wb.slug, { customer_id: "doi_cust", bypass_cache: true });
    assert.equal(decisionWithSeededObj.status, 200);
    assert.equal("objects" in decisionWithSeededObj.json, false);
    assert.doesNotMatch(decisionWithSeededObj.text, /Mochi/);

    // PATCH, admin consent write, endpoint suppression, and profile merge invalidate Decision API cache immediately ({ settle: false }).
    // Cache is already warm from `afterDoi` (`bypass_cache: true` above bypassed without evicting).
    assert.equal((await decide(wb.slug, { customer_id: "doi_cust" })).headers.get("x-decision-cache"), "HIT");
    const patched = await t.call("PATCH", `${baseB}/profiles/${doiProfileId}`, {
      admin: true,
      body: { ops: [{ op: "set", key: "tier", value: "diamond" }] },
    });
    assert.equal(patched.status, 200, patched.text);
    const afterPatch = await decide(wb.slug, { customer_id: "doi_cust" });
    assert.equal(afterPatch.headers.get("x-decision-cache"), "MISS");
    assert.equal(afterPatch.json.traits.tier, "diamond");
    assert.equal((await decide(wb.slug, { customer_id: "doi_cust" })).headers.get("x-decision-cache"), "HIT");

    const adminConsent = await t.call("POST", `${baseB}/profiles/${doiProfileId}/consent`, {
      admin: true,
      body: { channel: "email", purpose: "marketing", status: "unsubscribed" },
    });
    assert.equal(adminConsent.status, 201, adminConsent.text);
    const afterAdminConsent = await decide(wb.slug, { customer_id: "doi_cust" });
    assert.equal(afterAdminConsent.headers.get("x-decision-cache"), "MISS");
    assert.equal(afterAdminConsent.json.consent["email:marketing"], "unsubscribed");
    assert.equal((await decide(wb.slug, { customer_id: "doi_cust" })).headers.get("x-decision-cache"), "HIT");

    const epWrite = await t.call("POST", `${baseB}/profiles/${doiProfileId}/endpoints`, {
      admin: true,
      body: { channel: "email", address_or_token: "doi@example.test", status: "suppressed" },
    });
    assert.equal(epWrite.status, 201, epWrite.text);
    const afterEp = await decide(wb.slug, { customer_id: "doi_cust" });
    assert.equal(afterEp.headers.get("x-decision-cache"), "MISS");
    assert.equal(afterEp.json.consent["email:marketing"], "suppressed");
    assert.equal((await decide(wb.slug, { customer_id: "doi_cust" })).headers.get("x-decision-cache"), "HIT");

    const dupCreated = await t.call("POST", `${baseB}/profiles`, { admin: true, body: { customer_id: "doi_dup", attributes: { tier: "bronze" } } });
    assert.equal(dupCreated.status, 201, dupCreated.text);
    assert.equal((await decide(wb.slug, { customer_id: "doi_dup" })).headers.get("x-decision-cache"), "MISS");
    assert.equal((await decide(wb.slug, { customer_id: "doi_dup" })).headers.get("x-decision-cache"), "HIT");
    const merged = await t.call("POST", `${baseB}/profiles/merge`, {
      admin: true,
      body: { from_profile_id: dupCreated.json.profile_id, to_profile_id: doiProfileId },
    });
    assert.equal(merged.status, 201, merged.text);
    const afterMerge = await decide(wb.slug, { customer_id: "doi_dup" });
    assert.equal(afterMerge.headers.get("x-decision-cache"), "MISS");
    assert.equal(afterMerge.json.profile_id, doiProfileId);

    // Event-path channel projection opt-out (message_unsubscribed) invalidates the Decision API cache immediately.
    const wOpt = await seedWorkspace(t, { slug: "decision-event-optout", scope: "marketing" });
    const optProfile = await t.call("POST", `/admin/v1/workspaces/${wOpt.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "opt_cust",
        email: "opt@example.test",
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed", effective_at: "2026-12-01T00:00:00.000Z" }],
      },
    });
    assert.equal(optProfile.status, 201, optProfile.text);
    assert.equal((await decide(wOpt.slug, { customer_id: "opt_cust" })).headers.get("x-decision-cache"), "MISS");
    const warmOpt = await decide(wOpt.slug, { customer_id: "opt_cust" });
    assert.equal(warmOpt.headers.get("x-decision-cache"), "HIT");
    assert.equal(warmOpt.json.consent["email:marketing"], "subscribed");
    const unsubEvent = await t.call("POST", "/v1/batch", {
      key: wOpt.writeKey,
      body: {
        batch: [{
          event_id: "ev_unsub_0001",
          event_name: "message_unsubscribed",
          occurred_at: clock.toISOString(),
          identity: { user_id: "opt_cust" },
          consent: { scope: "marketing" },
          properties: { channel: "email" },
        }],
      },
    });
    assert.equal(unsubEvent.status, 202, unsubEvent.text);
    const afterUnsub = await decide(wOpt.slug, { customer_id: "opt_cust" });
    assert.equal(afterUnsub.headers.get("x-decision-cache"), "MISS");
    assert.equal(afterUnsub.json.consent["email:marketing"], "unsubscribed");

    // Legacy bare 10-digit phone hash lookup + cross-process erasure refusal on Decision API.
    const wPhone = await seedWorkspace(t, { slug: "decision-legacy-phone", scope: "marketing" });
    const legacyProfile = await t.call("POST", `/admin/v1/workspaces/${wPhone.slug}/cdp/profiles`, {
      admin: true,
      body: { customer_id: "legacy_phone_cust", attributes: { tier: "gold" } },
    });
    assert.equal(legacyProfile.status, 201, legacyProfile.text);
    const legacyPid = legacyProfile.json.profile_id as string;
    const legacyTenDigitHash = sha256Hex("4155550199");
    await t.pool.query(
      "INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES ($1, 'phone_hash', $2, $3, 30)",
      [wPhone.workspaceId, legacyTenDigitHash, legacyPid],
    );
    const firstPhone = await decide(wPhone.slug, { phone: "+1 (415) 555-0199" });
    assert.equal(firstPhone.status, 200);
    assert.equal(firstPhone.headers.get("x-decision-cache"), "MISS");
    assert.equal(firstPhone.json.status, "resolved");
    assert.equal(firstPhone.json.profile_id, legacyPid);
    assert.equal(firstPhone.json.matched_by.id_type, "phone_hash");
    assert.equal(firstPhone.json.matched_by.id_value_norm, legacyTenDigitHash);
    assert.equal((await decide(wPhone.slug, { phone: "+1 (415) 555-0199" })).headers.get("x-decision-cache"), "HIT");
    // Another process writes an erasure tombstone under the legacy bare 10-digit phone hash.
    await t.db.execute(sql`INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id)
      VALUES (${wPhone.workspaceId}::uuid, ${erasureHashOf(`ph:${legacyTenDigitHash}`)}, 'other-process-legacy-phone')`);
    const erasedPhone = await decide(wPhone.slug, { phone: "+1 (415) 555-0199" });
    assert.equal(erasedPhone.status, 200);
    assert.equal(erasedPhone.json.status, "erased");
    assert.equal(erasedPhone.headers.get("x-decision-cache"), "MISS");
  });

  it("refuses a cached decision once a tombstone exists, also when another process wrote it", async () => {
    const w = await seedWorkspace(t, { slug: "decision-tombstone", scope: "marketing" });
    const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, { admin: true, body: { customer_id: "ts_cust", attributes: { tier: "gold" } } });
    assert.equal(created.status, 201, created.text);
    const pid = created.json.profile_id;
    await decide(w.slug, { customer_id: "ts_cust" });
    assert.equal((await decide(w.slug, { customer_id: "ts_cust" })).headers.get("x-decision-cache"), "HIT");
    // Written straight to Postgres: no invalidation reaches this process's cache.
    await t.db.execute(sql`INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id)
      VALUES (${w.workspaceId}::uuid, ${erasureHashOf(`profile:${pid}`)}, 'other-process')`);
    const erased = await decide(w.slug, { customer_id: "ts_cust" });
    assert.equal(erased.json.status, "erased");
    assert.equal(erased.json.profile_id, pid);
    assert.equal(erased.headers.get("x-decision-cache"), "MISS");
  });

  it("POST /v1/profiles/decision takes server keys, refuses pixel keys with 403, rate limits, ignores bypass_cache, and stays in the key's workspace", async () => {
    const pub = (key: string | undefined, body: unknown, headers: Record<string, string> = {}) =>
      t.call("POST", "/v1/profiles/decision", { ...(key ? { key } : {}), body, headers });
    const req = { customer_id: "dec_cust_1", fields: ["traits", "scores"] };

    const first = await pub(a.writeKey, req);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.headers.get("x-decision-cache"), "MISS");
    assert.equal(first.headers.get("cache-control"), "private, max-age=10");
    assert.equal(first.headers.get("vary"), "Authorization, X-Write-Key");
    assert.match(first.headers.get("etag") ?? "", /^"[0-9a-f]{32}"$/);
    assert.equal(first.json.profile_id, profileA);
    assert.deepEqual(first.json.traits, { first_name: "Ada", country: "US", tier: "platinum" });
    const viaHeader = await pub(undefined, { ...req, bypass_cache: true }, { "x-write-key": a.writeKey });
    assert.equal(viaHeader.status, 200, viaHeader.text);
    assert.equal(viaHeader.headers.get("x-decision-cache"), "HIT", "bypass_cache is ignored on the public route");
    const notModified = await pub(a.writeKey, req, { "if-none-match": first.headers.get("etag")! });
    assert.equal(notModified.status, 304);

    const otherWs = await pub(b.writeKey, req);
    assert.equal(otherWs.json.profile_id, profileB);
    const crossLookup = await pub(b.writeKey, { profile_id: profileA });
    assert.deepEqual(crossLookup.json, { status: "not_found", as_of: clock.toISOString() });
    assert.equal(crossLookup.headers.get("cache-control"), "no-store");

    const pixel = await t.call("POST", `/admin/v1/workspaces/${a.slug}/sources`, { admin: true, body: { kind: "pixel", name: "storefront-pixel" } });
    assert.equal(pixel.status, 201, pixel.text);
    const pixelKey = pixel.json.write_key as string;
    const pixelHeaders: Record<string, string>[] = [
      { authorization: `Bearer ${pixelKey}` },
      { "x-write-key": pixelKey },
      { authorization: `Basic ${Buffer.from(`${pixelKey}:`).toString("base64")}` },
    ];
    for (const headers of pixelHeaders) {
      const denied = await pub(undefined, { email }, headers);
      assert.equal(denied.status, 403, denied.text);
      assert.deepEqual(denied.json, { error: "pixel_key_not_allowed", message: "Decision API requires a server source key" });
    }

    assert.equal((await pub(undefined, req)).status, 401);
    assert.equal((await pub("not-a-real-key", req)).status, 401);
    const invalid = await pub(a.writeKey, { fields: ["traits"] });
    assert.equal(invalid.status, 400);

    const limited = await t.call("POST", `/admin/v1/workspaces/${a.slug}/sources`, { admin: true, body: { kind: "http", name: "decision-limited", rate_limit_per_minute: 2 } });
    assert.equal(limited.status, 201, limited.text);
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await pub(limited.json.write_key, req)).status);
    assert.deepEqual(statuses, [200, 200, 429]);
    const over = await pub(limited.json.write_key, req);
    assert.equal(over.json.error, "rate_limited");
    assert.ok(Number(over.headers.get("retry-after")) >= 1);
  });

  it("answers 404 cdp_disabled when CDP is off", async (ctx) => {
    const off = await createTestApp({ cdpEnabled: false });
    ctx.after(() => off.drop());
    const w = await seedWorkspace(off, { slug: "decision-off" });
    const res = await off.call("POST", "/v1/profiles/decision", { key: w.writeKey, body: { customer_id: "x" } });
    assert.equal(res.status, 404);
    assert.deepEqual(res.json, { error: "cdp_disabled" });
  });

  it("runs under a least-privilege NOBYPASSRLS runtime role with FORCE RLS, plans mixed-case UUID lookups on the 0028 index outside RLS, and isolates workspaces", async (ctx) => {
    const role = `connections_runtime_decision_${randomBytes(5).toString("hex")}`;
    const password = randomBytes(16).toString("hex");
    const dbName = (await t.pool.query<{ db: string }>("SELECT current_database() AS db")).rows[0]!.db;
    await t.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    await t.pool.query(`GRANT CONNECT ON DATABASE "${dbName}" TO ${role}`);
    await t.pool.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await t.pool.query(`GRANT USAGE ON SCHEMA cdp_related TO ${role}`);
    await t.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
    await t.pool.query(`REVOKE ALL ON TABLE public.cdp_schema_migrations FROM ${role}`);
    await t.pool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
    await t.pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA cdp_related TO ${role}`);
    await t.pool.query(`GRANT EXECUTE ON FUNCTION public.archway_lookup_workspace(text) TO ${role}`);
    await t.pool.query(`GRANT EXECUTE ON FUNCTION public.archway_lookup_source_by_key_hash(text, boolean) TO ${role}`);
    const url = new URL(t.url);
    url.username = role;
    url.password = password;
    const runtime = createDb(url.toString(), { max: 4 });
    ctx.after(async () => {
      await runtime.pool.end();
      await t.pool.query(`REVOKE ALL ON FUNCTION public.archway_lookup_workspace(text) FROM ${role}`);
      await t.pool.query(`REVOKE ALL ON FUNCTION public.archway_lookup_source_by_key_hash(text, boolean) FROM ${role}`);
      await t.pool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);
      await t.pool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA cdp_related FROM ${role}`);
      await t.pool.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${role}`);
      await t.pool.query(`REVOKE ALL ON SCHEMA public FROM ${role}`);
      await t.pool.query(`REVOKE ALL ON SCHEMA cdp_related FROM ${role}`);
      await t.pool.query(`REVOKE ALL ON DATABASE "${dbName}" FROM ${role}`);
      await t.pool.query(`DROP ROLE ${role}`);
    });

    const roleRow = await t.pool.query<{ rolbypassrls: boolean; rolsuper: boolean }>("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1", [role]);
    assert.deepEqual(roleRow.rows[0], { rolbypassrls: false, rolsuper: false });
    const forced = await t.pool.query<{ relname: string; relforcerowsecurity: boolean }>(`
      SELECT relname, relforcerowsecurity FROM pg_class
      WHERE relname IN ('cdp_profiles', 'cdp_identities', 'journeys', 'journey_runs', 'journey_run_steps', 'privacy_erasure_tombstones', 'sources')
      ORDER BY relname`);
    assert.equal(forced.rows.length, 7);
    for (const row of forced.rows) assert.equal(row.relforcerowsecurity, true, `${row.relname} must FORCE RLS`);

    // Unscoped, the role sees nothing.
    const unscoped = await runtime.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cdp_profiles");
    assert.equal(unscoped.rows[0]!.n, 0);

    // Mixed-case UUID lookups use the 0028 partial index.
    const uuidCustomer = randomUUID();
    const created = await t.call("POST", `/admin/v1/workspaces/${a.slug}/cdp/profiles`, { admin: true, body: { customer_id: uuidCustomer } });
    assert.equal(created.status, 201, created.text);
    await t.pool.query(`
      INSERT INTO cdp_profiles (workspace_id, profile_id)
      SELECT $1::uuid, gen_random_uuid() FROM generate_series(1, 400)`, [a.workspaceId]);
    await t.pool.query(`
      INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
      SELECT p.workspace_id, 'customer_id', upper(gen_random_uuid()::text), p.profile_id, 1
      FROM cdp_profiles p WHERE p.workspace_id = $1::uuid
        AND NOT EXISTS (SELECT 1 FROM cdp_identities i WHERE i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id)`, [a.workspaceId]);
    await t.pool.query("ANALYZE cdp_identities");
    assertIndexShape(await indexDef(t.pool));

    const lookup = "SELECT profile_id FROM cdp_identities WHERE workspace_id = $1::uuid AND id_type = 'customer_id' AND (id_value_norm COLLATE public.archway_ci) = ($2 COLLATE public.archway_ci) AND id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'";
    const explainIn = async (pool: pg.Pool, scopeWorkspace: string) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('archway.workspace_id', $1, true)", [scopeWorkspace]);
        await client.query("SET LOCAL enable_seqscan = off");
        const explain = await client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(`EXPLAIN (FORMAT JSON) ${lookup}`, [a.workspaceId, uuidCustomer.toUpperCase()]);
        const found = await client.query<{ profile_id: string }>(lookup, [a.workspaceId, uuidCustomer.toUpperCase()]);
        await client.query("ROLLBACK");
        return { plan: explain.rows[0]!["QUERY PLAN"][0]!.Plan, found: found.rows.map((r) => r.profile_id) };
      } finally {
        client.release();
      }
    };
    const usesIndex = (plan: PlanNode) => planNodes(plan).filter((n) => n["Index Name"] === INDEX).map((n) => n["Node Type"]);

    // Both BYPASSRLS and NOBYPASSRLS (FORCE RLS) sessions plan the mixed-case UUID lookup on the leakproof ICU collation index.
    const unrestricted = await explainIn(t.pool, a.workspaceId);
    assert.deepEqual(unrestricted.found, [created.json.profile_id]);
    assert.ok(usesIndex(unrestricted.plan).some((type) => /Index Scan|Index Only Scan/.test(type)), JSON.stringify(unrestricted.plan));

    const scoped = await explainIn(runtime.pool, a.workspaceId);
    assert.deepEqual(scoped.found, [created.json.profile_id]);
    assert.ok(
      usesIndex(scoped.plan).some((type) => /Index Scan|Index Only Scan/.test(type)),
      `NOBYPASSRLS FORCE RLS role must use ${INDEX}, got: ${JSON.stringify(scoped.plan)}`,
    );
    const crossed = await explainIn(runtime.pool, b.workspaceId);
    assert.deepEqual(crossed.found, [], "workspace B's scope cannot read workspace A's identities");

    // Verify the REAL imported PROFILE_RESOLVE_SQL (all 13 parameters, include_objects = false) plans cdp_identities_lower_uuid_ix under NOBYPASSRLS FORCE RLS.
    // Note: enable_seqscan = off proves index eligibility on small 400-row fixtures (non-leakproof lower() fails even with enable_seqscan = off).
    const resolveClient = await runtime.pool.connect();
    try {
      await resolveClient.query("BEGIN");
      await resolveClient.query("SELECT set_config('archway.workspace_id', $1, true)", [a.workspaceId]);
      await resolveClient.query("SET LOCAL enable_seqscan = off");
      const explainResolve = await resolveClient.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${PROFILE_RESOLVE_SQL}`,
        [a.workspaceId, null, [], [], ["customer_id"], [uuidCustomer.toUpperCase()], null, null, [], clock.toISOString(), false, 10, false],
      );
      await resolveClient.query("ROLLBACK");
      const resolvePlan = explainResolve.rows[0]!["QUERY PLAN"][0]!.Plan;
      assert.ok(
        usesIndex(resolvePlan).some((type) => /Index Scan|Index Only Scan/.test(type)),
        `real PROFILE_RESOLVE_SQL must be eligible for ${INDEX} under NOBYPASSRLS FORCE RLS, got: ${JSON.stringify(resolvePlan)}`,
      );
      const customObjExecuted = planNodes(resolvePlan).some((n) => {
        const rec = n as Record<string, unknown>;
        return (rec["Relation Name"] === "cdp_custom_object_records" || rec["Relation Name"] === "cdp_custom_object_types")
          && Number(rec["Actual Loops"] ?? 0) > 0;
      });
      assert.equal(customObjExecuted, false, "include_objects=false must execute zero loops on custom object tables");
    } finally {
      resolveClient.release();
    }

    // Verify the canonical-import.ts batched UNNEST UUID fallback query is also eligible for cdp_identities_lower_uuid_ix under NOBYPASSRLS FORCE RLS.
    const importFallbackSql = `
      SELECT q.lookup_key, i.profile_id, i.priority, i.first_seen_at
      FROM unnest($2::text[], $3::text[], $4::text[]) AS q(id_type, id_value_lower, lookup_key)
      JOIN cdp_identities i
        ON i.workspace_id = $1::uuid
       AND i.id_type = q.id_type
       AND (i.id_value_norm COLLATE public.archway_ci) = (q.id_value_lower COLLATE public.archway_ci)
      WHERE i.id_type IN ('customer_id', 'external_id')
        AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      ORDER BY i.priority ASC, i.first_seen_at ASC, i.profile_id ASC`;
    const importClient = await runtime.pool.connect();
    try {
      await importClient.query("BEGIN");
      await importClient.query("SELECT set_config('archway.workspace_id', $1, true)", [a.workspaceId]);
      await importClient.query("SET LOCAL enable_seqscan = off");
      const explainImport = await importClient.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
        `EXPLAIN (FORMAT JSON) ${importFallbackSql}`,
        [a.workspaceId, ["customer_id"], [uuidCustomer.toLowerCase()], [`customer_id:${uuidCustomer.toLowerCase()}`]],
      );
      const importRows = await importClient.query<{ profile_id: string }>(
        importFallbackSql,
        [a.workspaceId, ["customer_id"], [uuidCustomer.toLowerCase()], [`customer_id:${uuidCustomer.toLowerCase()}`]],
      );
      await importClient.query("ROLLBACK");
      assert.deepEqual(importRows.rows.map((r) => r.profile_id), [created.json.profile_id]);
      assert.ok(
        usesIndex(explainImport.rows[0]!["QUERY PLAN"][0]!.Plan).some((type) => /Index Scan|Index Only Scan/.test(type)),
        `canonical-import UNNEST fallback must be eligible for ${INDEX}, got: ${JSON.stringify(explainImport.rows[0]!["QUERY PLAN"][0]!.Plan)}`,
      );
    } finally {
      importClient.release();
    }

    // Verify the REAL imported HOLDOUTS_SQL (journey_runs + journey_run_steps) is eligible for the 0028 indexes under NOBYPASSRLS FORCE RLS.
    await t.pool.query("ANALYZE journey_runs");
    await t.pool.query("ANALYZE journey_run_steps");
    const holdoutClient = await runtime.pool.connect();
    try {
      await holdoutClient.query("BEGIN");
      await holdoutClient.query("SELECT set_config('archway.workspace_id', $1, true)", [a.workspaceId]);
      await holdoutClient.query("SET LOCAL enable_seqscan = off");
      const explainHoldout = await holdoutClient.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(`EXPLAIN (FORMAT JSON) ${HOLDOUTS_SQL}`, [a.workspaceId, profileA]);
      const explainRunsByProfile = await holdoutClient.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
        "EXPLAIN (FORMAT JSON) SELECT run_id FROM journey_runs WHERE workspace_id = $1::uuid AND profile_id = $2::uuid",
        [a.workspaceId, profileA],
      );
      await holdoutClient.query("ROLLBACK");
      const holdoutNodes = planNodes(explainHoldout.rows[0]!["QUERY PLAN"][0]!.Plan);
      assert.equal(holdoutNodes.some((n) => n["Node Type"] === "Seq Scan"), false, `holdout lookup must not Seq Scan: ${JSON.stringify(holdoutNodes)}`);
      const usedIndexes = new Set(holdoutNodes.map((n) => n["Index Name"]).filter(Boolean));
      assert.ok(
        usedIndexes.has(RUNS_INDEX)
          || usedIndexes.has("journey_runs_workspace_id_journey_id_profile_id_correlation_key")
          || usedIndexes.has("journey_runs_profile_active_ix"),
        `holdout lookup must index journey_runs, used: ${[...usedIndexes].join(", ")}`,
      );
      assert.ok(usedIndexes.has(STEPS_INDEX), `holdout lookup must index journey_run_steps via ${STEPS_INDEX}, used: ${[...usedIndexes].join(", ")}`);
      const runsProfileIndexes = new Set(planNodes(explainRunsByProfile.rows[0]!["QUERY PLAN"][0]!.Plan).map((n) => n["Index Name"]).filter(Boolean));
      assert.ok(runsProfileIndexes.has(RUNS_INDEX), `profile-keyed journey_runs lookup must use ${RUNS_INDEX}, used: ${[...runsProfileIndexes].join(", ")}`);
    } finally {
      holdoutClient.release();
    }

    // Wildcard If-None-Match: * must never turn missing/erased responses into 304 Not Modified.
    const notFoundWildcard = await t.call("POST", `/admin/v1/workspaces/${a.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { customer_id: "never_existed_wildcard" },
      headers: { "if-none-match": "*" },
    });
    assert.equal(notFoundWildcard.status, 200);
    assert.equal(notFoundWildcard.json.status, "not_found");

    // The whole decision path runs as this role.
    const deps: Deps = {
      db: runtime.db, pool: runtime.pool, adapters: {}, credentials: fixtureCredentials({}), fetch, secretKey: SECRET_KEY,
      adminKey: ADMIN_KEY, now: () => clock, cdpEnabled: true,
    };
    const app = createApp(deps);
    const call = async (key: string, body: unknown) => {
      const res = await app.request("/v1/profiles/decision", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, cache: res.headers.get("x-decision-cache"), json: await res.json() as Record<string, unknown> };
    };
    const own = await call(a.writeKey, { customer_id: uuidCustomer.toUpperCase(), fields: ["traits", "holdouts"] });
    assert.equal(own.status, 200);
    assert.equal(own.cache, "MISS");
    assert.equal(own.json.profile_id, created.json.profile_id);
    const full = await call(a.writeKey, { profile_id: profileA, fields: ["holdouts", "consent", "audiences"] });
    assert.equal(full.cache, "MISS");
    assert.equal((full.json.holdouts as unknown[]).length, 1);
    assert.deepEqual(full.json.audiences, [{ audience_id: audienceId, name: "US Platinum" }]);
    for (const body of [{ profile_id: profileA }, { customer_id: uuidCustomer }, { email }]) {
      const crossed = await call(b.writeKey, { ...body, fields: ["traits"] });
      assert.equal(crossed.status, 200);
      assert.equal(crossed.json.status, "not_found", `workspace B key must not see ${JSON.stringify(body)}`);
    }
    const adminRes = await app.request(`/admin/v1/workspaces/${b.slug}/cdp/profiles/decision`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ profile_id: profileA, bypass_cache: true }),
    });
    assert.deepEqual(await adminRes.json(), { status: "not_found", as_of: clock.toISOString() });
  });
});
