// Review 6 Dec 2026, M8 and M9: consent that is withdrawn stops what is queued; consent that arrives late releases what was blocked, once.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { consentWithdrawals, deliveryLog, destinations } from "../src/db/schema.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
let clock = new Date("2026-12-06T12:00:00Z");
const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };
const MARKETING = { scope: "marketing" };

before(async () => {
  t = await createTestApp({
    adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing"), fake_analytics: fakeAdapter("fake_analytics", "analytics") }, now: () => clock,
    credentials: new EnvCredentialSource({ CONNECTIONS_SHOP_FAKE_MARKETING_TOKEN: "tok_m", CONNECTIONS_SHOP_FAKE_ANALYTICS_TOKEN: "tok_a" }),
  });
  w = await seedWorkspace(t, { scope: "unknown", destinations: [{ type: "fake_marketing", name: "ads", credentialRef: "shop" }, { type: "fake_analytics", name: "ga", credentialRef: "shop" }] });
});
after(async () => { await t.drop(); });
beforeEach(async () => {
  t.vendor.requests.length = 0; t.vendor.received.clear(); t.vendor.respond = () => ({ status: 200 });
  await t.deps.db.execute(sql`truncate delivery_log, deliveries, events, consent_withdrawals, privacy_erasure_tombstones, privacy_erasure_pending_sinks restart identity cascade`);
  await t.deps.db.execute(sql`delete from rate_buckets`);
  await t.deps.db.execute(sql`delete from destination_runtime`);
  clock = new Date("2026-12-06T12:00:00Z");
});
const post = async (over: Record<string, unknown>) => { const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt(over) }); assert.ok(r.status === 202 || r.status === 200, r.text); return r; };
const statusOf = async (dest: string, id: string) => (await t.deps.db.execute<{ status: string; last_error: string | null }>(sql`select d.status, d.last_error from deliveries d join destinations x on x.id = d.destination_id where x.name = ${dest} and d.event_id = ${id}`)).rows[0];
const sent = (id: string, type: string) => t.vendor.requests.filter((q) => q.url.includes(`/${type}`) && q.body.includes(`"${id}"`)).length;
const person = (n: number) => ({ identity: { instance_id: `cid_w${n}` } });

describe("M8: a consent withdrawal stops what is queued for that person", () => {
  it("denied: every queued delivery of the person is cancelled and nothing is sent", async () => {
    await post({ event_id: "m8_before_001", ...person(1), consent: MARKETING, occurred_at: "2026-12-06T11:00:00Z", traits: { email: "w1@example.com" } });
    assert.equal((await statusOf("ads", "m8_before_001"))!.status, "pending");
    await post({ event_id: "m8_deny_00001", ...person(1), consent: { scope: "denied" }, occurred_at: "2026-12-06T11:30:00Z" });
    for (const d of ["ads", "ga"]) {
      const s = await statusOf(d, "m8_before_001");
      assert.equal(s!.status, "blocked_consent", d);
      assert.match(s!.last_error!, /withdrawn/);
    }
    await runWorkerOnce(t.deps);
    assert.equal(t.vendor.requests.length, 0, "the vendor receives nothing for this person");
    const log = await t.deps.db.select().from(deliveryLog).where(eq(deliveryLog.eventId, "m8_before_001"));
    assert.ok(log.some((l) => l.outcome === "blocked_consent" && /withdrawn/.test(l.error ?? "")));
  });
  it("down to analytics: marketing deliveries are cancelled, analytics deliveries are still sent", async () => {
    await post({ event_id: "m8_before_002", ...person(2), consent: MARKETING, occurred_at: "2026-12-06T11:00:00Z" });
    await post({ event_id: "m8_down_00002", ...person(2), consent: { scope: "analytics" }, occurred_at: "2026-12-06T11:30:00Z" });
    assert.equal((await statusOf("ads", "m8_before_002"))!.status, "blocked_consent");
    assert.equal((await statusOf("ga", "m8_before_002"))!.status, "pending");
    await runWorkerOnce(t.deps);
    assert.equal(sent("m8_before_002", "fake_marketing"), 0);
    assert.equal(sent("m8_before_002", "fake_analytics"), 1);
  });
  it("a retrying delivery (failed once, waiting for its next attempt) is cancelled too", async () => {
    await post({ event_id: "m8_before_003", ...person(3), consent: MARKETING, occurred_at: "2026-12-06T11:00:00Z" });
    t.vendor.respond = () => ({ status: 503 });
    await runWorkerOnce(t.deps);
    const s = await t.deps.db.execute<{ status: string; attempts: number }>(sql`select status, attempts from deliveries where event_id = 'm8_before_003' and destination_id = ${w.dests.ads!}`);
    assert.deepEqual([s.rows[0]!.status, s.rows[0]!.attempts], ["pending", 1]);
    await post({ event_id: "m8_deny_00003", ...person(3), consent: { scope: "denied" }, occurred_at: "2026-12-06T11:30:00Z" });
    t.vendor.respond = () => ({ status: 200 });
    advance(3600_000);
    await runWorkerOnce(t.deps);
    assert.equal(t.vendor.received.size, 0);
    assert.equal((await statusOf("ads", "m8_before_003"))!.status, "blocked_consent");
  });
  it("another person's deliveries are untouched", async () => {
    await post({ event_id: "m8_other_0004", ...person(4), consent: MARKETING, occurred_at: "2026-12-06T11:00:00Z" });
    await post({ event_id: "m8_deny_00005", ...person(5), consent: { scope: "denied" }, occurred_at: "2026-12-06T11:30:00Z" });
    assert.equal((await statusOf("ads", "m8_other_0004"))!.status, "pending");
  });
  it("a delivery claimed by a worker but not yet sent is stopped before it is sent", async () => {
    await t.deps.db.update(destinations).set({ maxConcurrency: 1 });
    await post({ event_id: "m8_claimed_01", ...person(6), consent: MARKETING, occurred_at: "2026-12-06T11:00:00Z" });
    await post({ event_id: "m8_claimed_02", ...person(6), consent: MARKETING, occurred_at: "2026-12-06T11:01:00Z" });
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    let markStarted!: () => void;
    const started = new Promise<void>((res) => { markStarted = res; });
    let firstMarketing = true;
    const slow = {
      ...t.deps,
      fetch: (async (...a: Parameters<typeof fetch>) => {
        if (firstMarketing && String(a[0]).includes("/fake_marketing")) {
          firstMarketing = false;
          markStarted();
          await gate;
        }
        return t.vendor.fetch(...a);
      }) as typeof fetch,
    };
    // One group per event so the second send happens after the first returns.
    const adapters = slow.adapters as Record<string, ReturnType<typeof fakeAdapter>>;
    const saved = adapters.fake_marketing!;
    adapters.fake_marketing = { ...saved, groupKey: (m: { eventId: string }) => String(m.eventId) } as typeof saved;
    try {
      const running = runWorkerOnce(slow);
      await started;
      await post({ event_id: "m8_deny_00006", ...person(6), consent: { scope: "denied" }, occurred_at: "2026-12-06T11:30:00Z" });
      release();
      await running;
    } finally { adapters.fake_marketing = saved; }
    assert.equal(t.vendor.requests.filter((q) => q.url.includes("/fake_marketing")).length, 1, "only the request already on the wire may complete");
  });
  it("a late event of the person (it occurred before the withdrawal) is blocked when it arrives, and so is a replay", async () => {
    await post({ event_id: "m8_deny_00007", ...person(7), consent: { scope: "denied" }, occurred_at: "2026-12-06T11:30:00Z" });
    await post({ event_id: "m8_late_00007", ...person(7), consent: MARKETING, occurred_at: "2026-12-06T11:00:00Z" });
    const s = await statusOf("ads", "m8_late_00007");
    assert.equal(s!.status, "blocked_consent");
    assert.match(s!.last_error!, /withdrawn/);
    const r = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads!}/replay`, { admin: true, body: { from: "2026-12-06T00:00:00Z", to: "2026-12-07T00:00:00Z", mode: "all" } });
    assert.equal(r.json.requeued, 0, r.text);
    await runWorkerOnce(t.deps);
    assert.equal(t.vendor.requests.length, 0);
  });
  it("an event after the withdrawal, with its own new consent, is delivered", async () => {
    await post({ event_id: "m8_deny_00008", ...person(8), consent: { scope: "denied" }, occurred_at: "2026-12-06T11:30:00Z" });
    await post({ event_id: "m8_after_0008", ...person(8), consent: MARKETING, occurred_at: "2026-12-06T11:45:00Z" });
    assert.equal((await statusOf("ads", "m8_after_0008"))!.status, "pending");
  });
  it("an event at the same instant as the withdrawal is judged by its own consent", async () => {
    await post({ event_id: "m8_deny_00012", ...person(12), consent: { scope: "denied" }, occurred_at: "2026-12-06T11:30:00Z" });
    await post({ event_id: "m8_same_00012", ...person(12), consent: MARKETING, occurred_at: "2026-12-06T11:30:00Z" });
    assert.equal((await statusOf("ads", "m8_same_00012"))!.status, "pending");
  });
  it("an event that states no consent (the source default applies) is not a withdrawal", async () => {
    await post({ event_id: "m8_before_009", ...person(9), consent: MARKETING, occurred_at: "2026-12-06T11:00:00Z" });
    await post({ event_id: "m8_nostate_09", ...person(9), occurred_at: "2026-12-06T11:30:00Z" });
    assert.equal((await statusOf("ads", "m8_before_009"))!.status, "pending");
  });
  it("a withdrawal in a batch's own consent block counts", async () => {
    await post({ event_id: "m8_before_010", ...person(10), consent: MARKETING, occurred_at: "2026-12-06T11:00:00Z" });
    const r = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { consent: { scope: "denied" }, events: [evt({ event_id: "m8_batch_0010", ...person(10), occurred_at: "2026-12-06T11:30:00Z" })] } });
    assert.equal(r.status, 202, r.text);
    assert.equal((await statusOf("ads", "m8_before_010"))!.status, "blocked_consent");
  });
  it("an erasure also deletes the person's consent history", async () => {
    await post({ event_id: "m8_deny_00011", ...person(11), consent: { scope: "denied" }, occurred_at: "2026-12-06T11:30:00Z" });
    assert.equal((await t.deps.db.select().from(consentWithdrawals)).length > 0, true);
    await erasePerson(t.deps, w.workspaceId, { instance_id: "cid_w11" });
    assert.equal((await t.deps.db.select().from(consentWithdrawals)).length, 0);
  });
});

describe("M9: the server copy of a purchase was blocked for consent; the browser's copy brings the consent", () => {
  const order = (id: string) => ({ id, currency: "USD", totalMinor: "5000", processed_at: "2026-12-06T11:59:00Z", email: "buyer@example.com" });
  const engine = (payload: Record<string, unknown>) => { const raw = JSON.stringify(payload); return t.call("POST", "/v1/sources/engine", { raw, headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": "shop.example.com", "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret), "x-shopify-webhook-id": "wh_1" } }); };
  const browser = (id: string, consent: Record<string, unknown>) => post({ event_id: `purchase_${id}`, event_name: "purchase", ...person(20), consent, occurred_at: "2026-12-06T11:59:00Z", properties: { order_id: id, currency: "USD", value_minor: 5000 } });

  it("engine first (consent unknown, blocked), then the browser with marketing consent: the purchase is delivered once", async () => {
    assert.equal((await engine(order("9101"))).status, 202);
    assert.equal((await statusOf("ads", "purchase_9101"))!.status, "blocked_consent");
    await browser("9101", MARKETING);
    assert.equal((await statusOf("ads", "purchase_9101"))!.status, "pending");
    await runWorkerOnce(t.deps);
    await runWorkerOnce(t.deps);
    assert.equal(sent("purchase_9101", "fake_marketing"), 1, "one delivery");
    assert.equal(t.vendor.received.get("purchase_9101"), 2, "one per destination (ads and ga), not more");
  });
  it("engine first, then a browser copy that does NOT consent: nothing is delivered", async () => {
    await engine(order("9102"));
    await browser("9102", { scope: "denied" });
    assert.equal((await statusOf("ads", "purchase_9102"))!.status, "blocked_consent");
    await runWorkerOnce(t.deps);
    assert.equal(t.vendor.received.get("purchase_9102"), undefined);
  });
  it("the engine retrying its webhook afterwards does not send a second copy", async () => {
    await engine(order("9103"));
    await browser("9103", MARKETING);
    await runWorkerOnce(t.deps);
    assert.equal((await engine(order("9103"))).json.status, "duplicate");
    await runWorkerOnce(t.deps);
    assert.equal(sent("purchase_9103", "fake_marketing"), 1);
  });
  it("browser first then engine (the existing order) still delivers once, with the server's trust", async () => {
    await browser("9104", MARKETING);
    await engine(order("9104"));
    await runWorkerOnce(t.deps);
    await runWorkerOnce(t.deps);
    assert.equal(sent("purchase_9104", "fake_marketing"), 1);
  });
  it("a browser copy never replaces a server copy that is already deliverable", async () => {
    await engine({ ...order("9105"), archway: { consent_scope: "marketing", client_id: "cid_w20" } });
    assert.equal((await statusOf("ads", "purchase_9105"))!.status, "pending");
    const rows = await t.deps.db.execute<{ trust: number }>(sql`select trust from deliveries where event_id = 'purchase_9105' and destination_id = ${w.dests.ads!}`);
    await browser("9105", MARKETING);
    const after = await t.deps.db.execute<{ trust: number }>(sql`select trust from deliveries where event_id = 'purchase_9105' and destination_id = ${w.dests.ads!}`);
    assert.equal(after.rows[0]!.trust, rows.rows[0]!.trust, "the server's copy stays");
  });
});
