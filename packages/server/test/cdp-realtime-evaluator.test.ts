// Real-time audiences on Postgres 18: the post-commit fast path enters and exits single profiles at once, with the batch
// materializer's consent rules and event shape, and the next batch pass finds nothing left to emit.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { AudienceCondition, JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { cdpRealtimeFromEnv } from "../src/config.ts";
import { materializerLockKey } from "../src/cdp/data-graph.ts";
import { materializeWorkspaceCdp } from "../src/cdp/materializer.ts";
import { evaluateRealtimeForProfiles, MAX_REALTIME_PROFILES, parseRealtimeAudience } from "../src/cdp/realtime-evaluator.ts";
import { erasureHashOf } from "../src/lifecycle.ts";
import { Metrics } from "../src/metrics.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const WS = "11111111-1111-4111-8111-111111111111";
const viewedPricing: AudienceCondition = { kind: "event", eventName: "pricing_viewed", quantifier: { op: ">=", value: 1 }, window: { kind: "last_days", days: 7 } };
const ir = (root: unknown) => ({ version: "audience-ir/1", workspaceId: WS, parentModel: "customers", root });

describe("real-time audience eligibility and configuration", () => {
  it("evaluates self-contained definitions and leaves dependent or invalid ones to the batch", () => {
    assert.equal(parseRealtimeAudience(ir(viewedPricing)).ok, true);
    assert.equal(parseRealtimeAudience(ir({ kind: "property", property: "country", op: "eq", value: "US" })).ok, true);
    const ref = { kind: "audience_ref", audienceId: randomUUID(), member: true };
    assert.deepEqual(parseRealtimeAudience(ir(ref)), { ok: false, reason: "depends_on_audience" });
    assert.deepEqual(parseRealtimeAudience(ir({ kind: "group", op: "or", children: [viewedPricing, { kind: "group", op: "and", children: [ref] }] })), { ok: false, reason: "depends_on_audience" });
    assert.deepEqual(parseRealtimeAudience(ir({ kind: "relation", relation: "orders", quantifier: { op: "at_least", count: 1 }, where: ref })), { ok: false, reason: "depends_on_audience" });
    assert.deepEqual(parseRealtimeAudience({ version: "audience-ir/9" }), { ok: false, reason: "invalid_definition" });
    assert.deepEqual(parseRealtimeAudience(null), { ok: false, reason: "invalid_definition" });
  });

  it("turns on only with the CDP, and emits cohort events under the batch's own switch", () => {
    assert.equal(cdpRealtimeFromEnv({ CONNECTIONS_CDP_REALTIME: "1" }, false), undefined);
    assert.equal(cdpRealtimeFromEnv({}, true), undefined);
    assert.equal(cdpRealtimeFromEnv({ CONNECTIONS_CDP_REALTIME: "0" }, true), undefined);
    assert.deepEqual(cdpRealtimeFromEnv({ CONNECTIONS_CDP_REALTIME: "TRUE" }, true), { emitCohortEvents: false });
    assert.deepEqual(cdpRealtimeFromEnv({ CONNECTIONS_CDP_REALTIME: "1", CDP_EMIT_COHORT_EVENTS: "true" }, true), { emitCohortEvents: true });
  });
});

describe("real-time audiences (Live Postgres 18)", () => {
  let t: TestApp;
  let clock = new Date("2026-12-20T10:00:00.000Z");
  const tick = (ms: number) => { clock = new Date(clock.getTime() + ms); };

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => clock });
    t.deps.cdpRealtime = { emitCohortEvents: true };
  });
  after(() => t.drop());

  const createAudience = async (slug: string, workspaceId: string, name: string, root: unknown): Promise<string> => {
    const res = await t.call("POST", `/admin/v1/workspaces/${slug}/cdp/audiences`, {
      admin: true, body: { name, ir: { version: "audience-ir/1", workspaceId, parentModel: "customers", root } },
    });
    assert.equal(res.status, 201, res.text);
    return res.json.audience_id as string;
  };
  const journey = (nodes: JourneyGraph["nodes"]): JourneyGraph =>
    ({ journeyId: randomUUID(), versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [], nodes });
  const activate = async (slug: string, graph: JourneyGraph) => {
    const res = await t.call("POST", `/admin/v1/workspaces/${slug}/cdp/journeys`, {
      admin: true, body: { journey_id: graph.journeyId, name: `J ${graph.journeyId.slice(0, 8)}`, status: "active", graph, node_statuses: {} },
    });
    assert.equal(res.status, 201, res.text);
  };
  const runsOf = async (journeyId: string) => (await t.db.execute<{ profile_id: string; trigger_payload: Record<string, unknown> }>(sql`
    SELECT profile_id, trigger_payload FROM journey_runs WHERE journey_id = ${journeyId}::uuid ORDER BY created_at, profile_id`)).rows;
  /** The cached membership: true, false, or null when the audience never touched the profile. */
  const membership = async (profileId: string, audienceId: string) => (await t.db.execute<{ v: boolean | null }>(sql`
    SELECT audiences_cache -> ${audienceId} AS v FROM cdp_profiles WHERE profile_id = ${profileId}::uuid`)).rows[0]?.v ?? null;
  const outbox = async (workspaceId: string) => (await t.db.execute<{ payload_json: Record<string, unknown>; delivered_at: string | null }>(sql`
    SELECT payload_json, delivered_at FROM cdp_cohort_outbox WHERE workspace_id = ${workspaceId}::uuid ORDER BY created_at, event_id`)).rows;
  const scopesOf = (rows: Awaited<ReturnType<typeof outbox>>, eventName: string) => new Map(rows
    .filter((r) => r.payload_json.event_name === eventName)
    .map((r) => [(r.payload_json.identity as { user_id: string }).user_id, (r.payload_json.consent as { scope: string }).scope]));
  const track = async (writeKey: string, userId: string, eventName: string) => {
    const res = await t.call("POST", "/v1/track", {
      key: writeKey,
      body: { event_id: `evt_${randomUUID()}`, event_name: eventName, occurred_at: clock.toISOString(), identity: { user_id: userId }, consent: { scope: "marketing" } },
    });
    assert.ok(res.status < 300, res.text);
  };
  const addProfile = async (workspaceId: string, consent: "marketing" | "analytics" | null) => {
    const pid = randomUUID();
    const at = new Date(clock.getTime() - 60_000).toISOString();
    await t.db.execute(sql`INSERT INTO cdp_profiles (workspace_id, profile_id, created_at, updated_at)
      VALUES (${workspaceId}::uuid, ${pid}::uuid, ${at}::timestamptz, ${at}::timestamptz)`);
    if (consent) {
      const [channel, purpose] = consent === "marketing" ? ["email", "marketing"] : ["analytics", "analytics"];
      await t.db.execute(sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
        VALUES (${randomUUID()}::uuid, ${workspaceId}::uuid, ${pid}::uuid, ${channel}, ${purpose}, 'subscribed', 'admin_api', ${at}::timestamptz)`);
    }
    return pid;
  };
  const addEvent = (workspaceId: string, profileId: string, eventName: string) => t.db.execute(sql`
    INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, created_at)
    VALUES (${workspaceId}::uuid, ${`ev_${randomUUID()}`}, ${profileId}::uuid, ${eventName}, ${clock.toISOString()}::timestamptz, ${clock.toISOString()}::timestamptz)`);

  it("enters on ingest, enrolls the journey and emits one consented event; exits the same way; the batch then finds nothing", async () => {
    const metrics = new Metrics();
    t.deps.metrics = metrics;
    try {
      const w = await seedWorkspace(t, { slug: "rt-ingest", scope: "marketing" });
      const audienceId = await createAudience(w.slug, w.workspaceId, "Pricing viewers", viewedPricing);
      const onEnter = journey([{ id: "entry", type: "entry", triggerKind: "audience_enter", audienceId, next: null }]);
      const onExit = journey([{ id: "entry", type: "entry", triggerKind: "audience_exit", audienceId, next: null }]);
      await activate(w.slug, onEnter);
      await activate(w.slug, onExit);
      const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
        admin: true, body: { customer_id: "rt_1", consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }] },
      });
      assert.equal(created.status, 201, created.text);
      const pid = created.json.profile_id as string;
      // The upsert evaluated the profile: not a member, and never was, so the cache is untouched.
      assert.equal(await membership(pid, audienceId), null);
      assert.equal(metrics.value("connections_cdp_realtime_evaluations_total", { origin: "profile_upsert", outcome: "evaluated" }), 1);

      await track(w.writeKey, "rt_1", "pricing_viewed");
      assert.equal(await membership(pid, audienceId), true);
      assert.deepEqual((await runsOf(onEnter.journeyId)).map((r) => [r.profile_id, r.trigger_payload]), [
        [pid, { audience_id: audienceId, audience_name: "Pricing viewers", trigger_event_name: "audience_entered" }],
      ]);
      let rows = await outbox(w.workspaceId);
      assert.equal(rows.length, 1);
      assert.deepEqual(scopesOf(rows, "audience_entered"), new Map([[pid, "marketing"]]));
      assert.ok(rows[0]!.delivered_at, "the outbox is flushed after the commit");
      const delivered = await t.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM events
        WHERE workspace_id = ${w.workspaceId}::uuid AND event_name = 'audience_entered' AND payload -> 'identity' ->> 'user_id' = ${pid}`);
      assert.equal(delivered.rows[0]!.n, 1);
      assert.equal(metrics.value("connections_cdp_realtime_transitions_total", { direction: "entered" }), 1);

      const batch = await materializeWorkspaceCdp(t.deps, w.workspaceId, { emitCohortEvents: true });
      assert.equal(batch.audience_entries, 0);
      assert.equal(batch.journeys_enrolled, 0);
      assert.equal((await outbox(w.workspaceId)).length, 1);

      // A week later the view has aged out of the window; any event of the profile re-evaluates it.
      tick(8 * 86_400_000);
      await track(w.writeKey, "rt_1", "page_view");
      assert.equal(await membership(pid, audienceId), false);
      assert.deepEqual((await runsOf(onExit.journeyId)).map((r) => r.profile_id), [pid]);
      rows = await outbox(w.workspaceId);
      assert.deepEqual(scopesOf(rows, "audience_exited"), new Map([[pid, "marketing"]]));
      const again = await materializeWorkspaceCdp(t.deps, w.workspaceId, { emitCohortEvents: true });
      assert.equal(again.audience_exits, 0);
      assert.equal(again.audience_entries, 0);
      assert.equal((await outbox(w.workspaceId)).length, 2);
    } finally {
      delete t.deps.metrics;
    }
  });

  it("evaluates a CSV import once for the whole file, and a bulk suppression never mid-transaction", async () => {
    const metrics = new Metrics();
    t.deps.metrics = metrics;
    try {
      const w = await seedWorkspace(t, { slug: "rt-csv", scope: "marketing" });
      await createAudience(w.slug, w.workspaceId, "Pricing viewers", viewedPricing);
      const imported = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/import-csv`, {
        admin: true, raw: "email,tier\nrt.csv.1@example.com,gold\nrt.csv.2@example.com,silver\n", headers: { "content-type": "text/csv" },
      });
      assert.equal(imported.status, 200, imported.text);
      assert.equal(imported.json.imported, 2);
      assert.equal(metrics.value("connections_cdp_realtime_evaluations_total", { origin: "profile_upsert", outcome: "evaluated" }), 1);

      const bulk = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/suppressions/bulk`, {
        admin: true, body: { entries: [{ email: "rt.suppress.new@example.com" }], channel: "all", reason: "complaint" },
      });
      assert.equal(bulk.status, 200, bulk.text);
      assert.equal(bulk.json.suppressed, 1);
      assert.equal(metrics.value("connections_cdp_realtime_evaluations_total", { origin: "profile_upsert", outcome: "evaluated" }), 1);
    } finally {
      delete t.deps.metrics;
    }
  });

  it("leaves memberships to the batch when real-time audiences are off", async () => {
    const saved = t.deps.cdpRealtime;
    delete t.deps.cdpRealtime;
    try {
      const w = await seedWorkspace(t, { slug: "rt-off", scope: "marketing" });
      const audienceId = await createAudience(w.slug, w.workspaceId, "Pricing viewers", viewedPricing);
      const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, { admin: true, body: { customer_id: "rt_off_1" } });
      assert.equal(created.status, 201, created.text);
      const pid = created.json.profile_id as string;
      await track(w.writeKey, "rt_off_1", "pricing_viewed");
      assert.equal(await membership(pid, audienceId), null);
      assert.equal((await outbox(w.workspaceId)).length, 0);
      const batch = await materializeWorkspaceCdp(t.deps, w.workspaceId);
      assert.equal(batch.audience_entries, 1);
      assert.equal(await membership(pid, audienceId), true);
    } finally {
      t.deps.cdpRealtime = saved;
    }
  });

  it("gates cohort events on consent with the batch's rules and shape, and the batch emits none again", async () => {
    const w = await seedWorkspace(t, { slug: "rt-consent", scope: "marketing" });
    const audienceId = await createAudience(w.slug, w.workspaceId, "Pricing viewers", viewedPricing);
    const marketing = await addProfile(w.workspaceId, "marketing");
    const analytics = await addProfile(w.workspaceId, "analytics");
    const none = await addProfile(w.workspaceId, null);
    for (const pid of [marketing, analytics, none]) await addEvent(w.workspaceId, pid, "pricing_viewed");

    const outcome = await evaluateRealtimeForProfiles(t.deps, w.workspaceId, [marketing, analytics, none]);
    assert.deepEqual(outcome, { kind: "evaluated", profiles: 3, audiences: 1, entries: 3, exits: 0, journeysEnrolled: 0, cohortEventsQueued: 2 });
    for (const pid of [marketing, analytics, none]) assert.equal(await membership(pid, audienceId), true);

    const rows = await outbox(w.workspaceId);
    assert.deepEqual(scopesOf(rows, "audience_entered"), new Map([[marketing, "marketing"], [analytics, "analytics"]]));
    const event = rows.find((r) => (r.payload_json.identity as { user_id: string }).user_id === marketing)!.payload_json;
    const { event_id: eventId, ...rest } = event;
    assert.match(String(eventId), /^cohort_in_[0-9a-f]{8}_[0-9a-f]{8}_[0-9a-f]{8}$/);
    assert.deepEqual(rest, {
      type: "track", event_name: "audience_entered", occurred_at: clock.toISOString(), identity: { user_id: marketing },
      consent: { scope: "marketing" }, properties: { audience_id: audienceId, audience_name: "Pricing viewers" },
    });

    const batch = await materializeWorkspaceCdp(t.deps, w.workspaceId, { emitCohortEvents: true });
    assert.equal(batch.audience_entries, 0);
    assert.equal((await outbox(w.workspaceId)).length, 2);
  });

  it("leaves an audience that reads another audience's membership to the batch", async () => {
    const w = await seedWorkspace(t, { slug: "rt-deps", scope: "marketing" });
    const base = await createAudience(w.slug, w.workspaceId, "Pricing viewers", viewedPricing);
    const dependent = await createAudience(w.slug, w.workspaceId, "Pricing viewers again", { kind: "audience_ref", audienceId: base, member: true });
    const pid = await addProfile(w.workspaceId, "marketing");
    await addEvent(w.workspaceId, pid, "pricing_viewed");

    const outcome = await evaluateRealtimeForProfiles(t.deps, w.workspaceId, [pid]);
    assert.equal(outcome.kind === "evaluated" && outcome.audiences, 1);
    assert.equal(await membership(pid, base), true);
    assert.equal(await membership(pid, dependent), null);

    const batch = await materializeWorkspaceCdp(t.deps, w.workspaceId);
    assert.equal(batch.audience_entries, 1, "only the dependent audience is left for the batch");
    assert.equal(await membership(pid, dependent), true);
  });

  it("skips without waiting while the materializer holds its lock, and evaluates once it is free", async () => {
    const w = await seedWorkspace(t, { slug: "rt-lock", scope: "marketing" });
    const audienceId = await createAudience(w.slug, w.workspaceId, "Pricing viewers", viewedPricing);
    const pid = await addProfile(w.workspaceId, "marketing");
    await addEvent(w.workspaceId, pid, "pricing_viewed");

    const holder = await t.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [materializerLockKey(w.workspaceId)]);
      const started = Date.now();
      assert.deepEqual(await evaluateRealtimeForProfiles(t.deps, w.workspaceId, [pid]), { kind: "skipped", reason: "materializer_busy" });
      assert.ok(Date.now() - started < 1_500, "the fast path never waits for the batch");
      assert.equal(await membership(pid, audienceId), null);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    const outcome = await evaluateRealtimeForProfiles(t.deps, w.workspaceId, [pid]);
    assert.equal(outcome.kind === "evaluated" && outcome.entries, 1);
    assert.equal(await membership(pid, audienceId), true);
  });

  it("skips tombstoned profiles, profiles awaiting a Data Graph rebuild, and bulk loads", async () => {
    const w = await seedWorkspace(t, { slug: "rt-skip", scope: "marketing" });
    const audienceId = await createAudience(w.slug, w.workspaceId, "Pricing viewers", viewedPricing);
    const erased = await addProfile(w.workspaceId, "marketing");
    const rebuilding = await addProfile(w.workspaceId, "marketing");
    const live = await addProfile(w.workspaceId, "marketing");
    for (const pid of [erased, rebuilding, live]) await addEvent(w.workspaceId, pid, "pricing_viewed");
    await t.db.execute(sql`INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id)
      VALUES (${w.workspaceId}::uuid, ${erasureHashOf(`profile:${erased}`)}, 'rt-test')`);
    await t.db.execute(sql`UPDATE cdp_profiles SET previous_audiences_cache = '{}'::jsonb WHERE profile_id = ${rebuilding}::uuid`);

    const outcome = await evaluateRealtimeForProfiles(t.deps, w.workspaceId, [erased, rebuilding, live]);
    assert.deepEqual(outcome, { kind: "evaluated", profiles: 1, audiences: 1, entries: 1, exits: 0, journeysEnrolled: 0, cohortEventsQueued: 1 });
    assert.equal(await membership(erased, audienceId), null);
    assert.equal(await membership(rebuilding, audienceId), null);
    assert.equal(await membership(live, audienceId), true);
    assert.deepEqual(scopesOf(await outbox(w.workspaceId), "audience_entered"), new Map([[live, "marketing"]]));

    const bulk = Array.from({ length: MAX_REALTIME_PROFILES + 1 }, () => randomUUID());
    assert.deepEqual(await evaluateRealtimeForProfiles(t.deps, w.workspaceId, bulk), { kind: "skipped", reason: "too_many_profiles" });
  });
});
