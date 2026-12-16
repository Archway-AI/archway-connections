import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { ga4Adapter, klaviyoAdapter, segmentAdapter } from "@archwayai/connections-destinations";
import { deliveries, events, workspaces } from "../src/db/schema.ts";
import { drain } from "../src/worker.ts";
import { createTestApp } from "./helpers.ts";

const root = "/admin/v1/workspaces";
const path = root + "/shop/destinations";
const legacy = { purchase: "legacy", refund: "legacy" };
const revenue = { purchase: "revenue", refund: "refund" };
const total = { purchase: "order_total", refund: "refund" };

async function setup(ctx: TestContext) {
  const sent: { id: string; amount: number }[] = [];
  const app = await createTestApp({
    adapters: { ga4: ga4Adapter, klaviyo: klaviyoAdapter, segment: segmentAdapter },
    credentials: { get: async () => ({ private_api_key: "fixture" }) },
    fetch: async (_, init) => {
      const attributes = JSON.parse(String(init?.body)).data.attributes;
      sent.push({ id: attributes.unique_id, amount: attributes.value });
      return new Response(null, { status: 202 });
    },
  });
  ctx.after(() => app.drop());
  const post = (url: string, body: object) => app.call("POST", url, { admin: true, body });
  for (const slug of ["shop", "other"]) assert.equal((await post(root, { slug, name: slug })).status, 201);
  const src = await post(root + "/shop/sources", { kind: "http", name: "app", default_consent_scope: "marketing" });
  const create = (name: string, config = {}) => post(path, { name, type: "klaviyo", enabled: true, credential_ref: "fixture", config });
  const d = await create("first");
  assert.equal(d.status, 201, d.text);
  const url = path + "/" + d.json.id;
  const select = (money: object, revision?: string) => post(url + "/money", { money, revision });
  const track = async (id: string, properties: object, extra = {}) => {
    const r = await app.call("POST", "/v1/track", { key: src.json.write_key, body: {
      type: "track", messageId: id, event: "Order Completed", userId: "user-" + id, anonymousId: "visitor-" + id,
      consent: { scope: "marketing" }, traits: { email: "test@example.test" },
      properties: { order_id: id, currency: "USD", value_minor: 3100, ...properties }, ...extra,
    } });
    assert.equal(r.status, 202, r.text);
    return r.json.results[0];
  };
  return { app, sent, post, create, url, select, track, id: d.json.id as string };
}

it("requires admin, scopes selection by workspace, rejects unsupported, invalid, stale and unrelated changes", async ctx => {
  const { app, post, url, select, id } = await setup(ctx);
  const list = root + "/shop/destination-money";
  assert.equal((await app.call("GET", list)).status, 401);
  assert.equal((await app.call("POST", url + "/money", { body: { money: revenue } })).status, 401);
  assert.equal((await post(url.replace("/shop/", "/other/") + "/money", { money: revenue })).status, 404);
  assert.equal((await post(path, { type: "segment", name: "unsupported", config: { targets: ["Klaviyo"], money: legacy } })).status, 400);
  assert.equal((await select({ purchase: "refund", refund: "refund" })).status, 400);
  assert.equal((await select({ purchase: "revenue" })).status, 400);
  assert.equal((await post(url + "/money", { money: revenue, enabled: false })).status, 400);
  const preview = await select(revenue);
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.applied, false);
  assert.equal(preview.json.destination_id, id);
  assert.match(preview.json.revision, /^[a-f0-9]{64}$/);
  const read = async () => (await app.call("GET", list, { admin: true })).json.destinations;
  assert.deepEqual(await read(), [{ id, name: "first", type: "klaviyo", enabled: true, money: legacy }]);
  assert.equal((await select(total, preview.json.revision)).status, 409);
  const patch = (body: object) => app.call("PATCH", url, { admin: true, body });
  assert.equal((await patch({ config: { money: revenue } })).status, 409);
  assert.equal((await patch({ name: "renamed" })).status, 200);
  assert.equal((await select(revenue, preview.json.revision)).status, 409);
  const fresh = await select(revenue);
  assert.equal(fresh.json.name, "renamed");
  assert.equal(fresh.json.enabled, true);
  assert.equal((await select(revenue, fresh.json.revision)).json.applied, true);
  assert.equal((await select(revenue, fresh.json.revision)).status, 409);
  assert.equal((await patch({ config: { defaultCountry: "US" } })).status, 200);
  assert.deepEqual((await read())[0].money, revenue);
  const reset = await select(legacy);
  assert.equal((await select(legacy, reset.json.revision)).status, 200);
  const listAfter = await app.call("GET", path, { admin: true });
  assert.equal(listAfter.json[0].config.defaultCountry, "US");
  assert.deepEqual((await read())[0].money, legacy);
});

it("previews eligible amounts without sending or disclosing events and blocks a busy route", async ctx => {
  const { app, select, track, sent } = await setup(ctx);
  await track("order_reported", { revenue: 29, total: 34 });
  await track("order_legacy", {});
  await track("order_same", { revenue_minor: 3100 });
  await track("order_optedout", { revenue: 6 }, { integrations: { Klaviyo: false } });
  await track("order_denied", { revenue: 6 }, { consent: { scope: "denied" } });
  const r = await select(revenue);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.sample, { examined: 3, changed: 1, unchanged: 1, missing: 1 });
  assert.equal(r.json.unsettled, 3);
  assert.doesNotMatch(r.text, /order_reported|test@example|fixture|visitor-|private_api_key/);
  assert.equal((await select(revenue, r.json.revision)).json.error, "unsettled_deliveries");
  assert.equal(sent.length, 0);
  await drain(app.deps);
  assert.deepEqual(sent.map(s => s.amount), [31, 31, 31]);
  const preview = await select(revenue);
  assert.equal(preview.json.unsettled, 0);
  await track("order_arrival", { revenue: 9 });
  assert.equal((await select(revenue, preview.json.revision)).status, 409);
});

it("maps and delivers the chosen purchase and refund for each route without rewriting stored or sibling values", async ctx => {
  const { app, select, sent, track, create, id } = await setup(ctx);
  const preview = await select(revenue);
  assert.equal(preview.status, 200, preview.text);
  assert.equal((await select(revenue, preview.json.revision)).status, 200);
  const other = await create("totals", { money: total });
  assert.equal(other.status, 201, other.text);
  await track("order_split", { revenue: 29, total: 34 });
  await track("order_zero", { revenue: 0, total: 1 });
  const missing = await track("order_missing", { total: 20 });
  assert.equal(missing.routed[id], "skipped");
  assert.equal(missing.routed[other.json.id], "pending");
  await track("refund_split", { refund_id: "ref1", refund: 7, value_minor: 800 }, { event: "Order Refunded" });
  await drain(app.deps);
  const amounts = (key: string) => sent.filter(s => s.id === key).map(s => s.amount).sort((a, b) => a - b);
  assert.deepEqual(amounts("order_split"), [29, 34]);
  assert.deepEqual(amounts("order_zero"), [0, 1]);
  assert.deepEqual(amounts("order_missing"), [20]);
  assert.deepEqual(amounts("refund_split"), [7, 7]);
  const stored = (await app.db.select().from(events)).find(r => r.eventId === "order_split")!;
  assert.equal((stored.payload.properties as Record<string, unknown>).value_minor, 3100);
  const skipped = (await app.db.select().from(deliveries)).filter(r => r.status === "skipped");
  assert.equal(skipped.length, 1);
  assert.match(skipped[0]!.lastError!, /revenue_minor/);
});

it("requires a fresh decision after the preview counts change, even after the queue drains", async ctx => {
  const { app, select, track } = await setup(ctx);
  const empty = await select(revenue);
  await track("order_late", { total: 34 });
  const busy = await select(revenue);
  for (const status of ["in_flight", "maybe_delivered"] as const) {
    await app.db.update(deliveries).set({ status });
    assert.equal((await select(revenue, empty.json.revision)).json.error, "unsettled_deliveries");
  }
  await app.db.update(deliveries).set({ status: "pending" });
  await drain(app.deps);
  for (const old of [empty, busy]) {
    assert.equal((await select(revenue, old.json.revision)).json.error, "stale_preview");
  }
  const fresh = await select(revenue);
  assert.equal(fresh.json.sample.missing, 1);
  assert.equal((await select(revenue, fresh.json.revision)).status, 200);
});

it("serializes competing decisions for the same destination", async ctx => {
  const { select } = await setup(ctx);
  const a = await select(total);
  const b = await select(revenue);
  const responses = await Promise.all([select(total, a.json.revision), select(revenue, b.json.revision)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual((await select(legacy)).json.before, responses.find(r => r.status === 200)!.json.after);
});

it("includes webhook order names in the preview and skips a missing amount on delivery", async ctx => {
  const { app, select, track, url, id, sent } = await setup(ctx);
  const patch = await app.call("PATCH", url, { admin: true, body: {
    config: { eventMap: { order_completed: "Purchase", order_refunded: "Refund" } },
  } });
  assert.equal(patch.status, 200);
  await track("hook_purchase", { order_total_minor: 3400 }, { event: "order_completed" });
  await track("hook_refund", { refund_minor: 700 }, { event: "order_refunded" });
  await drain(app.deps);
  assert.equal(sent.length, 2);
  const reviewed = await select(revenue);
  assert.deepEqual(reviewed.json.sample, { examined: 2, changed: 1, missing: 1, unchanged: 0 });
  assert.equal((await select(revenue, reviewed.json.revision)).status, 200);
  const order = await track("hook_missing", { order_total_minor: 3400 }, { event: "order_completed" });
  assert.equal(order.routed[id], "skipped");
  await track("hook_next", { refund_minor: 750 }, { event: "order_refunded" });
  await drain(app.deps);
  assert.equal(sent.length, 3);
  assert.equal(sent[2]!.amount, 7.5);
});

it("keeps the built-in test purchase usable for explicit amounts without assuming amounts on custom events", async ctx => {
  const { select, sent, post, url } = await setup(ctx);
  for (const money of [revenue, total]) {
    const preview = await select(money);
    assert.equal((await select(money, preview.json.revision)).status, 200);
    const sample = await post(url + "/test-send", {});
    assert.equal(sample.json.decision.kind, "pending");
    assert.equal(sample.json.dry_run, true);
    const input = { event_name: "purchase", event_id: "custom_fixture", source: "server",
      identity: { user_id: "demo" }, consent: { scope: "marketing" },
      properties: { order_id: "sample", currency: "USD", value_minor: 3100 } };
    const custom = await post(url + "/test-send", { event: input });
    assert.equal(custom.json.decision.kind, "skipped");
    assert.match(custom.json.decision.reason, new RegExp(money.purchase + "_minor"));
  }
  assert.deepEqual(sent, []);
});

it("counts a GA4 purchase made deliverable by an explicit amount and a reset that removes it", async ctx => {
  const { post, track } = await setup(ctx);
  const dest = await post(path, { name: "metrics", type: "ga4", enabled: false,
    config: { measurementId: "G-EXAMPLE", eventMap: { order_completed: "purchase" } },
  });
  assert.equal(dest.status, 201);
  const preview = (money: object, revision?: string) => post(path + "/" + dest.json.id + "/money", { money, revision });
  const input = { value_minor: undefined, order_total_minor: 3400 };
  const event = "order_completed";
  const context = { click_ids: { ga: "GA1.1.12345.67890" } };
  await track("ga_total", input, { event, context });
  await track("ga_no_client", input, { event });
  await track("ga_opted_out", input, { event, context, integrations: { All: false } });
  const next = await preview(total);
  assert.deepEqual(next.json.sample, { examined: 1, changed: 1, unchanged: 0, missing: 0 });
  assert.equal((await preview(total, next.json.revision)).status, 200);
  const reset = await preview(legacy);
  assert.deepEqual(reset.json.sample, { examined: 1, changed: 0, unchanged: 0, missing: 1 });
});

it("defers a save while an ingest transaction holds the workspace through enqueue", async ctx => {
  const { app, select } = await setup(ctx);
  const preview = await select(revenue);
  await app.db.transaction(async tx => {
    await tx.select({ id: workspaces.id }).from(workspaces).for("key share");
    const busy = await select(revenue, preview.json.revision);
    assert.equal(busy.status, 409);
    assert.equal(busy.json.error, "ingest_in_progress");
  });
  const fresh = await select(revenue);
  assert.equal((await select(revenue, fresh.json.revision)).status, 200);
});
