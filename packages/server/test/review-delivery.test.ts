// Review 6 Dec 2026, M4: an event the vendor cannot dedupe is never sent twice by the worker's own retry. After a lost answer it is "maybe_delivered", not resent.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { deliveryLog } from "../src/db/schema.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
let clock = new Date("2026-12-06T12:00:00Z");
const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };
const once = fakeAdapter("fake_marketing", "marketing"); // idempotent by default: a vendor that dedupes on the event id
// Only a purchase has a transaction id, as GA4 does.
const analytics = fakeAdapter("fake_analytics", "analytics", { maxBatchSize: 10, requestsPerSecond: 1000 }, { idempotent: (item) => (item.item as { name: string }).name === "purchase" });

const lostAnswer = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

before(async () => {
  t = await createTestApp({ adapters: { fake_marketing: once, fake_analytics: analytics }, now: () => clock, credentials: new EnvCredentialSource({ CONNECTIONS_SHOP_FAKE_MARKETING_TOKEN: "tok_m", CONNECTIONS_SHOP_FAKE_ANALYTICS_TOKEN: "tok_a" }) });
  w = await seedWorkspace(t, { scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads", credentialRef: "shop" }, { type: "fake_analytics", name: "ga", credentialRef: "shop" }] });
});
after(async () => { await t.drop(); });
beforeEach(async () => {
  t.vendor.requests.length = 0; t.vendor.received.clear();
  await t.deps.db.execute(sql`truncate delivery_log, deliveries, events restart identity cascade`);
  await t.deps.db.execute(sql`delete from rate_buckets`);
  await t.deps.db.execute(sql`delete from destination_runtime`);
  clock = new Date("2026-12-06T12:00:00Z");
  t.deps.fetch = t.vendor.fetch;
});
const post = async (id: string, name: string) => { const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: id, event_name: name, consent: { scope: "marketing" }, ...(name === "purchase" ? { source: "server", properties: { order_id: id, currency: "USD", value_minor: 1000 } } : {}) }) }); assert.equal(r.status, 202, r.text); };
const statusOf = async (dest: string, id: string) => (await t.deps.db.execute<{ status: string; attempts: number; send_started_at: Date | null }>(sql`select d.status, d.attempts, d.send_started_at from deliveries d join destinations x on x.id = d.destination_id where x.name = ${dest} and d.event_id = ${id}`)).rows[0];
const sentToGa = (id: string) => t.vendor.requests.filter((q) => q.url.includes("/fake_analytics") && q.body.includes(`"${id}"`)).length;
const timesOut = (code = "ETIMEDOUT") => { t.deps.fetch = (async () => { throw lostAnswer(code); }) as typeof fetch; };

describe("M4: after a lost answer a non-idempotent event is not resent", () => {
  it("a GA4-like page_view that times out becomes maybe_delivered and is never sent again", async () => {
    await post("m4_page_0001", "page_view");
    timesOut();
    const r = await runWorkerOnce(t.deps);
    assert.equal(r.maybe_delivered, 1);
    assert.equal((await statusOf("ga", "m4_page_0001"))!.status, "maybe_delivered");
    t.deps.fetch = t.vendor.fetch;
    t.vendor.requests.length = 0;
    advance(48 * 3600_000);
    await runWorkerOnce(t.deps);
    assert.equal(sentToGa("m4_page_0001"), 0, "the vendor never gets a second copy");
    assert.equal((await statusOf("ga", "m4_page_0001"))!.status, "maybe_delivered");
    const log = await t.deps.db.select().from(deliveryLog).where(eq(deliveryLog.eventId, "m4_page_0001"));
    assert.ok(log.some((l) => l.outcome === "maybe_delivered"));
  });
  it("a purchase (it has a transaction id) is idempotent, so the same timeout is retried and delivered", async () => {
    await post("m4_buy_00001", "purchase");
    timesOut();
    await runWorkerOnce(t.deps);
    assert.equal((await statusOf("ga", "m4_buy_00001"))!.status, "pending");
    t.deps.fetch = t.vendor.fetch;
    advance(3600_000);
    await runWorkerOnce(t.deps);
    assert.equal((await statusOf("ga", "m4_buy_00001"))!.status, "delivered");
    assert.equal(sentToGa("m4_buy_00001"), 1);
  });
  it("an adapter with no idempotent hook (Meta: event_id dedup) keeps retrying a lost answer", async () => {
    await post("m4_meta_00001", "page_view");
    timesOut();
    await runWorkerOnce(t.deps);
    assert.equal((await statusOf("ads", "m4_meta_00001"))!.status, "pending");
  });
  it("an answer that never left the machine (connection refused) is a definite failure: retried", async () => {
    await post("m4_page_0002", "page_view");
    timesOut("ECONNREFUSED");
    const r = await runWorkerOnce(t.deps);
    assert.equal(r.maybe_delivered, 0);
    const s = await statusOf("ga", "m4_page_0002");
    assert.equal(s!.status, "pending");
    assert.equal(s!.send_started_at, null, "the send mark is cleared when the vendor cannot have received it");
  });
  it("a vendor 503 is an answer, so the event is retried", async () => {
    await post("m4_page_0003", "page_view");
    t.vendor.respond = () => ({ status: 503 });
    const r = await runWorkerOnce(t.deps);
    assert.equal(r.maybe_delivered, 0);
    assert.equal((await statusOf("ga", "m4_page_0003"))!.status, "pending");
    t.vendor.respond = () => ({ status: 200 });
  });
  it("a worker that died after the send began: the next worker finds the mark and does not resend a non-idempotent event", async () => {
    await post("m4_page_0004", "page_view");
    await t.deps.db.execute(sql`update deliveries set status = 'in_flight', lease_token = gen_random_uuid(), locked_until = ${new Date(clock.getTime() - 1000)}, next_attempt_at = ${new Date(clock.getTime() - 1000)}, send_started_at = ${new Date(clock.getTime() - 60_000)} where event_id = 'm4_page_0004' and destination_id = ${w.dests.ga!}`);
    const r = await runWorkerOnce(t.deps);
    assert.equal(r.maybe_delivered, 1);
    assert.equal(t.vendor.requests.filter((q) => q.url.includes("fake_analytics")).length, 0);
  });
  it("the same crash for an idempotent event resends it (the vendor dedupes)", async () => {
    await post("m4_buy_00002", "purchase");
    await t.deps.db.execute(sql`update deliveries set status = 'in_flight', lease_token = gen_random_uuid(), locked_until = ${new Date(clock.getTime() - 1000)}, next_attempt_at = ${new Date(clock.getTime() - 1000)}, send_started_at = ${new Date(clock.getTime() - 60_000)} where event_id = 'm4_buy_00002' and destination_id = ${w.dests.ga!}`);
    await runWorkerOnce(t.deps);
    assert.equal((await statusOf("ga", "m4_buy_00002"))!.status, "delivered");
    assert.equal(sentToGa("m4_buy_00002"), 1);
  });
  it("an operator replay in mode all sends a maybe_delivered event again, on purpose", async () => {
    await post("m4_page_0005", "page_view");
    timesOut();
    await runWorkerOnce(t.deps);
    t.deps.fetch = t.vendor.fetch;
    const r = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ga!}/replay`, { admin: true, body: { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z", mode: "all" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.requeued >= 1, true, r.text);
    t.vendor.requests.length = 0;
    await runWorkerOnce(t.deps);
    assert.equal((await statusOf("ga", "m4_page_0005"))!.status, "delivered");
    assert.equal(sentToGa("m4_page_0005"), 1);
  });
});
