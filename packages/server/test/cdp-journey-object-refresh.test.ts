import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { JourneyGraph, JourneyLanguagePlan } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { HttpCampaignsChannelActionPort } from "../src/cdp/campaigns-channel-port.ts";
import { resolveJourneyObjectTrigger, runDateJourneySweep } from "../src/cdp/journey-enroll.ts";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

type RequestBody = {
  node_id: string; journey_run_id: string; profile_id: string; review_context?: string;
  language_plan?: JourneyLanguagePlan; idempotency_key: string; version_id: string;
  trigger_props?: { trigger: { record_id: string; record: Record<string, unknown> } };
};

describe("object date journeys on PostgreSQL", () => {
  let t: TestApp;
  let clock = new Date("2026-12-23T23:59:00Z");
  before(async () => { t = await createTestApp({ cdpEnabled: true, now: () => clock }); });
  after(() => t.drop());

  async function setup(slug: string, manual = false) {
    const { workspaceId } = await seedWorkspace(t, { slug, scope: "marketing" });
    const api = async (method: string, path: string, body?: unknown) => {
      const result = await t.call(method, `/admin/v1/workspaces/${slug}/cdp${path}`, { admin: true, body });
      assert.ok(result.status >= 200 && result.status < 300, result.text);
      return result.json;
    };
    const profile = async (): Promise<string> => (await api("POST", "/profiles", { attributes: {} })).profile_id;
    const owner = await profile();
    await api("POST", "/objects/types", {
      slug: "subscriptions", name: "Subscriptions",
      fields: { due: { type: "date" }, plan: { type: "string" }, ssn: { type: "string" } },
    });
    const due = clock.toISOString().slice(0, 10);
    const write = (recordId: string, plan: string, profileId = owner, date = due) =>
      api("POST", "/objects/subscriptions/records", {
        records: [{ record_id: recordId, profile_id: profileId, attributes: { due: date, plan, ssn: "private-fixture" } }],
      });
    const source = { sourceLanguage: "en", defaultLanguage: "en" };
    const plans: Record<"email" | "sms" | "push", JourneyLanguagePlan> = {
      email: {
        ...source, languageProperty: "preferred_language",
        translations: [{ channel: "email", locale: "fr", fromName: "Boutique", subject: "Renouvellement", previewText: "À bientôt", templateVersionId: randomUUID() }],
      },
      sms: {
        ...source, languageProperty: "language", useLocaleWhenMissing: false,
        translations: [{ channel: "sms", locale: "fr", smsBody: "Votre forfait {{ trigger.record.plan }}" }],
      },
      push: {
        ...source,
        translations: [{ channel: "push", locale: "fr", pushTitle: "Abonnement", pushBody: "Renouveler", pushDeepLink: "app://renew/fr", pushImageUrl: "https://images.example.com/fr.jpg" }],
      },
    };
    const graph: JourneyGraph = {
      journeyId: randomUUID(), versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "date_property", next: "wait",
          dateProperty: { source: "object", objectType: "subscriptions", field: "due", recurrence: "once" } },
        { id: "wait", type: "time_delay", delaySec: 120, next: "split" },
        { id: "split", type: "conditional_split", branches: [
          { label: "eligible", field: "trigger.record.plan", op: "neq", value: "expired", next: "email" },
        ], elseNext: null },
        { id: "email", type: "send_message", channel: "email", templateVersionId: randomUUID(), languagePlan: plans.email, next: "sms" },
        { id: "sms", type: "send_message", channel: "sms", templateVersionId: randomUUID(), languagePlan: plans.sms, next: "push" },
        { id: "push", type: "send_message", channel: "push", templateVersionId: randomUUID(), languagePlan: plans.push, next: null },
      ],
    };
    await api("POST", "/journeys", {
      journey_id: graph.journeyId, name: "Renewals", graph, status: "active",
      node_statuses: { email: manual ? "manual" : "live", sms: "live", push: "live" },
    });
    const queueId = randomUUID();
    const sent: RequestBody[] = [];
    const cycle = (onSend?: (body: RequestBody) => Promise<void>) => runJourneyWorkerCycle(t.deps, {
      workerId: slug,
      channelPort: new HttpCampaignsChannelActionPort({
        db: t.deps.db, campaignsBaseUrl: "https://campaigns.test", campaignsAdminKey: "fixture", now: () => clock,
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as RequestBody;
          sent.push(body);
          await onSend?.(body);
          return Response.json(manual ? { status: "held_for_review", queue_id: queueId } : { status: "sent" });
        },
      }),
    });
    const runs = async () => (await t.db.execute<{
      run_id: string; status: string; trigger_payload: { record_id: string; record: Record<string, unknown> };
    }>(sql`SELECT run_id, status, trigger_payload FROM journey_runs
      WHERE workspace_id = ${workspaceId}::uuid AND journey_id = ${graph.journeyId}::uuid ORDER BY created_at`)).rows;
    return { slug, workspaceId, owner, profile, due, write, graph, plans, api, sent, cycle, runs, queueId };
  }

  it("refreshes the exact linked record after a delay and again before each channel", async () => {
    const f = await setup("object-refresh");
    await f.write("first", "expired");
    await f.write("second", "old");
    assert.equal((await runDateJourneySweep(t.deps)).enrolled, 2);
    assert.equal((await runDateJourneySweep(t.deps)).enrolled, 0);
    assert.equal((await f.cycle()).waiting, 2);
    const runs = await f.runs();
    assert.ok(runs.every((run) => !("ssn" in run.trigger_payload.record)));
    const id = runs.find((run) => run.trigger_payload.record_id === "first")!.run_id;
    assert.deepEqual(await resolveJourneyObjectTrigger(t.deps, randomUUID(), id), { status: "unavailable" });
    const expected = { profileId: f.owner, journeyId: f.graph.journeyId, versionId: f.graph.versionId };
    assert.equal((await resolveJourneyObjectTrigger(t.deps, f.workspaceId, id, expected)).status, "resolved");
    for (const mismatch of [{ profileId: await f.profile() }, { claimToken: randomUUID() }]) {
      const blocked = await resolveJourneyObjectTrigger(t.deps, f.workspaceId, id, { ...expected, ...mismatch });
      assert.equal(blocked.status, "unavailable");
    }
    await f.write("first", "annual");
    await f.write("second", "monthly");
    clock = new Date(clock.getTime() + 120_000);
    const result = await f.cycle(async (body) => {
      if (body.node_id === "email" && body.journey_run_id === id) await f.write("first", "updated");
      if (body.node_id === "email" && body.journey_run_id !== id) await f.write("second", "monthly", await f.profile());
    });
    assert.equal(result.messagesSent, 4);
    assert.equal(result.exited, 1);
    assert.ok(f.sent.every((body) => body.profile_id === f.owner && body.review_context === "connections-v1"));
    const first = f.sent.filter((body) => body.journey_run_id === id);
    assert.deepEqual(first.map((body) => body.node_id), ["email", "sms", "push"]);
    assert.deepEqual(first.map((body) => body.language_plan), [f.plans.email, f.plans.sms, f.plans.push]);
    for (const body of first) {
      assert.equal(body.version_id, f.graph.versionId);
      assert.equal(body.idempotency_key, `journey:${f.graph.journeyId}:run:${id}:node:${body.node_id}`);
    }
    assert.deepEqual(first.map((body) => body.trigger_props?.trigger), ["annual", "updated", "updated"].map((plan) => ({
      record_id: "first", record: { due: f.due, plan }, date_property: "due", date_value: f.due,
      occurrence_date: f.due, object_type: "subscriptions",
    })));
    assert.equal(f.sent.find((body) => body.journey_run_id !== id)?.trigger_props?.trigger.record.plan, "monthly");
  });

  it("exits stale runs while a changed date enters exactly once, even with the old run still waiting", async () => {
    const f = await setup("object-reschedule");
    const erased = await f.profile();
    await f.write("erased", "annual", erased);
    for (const id of ["changed", "missing", "replaced", "moved"]) await f.write(id, "annual");
    assert.equal((await runDateJourneySweep(t.deps)).enrolled, 5);
    assert.equal((await f.cycle()).waiting, 5);
    clock = new Date(clock.getTime() + 10_000);
    await erasePerson(t.deps, f.workspaceId, { user_id: erased }, "object-wait");
    await f.api("DELETE", "/objects/subscriptions/records/missing");
    await f.api("DELETE", "/objects/subscriptions/records/replaced");
    await f.write("replaced", "different");
    await f.write("moved", "annual", await f.profile());
    const tomorrow = new Date(clock.getTime() + 86_400_000);
    await f.write("changed", "future", f.owner, tomorrow.toISOString().slice(0, 10));
    clock = tomorrow;
    assert.equal((await runDateJourneySweep(t.deps)).enrolled, 1);
    assert.equal((await runDateJourneySweep(t.deps)).enrolled, 0);
    assert.equal((await f.cycle()).waiting, 1);
    assert.equal(f.sent.length, 0);
    clock = new Date(clock.getTime() + 120_000);
    assert.equal((await f.cycle()).messagesSent, 3);
    assert.ok(f.sent.every((body) => body.trigger_props?.trigger.record.plan === "future"));
    assert.equal((await runDateJourneySweep(t.deps)).enrolled, 0);
  });

  it("refuses manually supplied date payloads and marks a real held message for review revalidation", async () => {
    const f = await setup("object-manual", true);
    await f.write("review", "annual");
    assert.equal((await runDateJourneySweep(t.deps)).enrolled, 1);
    const [run] = await f.runs();
    const forged = await f.api("POST", `/journeys/${f.graph.journeyId}/enroll`, {
      profile_id: f.owner, trigger_payload: run!.trigger_payload, trigger_event_id: randomUUID(),
    });
    assert.deepEqual(await resolveJourneyObjectTrigger(t.deps, f.workspaceId, forged.run_id), { status: "unavailable" });
    await f.cycle();
    clock = new Date(clock.getTime() + 120_000);
    await f.cycle();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0]!.journey_run_id, run!.run_id);
    assert.equal(f.sent[0]!.review_context, "connections-v1");
    assert.deepEqual(f.sent[0]!.language_plan, f.plans.email);
    assert.equal((await f.runs()).find((r) => r.run_id === run!.run_id)?.status, "awaiting_review");
    const review = (overrides: Record<string, string> = {}) => {
      const params = new URLSearchParams({
        profile_id: f.owner, version_id: f.graph.versionId, node_id: "email", queue_id: f.queueId, channel: "email", ...overrides,
      });
      return t.call("GET", `/admin/v1/workspaces/${f.slug}/cdp/journeys/${f.graph.journeyId}/runs/${run!.run_id}/review-context?${params}`, { admin: true });
    };
    for (const [key, value] of Object.entries({
      queue_id: randomUUID(), profile_id: await f.profile(), version_id: randomUUID(), node_id: "sms", channel: "push",
    })) {
      const mismatch = await review({ [key]: value });
      assert.equal(mismatch.status, 409, mismatch.text);
      assert.equal(mismatch.json.error, "review_not_pending");
    }
    await f.write("review", "renewed");
    const fresh = await review();
    assert.equal(fresh.status, 200, fresh.text);
    assert.equal(fresh.json.status, "ready");
    assert.deepEqual(fresh.json.trigger.record, { due: f.due, plan: "renewed" });
    await f.write("review", "renewed", await f.profile());
    const stale = await review();
    assert.equal(stale.status, 409, stale.text);
    assert.equal(stale.json.error, "review_no_longer_eligible");
  });

  it("does not promote event properties into an object trigger, even when the keys look identical", async () => {
    const f = await setup("object-event", true);
    await f.write("event", "annual");
    const graph: JourneyGraph = {
      journeyId: randomUUID(), versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "visit", next: "email" },
        { id: "email", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: null },
      ],
    };
    await f.api("POST", "/journeys", {
      journey_id: graph.journeyId, name: "Visits", graph, status: "active", node_statuses: { email: "manual" },
    });
    const run = await f.api("POST", `/journeys/${graph.journeyId}/enroll`, {
      profile_id: f.owner, trigger_event_id: randomUUID(),
      trigger_payload: { date_property: "due", date_value: f.due, occurrence_date: f.due, object_type: "subscriptions",
        record_id: "event", record: { plan: "untrusted" }, triggerSource: "object_date" },
    });
    assert.deepEqual(await resolveJourneyObjectTrigger(t.deps, f.workspaceId, run.run_id), { status: "not_applicable" });
    await f.cycle();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0]!.review_context, "connections-v1");
    assert.equal(f.sent[0]!.trigger_props, undefined);
  });
});
