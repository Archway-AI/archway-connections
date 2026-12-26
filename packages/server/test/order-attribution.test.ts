// Cart attributes of a paid order: stored beside the order as facts, never in its event. A refusal, a withdrawal or an erasure is a refusal that hides the facts in any order of arrival.
// The hand-found cases and the property test are in order-attribution-cases.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { events, orderAttribution } from "../src/db/schema.ts";
import { eraseOrders, erasePerson, erasureHashOf, pruneOnce } from "../src/lifecycle.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { countPoolSql, evt } from "./helpers.ts";
import { ANALYTICS, api, attrs, CID, CLOCK, DENIED, MARKETING, PROCESSED_AT, reset, startAttribution, TOUCH_ROW } from "./attribution-harness.ts";
import type { Workspace } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let w: Workspace;
let other: Workspace;
let a: ReturnType<typeof api>;
before(async () => {
  h = await startAttribution();
  ({ w, other } = h);
  a = api(h.t, w);
});
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

const db = () => h.t.db;
const count = async (query: ReturnType<typeof sql>) => Number((await db().execute<{ n: string }>(query)).rows[0]!.n);
/** The facts as stored, whatever the read path hides. */
const stored = (ws: Workspace = w) => db().select().from(orderAttribution).where(eq(orderAttribution.workspaceId, ws.workspaceId)).orderBy(orderAttribution.orderId);
const refusals = async (ws: Workspace = w) => (await db().execute<{ kind: string; scope: string; covers_until: string }>(sql`select kind, scope, covers_until::text as covers_until from attribution_refusals where workspace_id = ${ws.workspaceId}::uuid order by kind, subject_hash, scope`)).rows;
const row = async (id: string) => (await a.read()).find((r) => r.order_id === id);
const track = (over: Record<string, unknown>, ws = w) => h.t.call("POST", "/v1/track", { key: ws.writeKey, body: evt(over) });

async function snapshot() {
  await runWorkerOnce(h.t.deps);
  const q = async (text: ReturnType<typeof sql>) => (await db().execute(text)).rows;
  return {
    events: await q(sql`select event_id, event_name, type, consent_scope, consent_stated, trust, person_keys, payload, occurred_at, received_at from events order by event_id`),
    deliveries: await q(sql`select d.event_id, x.name, d.status, d.attempts, d.last_error, d.last_error_class, d.trust, d.match_inputs, d.ordering_key from deliveries d join destinations x on x.id = d.destination_id order by d.event_id, x.name`),
    sent: h.t.vendor.requests.map((r) => ({ url: r.url, body: r.body })),
    log: await q(sql`select l.event_id, l.outcome, l.error from delivery_log l order by l.event_id, l.outcome`),
  };
}

describe("the tables and the one read path", () => {
  it("has the columns, keys, indexes and tenant links of the migration, and the view returns no hash column", async () => {
    const cols = async (table: string) => (await db().execute<{ column_name: string }>(sql`select column_name from information_schema.columns where table_name = ${table} order by ordinal_position`)).rows.map((r) => r.column_name);
    assert.deepEqual(await cols("order_attribution"), ["workspace_id", "order_id", "scope", "visitor_id", "checkout_id", "touches", "click_ids", "order_hash", "checkout_hash", "visitor_hash", "person_hashes", "cart_hash", "click_hash", "ordered_at", "received_at"]);
    assert.deepEqual(await cols("attribution_refusals"), ["workspace_id", "kind", "subject_hash", "scope", "source", "covers_until", "created_at"]);
    assert.deepEqual(await cols("order_attribution_readable"), ["workspace_id", "order_id", "visitor_id", "touches", "click_ids", "consent_scope", "ordered_at", "received_at"]);
    const idx = (await db().execute<{ indexdef: string }>(sql`select indexdef from pg_indexes where tablename in ('order_attribution', 'attribution_refusals')`)).rows.map((r) => r.indexdef);
    assert.ok(idx.some((d) => /order_attribution_pkey.*\(workspace_id, order_id\)/.test(d)), idx.join("\n"));
    assert.ok(idx.some((d) => /attribution_refusals_pkey.*\(workspace_id, kind, subject_hash, scope, source\)/.test(d)), idx.join("\n"));
    assert.ok(idx.some((d) => /order_attribution_person_ix.*gin.*\(person_hashes\)/.test(d)));
    const links = await db().execute(sql`select k.table_name from information_schema.referential_constraints c join information_schema.table_constraints k on k.constraint_name = c.constraint_name where k.table_name in ('order_attribution', 'attribution_refusals') and c.delete_rule = 'CASCADE'`);
    assert.equal(links.rows.length, 2);
  });

  it("refuses a denial as a fact and an unknown kind or scope as a refusal", async () => {
    const fact = (scope: string) => db().execute(sql`insert into order_attribution (workspace_id, order_id, scope, order_hash, ordered_at) values (${w.workspaceId}::uuid, ${scope}, ${scope}, 'h', now())`);
    await assert.rejects(fact("denied"));
    await fact("analytics");
    const refusal = (kind: string, scope: string) => db().execute(sql`insert into attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until) values (${w.workspaceId}::uuid, ${kind}, 'h', ${scope}, 's', 'infinity')`);
    await assert.rejects(refusal("session", "analytics"));
    await assert.rejects(refusal("order", "denied"));
    await refusal("order", "analytics");
  });
});

describe("storing the facts of a paid order", () => {
  it("stores the visitor, touches and click ids at marketing, and no click ids at analytics", async () => {
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5002", attrs("analytics", { cid: "cid_attr_2" }));
    const [first, second] = await a.read();
    assert.deepEqual({ ...first, received_at: undefined }, { order_id: "5001", visitor_id: CID, consent_scope: "marketing", touches: [TOUCH_ROW], click_ids: { gclid: "g1" }, ordered_at: "2026-12-06T11:00:00.000Z", received_at: undefined });
    assert.equal(first!.received_at, CLOCK.toISOString());
    assert.deepEqual([second!.order_id, second!.visitor_id, second!.consent_scope, second!.click_ids, second!.touches.length], ["5002", "cid_attr_2", "analytics", {}, 1]);
  });

  it("stores no value without a consent of analytics or marketing, and the order is stored anyway", async () => {
    await a.postOrder("5003", attrs("denied"));
    await a.postOrder("5004", attrs("analytics").slice(1));
    await a.postOrder("5005");
    await a.postOrder("5006", [{ name: "__archway_consent", value: "granted" }, ...attrs("analytics").slice(1)]);
    // A refused order has no row. An order that states no consent has an empty row that is not readable, and nothing is refused.
    assert.deepEqual((await stored()).map((r) => [r.orderId, r.scope, r.visitorId, r.touches, r.clickIds]), [["5004", "none", null, [], {}], ["5005", "none", null, [], {}]]);
    // The consent "granted" is no consent that the cart can state: it is read as a refusal.
    assert.deepEqual((await a.read()).map((r) => [r.order_id, r.visitor_id, r.touches, r.click_ids]), []);
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'order'`), 2, "the refused orders 5003 and 5006");
    assert.equal((await db().select().from(events).where(eq(events.eventName, "purchase"))).length, 4);
  });

  it("stores nothing for a refund or another topic, and writes the order of its own workspace only", async () => {
    await a.postOrder("5001", attrs("marketing"));
    const refund = await a.post("refunds/create", { order_id: "5001", refundId: "re_1", currency: "USD", refundedMinor: "500", processed_at: PROCESSED_AT, note_attributes: attrs("marketing") });
    assert.equal(refund.status, 202, refund.text);
    assert.equal((await stored()).length, 1);
    await a.postOrder("5001", attrs("analytics", { cid: "cid_other" }), {}, other);
    assert.deepEqual((await a.read()).map((r) => [r.order_id, r.visitor_id, r.consent_scope]), [["5001", CID, "marketing"]]);
    assert.deepEqual((await a.read(other)).map((r) => [r.order_id, r.visitor_id, r.consent_scope]), [["5001", "cid_other", "analytics"]]);
  });

  it("an identical repeat keeps the fact, a lower consent lowers what is read, and a copy that differs refuses the order for good (copies must agree)", async () => {
    await a.postOrder("5001", attrs("marketing"));
    const first = await row("5001");
    await a.postOrder("5001", attrs("marketing"));
    assert.deepEqual(await row("5001"), first);
    assert.equal((await stored()).length, 1, "one fact for one order");
    // A copy with a lower consent reads fewer values, so it differs from the first copy: the order is refused for good, and a later marketing copy does not restore it.
    await a.postOrder("5001", attrs("analytics"));
    assert.equal(await row("5001"), undefined);
    await a.postOrder("5001", attrs("marketing"));
    assert.equal(await row("5001"), undefined, "a later marketing does not restore");
    // a copy that names another visitor, other touches, other click ids, or more or less than the first copy names, refuses its order for good instead of being ignored.
    const copies: [string, unknown, Record<string, unknown>][] = [
      ["5002", attrs("marketing", { cid: "cid_changed" }), {}],
      ["5003", attrs("marketing", { touches: { v: 1, items: [{ ts: "2026-12-06T09:30:00Z", us: "later", dir: 0 }] } }), {}],
      ["5004", attrs("marketing", { clicks: { fbclid: "f2" } }), {}],
      ["5005", [{ name: "__archway_consent", value: "marketing" }], {}],
      ["5006", attrs("marketing"), { email: "added@example.test" }],
      ["5007", attrs("marketing"), { checkout_token: "co_added" }],
    ];
    for (const [id, cart, extra] of copies) {
      await a.postOrder(id, attrs("marketing"));
      await a.postOrder(id, cart as never, extra);
      assert.equal(await row(id), undefined, id);
    }
    // A copy that differs closes its order (kind 'closed'): one for each differing copy and one more for the copy that lowered the first order to analytics, which also stated a refusal of the shopper (kind 'order').
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'closed' and covers_until = 'infinity'`), copies.length + 1);
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'order' and covers_until = 'infinity'`), 1, "the statement of the lowering copy");
  });

  it("keeps keyed hashes of the email and customer id of the signed order beside the fact, the same as an erasure writes", async () => {
    await a.postOrder("5001", attrs("marketing"), { email: "Hash.Me@example.test", customer: { id: "cu_hash_1" } });
    await a.postOrder("5002", attrs("marketing"));
    const [first, second] = await stored();
    assert.equal(first!.personHashes.length, 2);
    assert.deepEqual(second!.personHashes, []);
    await erasePerson(h.t.deps, w.workspaceId, { email: "hash.me@example.test", user_id: "cu_hash_1" });
    const tombstones = (await db().execute<{ person_key_hash: string }>(sql`select person_key_hash from privacy_erasure_tombstones`)).rows.map((r) => r.person_key_hash);
    for (const hash of first!.personHashes) assert.ok(tombstones.includes(hash), hash);
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["5002"]);
  });
});

describe("the order is stored exactly as without cart attributes", () => {
  const scenario = async (note_attributes: unknown) => {
    await db().execute(sql`truncate order_attribution, attribution_refusals, delivery_log, deliveries, events, consent_withdrawals restart identity cascade`);
    h.t.vendor.requests.length = 0; h.t.vendor.received.clear();
    await a.postOrder("5001", note_attributes);
    const refund = await a.post("refunds/create", { order_id: "5001", refundId: "re_1", currency: "USD", refundedMinor: "500", processed_at: PROCESSED_AT, ...(note_attributes ? { note_attributes } : {}) });
    assert.equal(refund.status, 202, refund.text);
    return snapshot();
  };

  it("an order and a refund with cart attributes: events, deliveries, sent requests and logs deep-equal those without", async () => {
    const without = await scenario(undefined);
    assert.ok(without.events.length >= 2);
    for (const consent of ["marketing", "analytics", "denied"]) assert.deepEqual(await scenario(attrs(consent)), without, consent);
    assert.doesNotMatch(JSON.stringify(without), new RegExp(`${CID}|g1|ad_123`));
  });

  it("a tracking plan that strips unknown properties changes nothing here", async () => {
    const put = await h.t.call("PUT", `/admin/v1/workspaces/${w.slug}/tracking-plans`, { admin: true, body: { name: "orders", enforcement_mode: "drop", rules: { allow_unlisted_events: true, events: { purchase: { strip_unknown_properties: true, properties: { order_id: { type: "string" }, currency: { type: "string" }, value_minor: { type: "integer" } } } } } } });
    assert.equal(put.status, 200, put.text);
    const without = await scenario(undefined);
    const purchase = without.events.find((e) => e.event_name === "purchase") as { payload: { properties: Record<string, unknown> } };
    assert.ok(!("order_total_minor" in purchase.payload.properties) && !("items" in purchase.payload.properties), "the plan did strip");
  });

  it("a bad value in each cart attribute never loses the order", async () => {
    const bad: unknown[] = [
      { name: "__archway_consent", value: "MARKETING" }, { name: "__archway_consent", value: "x".repeat(10_000) }, { name: "__archway_consent", value: "a\u0000b" },
      { name: "__archway_cid", value: "has space" }, { name: "__archway_cid", value: "a\u0000b" }, { name: "__archway_cid", value: "\ud800" }, { name: "__archway_cid", value: "c".repeat(129) },
      { name: "__archway_touches", value: "{broken" }, { name: "__archway_touches", value: "\u0000" }, { name: "__archway_touches", value: JSON.stringify({ v: 1, items: [{ ts: "2026-12-06T09:00:00Z", us: "a\u0000b", lp: "\ud800", dir: 0 }] }) },
      { name: "__archway_touches", value: "x".repeat(5000) },
      { name: "__archway_click_ids", value: "[1]" }, { name: "__archway_click_ids", value: '{"gclid":"x\\u0000y","fbclid":"\\ud800"}' }, { name: "__archway_click_ids", value: "x".repeat(5000) },
      { name: 5, value: 6 }, null, "text",
    ];
    for (const [i, one] of bad.entries()) {
      const good = attrs("marketing").filter((x) => x.name !== (one as { name?: string } | null)?.name);
      const r = await a.post("orders/paid", a.order(`bad_${i}`, [...good, one]));
      assert.equal(r.status, 202, `${i}: ${r.text}`);
      assert.equal(r.json.status, "accepted", `${i}: ${r.text}`);
    }
    assert.equal((await db().select().from(events).where(eq(events.eventName, "purchase"))).length, bad.length);
    for (const fact of await stored()) assert.equal(JSON.stringify(fact).includes("\\u0000"), false);
  });

  it("a failed step stores nothing and asks the sender to send the request again, and the retry stores the order and its fact once", async () => {
    const logged: Record<string, unknown>[] = [];
    h.t.deps.log = (line) => { logged.push(line); };
    await db().execute(sql`create or replace function fail_attribution() returns trigger language plpgsql as $$ begin raise exception 'attribution write refused'; end $$`);
    await db().execute(sql`create trigger fail_attribution before insert on order_attribution for each row execute function fail_attribution()`);
    try {
      const r = await a.post("orders/paid", a.order("5001", attrs("marketing")));
      assert.equal(r.status, 503);
      assert.deepEqual(r.json, { error: "retry" });
      assert.equal(r.headers.get("retry-after"), "1");
    } finally {
      await db().execute(sql`drop trigger fail_attribution on order_attribution`);
    }
    assert.deepEqual(await stored(), []);
    assert.equal((await db().select().from(events).where(eq(events.eventId, "purchase_5001"))).length, 0, "the request is not stored half way");
    assert.ok(logged.some((l) => /order attribution not recorded/.test(String(l.msg))), JSON.stringify(logged));
    await a.postOrder("5001", attrs("marketing"));
    assert.equal((await stored()).length, 1);
    assert.equal((await db().select().from(events).where(eq(events.eventId, "purchase_5001"))).length, 1);
  });
});

describe("a refusal wins whatever arrives first", () => {
  it("a browser denial before or after the order hides it, and a repeat webhook does not bring it back", async () => {
    await a.track(a.browserPurchase("5001", DENIED));
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5002", attrs("marketing"));
    await a.track(a.browserPurchase("5002", DENIED));
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5002", attrs("marketing"));
    assert.deepEqual(await a.read(), []);
    assert.equal((await db().select().from(events).where(eq(events.eventName, "purchase"))).length, 4, "the orders and the browser events are all stored");
  });

  it("marketing refused only: the click ids go, the fact stays, before or after, and a repeat webhook does not restore them", async () => {
    await a.track(a.browserPurchase("5001", ANALYTICS, { identity: { instance_id: "cid_other_browser" } }));
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5002", attrs("marketing", { cid: "cid_attr_2" }));
    assert.deepEqual(await a.shape(), [["5001", "analytics", {}], ["5002", "marketing", { gclid: "g1" }]]);
    await a.track(a.browserPurchase("5002", ANALYTICS, { identity: { instance_id: "cid_attr_2" } }));
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5002", attrs("marketing", { cid: "cid_attr_2" }));
    assert.deepEqual(await a.shape(), [["5001", "analytics", {}], ["5002", "analytics", {}]]);
    assert.equal((await row("5002"))!.touches.length, 1);
  });

  it("a browser yes adds nothing, and an unstated browser event lowers nothing", async () => {
    await a.postOrder("5001", attrs("analytics"));
    await a.track(a.browserPurchase("5001", MARKETING));
    assert.deepEqual(await a.shape(), [["5001", "analytics", {}]]);
    await a.postOrder("5002", attrs("marketing", { cid: "cid_attr_2" }));
    await a.track(a.browserPurchase("5002", undefined, { identity: { instance_id: "cid_attr_2" } }));
    assert.equal((await row("5002"))!.consent_scope, "marketing", "the source default is not a statement");
  });

  it("the order's own signed consent counts too", async () => {
    // The denial of 5002 is dated at its order's time. It covers an order of the same visitor at that instant or before it, so 5001 is placed a second after.
    await a.postOrder("5001", attrs("marketing"), { archway: { client_id: CID, consent_scope: "analytics" }, processed_at: "2026-12-06T11:00:01Z" });
    await a.postOrder("5002", attrs("marketing"), { archway: { client_id: CID, consent_scope: "denied" } });
    assert.deepEqual(await a.shape(), [["5001", "analytics", {}]]);
    assert.deepEqual((await stored()).map((r) => [r.orderId, r.scope]), [["5001", "analytics"]], "a refused order has no row");
  });

  it("a denial of another workspace does not reach this one", async () => {
    await a.track(a.browserPurchase("5001", DENIED), other);
    await a.postOrder("5001", attrs("marketing"));
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["5001"]);
    assert.deepEqual((await refusals(other)).map((r) => r.kind), ["order", "visitor"]);
    assert.deepEqual(await refusals(), []);
  });

  it("the checkout id is stored and matched in both orders of arrival", async () => {
    await a.postOrder("5001", attrs("marketing"), { checkout_token: "co_1" });
    assert.equal((await stored())[0]!.checkoutId, null, "the token itself is not stored");
    assert.equal((await stored())[0]!.checkoutHash, erasureHashOf("checkout:co_1"));
    await a.track(a.browserPurchase("other", DENIED, { event_id: randomUUID(), properties: { order_id: "x1", checkout_id: "co_1", currency: "USD", value_minor: 1 } }));
    await a.track(a.browserPurchase("other2", ANALYTICS, { event_id: randomUUID(), properties: { order_id: "x2", checkout_id: "co_2", currency: "USD", value_minor: 1 } }));
    await a.postOrder("5002", attrs("marketing"), { checkout_token: "co_2" });
    assert.deepEqual(await a.shape(), [["5002", "analytics", {}]]);
  });
});

describe("a withdrawal of the visitor", () => {
  it("a denial of the visitor covers the orders before it, and no other visitor's, and a repeat webhook does not bring them back", async () => {
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5002", attrs("analytics"));
    await a.postOrder("5003", attrs("marketing", { cid: "cid_attr_2" }));
    await a.track(a.consentEvent("denied", "2026-12-06T11:30:00Z"));
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5004", attrs("marketing"), { processed_at: "2026-12-06T11:45:00Z" });
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["5003", "5004"], "an order placed after the withdrawal is the cart's own statement");
  });

  it("a withdrawal down to analytics clears the click ids and keeps the facts, and a grant does not lift it", async () => {
    await a.postOrder("5001", attrs("marketing"));
    await a.track(a.consentEvent("analytics", "2026-12-06T11:30:00Z"));
    assert.deepEqual([(await row("5001"))!.consent_scope, (await row("5001"))!.click_ids, (await row("5001"))!.touches.length], ["analytics", {}, 1]);
    await a.postOrder("5001", attrs("marketing"));
    await a.track(a.consentEvent("marketing", "2026-12-06T11:45:00Z"));
    assert.deepEqual([(await row("5001"))!.consent_scope, (await row("5001"))!.click_ids], ["analytics", {}]);
  });

  it("a withdrawal that came in a batch is applied, each event keeps its own row, and any row that covers hides the fact", async () => {
    await a.postOrder("5001", attrs("marketing"));
    await a.batch([a.consentEvent("denied", "2026-12-06T10:00:00Z", "cid_attr_2"), { ...a.consentEvent("marketing", "2026-12-06T11:30:00Z", "cid_attr_2") }, a.consentEvent("denied", "2026-12-06T11:30:00Z"), a.consentEvent("denied", "2026-12-06T10:00:00Z")]);
    assert.deepEqual(await a.read(), []);
    const visitors = (await refusals()).filter((r) => r.kind === "visitor");
    // Each event of the request is a message of its own, so each keeps its own row: the second visitor's denial, and the two denials of the first visitor (they differ in time).
    assert.deepEqual(visitors.map((r) => [r.scope, new Date(r.covers_until).toISOString()]).sort(), [["analytics", "2026-12-06T10:00:00.000Z"], ["analytics", "2026-12-06T10:00:00.000Z"], ["analytics", "2026-12-06T11:30:00.000Z"]]);
  });
});

describe("erasure and prune delete the facts that a refusal hides", () => {
  it("erasing a visitor hides its facts and no other, keeps the tombstone, and a later order of that visitor is hidden", async () => {
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5002", attrs("analytics"));
    await a.postOrder("5003", attrs("marketing", { cid: "cid_attr_2" }));
    await a.track({ identity: { instance_id: CID } });
    assert.equal((await erasePerson(h.t.deps, w.workspaceId, { instance_id: CID })).status, "completed");
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["5003"]);
    assert.equal((await a.postOrder("5004", attrs("marketing"))).json.status, "accepted", "the order itself is stored");
    await a.postOrder("5001", attrs("marketing"));
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["5003"]);
    assert.equal((await db().select().from(events).where(eq(events.eventId, "purchase_5004"))).length, 1);
    await pruneOnce(h.t.deps);
    assert.deepEqual((await stored()).map((r) => [r.orderId, r.scope]), [["5003", "marketing"]], "the facts of the erased visitor are gone");
  });

  it("erasing the events of an order refuses the order for good, whoever the cart names", async () => {
    await a.postOrder("5001", attrs("marketing"), { email: "erase.order@example.test", archway: { client_id: "cid_signed", consent_scope: "marketing" } });
    await erasePerson(h.t.deps, w.workspaceId, { email: "erase.order@example.test" });
    assert.deepEqual(await a.read(), []);
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'order' and covers_until = 'infinity'`), 1);
    await a.postOrder("5001", attrs("marketing"));
    assert.deepEqual(await a.read(), []);
  });

  it("erasing named orders via eraseOrders refuses them for good in order attribution", async () => {
    await a.postOrder("5009", attrs("marketing"));
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["5009"]);
    await eraseOrders(h.t.deps, w.workspaceId, ["5009"]);
    assert.deepEqual(await a.read(), []);
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'order' and covers_until = 'infinity'`), 1);
    await a.postOrder("5009", attrs("marketing"));
    assert.deepEqual(await a.read(), []);
  });

  it("drizzle migration journal timestamps increase strictly through 0023_order_attribution", () => {
    const journal = JSON.parse(readFileSync(new URL("../migrations/meta/_journal.json", import.meta.url), "utf8")) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    for (let i = 1; i < journal.entries.length; i++) {
      const prev = journal.entries[i - 1]!;
      const curr = journal.entries[i]!;
      assert.ok(curr.when > prev.when, `journal entry ${curr.tag} (${curr.when}) must have when > ${prev.tag} (${prev.when})`);
      assert.equal(curr.idx, i, `journal entry ${curr.tag} idx must match array position`);
    }
    const orderRefs = journal.entries.find((e) => e.tag === "0017_shopify_order_refs");
    const orderAttr = journal.entries.find((e) => e.tag === "0023_order_attribution");
    assert.ok(orderRefs && orderAttr && orderAttr.when > orderRefs.when);
  });

  it("prune empties the facts a denial hides, deletes whole rows only past the retention and the replay window, and never a permanent refusal", async () => {
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5002", attrs("marketing", { cid: "cid_attr_2" }));
    await a.track(a.consentEvent("denied", "2026-12-06T11:30:00Z"));
    assert.deepEqual((await stored()).map((r) => r.orderId), ["5001", "5002"], "hidden, not yet emptied");
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["5002"]);
    await pruneOnce(h.t.deps);
    const [emptied, live] = await stored();
    assert.deepEqual([emptied!.orderId, emptied!.scope, emptied!.orderHash, emptied!.clickIds, emptied!.touches, emptied!.personHashes], ["5001", "none", null, null, null, []], "a hidden fact is emptied, not deleted");
    assert.deepEqual([live!.orderId, live!.scope], ["5002", "marketing"]);
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["5002"]);
    await db().execute(sql`insert into order_attribution (workspace_id, order_id, scope, order_hash, ordered_at, received_at) values (${other.workspaceId}::uuid, 'old_row', 'marketing', 'h', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z')`);
    await db().execute(sql`insert into attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at) values (${other.workspaceId}::uuid, 'order', 'perm', 'analytics', '', 'infinity', '2026-08-01T00:00:00Z')`);
    await pruneOnce(h.t.deps, { eventsDays: 365, deliveriesDays: 30, logDays: 30 });
    assert.equal((await stored(other)).length, 1, "a longer retention keeps it");
    await pruneOnce(h.t.deps);
    assert.equal((await stored(other)).length, 0);
    assert.equal((await refusals(other)).length, 2, "a permanent refusal stays, and prune closed the order of the row that it removed");
  });

  it("prune keeps the latest dated refusal of a subject and scope and removes the older ones, past the replay window", async () => {
    const dated = (hash: string, source: string, until: string) => db().execute(sql`insert into attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at) values (${w.workspaceId}::uuid, 'visitor', ${hash}, 'analytics', ${source}, ${until}::timestamptz, '2026-08-01T00:00:00Z')`);
    await dated("v1", "a", "2026-08-01T10:00:00Z"); await dated("v1", "b", "2026-08-01T12:00:00Z"); await dated("v1", "c", "2026-08-01T11:00:00Z"); await dated("v2", "a", "2026-08-01T09:00:00Z");
    await pruneOnce(h.t.deps);
    assert.deepEqual((await refusals()).map((r) => [r.kind, new Date(r.covers_until).toISOString()]), [["visitor", "2026-08-01T12:00:00.000Z"], ["visitor", "2026-08-01T09:00:00.000Z"]]);
  });

  it("a marketing refusal removes the click ids from the fact, and prune changes nothing", async () => {
    await a.postOrder("5001", attrs("marketing"));
    await a.track(a.consentEvent("analytics", "2026-12-06T11:30:00Z"));
    assert.deepEqual((await stored())[0]!.clickIds, {});
    await pruneOnce(h.t.deps);
    assert.deepEqual((await stored())[0]!.clickIds, {});
    assert.deepEqual(await a.shape(), [["5001", "analytics", {}]]);
  });
});

describe("reading for the attribution app", () => {
  const get = (path: string, o: { app?: Workspace; admin?: boolean } = {}) => h.t.call("GET", `/admin/v1/workspaces/${(o.app ?? w).slug}/order-attribution${path}`, { admin: o.admin ?? true });

  it("needs the admin key and returns the rows of the workspace with the order id, by received_at range and keyset", async () => {
    assert.equal((await get("", { admin: false })).status, 401);
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5002", attrs("analytics", { cid: "cid_attr_2" }));
    await a.postOrder("5001", attrs("marketing"), {}, other);
    const all = await get("");
    assert.equal(all.status, 200, all.text);
    assert.deepEqual(all.json.rows.map((r: { order_id: string }) => r.order_id), ["5001", "5002"]);
    assert.deepEqual(all.json.rows[0], { order_id: "5001", visitor_id: CID, consent_scope: "marketing", touches: [TOUCH_ROW], click_ids: { gclid: "g1" }, ordered_at: "2026-12-06T11:00:00.000Z", received_at: "2026-12-06T12:00:00.000Z" });
    assert.equal(all.json.next_cursor, null);
    const page1 = await get("?limit=1");
    assert.equal(page1.json.rows.length, 1);
    assert.ok(page1.json.next_cursor);
    assert.deepEqual((await get(`?limit=1&cursor=${page1.json.next_cursor}`)).json.rows.map((r: { order_id: string }) => r.order_id), ["5002"]);
    assert.equal((await get("?from=2026-12-06T12:00:01Z")).json.rows.length, 0);
    assert.equal((await get("?from=2026-12-06T12:00:00Z&to=2026-12-06T12:00:01Z")).json.rows.length, 2);
    assert.equal((await get("?to=2026-12-06T12:00:00Z")).json.rows.length, 0, "to is exclusive");
    assert.equal((await get("?cursor=nonsense")).status, 400);
    assert.equal((await get("?from=yesterday")).status, 400);
    assert.equal((await get("?limit=0")).status, 400);
  });

  it("isolates tenants: each workspace reads only its own rows, and an erasure in one never reaches the other", async () => {
    await a.postOrder("5001", attrs("marketing"));
    await a.postOrder("5001", attrs("analytics", { cid: "cid_other" }), {}, other);
    assert.deepEqual((await a.read()).map((r) => r.visitor_id), [CID]);
    assert.deepEqual((await a.read(other)).map((r) => r.visitor_id), ["cid_other"]);
    assert.equal((await h.t.call("GET", "/admin/v1/workspaces/nobody/order-attribution", { admin: true })).status, 404);
    await erasePerson(h.t.deps, other.workspaceId, { instance_id: "cid_other" });
    assert.equal((await get("", { app: other })).json.rows.length, 0);
    assert.equal((await get("")).json.rows.length, 1);
    await a.postOrder("5002", attrs("marketing", { cid: CID }), {}, other);
    await erasePerson(h.t.deps, other.workspaceId, { instance_id: CID });
    assert.equal((await get("")).json.rows.length, 1, "the same visitor id in the other workspace is a different person");
  });

  it("returns a fact of an erased visitor or a withdrawn order from no page, even one written after the refusal", async () => {
    const insert = (orderId: string, visitor: string) => db().execute(sql`
      insert into order_attribution (workspace_id, order_id, visitor_id, visitor_hash, scope, click_ids, order_hash, ordered_at, received_at)
      values (${w.workspaceId}::uuid, ${orderId}, ${visitor}, encode(sha256(convert_to('erasure:iid:' || ${visitor}, 'UTF8')), 'hex'), 'marketing', '{"gclid":"g"}'::jsonb, ${`h_${orderId}`}, ${PROCESSED_AT}::timestamptz, ${CLOCK.toISOString()}::timestamptz)`);
    await insert("late_erased", "cid_gone");
    await insert("late_denied", "cid_denied");
    await insert("late_analytics", "cid_analytics");
    await insert("untouched", "cid_fine");
    await track({ identity: { instance_id: "cid_gone" } });
    await erasePerson(h.t.deps, w.workspaceId, { instance_id: "cid_gone" });
    await insert("raced_erasure", "cid_gone");
    await a.track(a.consentEvent("denied", "2026-12-06T11:30:00Z", "cid_denied"));
    await a.track(a.consentEvent("analytics", "2026-12-06T11:30:00Z", "cid_analytics"));
    assert.deepEqual(await a.shape(), [["late_analytics", "analytics", {}], ["untouched", "marketing", { gclid: "g" }]]);
  });
});

describe("concurrency", () => {
  const PAIRS = 60;
  const settle = async (results: PromiseSettledResult<{ status: number; text: string }>[]) => {
    // A browser event of a visitor erased a moment before is refused with person_erased: that is the erasure working, not a failure.
    const failed = results.map((r, i) => ({ r, i })).filter(({ r }) => r.status === "rejected" || !(r.value.status === 202 || (r.value.status === 400 && /person_erased/.test(r.value.text))));
    assert.deepEqual(failed.map(({ r, i }) => `${i}: ${r.status === "rejected" ? String(r.reason) : `${r.value.status} ${r.value.text}`}`), []);
  };
  const consentOf = (i: number) => (i % 3 === 0 ? DENIED : i % 3 === 1 ? ANALYTICS : MARKETING);
  const pair = (i: number) => {
    const id = `c${String(i).padStart(3, "0")}`;
    const cid = `cid_c${i}`;
    return [a.post("orders/paid", a.order(id, attrs("marketing", { cid }))), track(a.browserPurchase(id, consentOf(i), { identity: { instance_id: cid } }))];
  };

  it("60 concurrent pairs of an order and a browser event for one shopper: no deadlock, no 500, and the lower consent in either order of arrival", async () => {
    await settle(await Promise.allSettled(Array.from({ length: PAIRS }, (_, i) => pair(i)).flat()));
    const read = new Map((await a.read()).map((r) => [r.order_id, r]));
    for (let i = 0; i < PAIRS; i++) {
      const got = read.get(`c${String(i).padStart(3, "0")}`);
      if (i % 3 === 0) assert.equal(got, undefined, `pair ${i}: denied`);
      else assert.deepEqual([got?.consent_scope, got?.click_ids], i % 3 === 1 ? ["analytics", {}] : ["marketing", { gclid: "g1" }], `pair ${i}`);
    }
    assert.equal((await db().select().from(events).where(eq(events.eventName, "purchase"))).length, PAIRS * 2);
  });

  it("many orders, browser purchases and page views of the same few shoppers at once: no deadlock, no 500", async () => {
    const calls: Promise<{ status: number; text: string }>[] = [];
    for (let i = 0; i < 60; i++) {
      const cid = `cid_s${i % 6}`;
      const id = `s${String(i).padStart(3, "0")}`;
      calls.push(a.post("orders/paid", a.order(id, attrs("marketing", { cid }))));
      calls.push(track(a.browserPurchase(id, i % 2 ? ANALYTICS : MARKETING, { identity: { instance_id: cid } })));
      calls.push(track({ event_name: "page_view", identity: { instance_id: cid }, consent: MARKETING }));
      if (i % 10 === 9) calls.push(track(a.consentEvent("analytics", "2026-12-06T11:30:00Z", cid)));
    }
    await settle(await Promise.allSettled(calls));
    const read = await a.read();
    assert.ok(read.length > 0);
    for (const r of read.filter((x) => x.consent_scope === "analytics")) assert.deepEqual(r.click_ids, {}, r.order_id);
  });

  it("the same with consent withdrawals and erasures of the same shoppers running at the same time", async () => {
    const calls: Promise<{ status: number; text: string }>[] = [];
    for (let i = 0; i < PAIRS; i++) {
      calls.push(...pair(i));
      if (i % 4 === 0) calls.push(track(a.consentEvent(i % 8 === 0 ? "denied" : "analytics", "2026-12-06T11:30:00Z", `cid_c${i}`)));
      if (i % 5 === 0) calls.push(erasePerson(h.t.deps, w.workspaceId, { instance_id: `cid_c${i}` }).then((r) => ({ status: r.status === "completed" ? 202 : 500, text: JSON.stringify(r) })));
    }
    await settle(await Promise.allSettled(calls));
    const byOrder = new Map((await a.read()).map((r) => [r.order_id, r]));
    const rank = (s: string) => ["denied", "unknown", "analytics", "marketing"].indexOf(s);
    for (let i = 0; i < PAIRS; i++) {
      const got = byOrder.get(`c${String(i).padStart(3, "0")}`);
      const withdrawn = i % 8 === 0 ? "denied" : i % 4 === 0 ? "analytics" : "marketing";
      const browser = i % 3 === 0 ? "denied" : i % 3 === 1 ? "analytics" : "marketing";
      const expected = rank(browser) < rank(withdrawn) ? browser : withdrawn;
      if (i % 5 === 0 || expected === "denied") assert.equal(got, undefined, `pair ${i}`);
      else assert.deepEqual([got?.consent_scope, Object.keys(got?.click_ids ?? {}).length], expected === "analytics" ? ["analytics", 0] : ["marketing", 1], `pair ${i}`);
    }
  });

  it("a batch of 50 stated browser events writes its refusals in one statement, in key order", async () => {
    const batch = Array.from({ length: 50 }, (_, i) => ({ event_id: randomUUID(), event_name: "purchase", occurred_at: "2026-12-06T10:59:30Z", identity: { instance_id: `cid_batch_${i % 5}` }, consent: i % 2 ? DENIED : ANALYTICS, properties: { order_id: `b${String(i).padStart(3, "0")}`, currency: "USD", value_minor: 1 } }));
    const counter = countPoolSql(h.t.deps.db.$client, /INSERT INTO attribution_refusals[^;]*FROM stated/);
    try {
      await a.batch(batch);
      assert.equal(counter.count, 1, `statements on attribution_refusals for a batch of 50: one write, got ${counter.count}`);
    } finally {
      counter.restore();
    }
    assert.equal((await refusals()).filter((r) => r.kind === "order").length, 50);
  });

  it("a batch that names the orders in descending order waits for, and never deadlocks with, a writer that locks the same refusals in ascending order", async () => {
    // An erasure writes its refusals in key order. Here it has locked the first rows of the batch's keys and is about to lock the rest.
    const batch = Array.from({ length: 12 }, (_, i) => ({ event_id: randomUUID(), event_name: "purchase", occurred_at: "2026-12-06T10:59:30Z", identity: { instance_id: "cid_det_browser" }, consent: ANALYTICS, properties: { order_id: `e${String(i).padStart(2, "0")}`, currency: "USD", value_minor: 1 } })).reverse();
    await a.batch(batch);
    const keys = (await db().execute<{ subject_hash: string }>(sql`select subject_hash from attribution_refusals where kind = 'order' order by subject_hash`)).rows.map((r) => r.subject_hash);
    assert.equal(keys.length, 12);
    const holder = await h.t.db.$client.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM attribution_refusals WHERE kind = 'order' ORDER BY subject_hash LIMIT 6 FOR UPDATE");
      const sent = h.t.call("POST", "/v1/b", { key: w.writeKey, body: { batch: batch.map((e) => evt(e)) } });
      for (let i = 0; i < 100; i++) {
        const waiting = await holder.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%attribution_refusals%' AND pid <> pg_backend_pid()`);
        if (waiting.rowCount) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await holder.query("SELECT 1 FROM attribution_refusals WHERE kind = 'order' ORDER BY subject_hash OFFSET 6 FOR UPDATE");
      await holder.query("COMMIT");
      const res = await sent;
      assert.equal(res.status, 202, res.text);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });
});
