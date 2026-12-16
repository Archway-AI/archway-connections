import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { segmentAdapter, klaviyoAdapter } from "@archwayai/connections-destinations";
import { deliveries, events } from "../src/db/schema.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, fakeAdapter, seedWorkspace } from "./helpers.ts";

const base = "/admin/v1/workspaces/shop/destinations";
const initial = new Date("2026-12-10T11:00:00Z");
const relay = { credential_ref: "outbound", type: "segment", name: "temporary", enabled: true, config: { targets: ["Klaviyo"] } };
const native = { credential_ref: "direct", type: "klaviyo", name: "direct", enabled: false };

async function setup(ctx: TestContext) {
  let now = initial;
  const t = await createTestApp({
    now: () => now, credentials: { get: async () => ({ write_key: "outbound_fixture", token: "fake" }) },
    adapters: { segment: segmentAdapter, klaviyo: fakeAdapter("klaviyo", "marketing") },
  });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const filter = { source_ids: [w.httpSourceId] };
  const create = (body: object) => t.call("POST", base, { admin: true, body: { event_filter: filter, ...body } });
  const patch = (id: string, body: object) => t.call("PATCH", base + "/" + id, { admin: true, body });
  const advance = () => { now = new Date(now.getTime() + 60_000); };
  const track = (id: string, extra = {}) => t.call("POST", "/v1/t", {
    key: w.writeKey, body: { event: "Trial Started", messageId: id, userId: "alice", anonymousId: "visitor-01",
      timestamp: now.toISOString(), consent: { scope: "marketing" }, ...extra },
  });
  const pair = async (targets = ["Klaviyo"]) => {
    const segment = await create({ ...relay, config: { targets } });
    const direct = await create(native);
    assert.equal(segment.status, 201, segment.text);
    assert.equal(direct.status, 201, direct.text);
    const path = base + "/" + segment.json.id + "/segment-handoff";
    const handoff = (to: "direct" | "segment", revision?: string) => t.call("POST", path, {
      admin: true, body: { target: "Klaviyo", direct_id: direct.json.id, to, revision },
    });
    return { handoff, segment: segment.json.id as string, direct: direct.json.id as string };
  };
  return { t, w, create, patch, advance, track, pair };
}

it("restricts a relay to one authenticated source and excludes other writers even under concurrent changes", async (ctx) => {
  const { w, create, patch } = await setup(ctx);
  assert.equal((await create({ ...relay, event_filter: {} })).status, 409);
  assert.equal((await create({ ...relay, event_filter: { source_ids: [w.engineSourceId] } })).status, 409);
  const results = await Promise.all([create(relay), create({ ...relay, name: "second" })]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  const direct = await create(native);
  assert.equal((await patch(direct.json.id, { enabled: true })).status, 409);
  assert.equal((await create({ ...native, name: "all sources", enabled: true, event_filter: {} })).status, 409);
  assert.equal((await create({ ...native, name: "different source", enabled: true, event_filter: { source_ids: [w.engineSourceId] } })).status, 201);
});

it("compares a route, drains retries, switches to direct delivery once, then rolls back for future events", async (ctx) => {
  const { t, pair, advance, track, patch } = await setup(ctx);
  const { handoff, segment, direct } = await pair();
  const eventId = "order_trial_001";
  assert.equal((await track(eventId)).json.results[0].routed[segment], "pending");
  assert.equal((await track(eventId)).json.results[0].status, "duplicate");
  t.vendor.respond = () => ({ status: 503 });
  await runWorkerOnce(t.deps);
  const busy = await handoff("direct");
  assert.equal(busy.status, 200, busy.text);
  assert.equal(busy.json.unsettled, 1);
  assert.equal((await handoff("direct", busy.json.revision)).status, 409);
  assert.equal((await patch(segment, { config: { targets: ["Amplitude"] } })).status, 409);
  assert.equal((await track("opted_out_001", { integrations: { Klaviyo: false } })).status, 202);
  advance();
  t.vendor.respond = () => ({ status: 200 });
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 2);
  const attempts = t.vendor.requests.map(r => JSON.parse(r.body).batch[0]);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(attempts[0].messageId, eventId);
  assert.equal(attempts[0].event, "Trial Started");
  assert.deepEqual(attempts[0].integrations, { All: false, Klaviyo: true });
  const preview = await handoff("direct");
  assert.deepEqual(preview.json.comparison, { both: 1, segment_only: 0, direct_only: 0, neither: 1 });
  assert.equal(preview.json.segment.delivered, 1);
  assert.ok(!JSON.stringify(preview.json).includes("alice"));
  assert.equal(preview.json.applied, false);
  const changes = await Promise.all([handoff("direct", preview.json.revision), handoff("direct", preview.json.revision)]);
  assert.deepEqual(changes.map(r => r.status).sort(), [200, 409]);
  assert.equal(changes.find(r => r.status === 200)?.json.applied, true);
  const past = await t.call("POST", base + "/" + direct + "/replay", { admin: true, body: {
    mode: "failed", from: initial.toISOString(), to: new Date(initial.getTime() + 1000).toISOString(),
  } });
  assert.equal(past.json.requeued, 0);
  advance();
  assert.deepEqual((await track("direct_0001")).json.results[0].routed, { [direct]: "pending" });
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.received.get("direct_0001"), 1);
  const rollback = await handoff("segment");
  assert.equal((await handoff("segment", rollback.json.revision)).json.applied, true);
  advance();
  assert.deepEqual((await track("rollback_001")).json.results[0].routed, { [segment]: "pending" });
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 4);
  assert.equal(JSON.parse(t.vendor.requests[3]!.body).batch[0].messageId, "rollback_001");
});

it("removes only the migrated target and retains other approved destinations on the same relay", async (ctx) => {
  const { t, track, pair } = await setup(ctx);
  const { handoff } = await pair(["Klaviyo", "Amplitude"]);
  const preview = await handoff("direct");
  assert.equal(preview.status, 200);
  assert.equal((await handoff("direct", preview.json.revision)).status, 200);
  await track("multi_test_01");
  await runWorkerOnce(t.deps);
  const post = t.vendor.requests.find(r => r.url.includes("segment.io"));
  assert.deepEqual(JSON.parse(post!.body).batch[0].integrations, { All: false, Amplitude: true });
  assert.equal(t.vendor.received.get("multi_test_01"), 1);
});

it("honors revocation while a Segment destination is disabled and never delivers the old event on resume", async (ctx) => {
  const { t, track, pair, patch, advance } = await setup(ctx);
  const { segment } = await pair();
  await track("pre_denial_0001");
  assert.equal((await patch(segment, { enabled: false })).status, 200);
  advance();
  await track("denial_0001", { consent: { scope: "denied" }, integrations: { All: false } });
  assert.equal((await patch(segment, { enabled: true })).status, 200);
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 0);
  assert.equal((await t.db.select().from(deliveries))[0]!.status, "blocked_consent");
});

it("cancels queued user-only server events on explicit withdrawal without persisting user ID in the denied event", async (ctx) => {
  const { t, w, track, pair, advance } = await setup(ctx);
  await pair();
  await track("prior_user_event", { anonymousId: undefined });
  advance();
  await t.call("POST", "/v1/consent", { key: w.writeKey, body: {
    messageId: "deny_user_only", userId: "alice", timestamp: new Date(initial.getTime() + 10_000).toISOString(),
    consent: { scope: "denied" },
  } });
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 0);
  const denied = (await t.db.select().from(events)).find(r => r.eventId === "deny_user_only");
  assert.ok(denied);
  assert.ok(!JSON.stringify(denied).includes("alice"));
});

it("invalidates old previews, protects the route through edits and disallows duplicate ownership", async ctx => {
  const { t, pair, create, patch, track, advance, w } = await setup(ctx);
  const { segment, direct, handoff } = await pair();
  const preview = await handoff("direct");
  assert.equal((await patch(direct, { event_filter: { include: ["trial_started"] } })).status, 200);
  assert.equal((await handoff("direct", preview.json.revision)).status, 409);
  assert.equal((await handoff("direct", (await handoff("direct")).json.revision)).status, 200);
  assert.equal((await patch(direct, { event_filter: { source_ids: [w.httpSourceId] } })).status, 200);
  assert.equal((await patch(direct, { event_filter: { source_ids: null } })).status, 409);
  assert.equal((await create({ ...native, name: "duplicate", enabled: true })).status, 409);
  assert.equal((await patch(segment, { enabled: true })).status, 409);
  advance();
  await track("switch_123");
  await runWorkerOnce(t.deps);
  assert.equal((await handoff("segment", (await handoff("segment")).json.revision)).status, 200);
  const repeat = await t.call("POST", base + "/" + segment + "/replay", { admin: true, body: {
    mode: "all", from: initial.toISOString(), to: new Date(initial.getTime() + 120_000).toISOString(),
  } });
  assert.equal(repeat.json.requeued, 0);
  assert.equal((await patch(direct, { enabled: true })).status, 409);
});

it("does not lose remaining destinations if a multi-target relay is paused during rollback", async ctx => {
  const { pair, patch } = await setup(ctx);
  const { segment, handoff } = await pair(["Klaviyo", "Amplitude"]);
  assert.equal((await handoff("direct", (await handoff("direct")).json.revision)).status, 200);
  assert.equal((await patch(segment, { enabled: false })).status, 200);
  const preview = await handoff("segment");
  assert.equal(preview.status, 409);
});

it("compares and switches the real Klaviyo mapper without sending an event to Segment after cutover", async ctx => {
  const { t, pair, track, patch, advance } = await setup(ctx);
  t.deps.adapters.klaviyo = klaviyoAdapter;
  t.deps.credentials = { get: async () => ({ write_key: "outbound_fixture", private_api_key: "fake" }) };
  const { handoff, direct } = await pair();
  await track("first_klaviyo");
  await runWorkerOnce(t.deps);
  const preview = await handoff("direct");
  assert.equal(preview.json.comparison.segment_only, 1);
  assert.equal((await patch(direct, { config: { eventMap: { trial_started: "Trial Started" } } })).status, 200);
  const ready = await handoff("direct");
  assert.equal(ready.json.comparison.both, 1);
  assert.equal((await handoff("direct", ready.json.revision)).status, 200);
  advance();
  await track("second_klaviyo");
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 2);
  assert.equal(t.vendor.requests[1]?.url, "https://a.klaviyo.com/api/events");
  assert.equal(JSON.parse(t.vendor.requests[1]!.body).data.attributes.unique_id, "second_klaviyo");
});

it("applies an explicit consent denial on track even when the server has no device identifier", async ctx => {
  const { t, pair, track, advance } = await setup(ctx);
  await pair();
  await track("prior_user_only", { anonymousId: undefined });
  advance();
  await track("denial_user_only", { anonymousId: undefined, consent: { scope: "denied" } });
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 0);
});

it("reserves the writer through a pause, including ordinary creates, config changes and rollback", async ctx => {
  const { t, pair, create, patch, track } = await setup(ctx);
  const { segment, direct, handoff } = await pair();
  await track("before_pause");
  await runWorkerOnce(t.deps);
  assert.equal((await patch(segment, { enabled: false })).status, 200);
  assert.equal((await patch(direct, { enabled: true })).status, 409);
  assert.equal((await create({ ...native, name: "another", enabled: true })).status, 409);
  assert.equal((await patch(segment, { config: { targets: ["Amplitude"] } })).status, 409);
  assert.equal((await patch(segment, { enabled: true })).status, 200);
  assert.equal((await handoff("direct", (await handoff("direct")).json.revision)).status, 200);
  assert.equal((await patch(direct, { enabled: false })).status, 200);
  assert.equal((await patch(segment, { enabled: true })).status, 409);
  assert.equal((await create({ ...native, name: "replacement", enabled: true })).status, 409);
  assert.equal((await patch(direct, { enabled: true })).status, 200);
  assert.equal((await handoff("segment", (await handoff("segment")).json.revision)).status, 200);
});

it("prevents replay into a disabled candidate before the first handoff", async ctx => {
  const { t, pair, track, advance } = await setup(ctx);
  const { direct, handoff } = await pair();
  await track("already_sent");
  await runWorkerOnce(t.deps);
  advance();
  const repeat = await t.call("POST", base + "/" + direct + "/replay", { admin: true, body: {
    mode: "failed", from: initial.toISOString(), to: new Date(initial.getTime() + 60_000).toISOString(),
  } });
  assert.equal(repeat.json.requeued, 0);
  assert.equal((await handoff("direct", (await handoff("direct")).json.revision)).status, 200);
});

it("a new explicit purpose veto withdraws queued marketing and persists through replay", async ctx => {
  const { t, pair, track, advance } = await setup(ctx);
  const { segment } = await pair();
  await track("prior_ad_grant");
  advance();
  const narrowed = await track("ad_veto_001", { consent: { scope: "marketing", analytics_storage: "granted",
    ad_storage: "granted", ad_user_data: "granted", ad_personalization: "denied" } });
  assert.equal(narrowed.json.results[0].consent_scope, "analytics", narrowed.text);
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 0);
  const replay = await t.call("POST", base + "/" + segment + "/replay", { admin: true, body: {
    from: initial.toISOString(), to: new Date(initial.getTime() + 60_000).toISOString(), mode: "all",
  } });
  assert.equal(replay.json.requeued, 0);
});

it("requires a credential reference for live forwarding before the first capture can queue", async ctx => {
  const { t, create, patch, track } = await setup(ctx);
  t.deps.credentials = new EnvCredentialSource({ CONNECTIONS_LOCAL_SEGMENT_WRITE_KEY: "fixture" }, { requireRef: true });
  assert.equal((await create({ ...relay, credential_ref: undefined })).status, 409);
  const draft = await create({ ...relay, enabled: false, credential_ref: undefined });
  assert.equal(draft.status, 201);
  assert.equal((await patch(draft.json.id, { enabled: true })).status, 409);
  assert.equal((await patch(draft.json.id, { enabled: true, credential_ref: "local" })).status, 200);
  await track("live_after_setup");
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 1);
});

it("rejects a Segment grant paired with a conflicting category veto in either consent field", async ctx => {
  const { t, pair, track } = await setup(ctx);
  const { segment } = await pair();
  const context = { consent: { categoryPreferences: { Advertising: false, Analytics: true } } };
  for (const [index, extra] of [{ context }, { consent: { scope: "marketing", ...context.consent } }].entries()) {
    const response = await track("conflicting_grant_" + index, extra);
    assert.equal(response.json.results[0].routed[segment], "blocked_consent");
  }
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 0);
});

it("retains a credential reference on the direct owner and checks it again on resume", async ctx => {
  const { t, pair, patch } = await setup(ctx);
  t.deps.credentials = new EnvCredentialSource({ CONNECTIONS_LOCAL_KLAVIYO_TOKEN: "fixture" }, { requireRef: true });
  const { direct, handoff } = await pair();
  assert.equal((await patch(direct, { credential_ref: "local" })).status, 200);
  assert.equal((await handoff("direct", (await handoff("direct")).json.revision)).status, 200);
  assert.equal((await patch(direct, { credential_ref: null })).status, 409);
  assert.equal((await patch(direct, { enabled: false, credential_ref: null })).status, 200);
  assert.equal((await patch(direct, { enabled: true })).status, 409);
  assert.equal((await patch(direct, { enabled: true, credential_ref: "local" })).status, 200);
});

it("allows correction of a never-enabled draft until activation establishes ownership", async ctx => {
  const { create, patch } = await setup(ctx);
  const draft = await create({ ...relay, enabled: false, config: { targets: ["Amplitude"] } });
  assert.equal(draft.status, 201);
  assert.equal((await patch(draft.json.id, { config: { targets: ["Klaviyo"] } })).status, 200);
  assert.equal((await patch(draft.json.id, { enabled: true })).status, 200);
  assert.equal((await patch(draft.json.id, { enabled: false })).status, 200);
  assert.equal((await patch(draft.json.id, { config: { targets: ["Amplitude"] } })).status, 409);
});
