// A shopper's refusal, withdrawal or erasure wins for ad credit in any order of arrival, and a paid order is never lost because of it.
// The first describes hold one named test for each case that was found by hand. The last holds the property test: the same facts and refusals, in random orders and batch splits.
// Everything goes through the public routes, erasePerson and pruneOnce, and is read back as the attribution app reads it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { personKeysOf } from "@archwayai/connections-spec";
import { eq, sql } from "drizzle-orm";
import { runWithSystemScope } from "../src/db/client.ts";
import { events, orderAttribution } from "../src/db/schema.ts";
import { readFileSync } from "node:fs";
import { erasePerson, erasureHashOf, pruneOnce } from "../src/lifecycle.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { evt, seedWorkspace } from "./helpers.ts";
import { ANALYTICS, api, attrs, CID, CLOCK, DENIED, MARKETING, reset, setClock, startAttribution } from "./attribution-harness.ts";
import type { Workspace } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let w: Workspace;
let mk: Workspace;
let a: ReturnType<typeof api>;
let amk: ReturnType<typeof api>;
before(async () => {
  h = await startAttribution();
  ({ w, mk } = h);
  a = api(h.t, w);
  amk = api(h.t, mk);
});
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

const count = async (query: ReturnType<typeof sql>) => Number((await h.t.db.execute<{ n: string }>(query)).rows[0]!.n);
const row = async (id: string) => (await a.read()).find((r) => r.order_id === id);
const ids = async (ws: Workspace = w, from = a) => (await from.read(ws)).map((r) => r.order_id);
const denial = (orderId: string | undefined, o: { cid?: string; checkout?: string; name?: string; id?: string } = {}) => ({
  event_id: o.id ?? randomUUID(), event_name: o.name ?? "purchase", occurred_at: "2026-12-06T10:59:30Z", identity: { instance_id: o.cid ?? "cid_other_browser" }, consent: DENIED,
  properties: { ...(orderId ? { order_id: orderId } : {}), currency: "USD", value_minor: 4250, ...(o.checkout ? { checkout_id: o.checkout } : {}) },
});

/** Applies migration 0023 again over the rows that exist now, as an upgrade of a database that already holds privacy records. */
async function reapplyMigration(): Promise<void> {
  await runWithSystemScope(async () => {
    const run = (text: string) => h.t.runtimeDb.execute(sql.raw(text));
    await run("drop view order_attribution_readable");
    await run("drop function attribution_reach(uuid, text[])");
    await run("drop table attribution_links");
    await run("drop table attribution_refusals");
    await run("drop table order_attribution");
    for (const statement of readFileSync(new URL("../migrations/0023_order_attribution.sql", import.meta.url), "utf8").split("--> statement-breakpoint")) await run(statement);
    await run("select public.archway_apply_workspace_rls()");
    await run("select public.archway_force_workspace_rls()");
  });
}

/** Makes every write of a refusal fail with a deadlock (always), fail twice and then work (twice), or work again (off). */
async function failRefusals(mode: "always" | "twice" | "off"): Promise<void> {
  const run = (text: string) => h.t.runtimeDb.execute(sql.raw(text));
  await run("drop trigger if exists fail_attribution on attribution_refusals");
  if (mode === "off") return;
  await run("drop sequence if exists fail_attribution_seq");
  await run("create sequence fail_attribution_seq");
  await run(`create or replace function fail_attribution() returns trigger language plpgsql as $$ begin
    if nextval('fail_attribution_seq') <= ${mode === "always" ? 1_000_000 : 2} then raise exception 'write refused' using errcode = '40P01'; end if; return new; end $$`);
  await run("create trigger fail_attribution before insert or update on attribution_refusals for each row execute function fail_attribution()");
}

describe("cases of order attribution, group 1", () => {
  it("an order with an email and a customer id, no signed consent and marketing cart attributes, is erased by either identifier, in either order of arrival", async () => {
    const buyer = (n: number) => ({ email: `buyer${n}@example.test`, customer: { id: `cu_860${n}` } });
    await a.postOrder("8601", attrs("marketing"), buyer(1));
    await a.postOrder("8602", attrs("marketing"), buyer(2));
    assert.deepEqual(await ids(), ["8601", "8602"]);
    await erasePerson(h.t.deps, w.workspaceId, { email: "buyer1@example.test" });
    await erasePerson(h.t.deps, w.workspaceId, { user_id: "cu_8602" });
    assert.deepEqual(await ids(), [], "erased after the order");
    await erasePerson(h.t.deps, w.workspaceId, { email: "buyer3@example.test" });
    await erasePerson(h.t.deps, w.workspaceId, { user_id: "cu_8604" });
    await a.postOrder("8603", attrs("marketing"), buyer(3));
    await a.postOrder("8604", attrs("marketing"), buyer(4));
    await a.postOrder("8605", attrs("marketing"), buyer(5));
    assert.deepEqual(await ids(), ["8605"], "erased before the order");
  });

  it("a Pixel checkout whose only consent is context.archway.consent.scope denied is a denial for attribution, though the stored event keeps the default as before", async () => {
    const pixel = (id: string) => ({ event_id: randomUUID(), name: "checkout_completed", timestamp: "2026-12-06T10:59:30.000Z", clientId: "cid_px", context: { archway: { v: 1, consent: { scope: "denied" } } },
      data: { checkout: { currencyCode: "USD", totalPrice: { amount: 42.5, currencyCode: "USD" }, order: { id } } } });
    const send = async (id: string) => assert.equal((await h.t.call("POST", "/v1/batch", { key: mk.writeKey, body: { events: [pixel(id)] } })).status, 202);
    await send("8701");
    await amk.postOrder("8701", attrs("marketing"));
    await amk.postOrder("8702", attrs("marketing"));
    await send("8702");
    await amk.postOrder("8703", attrs("marketing"));
    assert.deepEqual(await ids(mk, amk), ["8703"]);
    const stored = await h.t.db.select({ scope: events.consentScope, stated: events.consentStated }).from(events).where(eq(events.eventName, "purchase_observed"));
    assert.deepEqual(stored.map((r) => [r.scope, r.stated]), [["marketing", false], ["marketing", false]], "the stored event reads no nested consent");
  });

  it("a tracking plan that strips checkout_id from checkout_started does not hide the denial, in either order of arrival", async () => {
    const planned = await seedWorkspace(h.t, { slug: "planned", scope: "marketing" });
    const ap = api(h.t, planned);
    const rules = { allow_unlisted_events: true, events: { checkout_started: { strip_unknown_properties: true, properties: { currency: { type: "string" } } } } };
    const put = await h.t.call("PUT", `/admin/v1/workspaces/${planned.slug}/tracking-plans`, { admin: true, body: { name: "strip", enforcement_mode: "quarantine", rules } });
    assert.equal(put.status, 200, put.text);
    const step = (checkout: string) => denial(undefined, { name: "checkout_started", checkout });
    await ap.track(step("co_plan_1"), planned);
    await ap.postOrder("8801", attrs("marketing"), { checkout_token: "co_plan_1" });
    await ap.postOrder("8802", attrs("marketing"), { checkout_token: "co_plan_2" });
    await ap.track(step("co_plan_2"), planned);
    await ap.postOrder("8803", attrs("marketing"), { checkout_token: "co_plan_3" });
    assert.deepEqual(await ids(planned, ap), ["8803"]);
  });

  it("a repeated signed order that denies or lowers consent and has no cart attributes lowers the facts it repeats", async () => {
    await a.postOrder("8901", attrs("marketing"));
    await a.postOrder("8902", attrs("marketing"));
    await a.postOrder("8901", undefined, { archway: { client_id: CID, consent_scope: "denied" } });
    await a.postOrder("8902", undefined, { archway: { client_id: CID, consent_scope: "analytics" } });
    // the copy with a lower consent and no cart names less than the first copy, so its order is refused for good (copies must agree). 8902 is no longer readable at analytics.
    assert.deepEqual(await a.shape(), []);
  });

  it("erasing the browser event that carried a denial keeps the denial of its order", async () => {
    const browser = denial("9101", { cid: "cid_erased_browser", id: "purchase_9101" });
    await a.track(browser);
    await erasePerson(h.t.deps, w.workspaceId, { instance_id: "cid_erased_browser" });
    assert.equal((await h.t.db.select().from(events).where(eq(events.eventId, browser.event_id))).length, 0, "the event is erased");
    await a.postOrder("9101", attrs("marketing"));
    await a.postOrder("9102", attrs("marketing"));
    assert.deepEqual(await ids(), ["9102"]);
  });

  it("withdrawals of one batch keep the latest cut-off, and every denied checkout of one order stays denied", async () => {
    await a.postOrder("9201", attrs("marketing", { cid: "cid_92" }));
    await a.postOrder("9202", attrs("marketing", { cid: "cid_92" }), { processed_at: "2026-12-06T12:00:00Z" });
    await a.batch([a.consentEvent("denied", "2026-12-06T11:30:00Z", "cid_92"), a.consentEvent("denied", "2026-12-06T10:00:00Z", "cid_92")]);
    assert.deepEqual(await ids(), ["9202"], "the 11:30 cut-off covers the 11:00 order and not the 12:00 order");
    await a.batch([denial("9203", { checkout: "co_a" }), denial("9203", { checkout: "co_b" })]);
    await a.postOrder("9204", attrs("marketing"), { checkout_token: "co_a" });
    await a.postOrder("9205", attrs("marketing"), { checkout_token: "co_b" });
    await a.postOrder("9206", attrs("marketing"), { checkout_token: "co_c" });
    assert.deepEqual(await ids(), ["9202", "9206"]);
  });

  it("a failed write of a refusal stores nothing and asks the sender to retry, and the retry stores the order once with its refusal", async () => {
    await a.postOrder("9302", attrs("marketing"));
    await failRefusals("always");
    const signed = { archway: { client_id: CID, consent_scope: "denied" } };
    const lost = await a.post("orders/paid", a.order("9301", attrs("marketing"), signed));
    assert.equal(lost.status, 503, `${lost.status} ${lost.text}`);
    assert.equal(lost.headers.get("retry-after"), "1");
    assert.equal((await h.t.db.select().from(events).where(eq(events.eventId, "purchase_9301"))).length, 0, "all or nothing: no order without its refusal");
    const browser = denial("9302");
    const pending = await h.t.call("POST", "/v1/track", { key: w.writeKey, body: browser });
    assert.equal(pending.status, 503, `${pending.status} ${pending.text}`);
    assert.equal((await h.t.db.select().from(events).where(eq(events.eventId, browser.event_id))).length, 0, "the browser event is not stored without its refusal");
    await failRefusals("off");
    assert.equal((await a.post("orders/paid", a.order("9301", attrs("marketing"), signed))).status, 202, "the sender retries");
    assert.equal((await h.t.db.select().from(events).where(eq(events.eventId, "purchase_9301"))).length, 1);
    assert.equal((await h.t.call("POST", "/v1/track", { key: w.writeKey, body: browser })).status, 202);
    // The signed denial of 9301 is dated at its own time (11:00:00), and a dated refusal covers an order of that instant: 9303 is placed a second after it.
    await a.postOrder("9303", attrs("marketing"), { processed_at: "2026-12-06T11:00:01Z" });
    assert.deepEqual(await ids(), ["9303"]);
  });

  it("a denied checkout abc never blocks an order whose id is checkout:abc", async () => {
    await a.track(denial(undefined, { name: "checkout_started", checkout: "abc" }));
    await a.postOrder("checkout:abc", attrs("marketing"), { checkout_token: "tok_other" });
    await a.postOrder("9801", attrs("marketing"), { checkout_token: "abc" });
    assert.deepEqual(await ids(), ["checkout:abc"]);
  });
});

describe("cases of order attribution, group 2", () => {
  const db = () => h.t.db;
  const count = async (query: ReturnType<typeof sql>) => Number((await db().execute<{ n: string }>(query)).rows[0]!.n);
  const refuseCartMarketing = (id: string) => a.order(id, attrs("analytics"), { archway: { client_id: CID, consent_scope: "marketing" } });
  const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;

  it("a refusal that cannot be written rolls the whole request back, the retry stores it once, and what was readable in between is only what an unarrived refusal would leave", async () => {
    await a.postOrder("9401", attrs("marketing"));
    await failRefusals("always");
    const failed = await a.post("orders/paid", refuseCartMarketing("9402"));
    assert.equal(failed.status, 503, `${failed.status} ${failed.text}`);
    assert.equal(failed.headers.get("retry-after"), "1");
    assert.equal(await count(sql`select count(*) as n from events where event_id = 'purchase_9402'`), 0, "no order");
    assert.equal(await count(sql`select count(*) as n from deliveries d join events e on e.id = d.event_row_id where e.event_id = 'purchase_9402'`), 0, "no delivery");
    assert.equal(await count(sql`select count(*) as n from order_attribution where order_id = '9402'`), 0, "no fact");
    // The refusal of an earlier allowed order did not arrive either: that fact stays readable, as before the refusal was sent. Another allowed webhook for it changes nothing.
    assert.equal((await h.t.call("POST", "/v1/track", { key: w.writeKey, body: denial("9401") })).status, 503);
    await a.postOrder("9401", attrs("marketing"));
    assert.deepEqual(await ids(), ["9401"]);
    await failRefusals("off");
    assert.equal((await h.t.call("POST", "/v1/track", { key: w.writeKey, body: denial("9401") })).status, 202);
    assert.equal((await a.post("orders/paid", refuseCartMarketing("9402"))).status, 202, "the retry");
    assert.equal((await a.post("orders/paid", refuseCartMarketing("9402"))).status, 202, "and a second retry");
    assert.deepEqual(await a.shape(), [["9402", "analytics", {}]], "the denied order is hidden, the refused click ids are gone");
    assert.equal(await count(sql`select count(*) as n from events where event_id = 'purchase_9402'`), 1, "the order is stored once");
    await runWorkerOnce(h.t.deps);
    const deliveries = await count(sql`select count(*) as n from deliveries d join events e on e.id = d.event_row_id where e.event_id = 'purchase_9402'`);
    assert.equal(deliveries, 2, "one delivery for each destination");
    assert.equal(h.t.vendor.requests.length, deliveries, "and each vendor got the conversion once");
  });

  it("a database error that a retry cures is retried inside the server, and a batch never stores an order without its refusal", async () => {
    await failRefusals("twice");
    const cured = await a.post("orders/paid", refuseCartMarketing("9403"));
    assert.equal(cured.status, 202, `${cured.status} ${cured.text}`);
    assert.equal(await count(sql`select count(*) as n from events where event_id = 'purchase_9403'`), 1);
    assert.deepEqual(await a.shape(), [["9403", "analytics", {}]]);
    await failRefusals("always");
    const batch = [denial("9404"), { event_id: randomUUID(), event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "cid_idle" }, consent: MARKETING }];
    const refused = await h.t.call("POST", "/v1/b", { key: w.writeKey, body: { batch } });
    assert.equal(refused.status, 503, `${refused.status} ${refused.text}`);
    assert.equal(await count(sql`select count(*) as n from events where payload -> 'properties' ->> 'order_id' = '9404'`), 0, "the denial is not stored without its refusal");
    await failRefusals("off");
    assert.equal((await h.t.call("POST", "/v1/b", { key: w.writeKey, body: { batch } })).status, 202);
  });

  it("after an erasure by email, a duplicate without the email does not bring the fact back and a duplicate with the email stores no person hash", async () => {
    const buyer = { email: "erased.buyer@example.test", customer: { id: "cu_erased_buyer" } };
    await a.postOrder("9501", attrs("marketing"), buyer);
    await erasePerson(h.t.deps, w.workspaceId, { email: "erased.buyer@example.test" });
    assert.deepEqual(await ids(), []);
    await a.postOrder("9501", attrs("marketing", { cid: "cid_without_email" }));
    assert.deepEqual(await ids(), [], "a duplicate without the email");
    await a.post("orders/paid", a.order("9501", attrs("marketing", { cid: "cid_with_email" }), buyer));
    await a.post("orders/paid", a.order("9502", attrs("marketing", { cid: "cid_with_email" }), buyer));
    assert.deepEqual(await ids(), [], "a duplicate with the email, and another order of the erased person");
    await pruneOnce(h.t.deps);
    assert.equal(await count(sql`select count(*) as n from order_attribution where cardinality(person_hashes) > 0`), 0, "after prune no hash of the erased person is left");
  });

  it("withdrawals and retained events recorded before the migration become refusals, and a visitor with only an email or customer id withdrawal is not copied", async () => {
    // `updated` is the time at which the record was last written. The migration covers a record that no retained event backs until the later of its effective time and that time (see the backfill paragraph of the docs).
    const withdraw = (key: string, scope: string, when: string, updated = at("11:00")) => db().execute(sql`insert into consent_withdrawals (workspace_id, person_key, scope, effective_at, updated_at) values (${w.workspaceId}::uuid, ${key}, ${scope}, ${when}::timestamptz, ${updated}::timestamptz)`);
    await withdraw("iid:v_before_late", "denied", at("11:30"), at("12:00"));
    await withdraw("iid:v_before_denied", "denied", at("11:30")); await withdraw("iid:v_before_analytics", "analytics", at("11:30"));
    await withdraw("iid: v_before_spaced ", "unknown", at("11:30")); await withdraw("iid:v_before_marketing", "marketing", at("11:30")); await withdraw("em:shared", "denied", at("11:30"));
    await a.track(a.browserPurchase("9650", DENIED, { identity: { instance_id: "v_event" } }));
    await a.track(a.browserPurchase("9651", ANALYTICS, { identity: { instance_id: "v_event" }, properties: { order_id: "9651", checkout_id: "co_9651", currency: "USD", value_minor: 1 } }));
    await reapplyMigration();
    const rows = (await db().execute<{ kind: string; subject_hash: string; scope: string; covers_until: string }>(sql`select kind, subject_hash, scope, covers_until::text as covers_until from attribution_refusals order by kind, subject_hash`)).rows;
    const has = (kind: string, key: string, scope: string, until: string) => rows.some((r) => r.kind === kind && r.subject_hash === erasureHashOf(key) && r.scope === scope && (until === "infinity" ? r.covers_until === "infinity" : new Date(r.covers_until).toISOString() === new Date(until).toISOString()));
    assert.ok(has("visitor", "iid:v_before_denied", "analytics", at("11:30")));
    assert.ok(has("visitor", "iid:v_before_late", "analytics", at("12:00")), "a record that was written after its effective time covers until the time that it was written");
    assert.ok(has("visitor", "iid:v_before_analytics", "marketing", at("11:30")));
    assert.ok(has("visitor", "iid:v_before_spaced", "analytics", at("11:30")), "a key with spaces is hashed trimmed, as ingest does");
    assert.ok(has("order", "order:9650", "analytics", "infinity") && has("order", "order:9651", "marketing", "infinity") && has("checkout", "checkout:co_9651", "marketing", "infinity"));
    assert.equal(rows.length, 4 + 2 + 3, "four recorded visitor withdrawals, two from the stored events' own consent, and three order or checkout refusals; a marketing withdrawal and an email withdrawal are not copied");
    await a.postOrder("9602", attrs("marketing", { cid: "v_before_denied" }));
    await a.postOrder("9603", attrs("marketing", { cid: "v_before_analytics" }));
    await a.postOrder("9604", attrs("marketing", { cid: "v_before_denied" }), { processed_at: at("12:00") });
    await a.postOrder("9650", attrs("marketing", { cid: "v_other" }));
    assert.deepEqual(await a.shape(), [["9603", "analytics", {}], ["9604", "marketing", { gclid: "g1" }]]);
  });

  it("a retained marketing purchase that names an order and a checkout is linked by the migration: a denied checkout and an order without its checkout are hidden", async () => {
    await a.track(a.browserPurchase("9660", MARKETING, { properties: { order_id: "9660", checkout_id: "co_9660", currency: "USD", value_minor: 4250 } }));
    await a.track(a.browserPurchase("9661", ANALYTICS));
    await reapplyMigration();
    const links = (await db().execute<{ anchor_hash: string; key_hash: string }>(sql`select anchor_hash, key_hash from attribution_links order by anchor_hash`)).rows;
    const order = erasureHashOf("order:9660");
    const checkout = erasureHashOf("checkout:co_9660");
    const between = links.filter((l) => (l.anchor_hash === order || l.anchor_hash === checkout) && (l.key_hash === order || l.key_hash === checkout));
    assert.deepEqual(between.map((l) => [l.anchor_hash, l.key_hash]).sort(), [[checkout, order], [order, checkout]].sort(), "one link in each direction between the order and the checkout, and none for an event that names no checkout");
    // The event holds the key of its instance, so every form of its order and checkout is also linked to that one key (and to nothing else).
    const person = links.filter((l) => l.key_hash !== order && l.key_hash !== checkout);
    assert.ok(person.length > 0, "the order and the checkout are linked to the person key of the event");
    assert.equal(new Set(person.map((l) => l.key_hash)).size, 1, "one person key");
    await a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_backfill" }, consent: DENIED, properties: { checkout_id: "co_9660", currency: "USD" } });
    await a.postOrder("9660", attrs("marketing", { cid: "v_backfill_cart" }));
    assert.deepEqual(await ids(), []);
  });

  it("a slow device withdrawal covers the order it came after, and a fast device withdrawal does not cover an order after an explicit new yes", async () => {
    // The receipt time is 12:00. A device one hour slow stamps 11:00 for a withdrawal that happened at 12:00, and its sent_at is 11:00 too.
    await a.postOrder("9701", attrs("marketing", { cid: "v_slow" }), { processed_at: at("11:30") });
    await a.track({ event_name: "consent_updated", occurred_at: at("11:00"), sent_at: at("11:00"), identity: { instance_id: "v_slow" }, consent: DENIED });
    assert.deepEqual(await ids(), [], "the 11:30 order came before the withdrawal");
    // A device one hour fast: the withdrawal happened at 11:30 (received 12:00 with sent_at 13:00), occurred_at says 12:30.
    await a.postOrder("9702", attrs("marketing", { cid: "v_fast" }), { processed_at: at("11:00") });
    await a.track({ event_name: "consent_updated", occurred_at: at("12:30"), sent_at: at("13:00"), identity: { instance_id: "v_fast" }, consent: DENIED });
    await a.postOrder("9703", attrs("marketing", { cid: "v_fast" }), { processed_at: at("11:45") });
    assert.deepEqual(await ids(), ["9703"], "the order after the explicit new yes stays, the one before is hidden");
  });

  it("a cart denial or reduction applies when enforcement blocks the repeat of an order", async () => {
    await a.postOrder("9801", attrs("marketing"));
    const put = await h.t.call("PUT", `/admin/v1/workspaces/${w.slug}/tracking-plans`, { admin: true, body: { name: "capped", enforcement_mode: "drop", rules: { allow_unlisted_events: true, events: { purchase: { max_per_minute: 1 } } } } });
    assert.equal(put.status, 200, put.text);
    await a.postOrder("9803", attrs("marketing", { cid: "v_cap" }));
    const capped = await a.post("orders/paid", a.order("9803", attrs("analytics", { cid: "v_cap" })));
    assert.equal(capped.status, 202, capped.text);
    assert.notEqual(capped.json.status, "accepted", `the repeat is blocked: ${capped.text}`);
    assert.equal(await row("9803"), undefined, "the reduction applies: the copy differs from the first one, so the order is refused for good");
    await a.postOrder("9804", attrs("marketing", { cid: "v_cap_2" }));
    const denied = await a.post("orders/paid", a.order("9804", attrs("denied", { cid: "v_cap_2" })));
    assert.equal(denied.status, 202, denied.text);
    assert.ok(!(await ids()).includes("9804"), "and so does the denial");
  });

  it("two shoppers with one email: a stated analytics event of one never strips the click ids of the other", async () => {
    const shared = { email: "shared.mailbox@example.test" };
    await a.postOrder("9901", attrs("marketing", { cid: "v_first" }), shared);
    await a.postOrder("9902", attrs("marketing", { cid: "v_second" }), shared);
    await a.track({ event_name: "page_view", occurred_at: at("11:30"), identity: { instance_id: "v_first" }, traits: { email: "shared.mailbox@example.test" }, consent: ANALYTICS });
    assert.deepEqual(await a.shape(), [["9901", "analytics", {}], ["9902", "marketing", { gclid: "g1" }]]);
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'person'`), 0);
  });
});

describe("cases of order attribution, group 3", () => {
  const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;

  it("after an erasure by email, an order that names the email and its duplicate without the email stay hidden, also when they race the erasure", async () => {
    const buyer = { email: "erased.first@example.test", customer: { id: "cu_erased_first" } };
    await erasePerson(h.t.deps, w.workspaceId, { email: "erased.first@example.test" });
    await a.post("orders/paid", a.order("r301", attrs("marketing", { cid: "c_with_email" }), buyer));
    assert.deepEqual(await ids(), []);
    await a.postOrder("r301", attrs("marketing", { cid: "c_without_email" }));
    assert.deepEqual(await ids(), [], "a duplicate without the email");
    const rounds = Array.from({ length: 12 }, (_, i) => i);
    await Promise.all(rounds.map((i) => Promise.all([
      a.post("orders/paid", a.order(`r31${i}`, attrs("marketing", { cid: `c_race_${i}` }), { email: `race${i}@example.test` })),
      erasePerson(h.t.deps, w.workspaceId, { email: `race${i}@example.test` }),
    ])));
    await pruneOnce(h.t.deps);
    for (const i of rounds) await a.post("orders/paid", a.order(`r31${i}`, attrs("marketing", { cid: `c_race_dup_${i}` })));
    assert.deepEqual(await ids(), [], "whichever committed first, no raced order comes back");
  });

  it("a denial at 10:00 and an analytics yes at noon hide an 11:00 order only as far as the 10:00 statement says", async () => {
    setClock(at("10:00"));
    await a.track({ event_name: "consent_updated", occurred_at: at("10:00"), identity: { instance_id: "v_scope" }, consent: DENIED });
    setClock(at("12:00"));
    await a.track({ event_name: "consent_updated", occurred_at: at("12:00"), identity: { instance_id: "v_scope" }, consent: ANALYTICS });
    await reapplyMigration();
    await a.postOrder("r331", attrs("marketing", { cid: "v_scope" }), { processed_at: at("09:30") });
    await a.postOrder("r332", attrs("marketing", { cid: "v_scope" }), { processed_at: at("11:00") });
    assert.deepEqual(await a.shape(), [["r332", "analytics", {}]], "09:30 is hidden by the denial, 11:00 only loses its click ids to the analytics statement");
  });

  it("a replayed withdrawal keeps its first cut-off, and a duplicate that states less still lowers the facts", async () => {
    setClock(at("11:00"));
    const withdrawal = { event_id: "wd_replay", event_name: "consent_updated", occurred_at: at("11:00"), sent_at: at("11:00"), identity: { instance_id: "v_rep" }, consent: DENIED };
    await a.track(withdrawal);
    setClock(at("11:35"));
    await a.postOrder("r341", attrs("marketing", { cid: "v_rep" }), { processed_at: at("11:30") });
    assert.deepEqual(await ids(), ["r341"], "an explicit new yes after the withdrawal");
    setClock(at("11:45"));
    await a.track(withdrawal);
    assert.deepEqual(await ids(), ["r341"], "the replay at 11:45 does not move the cut-off to 11:45");
    setClock(at("11:00"));
    await a.postOrder("r342", attrs("marketing", { cid: "v_less" }), { processed_at: at("10:30") });
    const first = { event_id: "less_dup", event_name: "consent_updated", occurred_at: at("11:00"), sent_at: at("11:00"), identity: { instance_id: "v_less" }, consent: ANALYTICS };
    await a.track(first);
    assert.deepEqual((await a.shape()).filter(([id]) => id === "r342"), [["r342", "analytics", {}]]);
    setClock(at("11:45"));
    await a.track({ ...first, consent: DENIED });
    assert.deepEqual((await ids()).filter((id) => id === "r342"), [], "the duplicate that states denied lowers it");
  });
});

describe("cases of order attribution, group 4", () => {
  const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;
  const count = async (query: ReturnType<typeof sql>) => Number((await h.t.db.execute<{ n: string }>(query)).rows[0]!.n);

  it("an order that names an erased email is rejected, and its fact still never comes back when it is sent again without the email", async () => {
    await erasePerson(h.t.deps, w.workspaceId, { email: "erased.signed@example.test" });
    const named = await a.post("orders/paid", a.order("r41", attrs("marketing", { cid: "c_r41" }), { email: "erased.signed@example.test", archway: { client_id: "c_r41", consent_scope: "marketing" } }));
    assert.equal(named.status, 202, named.text);
    assert.equal(await count(sql`select count(*) as n from events where event_id = 'purchase_r41'`), 0, "the rejected order is not stored");
    assert.equal(await count(sql`select count(*) as n from attribution_links where anchor_hash = ${erasureHashOf("order:r41")} and key_hash = ${erasureHashOf(personKeysOf({ email: "erased.signed@example.test" })[0]!)}`), 0, "and no link holds the hash of the erased email");
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'order' and subject_hash = ${erasureHashOf("order:r41")} and covers_until = 'infinity'`), 1, "its order is refused for good");
    await a.postOrder("r41", attrs("marketing", { cid: "c_r41_again" }));
    assert.deepEqual(await ids(), [], "the resend without the email");
  });

  it("a copy that states less keeps the time its own statement took effect, so an order before it is hidden", async () => {
    await a.postOrder("r42", attrs("marketing", { cid: "v_r42" }), { processed_at: at("10:30") });
    const first = { event_id: "r42_copy", event_name: "consent_updated", occurred_at: at("11:00"), sent_at: at("11:00"), identity: { instance_id: "v_r42" }, consent: ANALYTICS };
    setClock(at("11:00"));
    await a.track(first);
    assert.deepEqual(await a.shape(), [["r42", "analytics", {}]]);
    setClock(at("11:45"));
    await a.batch([{ ...first, sent_at: at("11:45"), consent: DENIED }]);
    assert.deepEqual(await ids(), [], "the copy that states denied hides the 10:30 order");
  });

  it("a nested Global Privacy Control with an unknown scope caps ad credit, under a marketing default and without a batch consent", async () => {
    await amk.postOrder("r43a", attrs("marketing", { cid: "v_r43" }), { processed_at: at("10:30") });
    await amk.track({ event_name: "checkout_started", occurred_at: at("11:00"), identity: { instance_id: "v_r43" }, properties: { checkout_id: "co_r43", currency: "USD" }, context: { archway: { consent: { scope: "unknown", gpc: true } } } });
    await amk.postOrder("r43b", attrs("marketing", { cid: "v_r43b" }), { checkout_token: "co_r43" });
    await amk.postOrder("r43c", attrs("marketing", { cid: "v_r43c" }));
    assert.deepEqual(await amk.shape(mk), [["r43a", "analytics", {}], ["r43b", "analytics", {}], ["r43c", "marketing", { gclid: "g1" }]], "the visitor and the checkout lose their click ids, an unrelated order does not");
  });

  it("a withdrawal replayed in a batch with another valid event keeps its first cut-off", async () => {
    const withdrawal = { event_id: "r44_withdrawal", event_name: "consent_updated", occurred_at: at("11:00"), sent_at: at("11:00"), identity: { instance_id: "v_r44" }, consent: DENIED };
    setClock(at("11:00"));
    await a.track(withdrawal);
    setClock(at("11:35"));
    await a.postOrder("r44", attrs("marketing", { cid: "v_r44" }), { processed_at: at("11:30") });
    setClock(at("11:45"));
    await a.batch([withdrawal, { event_name: "page_view", occurred_at: at("11:44"), identity: { instance_id: "v_r44_other" }, consent: MARKETING }]);
    assert.deepEqual(await ids(), ["r44"], "the replay does not move the cut-off to 11:45");
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'visitor'`), 1, "and it adds no row");
  });
});

describe("growth, prune and the read path", () => {
  const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;
  const count = async (query: ReturnType<typeof sql>) => Number((await h.t.db.execute<{ n: string }>(query)).rows[0]!.n);

  it("an analytics-only shopper adds a row with every event; prune keeps the latest of each subject and scope after the retention of events, and never an absolute row", async () => {
    await a.postOrder("g01", attrs("marketing", { cid: "v_grow" }), { processed_at: at("10:00") });
    await a.postOrder("g02", attrs("marketing", { cid: "v_grow" }), { processed_at: at("11:30") });
    await a.postOrder("g03", attrs("marketing", { cid: "v_grow2" }));
    await a.track(denial("g03", { cid: "v_grow2" }));
    for (let i = 0; i < 6; i++) { setClock(at(`11:0${i}`)); await a.track({ event_name: "page_view", occurred_at: at(`11:0${i}`), identity: { instance_id: "v_grow" }, consent: ANALYTICS }); }
    setClock(CLOCK);
    const rows = () => count(sql`select count(*) as n from attribution_refusals where kind = 'visitor' and scope = 'marketing'`);
    const absolute = () => count(sql`select count(*) as n from attribution_refusals where covers_until = 'infinity'`);
    const before = await a.shape();
    assert.deepEqual([await rows(), await absolute()], [6, 1]);
    setClock("2026-12-09T12:00:00Z");
    await pruneOnce(h.t.deps);
    assert.deepEqual([await rows(), await absolute()], [6, 1], "inside the replay window nothing is compacted");
    setClock("2026-12-14T12:00:00Z");
    await pruneOnce(h.t.deps);
    assert.deepEqual([await rows(), await absolute()], [6, 1], "after the replay window and inside the retention of events a message can still be sent again, so nothing is compacted");
    assert.deepEqual(await a.shape(), before, "and the readable rows are the same");
    setClock("2027-03-20T12:00:00Z");
    await pruneOnce(h.t.deps);
    assert.equal(await rows(), 1, "after the retention of events, one row of the shopper's visitor and scope stays");
    assert.ok(await absolute() >= 2, "and the absolute rows stay (and each removed fact leaves its closure)");
    assert.deepEqual(await a.shape(), [], "the facts are removed past the same time");
    assert.deepEqual(before, [["g01", "analytics", {}], ["g02", "marketing", { gclid: "g1" }]]);
  });

  it("the view probes the primary keys of attribution_refusals, attribution_links and the tombstones", async () => {
    await a.postOrder("x01", attrs("marketing", { cid: "v_plan" }), { checkout_token: "co_plan", email: "plan@example.test" });
    await a.track({ event_name: "page_view", occurred_at: at("11:00"), identity: { instance_id: "v_plan" }, consent: ANALYTICS });
    const plan = await h.t.db.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      return (await tx.execute<{ "QUERY PLAN": string }>(sql`explain select * from order_attribution_readable where workspace_id = ${w.workspaceId}::uuid`)).rows.map((r) => r["QUERY PLAN"]).join("\n");
    });
    assert.ok((plan.match(/attribution_refusals_pkey/g) ?? []).length >= 2, plan);
    assert.ok((plan.match(/attribution_links_pkey/g) ?? []).length >= 1, plan);
    assert.ok((plan.match(/privacy_erasure_tombstones_pkey/g) ?? []).length >= 1, plan);
  });
});

/** A small seeded generator, so that a failing run can be repeated from its seed. */
const generator = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};

type Step = { kind: "order" | "erase" | "browser"; run?: () => Promise<unknown>; event?: Record<string, unknown> };

describe("cases of order attribution, group 5", () => {
  const stored = () => h.t.db.select().from(orderAttribution).where(eq(orderAttribution.workspaceId, w.workspaceId)).orderBy(orderAttribution.orderId);
  const noVisitor = (consent: string) => attrs(consent).filter((x) => x.name !== "__archway_cid");
  const sendBatch = (ws: Workspace, events: Record<string, unknown>[], consent?: unknown) => h.t.call("POST", "/v1/b", { key: ws.writeKey, body: { events: events.map((e) => evt(e)), ...(consent ? { consent } : {}) } });

  it("prune empties a hidden fact and keeps its key, so a copy of the order within the replay window cannot bring it back", async () => {
    await a.postOrder("r9001", attrs("marketing"));
    await a.track(a.consentEvent("denied", "2026-12-06T11:30:00Z"));
    assert.deepEqual(await ids(), []);
    await pruneOnce(h.t.deps);
    const [emptied] = await stored();
    assert.deepEqual([emptied!.orderId, emptied!.scope, emptied!.visitorHash, emptied!.orderHash, emptied!.touches, emptied!.clickIds, emptied!.personHashes], ["r9001", "none", null, null, null, null, []]);
    await a.postOrder("r9001", noVisitor("marketing"));
    assert.deepEqual(await ids(), [], "a copy without the visitor finds the key taken");
    assert.equal((await stored()).length, 1);
    // The row goes only when no copy of the order can arrive: past the replay window as well as the retention.
    const short = { eventsDays: 1, deliveriesDays: 30, logDays: 30 };
    setClock("2026-12-08T12:00:00Z");
    await pruneOnce(h.t.deps, short);
    assert.equal((await stored()).length, 1, "two days: inside the replay window");
    setClock("2026-12-14T12:00:00Z");
    await pruneOnce(h.t.deps, short);
    assert.equal((await stored()).length, 0, "eight days: no copy is accepted any more");
  });

  it("the hash that prune computes in SQL for an order is the hash of an erasure", async () => {
    const [{ hash }] = (await h.t.db.execute<{ hash: string }>(sql`select encode(sha256(convert_to('erasure:order:' || ${"r\u00e9 9 / 1"}::text, 'UTF8')), 'hex') as hash`)).rows as [{ hash: string }];
    assert.equal(hash, erasureHashOf("order:r\u00e9 9 / 1"));
  });

  it("a later copy of a stored order names an email, a customer id and a visitor that the first copy did not: erasing any of them hides the order", async () => {
    const copies = [
      ["r9002", { email: "late.copy@example.test" }, { email: "late.copy@example.test" }, undefined],
      ["r9003", { customer: { id: "cu_late_9003" } }, { user_id: "cu_late_9003" }, undefined],
      ["r9004", {}, { instance_id: "v_late_9004" }, "v_late_9004"],
    ] as const;
    for (const [id, named, , cid] of copies) {
      await a.postOrder(id, noVisitor("marketing"));
      await a.postOrder(id, cid ? attrs("marketing", { cid }) : noVisitor("marketing"), named);
    }
    // a copy that names an email, customer id or visitor that the first copy lacks closes its order for good, so no later erasure has anything left to hide.
    assert.deepEqual(await ids(), []);
    assert.equal(await count(sql`select count(*) as n from attribution_refusals where kind = 'closed' and covers_until = 'infinity'`), 3);
    for (const [, , erased] of copies) await erasePerson(h.t.deps, w.workspaceId, erased);
    assert.deepEqual(await ids(), []);
  });

  it("a nested marketing consent inside a denied batch, or a batch with Global Privacy Control, still refuses for attribution", async () => {
    await amk.postOrder("r9101", attrs("marketing", { cid: "v_r9101" }), { checkout_token: "co_r9101" });
    await amk.postOrder("r9102", attrs("marketing", { cid: "v_r9102" }), { checkout_token: "co_r9102" });
    const nested = (n: number) => ({ event_id: `r910${n}_ev`, event_name: "checkout_started", occurred_at: "2026-12-06T11:10:00Z", identity: { instance_id: `v_r910${n}` }, consent: MARKETING, properties: { checkout_id: `co_r910${n}`, currency: "USD" } });
    assert.equal((await sendBatch(mk, [nested(1)], DENIED)).status, 202);
    assert.equal((await sendBatch(mk, [nested(2)], { scope: "marketing", gpc: true })).status, 202);
    assert.deepEqual(await amk.shape(mk), [["r9102", "analytics", {}]], "the denied batch hides the order, the batch with GPC takes its click ids");
    const [event] = await h.t.db.select().from(events).where(eq(events.eventId, "r9101_ev"));
    // The stored event keeps its own consent, as before. Only attribution reads the denied batch above it.
    assert.equal(event?.consentScope, "marketing", "the event's own consent wins in the stored event");
  });

  it("an event that the ingress guard drops (sampled out, or on the drop list) is not stored, and its refusal is still recorded", async () => {
    for (const [n, name] of [[1, "probe_sampled"], [2, "probe_dropped"]] as const) {
      await amk.postOrder(`r920${n}`, attrs("marketing", { cid: `v_r920${n}` }), { checkout_token: `co_r920${n}` });
      const dropped = await amk.track({ event_id: `r920${n}_ev`, event_name: name, occurred_at: "2026-12-06T11:10:00Z", identity: { instance_id: `v_r920${n}` }, consent: DENIED, properties: { checkout_id: `co_r920${n}`, currency: "USD" } });
      assert.equal(dropped.json.dropped, 1);
    }
    assert.deepEqual(await ids(mk, amk), []);
    assert.equal((await h.t.db.select().from(events).where(eq(events.eventId, "r9201_ev"))).length, 0, "the dropped event is not stored");
    await amk.postOrder("r9203", attrs("marketing", { cid: "v_r9203" }));
    assert.deepEqual(await ids(mk, amk), ["r9203"], "an event that states nothing refuses nothing");
  });

  it("an engine order rejected as too old to store still records the denial of its cart", async () => {
    await a.postOrder("r9301", attrs("marketing", { cid: "v_r9301" }));
    const stale = await a.post("orders/paid", a.order("r9301", attrs("denied", { cid: "v_r9301" }), { processed_at: "2026-11-01T11:00:00Z" }));
    assert.match(stale.text, /replay_window/);
    assert.deepEqual(await ids(), []);
  });

  it("an order that inherits an erased key from a browser event is erased too: no fact, and the order is denied for good", async () => {
    await amk.track(amk.browserPurchase("r9401", MARKETING, { identity: { instance_id: "v_inh_1" } }));
    await amk.track(amk.browserPurchase("r9402", MARKETING, { identity: { instance_id: "v_inh_2" } }));
    // The visitor of the first browser event is erased. The erasure deletes the event and refuses its order for good.
    await erasePerson(h.t.deps, mk.workspaceId, { instance_id: "v_inh_1" });
    await amk.postOrder("r9401", attrs("marketing").filter((x) => x.name !== "__archway_cid"));
    await amk.postOrder("r9402", attrs("marketing").filter((x) => x.name !== "__archway_cid"));
    assert.deepEqual(await ids(mk, amk), ["r9402"]);
    await amk.postOrder("r9401", attrs("marketing", { cid: "v_other" }));
    assert.deepEqual(await ids(mk, amk), ["r9402"], "a later copy does not bring it back");
  });
});

describe("the same facts and refusals in any order and in any batch split give the same readable rows", () => {
  const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;
  const LATE = { processed_at: at("12:00") };
  /** Every arrival of the scenario. The expected rows are written by hand below. */
  const scenario = (): Step[] => {
    const order = (id: string, cart: string | undefined, cid: string, extra: Record<string, unknown> = {}): Step =>
      ({ kind: "order", run: async () => { await a.postOrder(id, cart ? attrs(cart, { cid }) : undefined, extra); } });
    const signed = (cid: string, scope: string) => ({ archway: { client_id: cid, consent_scope: scope } });
    const browser = (event: Record<string, unknown>): Step => ({ kind: "browser", event: { event_id: randomUUID(), ...event } });
    const erase = (subject: Parameters<typeof erasePerson>[2]): Step => ({ kind: "erase", run: async () => { await erasePerson(h.t.deps, w.workspaceId, subject); } });
    const chain = (run: () => Promise<void>): Step => ({ kind: "order", run });
    const shared = { email: "prop15@example.test" };
    const buyer = (n: number) => ({ email: `prop${n}@example.test`, customer: { id: `cu_prop${n}` } });
    return [
      order("p01", "marketing", "v01"),
      order("p02", "marketing", "v02"), order("p02", "marketing", "v02"), order("p02", undefined, "v02", signed("v02", "denied")),
      order("p03", "marketing", "v03"), order("p03", "marketing", "v03"), order("p03", undefined, "v03", signed("v03", "analytics")),
      order("p04", "marketing", "v04"), browser(denial("p04", { cid: "v04_browser" })),
      order("p05", "marketing", "v05", { checkout_token: "co_p05" }), browser(denial(undefined, { name: "checkout_started", checkout: "co_p05" })),
      order("p06", "marketing", "v06"), order("p06b", "marketing", "v06", LATE),
      browser({ event_name: "consent_updated", occurred_at: at("11:30"), identity: { instance_id: "v06" }, consent: DENIED }),
      browser({ event_name: "consent_updated", occurred_at: at("10:00"), identity: { instance_id: "v06" }, consent: DENIED }),
      order("p07", "marketing", "v07"), order("p07b", "marketing", "v07", LATE),
      browser({ event_name: "consent_updated", occurred_at: at("11:30"), identity: { instance_id: "v07" }, consent: ANALYTICS }),
      order("p08", "marketing", "v08"), erase({ instance_id: "v08" }),
      order("p09", "marketing", "v09", buyer(9)), erase({ email: "prop9@example.test" }),
      order("p10", "marketing", "v10", buyer(10)), erase({ user_id: "cu_prop10" }),
      // An erasure by email, then a duplicate without the email and a duplicate with it: nothing comes back.
      chain(async () => {
        await a.postOrder("p11", attrs("marketing", { cid: "v11" }), buyer(11));
        await erasePerson(h.t.deps, w.workspaceId, { email: "prop11@example.test" });
        await a.postOrder("p11", attrs("marketing", { cid: "v11b" }));
        await a.post("orders/paid", a.order("p11", attrs("marketing", { cid: "v11c" }), buyer(11)));
      }),
      // A device one hour slow (its withdrawal took effect at 12:00, and an order of that instant is covered, so p12b is placed a millisecond after) and a device one hour fast (its withdrawal took effect at 11:30, the visitor says yes again at 11:45).
      order("p12", "marketing", "v12"), order("p12b", "marketing", "v12", { processed_at: "2026-12-06T12:00:00.001Z" }),
      browser({ event_name: "consent_updated", occurred_at: at("11:00"), sent_at: at("11:00"), identity: { instance_id: "v12" }, consent: DENIED }),
      order("p13a", "marketing", "v13"), order("p13b", "marketing", "v13", { processed_at: at("11:45") }),
      browser({ event_name: "consent_updated", occurred_at: at("12:30"), sent_at: at("13:00"), identity: { instance_id: "v13" }, consent: DENIED }),
      // A repeat of an order that the rate cap blocks still refuses the order when its cart differs.
      chain(async () => {
        await a.postOrder("p14", attrs("marketing", { cid: "v14" }));
        await h.t.call("PUT", `/admin/v1/workspaces/${w.slug}/tracking-plans`, { admin: true, body: { name: "capped", enforcement_mode: "drop", rules: { allow_unlisted_events: true, events: { purchase: { max_per_minute: 1 } } } } });
        await a.postOrder("p14", attrs("analytics", { cid: "v14" }));
        await h.t.db.execute(sql`delete from tracking_plans`);
      }),
      // An erasure by email first, then an order that names it, then a duplicate without it: nothing comes back.
      chain(async () => {
        await erasePerson(h.t.deps, w.workspaceId, { email: "prop17@example.test" });
        await a.post("orders/paid", a.order("p17", attrs("marketing", { cid: "v17" }), { email: "prop17@example.test" }));
        await a.postOrder("p17", attrs("marketing", { cid: "v17b" }));
      }),
      // A withdrawal sent at 11:00 and replayed at 11:45 keeps its 11:00 cut-off, so an order placed at 11:30 after a new yes stays.
      chain(async () => {
        const withdrawal = { event_id: "p18_withdrawal", event_name: "consent_updated", occurred_at: at("11:00"), sent_at: at("11:00"), identity: { instance_id: "v18" }, consent: DENIED };
        setClock(at("11:00"));
        await a.track(withdrawal);
        setClock(at("11:35"));
        await a.postOrder("p18", attrs("marketing", { cid: "v18" }), { processed_at: at("11:30") });
        setClock(at("11:45"));
        await a.track(withdrawal);
        setClock(at("12:00"));
      }),
      // Two shoppers with one email: a stated analytics event of the first never touches the second.
      order("p15a", "marketing", "v15a", shared), order("p15b", "marketing", "v15b", shared),
      browser({ event_name: "page_view", occurred_at: at("11:30"), identity: { instance_id: "v15a" }, traits: { email: "prop15@example.test" }, consent: ANALYTICS }),
    ];
  };
  const EXPECTED = [
    ["p01", "marketing", { gclid: "g1" }], ["p06b", "marketing", { gclid: "g1" }], ["p07", "analytics", {}], ["p07b", "marketing", { gclid: "g1" }],
    ["p12b", "marketing", { gclid: "g1" }], ["p13b", "marketing", { gclid: "g1" }], ["p15a", "analytics", {}], ["p15b", "marketing", { gclid: "g1" }],
    ["p18", "marketing", { gclid: "g1" }],
  ];
  /** The readable rows by order id: the read is ordered by receipt time, which a moved clock changes. */
  const byOrder = async () => (await a.shape()).sort(([x], [y]) => String(x).localeCompare(String(y)));
  const SEEDS = Array.from({ length: 16 }, (_, i) => 1000 + i);

  it(`${SEEDS.length} seeds of random orders, batch splits, paths and replay times, and again after pruning`, async () => {
    for (const seed of SEEDS) {
      await reset(h.t);
      const rand = generator(seed);
      const steps = scenario().map((s) => ({ s, k: rand() })).sort((x, y) => x.k - y.k).map((x) => x.s);
      const label = `seed ${seed}: ${steps.map((s) => s.kind[0]).join("")}`;
      for (let i = 0; i < steps.length;) {
        const step = steps[i]!;
        if (step.kind !== "browser") { await step.run!(); i++; continue; }
        const group: Record<string, unknown>[] = [];
        while (i < steps.length && steps[i]!.kind === "browser" && (group.length === 0 || rand() < 0.6)) group.push(steps[i++]!.event!);
        // Random paths: sometimes a harmless first copy, so that the refusing event arrives as a duplicate; then the event, by a random route; then sometimes a byte-for-byte replay hours later.
        const route = async (events: Record<string, unknown>[]) => { if (events.length === 1 && rand() < 0.5) await a.track(events[0]!); else await a.batch(events); };
        if (rand() < 0.25) await route(group.map((event) => ({ ...event, consent: MARKETING, context: undefined })));
        await route(group);
        if (rand() < 0.5) { setClock(at(rand() < 0.5 ? "12:45" : "15:00")); await route(group); setClock(CLOCK); }
      }
      assert.deepEqual(await byOrder(), EXPECTED, label);
      await pruneOnce(h.t.deps);
      assert.deepEqual(await byOrder(), EXPECTED, `${label}, after pruning`);
    }
  });
});
