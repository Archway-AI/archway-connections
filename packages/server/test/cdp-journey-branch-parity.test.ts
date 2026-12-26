import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { JourneyNodeSchema, PostgresJourneyRunner } from "@archwayai/connections-cdp";
import type { ChannelActionPort, JourneyGraph, JourneyNode, JourneySimulationReport, SimulationProfile } from "@archwayai/connections-cdp";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("journey preview and execution (PostgreSQL 18)", () => {
  let t: TestApp;
  let clock = new Date("2026-12-25T15:00:00.000Z");
  const tick = (seconds: number) => { clock = new Date(clock.getTime() + seconds * 1000); };
  before(async () => { t = await createTestApp({ cdpEnabled: true, now: () => clock }); });
  after(() => t.drop());

  async function start(slug: string, path: JourneyNode[], options: {
    correlationField?: string; exitRules?: JourneyGraph["exitRules"];
  } = {}) {
    const ws = await seedWorkspace(t, { slug, scope: "marketing" });
    const graph: JourneyGraph = {
      journeyId: randomUUID(), versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: options.exitRules ?? [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "trial_started", correlationField: options.correlationField, next: path[0]!.id },
        ...path,
        ...(["email", "sms", "push"] as const).map(channel => ({
          id: channel, type: "send_message" as const, channel, templateVersionId: randomUUID(), next: null,
        })),
      ],
    };
    const journeys = `/admin/v1/workspaces/${slug}/cdp/journeys`;
    const node_statuses = { email: "live", sms: "live", push: "live" };
    const published = await t.call("POST", journeys, {
      admin: true, body: { journey_id: graph.journeyId, name: slug, graph, status: "active", node_statuses },
    });
    assert.equal(published.status, 201, published.text);
    const simulate = async (profiles: SimulationProfile[], modes = node_statuses): Promise<JourneySimulationReport> => {
      const res = await t.call("POST", journeys + "/simulate", { admin: true, body: { graph, node_statuses: modes, profiles } });
      assert.equal(res.status, 200, res.text);
      return res.json;
    };
    let defer = false;
    const attempts: Parameters<ChannelActionPort["send"]>[0][] = [];
    const channelPort: ChannelActionPort = {
      async send(req) {
        attempts.push(req);
        return { sendId: req.idempotencyKey, status: defer ? "deferred" : "sent" };
      },
      async retract() {},
    };
    const runner = new PostgresJourneyRunner({ sql: t.db.$client, channelPort, now: () => clock });
    const enroll = async (attributes: Record<string, unknown>, traits = {}, triggerProps = {}, profileId: string = randomUUID()) => {
      await t.db.$client.query(
        `INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, traits_cache, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)`, [ws.workspaceId, profileId, attributes, traits, clock.toISOString()],
      );
      await runner.enroll({ workspaceId: ws.workspaceId, graph, profileId, triggerPayload: triggerProps });
      return { profileId, attributes, traits, triggerProps };
    };
    const cycle = (shouldDefer = false) => {
      defer = shouldDefer;
      return runJourneyWorkerCycle(t.deps, { workerId: slug, channelPort, deferRetrySec: 15 });
    };
    const steps = async (outcome: string) => (await t.db.$client.query(
      `SELECT r.profile_id, s.detail FROM journey_run_steps s JOIN journey_runs r USING (workspace_id, run_id)
       WHERE r.workspace_id = $1 AND r.journey_id = $2 AND s.outcome = $3`, [ws.workspaceId, graph.journeyId, outcome],
    )).rows;
    return { ws, graph, attempts, enroll, simulate, cycle, steps };
  }

  for (const reverse of [false, true]) {
    it(`routes first, second, both and neither in ${reverse ? "reversed" : "original"} order and reconciles branch counts`, async () => {
      const branches = [
        { label: "vip", field: "profile.tier", op: "eq" as const, value: "gold", next: "email" },
        { label: "recent", field: "person.purchases", op: "gte" as const, value: 2, next: "sms" },
      ];
      const f = await start(reverse ? "branches-reversed" : "branches-original", [
        { id: "pick", type: "conditional_split", branches: reverse ? branches.reverse() : branches, elseNext: "push" },
      ]);
      const profiles = await Promise.all([
        f.enroll({ tier: "gold" }), f.enroll({ purchases: 2 }), f.enroll({ tier: "gold", purchases: 4 }), f.enroll({}),
      ]);
      const expected = ["email", "sms", reverse ? "sms" : "email", "push"];
      const report = await f.simulate(profiles);
      const run = await f.cycle();
      assert.equal(run.completed, 4);
      assert.equal(run.messagesSent, 4);
      const steps = await f.steps("split");
      assert.equal(steps.length, 4);
      assert.deepEqual(profiles.map(p => f.attempts.find(a => a.profileId === p.profileId)?.channel), expected);
      assert.deepEqual(profiles.map(p => steps.find(s => s.profile_id === p.profileId)?.detail.branch),
        ["vip", "recent", reverse ? "recent" : "vip", "else"]);
      assert.deepEqual(report.profiles.map(p => p.messagesWouldSend[0]?.channel), expected);
      assert.deepEqual(report.tileArrivals, { entry: 4, pick: 4, email: reverse ? 1 : 2, sms: reverse ? 2 : 1, push: 1 });
      assert.equal((await f.cycle()).claimed, 0);
    });
  }

  it("uses trigger properties, traits, direct fields and saved variables consistently, including empty values", async () => {
    const f = await start("branch-context", [
      { id: "set", type: "set_variable", key: "offer", value: "summer", next: "pick" },
      { id: "pick", type: "conditional_split", branches: [
        { label: "paid", field: "profile.ssn_last4", op: "exists", next: "sms" },
        { label: "raw", field: "context_vars.trigger.raw_email", op: "exists", next: "push" },
        { label: "halt", field: "name", op: "exists", next: null },
        { label: "renewal", field: "trigger.plan", op: "eq", value: "annual", next: "email" },
        { label: "subscribed", field: "traits.email_subscribed", op: "eq", value: true, next: "email" },
        { label: "returning", field: "traits.orders", op: "gt", value: 1, next: "sms" },
        { label: "offer", field: "context_vars.offer", op: "eq", value: "summer", next: "push" },
      ], elseNext: null },
    ]);
    const profiles = [await f.enroll({ name: "Ada" }), await f.enroll({ name: "", ssn_last4: "test" }, {}, { plan: "annual", raw_email: "hidden@example.invalid" }),
      await f.enroll({}, { orders: 4 }), await f.enroll({}), await f.enroll({}, { email_subscribed: true })];
    const report = await f.simulate(profiles);
    assert.equal((await f.cycle()).completed, 5);
    const expected = [undefined, "email", "sms", "push", "email"];
    assert.deepEqual(profiles.map(p => f.attempts.find(a => a.profileId === p.profileId)?.channel), expected);
    assert.deepEqual(report.profiles.map(p => p.messagesWouldSend[0]?.channel), expected);
  });

  it("respects workspace segmentation policy in preview and execution, including the profile alias", async () => {
    const f = await start("branch-policy", [
      { id: "pick", type: "conditional_split", branches: [
        { label: "hidden", field: "profile.country", op: "exists", next: "sms" },
        { label: "eligible", field: "person.nickname", op: "exists", next: "email" },
      ], elseNext: "push" },
    ]);
    const graph = {
      parentModel: "person",
      models: { person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: {
          profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "public", allowed_uses: ["segmentation"] },
          country: { name: "country", valueType: "string", sensitivity: "secret", allowed_uses: ["personalization"] },
          nickname: { name: "nickname", valueType: "string", sensitivity: "public", allowed_uses: ["segmentation"] },
        },
      } },
    };
    const put = await t.call("PUT", `/admin/v1/workspaces/${f.ws.slug}/cdp/data-graph`, { admin: true, body: { graph } });
    assert.equal(put.status, 200, put.text);
    const profile = await f.enroll({ country: "hidden", nickname: "Visitor" });
    const report = await f.simulate([profile]);
    assert.deepEqual(report.profiles[0]?.messagesWouldSend.map(m => m.channel), ["email"]);
    assert.equal((await f.cycle()).completed, 1);
    assert.deepEqual(f.attempts.map(a => a.channel), ["email"]);
  });

  it("previews draft and unsubscribed email, SMS and app push without counting blocked messages", async () => {
    const f = await start("preview-consent", [
      { id: "select", type: "conditional_split", branches: [
        { label: "email", field: "context_vars.trigger.channel", op: "eq", value: "email", next: "email" },
        { label: "sms", field: "context_vars.trigger.channel", op: "eq", value: "sms", next: "sms" },
      ], elseNext: "push" },
    ]);
    const profiles = ["email", "sms", "push"].map(channel => ({
      profileId: randomUUID(), attributes: {}, triggerProps: { channel },
      consentEmailSubscribed: channel !== "email", consentSmsSubscribed: channel !== "sms", consentPushSubscribed: channel !== "push",
    }));
    const report = await f.simulate(profiles);
    assert.deepEqual(report.profiles.map(p => p.trace.at(-1)?.nodeId), ["email", "sms", "push"]);
    assert.deepEqual(report.profiles.map(p => p.trace.at(-1)?.outcome), Array(3).fill("skipped_unsubscribed"));
    assert.deepEqual(report.profiles.flatMap(p => p.messagesWouldSend), []);
    const draft = await f.simulate([{ ...profiles[1]!, consentSmsSubscribed: true }], { email: "live", sms: "draft", push: "live" });
    assert.equal(draft.profiles[0]?.trace.at(-1)?.outcome, "skipped_draft");
    assert.deepEqual(draft.profiles[0]?.messagesWouldSend, []);
  });

  it("keeps correlation settings private to the run", () => {
    for (const key of ["__correlation_field", "__hold_match_correlation"]) {
      const variable = { id: "set", type: "set_variable", key, value: "checkout_id", next: null };
      const coupon = { id: "coupon", type: "assign_coupon", poolId: "offer", contextKey: key, next: null };
      assert.equal(JourneyNodeSchema.safeParse(variable).success, false);
      assert.equal(JourneyNodeSchema.safeParse(coupon).success, false);
    }
  });

  for (const field of ["order_id", "subscription_id"]) {
    it(`matches a hold and an exit only on the configured ${field} for the same buyer`, async () => {
      const f = await start("hold-" + field.replace("_", "-"), [
        { id: "hold", type: "hold_until", matchCorrelationKey: true, timeoutSec: 60, timeoutNext: "email",
          branches: [{ eventName: "trial_cancelled", next: "sms" }] },
      ], {
        correlationField: field,
        exitRules: [{ eventName: "trial_voided", reason: "voided", matchCorrelationKey: true }],
      });
      const track = async (eventName: string, properties: Record<string, string>) => {
        const res = await t.call("POST", "/v1/track", { key: f.ws.writeKey, body: {
          event_id: randomUUID(), event_name: eventName, occurred_at: clock.toISOString(), identity: { user_id: "buyer" },
          properties, consent: { scope: "marketing" },
        } });
        assert.equal(res.status, 202, res.text);
      };
      for (const id of ["a", "b", "c"]) await track("trial_started", { [field]: id, cart_id: "shared" });
      assert.equal((await f.cycle()).waiting, 3);
      tick(10);
      await track("trial_cancelled", { [field]: "a", checkout_id: "b" });
      assert.equal((await f.cycle()).messagesSent, 1);
      await track("trial_cancelled", { checkout_id: "b" });
      assert.equal((await f.cycle()).messagesSent, 0);
      await track("trial_voided", { [field]: "c", cart_id: "b" });
      tick(51);
      assert.equal((await f.cycle()).messagesSent, 1);
      const report = await f.simulate(["a", "b", "c"].map(correlationKey => ({
        profileId: "buyer", attributes: {}, correlationKey: ` ${correlationKey} `, futureEvents: [
          { eventName: "trial_cancelled", correlationKey: "a", atOffsetSec: 10 },
          { eventName: "trial_voided", correlationKey: "c ", atOffsetSec: 11 },
        ],
      })));
      assert.deepEqual(f.attempts.map(req => req.channel), ["sms", "email"]);
      assert.ok(f.attempts.every(req => !("__correlation_field" in req.contextVars) && !("__hold_match_correlation" in req.contextVars)));
      assert.deepEqual(report.profiles.map(p => p.messagesWouldSend[0]?.channel), ["sms", "email", undefined]);
      await track("trial_started", { cart_id: "unrelated" });
      await track("trial_started", { [field]: " ", checkout_id: "unrelated" });
      assert.equal((await f.cycle()).waiting, 0);
      await assert.rejects(f.enroll({}), /correlationKey/);
      const noOrder = await t.call("POST", `/admin/v1/workspaces/${f.ws.slug}/cdp/journeys/simulate`, {
        admin: true, body: { graph: f.graph, profiles: [{ profileId: "buyer" }] },
      });
      assert.equal(noOrder.status, 400);
      assert.match(noOrder.json.detail, /correlationKey/);
    });
  }

  it("keeps the first matching event and its allowed properties for the right person, otherwise times out", async () => {
    const f = await start("branch-waits", [
      { id: "hold", type: "hold_until", timeoutSec: 60, timeoutNext: "push", branches: [
        { eventName: "plan_upgraded", alias: "upgrade", next: "pause" },
        { eventName: "trial_cancelled", next: null },
      ] },
      { id: "pause", type: "time_delay", delaySec: 5, next: "check" },
      { id: "check", type: "conditional_split", branches: [
        { label: "private", field: "vars.upgrade.raw_email", op: "exists", next: null },
        { label: "nested", field: "vars.upgrade.more.raw_email", op: "exists", next: null },
        { label: "annual", field: "vars.upgrade.plan", op: "eq", value: "annual", next: "sms" },
      ], elseNext: "email" },
    ]);
    const track = async (userId: string, eventName: string, properties = {}, id = randomUUID(), occurred = clock) => {
      const res = await t.call("POST", "/v1/track", { key: f.ws.writeKey, body: {
        event_id: id, event_name: eventName, occurred_at: occurred.toISOString(), identity: { user_id: userId },
        properties, consent: { scope: "marketing" },
      } });
      assert.equal(res.status, 202, res.text);
    };
    const people = ["annual", "monthly", "cancelled", "late", "stale", "silent"];
    for (const userId of people) await track(userId, "trial_started");
    assert.equal((await f.cycle()).waiting, people.length);
    const runs = (await t.db.$client.query(
      `SELECT r.profile_id, i.id_value_norm AS who FROM journey_runs r JOIN cdp_identities i USING(workspace_id, profile_id)
        WHERE r.workspace_id = $1 AND i.id_type = 'customer_id'`, [f.ws.workspaceId],
    )).rows;
    const profileIds = people.map(id => runs.find(r => r.who === id)?.profile_id);
    assert.equal(runs.length, people.length);
    assert.ok(profileIds.every(Boolean));
    assert.equal(new Set(profileIds).size, people.length);
    const properties = { plan: "annual", raw_email: "private@example.invalid", more: { raw_email: "private@example.invalid" } };
    const events = [
      [{ eventName: "plan_upgraded", atOffsetSec: 10, properties }, { eventName: "trial_cancelled", atOffsetSec: 10 }],
      [{ eventName: "plan_upgraded", atOffsetSec: 10, properties: { plan: "monthly" } }],
      [{ eventName: "trial_cancelled", atOffsetSec: 10 }],
      [{ eventName: "plan_upgraded", atOffsetSec: 61 }], [], [],
    ];
    const report = await f.simulate(profileIds.map((profileId, i) => ({ profileId, attributes: {}, futureEvents: events[i]! })));
    tick(10);
    const id = randomUUID();
    await track("annual", "plan_upgraded", properties, id);
    await track("annual", "plan_upgraded", properties, id);
    await track("annual", "trial_cancelled");
    await track("monthly", "plan_upgraded", { plan: "monthly" });
    await track("cancelled", "trial_cancelled");
    await track("silent", "plan_upgraded", {}, randomUUID(), new Date(clock.getTime() + 30_000));
    await track("stale", "plan_upgraded", {}, randomUUID(), new Date(clock.getTime() - 20_000));
    const hit = await f.cycle();
    assert.equal(hit.waiting, 2);
    assert.equal(hit.completed, 1);
    assert.equal(f.attempts.length, 0);
    tick(5);
    assert.equal((await f.cycle()).messagesSent, 2);
    tick(46);
    await track("late", "plan_upgraded");
    assert.equal((await f.cycle()).messagesSent, 3);
    assert.equal((await f.cycle()).claimed, 0);
    const expected = ["sms", "email", undefined, "push", "push", "push"];
    assert.deepEqual(profileIds.map(profileId => f.attempts.find(a => a.profileId === profileId)?.channel), expected);
    assert.deepEqual(report.profiles.map(p => p.messagesWouldSend[0]?.channel), expected);
    assert.equal((await f.steps("hold_matched")).length, 3);
    assert.equal((await f.steps("hold_timed_out")).length, 3);
    assert.ok(f.attempts.every(a => !JSON.stringify(a.contextVars).includes("private@example.invalid")));
    assert.ok(f.attempts.every(a => !JSON.stringify(a.contextVars).includes(id)));
  });

  it("exits a delayed branch when its matching event no longer belongs to the enrolled person", async () => {
    const f = await start("branch-transfer", [
      { id: "hold", type: "hold_until", timeoutSec: 60, timeoutNext: null, branches: [
        { eventName: "plan_upgraded", alias: "upgrade", next: "pause" },
      ] },
      { id: "pause", type: "time_delay", delaySec: 1, next: "pick" },
      { id: "pick", type: "conditional_split", branches: [
        { label: "annual", field: "vars.upgrade.plan", op: "eq", value: "annual", next: "sms" },
      ], elseNext: "email" },
    ]);
    const track = async (name: string) => {
      const res = await t.call("POST", "/v1/track", { key: f.ws.writeKey, body: {
        event_id: name, event_name: name, occurred_at: clock.toISOString(), identity: { user_id: "original" },
        properties: { plan: "annual" }, consent: { scope: "marketing" },
      } });
      assert.equal(res.status, 202, res.text);
    };
    await track("trial_started");
    assert.equal((await f.cycle()).waiting, 1);
    await track("plan_upgraded");
    assert.equal((await f.cycle()).waiting, 1);
    const other = await t.call("POST", `/admin/v1/workspaces/${f.ws.slug}/cdp/profiles`, { admin: true, body: { customer_id: "other" } });
    assert.equal(other.status, 201, other.text);
    const moved = await t.db.$client.query(
      "UPDATE cdp_events SET profile_id = $2 WHERE workspace_id = $1 AND event_id = 'plan_upgraded'",
      [f.ws.workspaceId, other.json.profile_id],
    );
    assert.equal(moved.rowCount, 1);
    tick(1);
    assert.equal((await f.cycle()).exited, 1);
    assert.equal(f.attempts.length, 0);
    assert.equal((await f.cycle()).claimed, 0);
  });

  it("keeps a salted holdout separate and retries each treatment once with its original send key", async () => {
    const f = await start("branch-holdout", [
      { id: "experiment", type: "random_split", salt: "renewals", arms: [
        { key: "control", weightPct: 25, isHoldout: true, next: null },
        { key: "variant-a", weightPct: 25, isHoldout: false, next: "email" },
        { key: "variant-b", weightPct: 25, isHoldout: false, next: "sms" },
        { key: "variant-c", weightPct: 25, isHoldout: false, next: "push" },
      ] },
    ]);
    const profiles = await Promise.all([10, 12, 16, 11].map(id => f.enroll({}, {}, {}, "11111111-1111-4111-8111-1111111111" + id)));
    const report = await f.simulate(profiles);
    assert.deepEqual(report.profiles.flatMap(p => p.holdoutArms.map(a => [a.armKey, a.isHoldout])),
      [["control", true], ["variant-a", false], ["variant-b", false], ["variant-c", false]]);
    const deferred = await f.cycle(true);
    assert.equal(deferred.deferred, 3);
    assert.equal(deferred.completed, 1);
    tick(14);
    assert.equal((await f.cycle()).claimed, 0);
    tick(1);
    const finished = await Promise.all([f.cycle(), f.cycle()]);
    assert.equal(finished[0].messagesSent + finished[1].messagesSent, 3);
    assert.equal((await f.cycle()).claimed, 0);
    assert.equal((await f.steps("random_split")).length, 4);
    const assignments = (await t.db.$client.query(
      "SELECT profile_id, arm, bucket FROM cdp_holdout_logs WHERE workspace_id = $1", [f.ws.workspaceId],
    )).rows;
    assert.equal(assignments.length, 4);
    for (const [index, profile] of report.profiles.entries()) {
      const arm = profile.holdoutArms[0]!;
      const id = profile.profileId;
      assert.deepEqual(assignments.find(r => r.profile_id === id), {
        profile_id: id, arm: index === 0 ? "holdout" : "treatment", bucket: arm.bucket,
      });
      const sent = f.attempts.filter(a => a.profileId === id);
      const expected = [null, "email", "sms", "push"][index];
      assert.deepEqual(profile.messagesWouldSend.map(m => m.channel), expected ? [expected] : []);
      assert.deepEqual(sent.map(a => a.channel), expected ? [expected, expected] : []);
      assert.equal(new Set(sent.map(a => a.idempotencyKey)).size, expected ? 1 : 0);
    }
  });
});
