// Deliverable 5 journey runtime on Postgres 18: SMS and push dispatch, audience and date triggers, coupons, profile
// updates, re-entry, webhook retries and the opt-in CDP schedules.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { after, before, describe, it } from "node:test";
import { PostgresJourneyRunner, WEBHOOK_MAX_ATTEMPTS } from "@archwayai/connections-cdp";
import type { ChannelActionPort, CouponAllocation, JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { HttpCampaignsChannelActionPort } from "../src/cdp/campaigns-channel-port.ts";
import { runDateJourneySweep } from "../src/cdp/journey-enroll.ts";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { startCdpSchedules } from "../src/worker-process.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

type Sent = { url: string; body: Record<string, unknown>; headers: Headers };
const recordingFetch = (respond: (url: string, call: number) => Response) => {
  const calls: Sent[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>, headers: new Headers(init?.headers) });
    return respond(url, calls.length);
  }) as typeof fetch;
  return { calls, fetchImpl };
};
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const noopPort: ChannelActionPort = { send: async () => ({ sendId: "noop", status: "sent" }), retract: async () => {} };

describe("journey runtime (Live Postgres 18)", () => {
  let t: TestApp;
  let clock = new Date("2026-12-23T08:00:00.000Z");
  const tick = (ms: number) => { clock = new Date(clock.getTime() + ms); };

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => clock });
  });
  after(() => t.drop());

  const journey = (over: Partial<JourneyGraph> & Pick<JourneyGraph, "nodes">): JourneyGraph =>
    ({ journeyId: randomUUID(), versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [], ...over });
  const activate = async (slug: string, graph: JourneyGraph, nodeStatuses: Record<string, string> = {}) => {
    const res = await t.call("POST", `/admin/v1/workspaces/${slug}/cdp/journeys`, {
      admin: true, body: { journey_id: graph.journeyId, name: `J ${graph.journeyId.slice(0, 8)}`, status: "active", graph, node_statuses: nodeStatuses },
    });
    assert.equal(res.status, 201, res.text);
  };
  it("pages tied journey timestamps and checks one journey inside the workspace independently of the page", async () => {
    const w = await seedWorkspace(t, { slug: "jr-page", scope: "marketing" });
    const graphs = [1, 2].map(() => journey({ nodes: [
      { id: "entry", type: "entry", triggerKind: "event", eventName: "store_visited", next: null },
    ] }));
    for (const graph of graphs) await activate(w.slug, graph);
    const ids = graphs.map(g => g.journeyId).sort();
    const read = (params: string) => t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/journeys?${params}`, { admin: true });
    const first = await read("limit=1");
    assert.equal(first.json.journeys[0].journey_id, ids[0]);
    assert.equal(first.json.next_offset, 1);
    const next = await read("limit=1&offset=1");
    assert.equal(next.json.journeys[0].journey_id, ids[1]);
    assert.equal(next.json.journeys[0].awaiting_review, 0);
    assert.equal(next.json.next_offset, null);
    assert.equal((await read("journey_id=" + ids[1])).json.journeys[0].journey_id, ids[1]);
    assert.deepEqual((await read("journey_id=" + randomUUID())).json.journeys, []);
    assert.equal((await read("offset=-1")).status, 400);
  });

  const insertProfiles = async (workspaceId: string, attributes: Record<string, unknown>[]) => {
    const ids = attributes.map(() => randomUUID());
    await t.db.$client.query(
      `INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at, updated_at)
       SELECT $1::uuid, t.pid, t.attrs, $2::timestamptz, $2::timestamptz FROM unnest($3::uuid[], $4::jsonb[]) AS t(pid, attrs)`,
      [workspaceId, clock.toISOString(), ids, attributes.map((a) => JSON.stringify(a))],
    );
    return ids;
  };
  const enroll = (workspaceId: string, graph: JourneyGraph, profileId: string) =>
    new PostgresJourneyRunner({ sql: t.db.$client, channelPort: noopPort, now: () => clock }).enroll({ workspaceId, graph, profileId });
  const runsOf = async (journeyId: string) => (await t.db.execute<{ profile_id: string; entry_seq: number; status: string; trigger_payload: Record<string, unknown> }>(sql`
    SELECT profile_id, entry_seq, status, trigger_payload FROM journey_runs WHERE journey_id = ${journeyId}::uuid ORDER BY created_at, profile_id, entry_seq`)).rows;
  const stepsOf = async (runId: string) => (await t.db.execute<{ node_id: string; outcome: string; detail: Record<string, unknown> }>(sql`
    SELECT node_id, outcome, detail FROM journey_run_steps WHERE run_id = ${runId}::uuid ORDER BY step_log_id`)).rows;

  describe("Campaigns channel port", () => {
    const port = (fetchImpl: typeof fetch, configured = true) => new HttpCampaignsChannelActionPort({
      db: t.deps.db, fetch: fetchImpl, now: () => clock,
      ...(configured ? { campaignsBaseUrl: "https://campaigns.test", campaignsAdminKey: "internal-key" } : {}),
    });
    const TEMPLATE_VERSION = "8f14e45f-ceea-467f-a8f0-5c1a2b3c4d5e";
    const send = (
      p: HttpCampaignsChannelActionPort, channel: "email" | "sms" | "push", contextVars: Record<string, unknown> = {},
      templateVersionId = `tv_${channel}`,
    ) => p.send({
      workspaceId: "w1", journeyId: "j1", journeyRunId: "r1", nodeId: `n_${channel}`, profileId: "p1", channel,
      templateVersionId, idempotencyKey: `key_${channel}`, contextVars: { __journey_version_id: "v1", __node_mode: "live", ...contextVars },
    });
    const common = (channel: string, templateVersionId?: string) => ({
      workspace_id: "w1", flow_id: "j1", version_id: "v1", journey_run_id: "r1", node_id: `n_${channel}`, profile_id: "p1",
      ...(templateVersionId ? { template_version_id: templateVersionId } : {}), idempotency_key: `key_${channel}`, node_mode: "live",
    });

    it("sends SMS and push to /internal/channels/send with their own fields and leaves the email body as it was", async () => {
      const { calls, fetchImpl } = recordingFetch(() => json(200, { status: "sent", provider_message_id: "pm_1" }));
      const p = port(fetchImpl);
      assert.deepEqual(await send(p, "email", { subject: "Hi" }), { sendId: "pm_1", status: "sent" });
      const sms = { body: "Your size is back", title: "ignored", deep_link: "app://x" };
      assert.deepEqual(await send(p, "sms", sms), { sendId: "pm_1", status: "sent" });
      const push = { title: "Back in stock", body: "Your size is back", deep_link: "app://p/1", ignored: 3 };
      assert.deepEqual(await send(p, "push", push), { sendId: "pm_1", status: "sent" });
      assert.deepEqual(calls.map((c) => c.url), Array(3).fill("https://campaigns.test/internal/channels/send"));
      assert.deepEqual(calls[0]!.body, { ...common("email", "tv_email"), subject: "Hi", from_name: "Store", from_email: "hello@store.invalid" });
      // Campaigns refuses a non-UUID template_version_id on SMS and push, so `tv_sms`/`tv_push` are not sent.
      // trigger_props carries the journey context without the engine's `__` keys.
      assert.deepEqual(calls[1]!.body, { ...common("sms"), channel: "sms", body: "Your size is back", trigger_props: sms });
      assert.deepEqual(calls[2]!.body, {
        ...common("push"), channel: "push", title: "Back in stock", body: "Your size is back", deep_link: "app://p/1", trigger_props: push,
      });
      assert.equal(calls[1]!.headers.get("authorization"), "Bearer internal-key");
    });

    it("sends explicit SMS text when the journey context has it, bounded and trimmed", async () => {
      const { calls, fetchImpl } = recordingFetch(() => json(200, { status: "sent", provider_message_id: "pm_1" }));
      const p = port(fetchImpl);
      await send(p, "sms", { message: "Flash sale ends tonight" }); // `message` is the fallback key
      await send(p, "sms", { body: "  ", message: "From message" });
      await send(p, "sms", { body: "Look", media_urls: ["https://cdn.test/a.png", "not a url", 7, "ftp://x.test/b.png", `https://cdn.test/${"x".repeat(2_048)}`] });
      await send(p, "sms", { body: "x".repeat(2_000), media_urls: [] });
      await send(p, "sms", { body: "  Trim me  ", media_urls: Array.from({ length: 12 }, (_, i) => `https://cdn.test/${i}.png`) });
      const bodies = calls.map((c) => c.body as Record<string, unknown>);
      assert.deepEqual(bodies.map((b) => b.body), ["Flash sale ends tonight", "From message", "Look", "x".repeat(1_600), "Trim me"]);
      assert.deepEqual(bodies[2]!.media_urls, ["https://cdn.test/a.png"]);
      assert.equal("media_urls" in bodies[3]!, false);
      assert.deepEqual(bodies[4]!.media_urls, Array.from({ length: 10 }, (_, i) => `https://cdn.test/${i}.png`));
      for (const b of bodies) {
        assert.equal(b.channel, "sms");
        for (const forbidden of ["title", "deep_link", "image_url", "platform"]) assert.equal(forbidden in b, false);
      }
    });

    it("leaves SMS and push text to the stored template version and its trigger_props when the context has none", async () => {
      const { calls, fetchImpl } = recordingFetch(() => json(200, { status: "sent", provider_message_id: "pm_1" }));
      const p = port(fetchImpl);
      const vars = { coupon_code: "VIP-7Q2X", __exit_event: "order_placed" };
      assert.deepEqual(await send(p, "sms", vars, TEMPLATE_VERSION), { sendId: "pm_1", status: "sent" });
      assert.deepEqual(await send(p, "push", { ...vars, deep_link: "app://p/1" }, TEMPLATE_VERSION), { sendId: "pm_1", status: "sent" });
      assert.deepEqual(calls[0]!.body, {
        ...common("sms", TEMPLATE_VERSION), channel: "sms", trigger_props: { coupon_code: "VIP-7Q2X" }, exit_event: "order_placed",
      });
      assert.deepEqual(calls[1]!.body, {
        ...common("push", TEMPLATE_VERSION), channel: "push", deep_link: "app://p/1",
        trigger_props: { coupon_code: "VIP-7Q2X", deep_link: "app://p/1" }, exit_event: "order_placed",
      });
      assert.ok(!JSON.stringify(calls.map((c) => c.body)).includes("Update from your store"));
    });

    it("fails closed without calling Campaigns when SMS or push has no text and no stored template version", async () => {
      const { calls, fetchImpl } = recordingFetch(() => json(200, { status: "sent", provider_message_id: "pm_1" }));
      const p = port(fetchImpl);
      assert.deepEqual(await send(p, "sms", { coupon_code: "VIP-7Q2X" }), { sendId: "key_sms", status: "skipped" });
      assert.deepEqual(await send(p, "sms", { body: "   " }, "not-a-uuid"), { sendId: "key_sms", status: "skipped" });
      assert.deepEqual(await send(p, "push"), { sendId: "key_push", status: "skipped" });
      // A deep link is not text: a push with only a link still has nothing to say.
      assert.deepEqual(await send(p, "push", { deep_link: "app://p/1" }), { sendId: "key_push", status: "skipped" });
      // Without a template Campaigns needs both push title and body, so half a push is skipped too.
      assert.deepEqual(await send(p, "push", { body: "No title" }), { sendId: "key_push", status: "skipped" });
      assert.deepEqual(await send(p, "push", { title: "No body" }), { sendId: "key_push", status: "skipped" });
      assert.equal(calls.length, 0);
      // The same holds under CONNECTIONS_DRY_RUN_ALL and with Campaigns unconfigured.
      const fenced = new HttpCampaignsChannelActionPort({
        db: t.deps.db, fetch: fetchImpl, now: () => clock, campaignsBaseUrl: "https://campaigns.test", campaignsAdminKey: "k",
        shadowFence: { dryRunAll: true, keepClickHouse: true },
      });
      assert.equal((await send(fenced, "sms")).status, "skipped");
      assert.equal((await send(port(fetchImpl, false), "push")).status, "skipped");
      assert.equal(calls.length, 0);
    });

    it("bounds push title, body and deep link", async () => {
      const { calls, fetchImpl } = recordingFetch(() => json(200, { status: "sent", provider_message_id: "pm_1" }));
      const p = port(fetchImpl);
      const longest = `app://p/${"x".repeat(2_048 - "app://p/".length)}`;
      await send(p, "push", { title: ` ${"t".repeat(300)} `, body: "b".repeat(3_000), deep_link: longest });
      // The stored template supplies the missing title.
      await send(p, "push", { message: "Only a message", deep_link: `${longest}x`, media_urls: ["https://cdn.test/a.png"] }, TEMPLATE_VERSION);
      const bodies = calls.map((c) => c.body as Record<string, unknown>);
      assert.deepEqual([bodies[0]!.title, bodies[0]!.body, bodies[0]!.deep_link], ["t".repeat(200), "b".repeat(2_000), longest]);
      assert.equal(longest.length, 2_048);
      // A link over 2048 characters is dropped rather than cut into a link to the wrong place.
      assert.equal("deep_link" in bodies[1]!, false);
      assert.equal("title" in bodies[1]!, false);
      assert.equal(bodies[1]!.body, "Only a message");
      assert.equal(bodies[1]!.template_version_id, TEMPLATE_VERSION);
      for (const b of bodies) {
        assert.equal(b.channel, "push");
        assert.equal("media_urls" in b, false);
      }
    });

    it("defers an SMS on 5xx and 429 like email, and when Campaigns is not configured", async () => {
      const { fetchImpl } = recordingFetch((_, n) => json(n === 1 ? 503 : 429, {}));
      assert.equal((await send(port(fetchImpl), "sms", { body: "Hi" })).status, "deferred");
      assert.equal((await send(port(fetchImpl), "push", {}, TEMPLATE_VERSION)).status, "deferred");
      assert.equal((await send(port(fetchImpl, false), "sms", { body: "Hi" })).status, "deferred");
    });

    it("allocates a coupon, reports an empty pool, defers an outage and refuses a malformed answer", async () => {
      const req = { workspaceId: "w1", journeyId: "j1", journeyRunId: "r1", nodeId: "c1", profileId: "p1", poolId: "pool_10off", idempotencyKey: "k1" };
      const answers = [json(200, { code: "SAVE10" }), json(409, { error: "pool_exhausted" }), json(503, {}), json(429, {}), json(200, {}), json(400, {})];
      const { calls, fetchImpl } = recordingFetch((_, n) => answers[n - 1]!);
      const p = port(fetchImpl);
      const outcomes: CouponAllocation[] = [];
      for (let i = 0; i < 4; i++) outcomes.push(await p.allocateCoupon(req));
      assert.deepEqual(outcomes, [{ status: "allocated", code: "SAVE10" }, { status: "exhausted" }, { status: "deferred" }, { status: "deferred" }]);
      await assert.rejects(p.allocateCoupon(req), /coupons\/allocate failed \(200\)/);
      await assert.rejects(p.allocateCoupon(req), /coupons\/allocate failed \(400\)/);
      assert.equal(calls[0]!.url, "https://campaigns.test/internal/coupons/allocate");
      assert.deepEqual(calls[0]!.body, { workspace_id: "w1", pool_id: "pool_10off", profile_id: "p1", flow_id: "j1", journey_run_id: "r1", node_id: "c1", idempotency_key: "k1" });
      assert.deepEqual(await port(fetchImpl, false).allocateCoupon(req), { status: "deferred" });
    });
  });

  it("enrolls once ever by default, and with a cooldown again only after the last run ended and the cooldown passed", async () => {
    const w = await seedWorkspace(t, { slug: "jr-reentry", scope: "marketing" });
    const entry = { id: "entry", type: "entry" as const, triggerKind: "event" as const, eventName: "store_visited", next: null };
    const once = journey({ nodes: [entry] });
    const again = journey({ nodes: [entry], reentryCooldownSeconds: 3_600 });
    await activate(w.slug, once);
    await activate(w.slug, again);
    const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, { admin: true, body: { customer_id: "reentry_1" } });
    assert.equal(created.status, 201, created.text);
    let n = 0;
    const visit = async () => {
      const res = await t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: { event_id: `evt_visit_${++n}`, event_name: "store_visited", occurred_at: clock.toISOString(), identity: { user_id: "reentry_1" }, consent: { scope: "marketing" } },
      });
      assert.ok(res.status < 300, res.text);
    };
    const seqs = async (graph: JourneyGraph) => (await runsOf(graph.journeyId)).map((r) => [r.entry_seq, r.status]);

    await visit();
    await visit(); // first run still active
    assert.deepEqual(await seqs(once), [[1, "waiting_time"]]);
    assert.deepEqual(await seqs(again), [[1, "waiting_time"]]);
    await runJourneyWorkerCycle(t.deps, { workerId: "jr-reentry", channelPort: noopPort });
    tick(10 * 60_000);
    await visit(); // run ended, cooldown not passed
    assert.deepEqual(await seqs(again), [[1, "completed"]]);
    tick(60 * 60_000);
    await visit();
    assert.deepEqual(await seqs(once), [[1, "completed"]]);
    assert.deepEqual(await seqs(again), [[1, "completed"], [2, "waiting_time"]]);
  });

  it("enrolls audience_enter and audience_exit journeys from the materializer's diff, once per transition", async () => {
    const w = await seedWorkspace(t, { slug: "jr-audience", scope: "marketing" });
    const [a, b] = await insertProfiles(w.workspaceId, [{ country: "US" }, { country: "FR" }]) as [string, string];
    const audience = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences`, {
      admin: true,
      body: { name: "US shoppers", ir: { version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers", root: { kind: "property", property: "country", op: "eq", value: "US" } } },
    });
    assert.equal(audience.status, 201, audience.text);
    const audienceId = audience.json.audience_id as string;
    const onEnter = journey({ nodes: [{ id: "entry", type: "entry", triggerKind: "audience_enter", audienceId, next: null }] });
    const onExit = journey({ nodes: [{ id: "entry", type: "entry", triggerKind: "audience_exit", audienceId, next: null }] });
    const elsewhere = journey({ nodes: [{ id: "entry", type: "entry", triggerKind: "audience_enter", audienceId: randomUUID(), next: null }] });
    for (const graph of [onEnter, onExit, elsewhere]) await activate(w.slug, graph);
    const materialize = async () => {
      const res = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/materialize`, { admin: true, body: {} });
      assert.equal(res.status, 200, res.text);
      return res.json.journeys_enrolled as number;
    };
    const profilesIn = async (graph: JourneyGraph) => (await runsOf(graph.journeyId)).map((r) => r.profile_id);
    const setCountry = (pid: string, country: string) =>
      t.db.execute(sql`UPDATE cdp_profiles SET attributes = jsonb_build_object('country', ${country}::text) WHERE profile_id = ${pid}::uuid`);

    assert.equal(await materialize(), 1);
    assert.deepEqual(await profilesIn(onEnter), [a]);
    assert.deepEqual((await runsOf(onEnter.journeyId))[0]!.trigger_payload, { audience_id: audienceId, audience_name: "US shoppers", trigger_event_name: "audience_entered" });
    assert.equal(await materialize(), 0);

    tick(60_000);
    await setCountry(a, "FR");
    await setCountry(b, "US");
    assert.equal(await materialize(), 2);
    assert.deepEqual(await profilesIn(onEnter), [a, b]);
    assert.deepEqual(await profilesIn(onExit), [a]);
    assert.deepEqual(await profilesIn(elsewhere), []);

    // A re-enters the audience, but the journey has no re-entry setting.
    await runJourneyWorkerCycle(t.deps, { workerId: "jr-audience", channelPort: noopPort });
    tick(60_000);
    await setCountry(a, "US");
    assert.equal(await materialize(), 0);
    assert.deepEqual(await profilesIn(onEnter), [a, b]);
  });

  it("enrolls a yearly profile date and an object date once per day, and again the next year", async () => {
    const w = await seedWorkspace(t, { slug: "jr-dates", scope: "marketing" });
    const [birthday, other, malformed, pets] = await insertProfiles(w.workspaceId, [
      { birthdate: "1990-12-23" }, { birthdate: "1985-06-01" }, { birthdate: "12/23/1990" }, {},
    ]) as [string, string, string, string];
    const type = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/objects/types`, {
      admin: true, body: { slug: "pets", name: "Pets", fields: { name: { type: "string" }, adopted_on: { type: "date", required: true } } },
    });
    assert.equal(type.status, 201, type.text);
    const records = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/objects/pets/records`, {
      admin: true,
      body: { records: [
        { record_id: "pet_rex", profile_id: pets, attributes: { name: "Rex", adopted_on: "2021-12-23" } },
        { record_id: "pet_ivy", profile_id: pets, attributes: { name: "Ivy", adopted_on: "2022-01-05" } },
      ] },
    });
    assert.equal(records.status, 200, records.text);
    const birthdays = journey({ nodes: [{ id: "entry", type: "entry", triggerKind: "date_property", dateProperty: { source: "profile", field: "birthdate", recurrence: "yearly" }, next: null }] });
    const adoptions = journey({ nodes: [{ id: "entry", type: "entry", triggerKind: "date_property", dateProperty: { source: "object", objectType: "pets", field: "adopted_on", recurrence: "yearly" }, next: null }] });
    await activate(w.slug, birthdays);
    await activate(w.slug, adoptions);

    assert.deepEqual(await runDateJourneySweep(t.deps), { journeys: 2, enrolled: 2 });
    assert.deepEqual((await runsOf(birthdays.journeyId)).map((r) => r.profile_id), [birthday]);
    const [adoption] = await runsOf(adoptions.journeyId);
    assert.equal(adoption!.profile_id, pets);
    assert.deepEqual(adoption!.trigger_payload, {
      date_property: "adopted_on", date_value: "2021-12-23", occurrence_date: "2026-12-23",
      object_type: "pets", record_id: "pet_rex", record: { name: "Rex", adopted_on: "2021-12-23" },
    });
    assert.ok(![other, malformed].includes((await runsOf(birthdays.journeyId))[0]!.profile_id));

    tick(6 * 3_600_000);
    assert.deepEqual(await runDateJourneySweep(t.deps), { journeys: 2, enrolled: 0 });
    await runJourneyWorkerCycle(t.deps, { workerId: "jr-dates", channelPort: noopPort, limit: 10 });
    assert.deepEqual(await runDateJourneySweep(t.deps), { journeys: 2, enrolled: 0 });

    clock = new Date("2027-12-23T08:00:00.000Z");
    assert.deepEqual(await runDateJourneySweep(t.deps), { journeys: 2, enrolled: 2 });
    assert.deepEqual((await runsOf(birthdays.journeyId)).map((r) => [r.entry_seq, r.status]), [[1, "completed"], [2, "waiting_time"]]);
  });

  it("assigns a coupon after a deferred try, writes profile attributes, and sends the SMS with the code", async () => {
    const w = await seedWorkspace(t, { slug: "jr-tiles", scope: "marketing" });
    const [pid] = await insertProfiles(w.workspaceId, [{ tier: "silver", city: "Oslo" }]) as [string];
    const graph = journey({ nodes: [
      { id: "entry", type: "entry", triggerKind: "event", eventName: "start", next: "coupon" },
      { id: "coupon", type: "assign_coupon", poolId: "pool_vip", contextKey: "coupon_code", next: "promote" },
      { id: "promote", type: "update_profile", set: { vip: true, tier: null }, next: "split" },
      { id: "split", type: "conditional_split", branches: [{ label: "vip", field: "person.vip", op: "eq", value: true, next: "sms" }], elseNext: null },
      { id: "sms", type: "send_message", channel: "sms", templateVersionId: "tv_sms", next: "draft_coupon" },
      { id: "draft_coupon", type: "assign_coupon", poolId: "pool_other", contextKey: "other_code", next: null },
    ] });
    await activate(w.slug, graph, { coupon: "live", promote: "live", sms: "live" });
    const { runId } = await enroll(w.workspaceId, graph, pid);
    const allocations: { poolId: string; idempotencyKey: string }[] = [];
    const sends: Record<string, unknown>[] = [];
    const port: ChannelActionPort = {
      send: async (req) => {
        sends.push({ channel: req.channel, code: req.contextVars.coupon_code });
        return { sendId: "sms_1", status: "sent" };
      },
      retract: async () => {},
      allocateCoupon: async (req) => {
        allocations.push({ poolId: req.poolId, idempotencyKey: req.idempotencyKey });
        return allocations.length === 1 ? { status: "deferred" } : { status: "allocated", code: "VIP-7Q2X" };
      },
    };

    const first = await runJourneyWorkerCycle(t.deps, { workerId: "jr-tiles", channelPort: port, deferRetrySec: 60 });
    assert.equal(first.deferred, 1);
    tick(61_000);
    const second = await runJourneyWorkerCycle(t.deps, { workerId: "jr-tiles", channelPort: port, deferRetrySec: 60 });
    assert.equal(second.completed, 1);
    assert.equal(second.messagesSent, 1);
    assert.deepEqual(allocations.map((a) => a.poolId), ["pool_vip", "pool_vip"]);
    assert.equal(allocations[0]!.idempotencyKey, allocations[1]!.idempotencyKey);
    assert.deepEqual(sends, [{ channel: "sms", code: "VIP-7Q2X" }]);
    const profile = await t.db.execute<{ attributes: Record<string, unknown> }>(sql`SELECT attributes FROM cdp_profiles WHERE profile_id = ${pid}::uuid`);
    assert.deepEqual(profile.rows[0]!.attributes, { city: "Oslo", vip: true });
    const steps = await stepsOf(runId);
    assert.deepEqual(steps.map((s) => [s.node_id, s.outcome]), [
      ["entry", "advanced"], ["coupon", "deferred_retry"], ["coupon", "coupon_allocated"], ["promote", "profile_updated"],
      ["split", "split"], ["sms", "sent"], ["draft_coupon", "skipped_draft"],
    ]);
    assert.ok(!JSON.stringify(steps).includes("VIP-7Q2X"), "the step log never holds the coupon code");
  });

  it("does not write a profile once it is erased, and logs an empty coupon pool or a port without coupons", async () => {
    const w = await seedWorkspace(t, { slug: "jr-tile-edges", scope: "marketing" });
    const [erased, kept] = await insertProfiles(w.workspaceId, [{ tier: "a" }, { tier: "b" }]) as [string, string];
    const graph = journey({ nodes: [
      { id: "entry", type: "entry", triggerKind: "event", eventName: "start", next: "coupon" },
      { id: "coupon", type: "assign_coupon", poolId: "pool_empty", contextKey: "coupon_code", next: "promote" },
      { id: "promote", type: "update_profile", set: { tier: "z" }, next: null },
    ] });
    await activate(w.slug, graph, { coupon: "live", promote: "live" });
    const erasedRun = await enroll(w.workspaceId, graph, erased);
    const keptRun = await enroll(w.workspaceId, graph, kept);
    const port: ChannelActionPort = {
      ...noopPort,
      allocateCoupon: async (req) => {
        if (req.profileId === erased) await erasePerson(t.deps, w.workspaceId, { user_id: erased }, "jr-midflight");
        return { status: "exhausted" };
      },
    };
    await runJourneyWorkerCycle(t.deps, { workerId: "jr-edges", channelPort: port, concurrency: 1 });
    const tiers = await t.db.execute<{ profile_id: string; tier: string }>(sql`
      SELECT profile_id, attributes ->> 'tier' AS tier FROM cdp_profiles WHERE workspace_id = ${w.workspaceId}::uuid`);
    assert.deepEqual(tiers.rows, [{ profile_id: kept, tier: "z" }]);
    assert.deepEqual((await stepsOf(keptRun.runId)).map((s) => s.outcome), ["advanced", "coupon_exhausted", "profile_updated"]);
    assert.equal((await stepsOf(erasedRun.runId)).some((s) => s.outcome === "profile_updated"), false);

    const [third] = await insertProfiles(w.workspaceId, [{}]) as [string];
    const thirdRun = await enroll(w.workspaceId, graph, third);
    await runJourneyWorkerCycle(t.deps, { workerId: "jr-edges-2", channelPort: noopPort });
    assert.deepEqual((await stepsOf(thirdRun.runId)).map((s) => s.outcome), ["advanced", "coupon_unsupported", "profile_updated"]);
  });

  it("retries a webhook on 5xx, 429 and network errors with growing waits, and gives up after the last attempt", async (ctx) => {
    const lookup = ctx.mock.method(dns, "lookup", async () => [{ address: "1.1.1.1", family: 4 }]);
    syncBuiltinESMExports();
    ctx.after(() => {
      lookup.mock.restore();
      syncBuiltinESMExports();
    });
    const w = await seedWorkspace(t, { slug: "jr-webhook", scope: "marketing" });
    const [recovers, fails] = await insertProfiles(w.workspaceId, [{}, {}]) as [string, string];
    const graph = journey({ nodes: [
      { id: "entry", type: "entry", triggerKind: "event", eventName: "start", next: "hook" },
      { id: "hook", type: "webhook", url: "https://hooks.retry.example/notify", next: null },
    ] });
    await activate(w.slug, graph, { hook: "live" });
    const recoversRun = await enroll(w.workspaceId, graph, recovers);
    const failsRun = await enroll(w.workspaceId, graph, fails);
    const keys = new Map<string, Set<string>>();
    let recoversCalls = 0;
    const deps = {
      ...t.deps,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { profile_id: string };
        const headers = new Headers(init?.headers);
        keys.set(body.profile_id, (keys.get(body.profile_id) ?? new Set()).add(headers.get("x-archway-idempotency-key")!));
        if (body.profile_id === fails) return new Response(null, { status: 500 });
        recoversCalls += 1;
        if (recoversCalls === 1) return new Response(null, { status: 503 });
        if (recoversCalls === 2) throw new TypeError("fetch failed");
        if (recoversCalls === 3) return new Response(null, { status: 429, headers: { "retry-after": "600" } });
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    };
    const wakes: string[] = [];
    for (let cycle = 0; cycle < WEBHOOK_MAX_ATTEMPTS + 1; cycle++) {
      await runJourneyWorkerCycle(deps, { workerId: "jr-webhook", channelPort: noopPort });
      const wake = await t.db.execute<{ next_wake_at: Date | null }>(sql`SELECT next_wake_at FROM journey_runs WHERE run_id = ${recoversRun.runId}::uuid`);
      if (wake.rows[0]!.next_wake_at) wakes.push(`${(new Date(wake.rows[0]!.next_wake_at).getTime() - clock.getTime()) / 1000}`);
      tick(3_600_000);
    }
    // 30s after the 503, 60s after the network error, then the 600s Retry-After instead of 120s.
    assert.deepEqual(wakes, ["30", "60", "600"]);
    const outcomes = async (runId: string) => (await stepsOf(runId)).filter((s) => s.node_id === "hook").map((s) => [s.outcome, s.detail.status ?? null, s.detail.attempt ?? s.detail.attempts]);
    assert.deepEqual(await outcomes(recoversRun.runId), [
      ["webhook_retry_scheduled", 503, 1], ["webhook_retry_scheduled", null, 2], ["webhook_retry_scheduled", 429, 3], ["webhook_sent", 204, 4],
    ]);
    const failed = await outcomes(failsRun.runId);
    assert.equal(failed.length, WEBHOOK_MAX_ATTEMPTS);
    assert.deepEqual(failed.at(-1), ["webhook_failed", 500, WEBHOOK_MAX_ATTEMPTS]);
    assert.deepEqual((await runsOf(graph.journeyId)).map((r) => r.status), ["completed", "completed"]);
    assert.deepEqual([...keys.values()].map((set) => set.size), [1, 1]);
    const context = await t.db.execute<{ context_vars: Record<string, unknown> }>(sql`SELECT context_vars FROM journey_runs WHERE run_id = ${recoversRun.runId}::uuid`);
    assert.equal(Object.keys(context.rows[0]!.context_vars).some((k) => k.startsWith("__webhook_attempts")), false);
  });

  it("schedules cohort syncs and the date sweep only when CDP is on and their interval is set", async () => {
    const scheduled: number[] = [];
    const schedule = (every: number) => { scheduled.push(every); };
    const on = { ...t.deps, cdpEnabled: true };
    assert.deepEqual(startCdpSchedules(on, {}, schedule), []);
    assert.deepEqual(startCdpSchedules({ ...t.deps, cdpEnabled: false }, { CDP_COHORT_SYNC_INTERVAL_MS: "60000" }, schedule), []);
    assert.deepEqual(startCdpSchedules(on, { CDP_COHORT_SYNC_INTERVAL_MS: "0", CDP_JOURNEY_DATE_SWEEP_INTERVAL_MS: "-1" }, schedule), []);
    assert.deepEqual(
      startCdpSchedules(on, { CDP_COHORT_SYNC_INTERVAL_MS: "5000", CDP_JOURNEY_DATE_SWEEP_INTERVAL_MS: "3600000" }, schedule),
      ["CDP_COHORT_SYNC_INTERVAL_MS", "CDP_JOURNEY_DATE_SWEEP_INTERVAL_MS"],
    );
    assert.deepEqual(scheduled, [10_000, 3_600_000]);

    const logs: Record<string, unknown>[] = [];
    let run: (() => Promise<void>) | undefined;
    startCdpSchedules({ ...on, log: (entry) => { logs.push(entry); } }, { CDP_COHORT_SYNC_INTERVAL_MS: "60000" }, (_every, fn) => { run = fn; },
      [{ env: "CDP_COHORT_SYNC_INTERVAL_MS", minMs: 10_000, run: async () => { throw new Error("boom"); } }]);
    await run!();
    assert.equal(logs[0]?.msg, "cdp scheduled job failed");
    assert.equal(logs[0]?.job, "CDP_COHORT_SYNC_INTERVAL_MS");
  });
});
