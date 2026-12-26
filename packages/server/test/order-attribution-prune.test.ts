// The prune removes rows and nothing else. It never makes a fact readable or hidden, and it leaves a closure for every fact that it removes.
// A link that the prune removes is one that no fact reaches, that is older than the retention, and whose chain hides nothing.
// This file has its own app, because the engine limits the posts of a shop per minute.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { erasePerson, pruneOnce } from "../src/lifecycle.ts";
import { pruneAttribution } from "../src/order-attribution.ts";
import { api, attrs, CLOCK, DENIED, MARKETING, reset, setClock, startAttribution } from "./attribution-harness.ts";
import type { Workspace } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let w: Workspace;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); w = h.w; a = api(h.t, w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

const day = (n: number) => new Date(CLOCK.getTime() + n * 86_400_000);
const ids = async () => (await a.read()).map((r) => r.order_id);
const count = async (query: ReturnType<typeof sql>) => Number((await h.t.db.execute<{ n: string }>(query)).rows[0]!.n);

describe("an order that the prune removed does not come back", () => {
  const V = "v_prune_1";
  const withUpdatedAt = (id: string, updated_at: string) => ({ id, currency: "USD", totalMinor: "4250", updated_at, note_attributes: attrs("marketing", { cid: V }) });
  for (const prune of [false, true]) {
    it(`an order with only updated_at, ${prune ? "a prune after 91 days, " : ""}and the same order again with a new updated_at: no row is readable`, async () => {
      assert.equal((await a.post("orders/paid", withUpdatedAt("pr6", "2026-12-06T11:00:00Z"))).status, 202);
      assert.deepEqual(await ids(), ["pr6"]);
      setClock(day(91));
      if (prune) await pruneOnce(h.t.deps);
      assert.equal((await a.post("orders/paid", withUpdatedAt("pr6", day(91).toISOString()))).status, 202);
      assert.deepEqual(await ids(), []);
    });
  }

  it("a fact that the prune removes leaves a closure for its order, readable or emptied", async () => {
    await a.postOrder("pr7", attrs("marketing", { cid: V }));
    await a.postOrder("pr8", attrs("marketing", { cid: "v_prune_2" }));
    await a.track(a.consentEvent("denied", "2026-12-06T11:30:00Z", "v_prune_2"));
    assert.deepEqual(await ids(), ["pr7"]);
    setClock(day(91));
    await pruneOnce(h.t.deps);
    assert.equal(await count(sql`select count(*) as n from order_attribution`), 0, "both facts are gone");
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'closed' and scope = 'analytics' and source = '' and covers_until = 'infinity'`), 2, "one closure for each order, a permanent one");
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'order'`), 0, "and no refusal that travels through links");
  });

  it("a closure stays with its order: a prune that closes one order does not hide another order that shares its checkout", async () => {
    const explicit = { archway: { consent_scope: "marketing" }, checkout_token: "co_prune_3" };
    await a.postOrder("pr9", attrs("marketing", { cid: "v_prune_3" }), explicit);
    await a.postOrder("pr10", attrs("marketing", { cid: "v_prune_4" }), explicit);
    await a.track(a.consentEvent("denied", "2026-12-06T11:30:00Z", "v_prune_3"));
    assert.deepEqual(await ids(), ["pr10"]);
    await pruneOnce(h.t.deps);
    assert.deepEqual(await ids(), ["pr10"], "the second order is as readable as without the prune");
  });
});

describe("a link that the prune removes", () => {
  it("is not needed when its chain is refused for good: a denied checkout refuses the order that is linked to it, the links go, and the order that arrives after the prune is hidden", async () => {
    // A browser purchase links the order to its checkout. A denied checkout refuses the checkout for good. The order arrives only after the prune.
    await a.track(a.browserPurchase("pl1", MARKETING, { properties: { order_id: "pl1", checkout_id: "co_pl1", currency: "USD", value_minor: 4250 } }));
    await a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_prune_5" }, consent: DENIED, properties: { checkout_id: "co_pl1", currency: "USD" } });
    setClock(day(91));
    await pruneOnce(h.t.deps);
    assert.equal(await count(sql`select count(*) as n from attribution_links`), 0, "no link is kept");
    await a.postOrder("pl1", attrs("marketing", { cid: "v_prune_6" }), { processed_at: day(91).toISOString() });
    assert.deepEqual(await ids(), []);
  });

  it("is removed when it is older than the retention and its chain hides nothing, and an erasure after that does not see it (as on main, where the event itself is gone then)", async () => {
    const email = "prune.limit@example.test";
    await a.track(a.browserPurchase("pl2", MARKETING, { traits: { email }, properties: { order_id: "pl2", currency: "USD", value_minor: 4250 } }));
    assert.equal(await count(sql`select count(*) as n from attribution_links`) > 0, true, "the browser purchase linked its order to its email");
    setClock(day(91));
    await pruneOnce(h.t.deps);
    assert.equal(await count(sql`select count(*) as n from attribution_links`), 0, "the link is gone");
    await erasePerson(h.t.deps, h.w.workspaceId, { email });
    await a.postOrder("pl2", attrs("marketing", { cid: "v_prune_7" }), { processed_at: day(91).toISOString() });
    assert.deepEqual(await ids(), ["pl2"], "the erasure of the email does not reach an order whose only link is gone");
  });

  it("stays while it is newer than the retention, also when no order has arrived", async () => {
    await a.track(a.browserPurchase("pl8", MARKETING, { properties: { order_id: "pl8", checkout_id: "co_pl8", currency: "USD", value_minor: 4250 } }));
    const links = () => count(sql`select count(*) as n from attribution_links`);
    const stored = await links();
    assert.ok(stored > 0);
    setClock(day(50));
    await pruneOnce(h.t.deps);
    assert.equal(await links(), stored);
  });

  it("goes when it leads to an order that is refused for good, also when the order has no fact and no link of its own", async () => {
    await a.track(a.browserPurchase("pl9", MARKETING, { properties: { order_id: "pl9", checkout_id: "co_pl9", currency: "USD", value_minor: 4250 } }));
    const order = sql`encode(sha256(convert_to('erasure:order:pl9', 'UTF8')), 'hex')`;
    await h.t.db.execute(sql`insert into attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at) values (${w.workspaceId}, 'order', ${order}, 'analytics', '', 'infinity', ${day(0).toISOString()}::timestamptz)`);
    await h.t.db.execute(sql`delete from attribution_links where anchor_hash = ${order}`);
    assert.ok(await count(sql`select count(*) as n from attribution_links where key_hash = ${order}`) > 0, "a link of the checkout leads to the order");
    await pruneOnce(h.t.deps);
    assert.equal(await count(sql`select count(*) as n from attribution_links where key_hash = ${order}`), 0);
  });

  it("does not go while a fact reaches it through more than one order and checkout: a withdrawal of the visitor at the end of the chain hides the order", async () => {
    const purchase = (checkout: string) => a.track(a.browserPurchase(`pl6_${checkout}`, MARKETING, { event_id: `pl6_${checkout}`, properties: { order_id: "pl6", checkout_id: checkout, currency: "USD", value_minor: 4250 } }));
    await purchase("co_pl6_a");
    await purchase("co_pl6_b");
    await a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_prune_10" }, consent: MARKETING, properties: { checkout_id: "co_pl6_b", currency: "USD" } });
    setClock(day(50));
    await a.postOrder("pl7", attrs("marketing", { cid: "v_prune_9" }), { processed_at: day(50).toISOString(), checkout_token: "co_pl6_a" });
    setClock(day(91));
    await pruneOnce(h.t.deps);
    assert.deepEqual(await ids(), ["pl7"]);
    await a.track(a.consentEvent("denied", day(91).toISOString(), "v_prune_10"));
    assert.deepEqual(await ids(), []);
  });
});

describe("a link whose chain holds a refusal of a visitor", () => {
  it("is kept past the retention: a link of an order to a visitor who withdrew still reaches the order that arrives later", async () => {
    // A browser purchase of a visitor names the order and links it to the visitor. The visitor withdraws. Nothing else holds the link.
    await a.track(a.browserPurchase("pv1", MARKETING, { identity: { instance_id: "v_prune_8" }, properties: { order_id: "pv1", currency: "USD", value_minor: 4250 } }));
    await a.track(a.consentEvent("denied", "2026-12-06T10:30:00Z", "v_prune_8"));
    const links = await count(sql`select count(*) as n from attribution_links`);
    assert.ok(links > 0, "the browser purchase linked the order to its visitor");
    setClock(day(91));
    await pruneOnce(h.t.deps);
    assert.equal(await count(sql`select count(*) as n from attribution_links`), links, "the chain holds a dated refusal of the visitor, so no link is removed");
  });
});

describe("a dated refusal keeps the key that makes a message sent again a duplicate", () => {
  const V = "v_prune_9";
  // A sender states when it sent the message. The time that the message took effect is its time of occurrence, moved by the difference between the clock of the sender and ours.
  const denial = (id: string, when: string) => ({ event_id: id, event_name: "consent_updated", occurred_at: when, sent_at: when, identity: { instance_id: V }, consent: DENIED });
  const receivedAt = async (when: string, send: () => Promise<unknown>) => { setClock(when); try { await send(); } finally { setClock(CLOCK); } };
  const dated = () => count(sql`select count(*) as n from attribution_refusals where covers_until < 'infinity'`);
  const sendDenial = (id: string, when: string, at: Date | string = when) => receivedAt(typeof at === "string" ? at : at.toISOString(), () => a.track(denial(id, when)));

  for (const prune of [false, true]) {
    it(`two denials received when they were sent, the order, and the first denial again 8 days later${prune ? ", after a prune pass" : ""}: the order stays readable`, async () => {
      await sendDenial("denial_01", "2026-12-06T10:00:00Z");
      await sendDenial("denial_01b", "2026-12-06T10:30:00Z");
      await a.postOrder("pd1", attrs("marketing", { cid: V }));
      assert.deepEqual(await ids(), ["pd1"]);
      setClock(day(8));
      if (prune) await pruneOnce(h.t.deps);
      const again = await h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: denial("denial_01", "2026-12-06T10:00:00Z") });
      assert.equal(again.status, 202, again.text);
      assert.deepEqual(await ids(), ["pd1"], "the same message is the same refusal, whenever it is sent again");
    });
  }

  it("is kept until it is older than both the retention of events and the replay window, and a later one exists", async () => {
    await sendDenial("denial_02", "2026-12-06T10:00:00Z");
    await sendDenial("denial_02b", "2026-12-06T10:30:00Z");
    assert.equal(await dated(), 2);
    setClock(day(8));
    await pruneOnce(h.t.deps);
    assert.equal(await dated(), 2, "past the replay window and inside the retention of events: kept");
    setClock(day(91));
    await pruneOnce(h.t.deps);
    assert.equal(await dated(), 1, "past both: the older of the two is removed, the later stays");
  });

  it("a message that is sent again after the retention of events is a new message, as on main: its event is gone, and it is stored again", async () => {
    await sendDenial("denial_03", "2026-12-06T10:00:00Z");
    setClock(day(91));
    await pruneOnce(h.t.deps);
    assert.equal(await count(sql`select count(*) as n from events where event_id = 'denial_03'`), 0, "the event is gone");
    const again = await h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: denial("denial_03", "2026-12-06T10:00:00Z") });
    assert.equal(again.status, 202, again.text);
    assert.equal(await count(sql`select count(*) as n from events where event_id = 'denial_03'`), 1, "main stores it again once the stored one is pruned");
  });
  it("compacted at the end of the replay window alone (the window that a message sent again may still be inside), the first denial sent again would hide the order: the test above notices", async () => {
    await sendDenial("denial_04", "2026-12-06T10:00:00Z");
    await sendDenial("denial_04b", "2026-12-06T10:30:00Z");
    await a.postOrder("pd4", attrs("marketing", { cid: V }));
    assert.deepEqual(await ids(), ["pd4"]);
    setClock(day(8));
    const replayBefore = new Date(day(8).getTime() - 7 * 86_400_000);
    await pruneAttribution(h.t.deps, { factsBefore: replayBefore, refusalsBefore: replayBefore, batch: 100 });
    assert.equal(await dated(), 1, "the older denial is compacted");
    await h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: denial("denial_04", "2026-12-06T10:00:00Z") });
    assert.deepEqual(await ids(), [], "and sent again it is a new refusal that hides the order");
  });
});
