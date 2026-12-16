import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { deliveries, deliveryLog } from "../src/db/schema.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";

const base = "/admin/v1/workspaces/shop";
const destination = { type: "fake_analytics", name: "reports", enabled: true };
const replay = { from: "2026-12-06T00:00:00Z", to: "2026-12-07T00:00:00Z", mode: "all" };

async function setup(ctx: TestContext) {
  const t = await createTestApp({ adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") } });
  ctx.after(() => t.drop());
  const web = await seedWorkspace(t, { scope: "analytics" });
  const second = await t.call("POST", `${base}/sources`, { admin: true, body: { kind: "http", name: "second", default_consent_scope: "analytics" } });
  assert.equal(second.status, 201);
  const other = { id: second.json.id as string, key: second.json.write_key as string };
  const create = async (sourceIds?: string[]) => {
    const response = await t.call("POST", `${base}/destinations`, { admin: true, body: { ...destination, event_filter: { source_ids: sourceIds } } });
    assert.equal(response.status, 201, response.text);
    return { path: `${base}/destinations/${response.json.id}`, id: response.json.id as string, filter: response.json.event_filter };
  };
  return { t, web, other, create };
}

it("validates every source in the destination workspace on create and update", async (ctx) => {
  const { t, web, other, create } = await setup(ctx);
  const foreign = await seedWorkspace(t, { slug: "elsewhere" });
  for (const filter of [{ source_ids: [] }, { source_ids: ["bad"] }, { source_ids: [web.httpSourceId, foreign.httpSourceId] }, { source_id: web.httpSourceId }]) {
    const response = await t.call("POST", `${base}/destinations`, { admin: true, body: { ...destination, event_filter: filter } });
    assert.equal(response.status, 400);
  }
  const dest = await create([web.httpSourceId.toUpperCase(), other.id, other.id]);
  assert.deepEqual(dest.filter.source_ids, [web.httpSourceId, other.id]);
  const response = await t.call("PATCH", dest.path, { admin: true, body: { event_filter: { source_ids: [foreign.httpSourceId] } } });
  assert.equal(response.status, 400);
  const unchanged = await t.call("GET", `${base}/destinations`, { admin: true });
  assert.deepEqual(unchanged.json[0].event_filter, dest.filter);
});

it("keeps source restrictions across event predicate edits until explicitly cleared", async (ctx) => {
  const { t, web, other, create } = await setup(ctx);
  const dest = await create([web.httpSourceId]);
  const patch = (event_filter: unknown) => t.call("PATCH", dest.path, { admin: true, body: { event_filter } });
  const page = () => t.call("POST", "/v1/track", { key: other.key, body: evt() });
  assert.deepEqual((await patch({ include: ["page_view"] })).json.event_filter, { source_ids: [web.httpSourceId], include: ["page_view"] });
  assert.deepEqual((await patch({})).json.event_filter, { source_ids: [web.httpSourceId] });
  assert.equal((await page()).json.results[0].routed[dest.id], "filtered");
  assert.deepEqual((await patch({ source_ids: null })).json.event_filter, {});
  assert.equal((await page()).json.results[0].routed[dest.id], "pending");
});

it("filters by authenticated source across single, batch, test-send and replay", async (ctx) => {
  const { t, web, other, create } = await setup(ctx);
  const dest = await create([web.httpSourceId]);
  const batch = [evt({ source: "web" }), evt({ source: "web" })];
  const allowed = await t.call("POST", "/v1/batch", { key: web.writeKey, body: { batch } });
  assert.equal(allowed.json.accepted, 2);
  for (const result of allowed.json.results) assert.equal(result.routed[dest.id], "pending");
  const spoofed = evt({ source: "web", source_id: web.httpSourceId });
  const excluded = await t.call("POST", "/v1/track", { key: other.key, body: spoofed });
  assert.equal(excluded.json.results[0].routed[dest.id], "filtered");
  assert.equal((await runWorkerOnce(t.deps)).delivered, 2);
  const repeated = await t.call("POST", `${dest.path}/replay`, { admin: true, body: replay });
  assert.equal(repeated.json.filtered, 1);
  assert.equal(repeated.json.requeued, 2);
  assert.equal((await runWorkerOnce(t.deps)).delivered, 2);
  assert.equal(t.vendor.received.has(spoofed.event_id), false);

  const test = (source_id?: string) => t.call("POST", `${dest.path}/test-send`, { admin: true, body: { source_id } });
  assert.equal((await test()).status, 400);
  assert.equal((await test(other.id)).json.decision.kind, "filtered");
  assert.equal(t.vendor.requests.length, 2);
  assert.equal((await test(web.httpSourceId)).json.decision.kind, "pending");
  assert.equal(t.vendor.requests.length, 3);
});

it("rechecks narrowed source lists after claim, sends only the eligible part of a batch and records a skip", async (ctx) => {
  const { t, web, other, create } = await setup(ctx);
  const dest = await create();
  const allowed = evt();
  const removed = evt();
  await t.call("POST", "/v1/track", { key: web.writeKey, body: allowed });
  await t.call("POST", "/v1/track", { key: other.key, body: removed });
  const credentials = t.deps.credentials;
  t.deps.credentials = { async get(request) {
    const patch = await t.call("PATCH", dest.path, { admin: true, body: { event_filter: { source_ids: [web.httpSourceId] } } });
    assert.equal(patch.status, 200);
    return credentials.get(request);
  } };
  const result = await runWorkerOnce(t.deps);
  assert.equal(result.claimed, 2);
  assert.equal(result.skipped, 1);
  assert.deepEqual([...t.vendor.received], [[allowed.event_id, 1]]);
  const rows = await t.db.select().from(deliveries);
  const skipped = rows.find((row) => row.eventId === removed.event_id);
  assert.equal(skipped?.status, "skipped");
  assert.equal(skipped.sendStartedAt, null);
  const log = await t.db.select().from(deliveryLog);
  assert.equal(log.find((entry) => entry.eventId === removed.event_id)?.outcome, "skipped");
});
