// Migration 0023 backfills refusals and links from the retained events of a database that held privacy records before it. It writes a row for every form under which the step names the same
// order or checkout of a stored event (a text, a padded text, a number, a Shopify gid and its bare id, an event id `purchase_<id>`, a conversion key), so the same two messages give the same readable
// rows whether the first one arrived before the migration or after it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { runWithSystemScope } from "../src/db/client.ts";
import { erasureGuardsForKeys, erasureHashOf, pruneOnce } from "../src/lifecycle.ts";
import { ANALYTICS, api, attrs, DENIED, MARKETING, reset, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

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

/** What the readable rows are after `before` (a message that arrives first), then `after`; the migration is applied between them when `upgrade` is true. */
async function rowsOf(upgrade: boolean, before: () => Promise<unknown>, after: () => Promise<unknown>) {
  await reset(h.t);
  await before();
  if (upgrade) await reapplyMigration();
  await after();
  return a.shape();
}
/** The two readings must agree, and must be the rows that the test expects: what the step gives when both messages arrive after the migration. */
async function sameAfterUpgrade(before: () => Promise<unknown>, after: () => Promise<unknown>, expected: unknown[]) {
  const live = await rowsOf(false, before, after);
  const upgraded = await rowsOf(true, before, after);
  assert.deepEqual(live, expected, "both messages after the migration");
  assert.deepEqual(upgraded, expected, "the first message before the migration, the second after it");
}
const retained = (over: Record<string, unknown>) => () => a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_before" }, consent: ANALYTICS, ...over });
const paid = (id: string, extra: Record<string, unknown> = {}) => () => a.postOrder(id, attrs("marketing", { cid: "v_cart" }), extra);

describe("the backfill names an order and a checkout by every form that the step names", () => {
  it("a retained event with a checkout gid, then a paid order that names the checkout by its bare number", async () => {
    await sameAfterUpgrade(retained({ properties: { checkout_id: "gid://shopify/Checkout/12345", currency: "USD" } }), paid("o5", { checkout_id: 12345 }), [["o5", "analytics", {}]]);
  });
  it("the same with the checkout of the order as a text, and with the bare number in the event and the gid in the order", async () => {
    await sameAfterUpgrade(retained({ properties: { checkout_id: "gid://shopify/Checkout/12345", currency: "USD" } }), paid("o5", { checkout_token: "12345" }), [["o5", "analytics", {}]]);
    await sameAfterUpgrade(retained({ properties: { checkout_id: "12345", currency: "USD" } }), paid("o5", { checkout_token: "gid://shopify/Checkout/12345" }), [["o5", "analytics", {}]]);
  });
  it("a retained event whose checkout has spaces around it", async () => {
    await sameAfterUpgrade(retained({ properties: { checkout_id: "  ck_pad ", currency: "USD" } }), paid("o5", { checkout_token: "ck_pad" }), [["o5", "analytics", {}]]);
  });
  it("a retained event with an order gid in its properties, then the paid order by its bare id (the stored event of an older build)", async () => {
    await reset(h.t);
    await a.track(a.browserPurchase("seed", ANALYTICS, { event_id: randomUUID(), properties: { order_id: "o1", currency: "USD", value_minor: 1 } }));
    await h.t.db.execute(sql`update events set payload = jsonb_set(payload, '{properties,order_id}', '"gid://shopify/Order/12345"')`);
    await reapplyMigration();
    await a.postOrder("12345", attrs("marketing", { cid: "v_cart" }));
    assert.deepEqual(await a.shape(), [["12345", "analytics", {}]], "the bare form of the order gid is refused at analytics");
  });
  it("a retained event that names an order by its properties and by its event id, which are two orders", async () => {
    const event = () => a.track(a.browserPurchase("o7", ANALYTICS, { properties: { order_id: "o8", currency: "USD", value_minor: 1 } }));
    const both = async () => { await a.postOrder("o7", attrs("marketing", { cid: "v_cart" })); await a.postOrder("o8", attrs("marketing", { cid: "v_cart" })); };
    await sameAfterUpgrade(event, both, [["o7", "analytics", {}], ["o8", "analytics", {}]]);
  });
  it("a retained event with a conversion key that names another order than its order id", async () => {
    const event = () => a.track(a.browserPurchase("seed", ANALYTICS, { event_id: randomUUID(), properties: { order_id: "o10", conversion_key: "order:o11", currency: "USD", value_minor: 1 } }));
    const both = async () => { await a.postOrder("o10", attrs("marketing", { cid: "v_cart" })); await a.postOrder("o11", attrs("marketing", { cid: "v_cart" })); };
    await sameAfterUpgrade(event, both, [["o10", "analytics", {}], ["o11", "analytics", {}]]);
  });
  it("a retained event that denies names its order by its event id, which the gate keeps", async () => {
    const event = () => a.track(a.browserPurchase("o30", DENIED));
    await sameAfterUpgrade(event, paid("o30"), []);
  });
  it("a retained marketing event refuses nothing", async () => {
    await sameAfterUpgrade(retained({ consent: MARKETING, properties: { checkout_id: "gid://shopify/Checkout/12345", currency: "USD" } }), paid("o5", { checkout_id: 12345 }), [["o5", "marketing", { gclid: "g1" }]]);
  });
});

describe("the backfill links every form of the order and the checkout of a retained event to every other", () => {
  const event = () => a.track(a.browserPurchase("seed", MARKETING, { event_id: randomUUID(), properties: { order_id: "o20", checkout_id: "gid://shopify/Checkout/777", currency: "USD", value_minor: 1 } }));
  const denial = (checkout: string) => () => a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_other" }, consent: DENIED, properties: { checkout_id: checkout, currency: "USD" } });
  const order = () => a.postOrder("o20", attrs("marketing", { cid: "v_cart" }));
  for (const [name, checkout] of [["its gid", "gid://shopify/Checkout/777"], ["its bare id", "777"]] as const) {
    it(`a denial that names the checkout by ${name} reaches the order of the event`, async () => {
      const live = async () => { await event(); await denial(checkout)(); await order(); return a.shape(); };
      const upgraded = async () => { await reset(h.t); await event(); await reapplyMigration(); await denial(checkout)(); await order(); return a.shape(); };
      await reset(h.t);
      assert.deepEqual(await live(), []);
      assert.deepEqual(await upgraded(), []);
    });
  }
  it("an event that names an order only, in one form, has no link between forms of the order: it links the order to the person keys that the event holds, and nothing else", async () => {
    await reset(h.t);
    await a.track(a.browserPurchase("o21", MARKETING));
    const rows = async () => (await h.t.db.execute<{ l: string }>(sql`select anchor_hash || '>' || key_hash as l from attribution_links order by 1`)).rows.map((r) => r.l);
    const live = await rows();
    await reapplyMigration();
    const upgraded = await rows();
    assert.deepEqual(upgraded, live);
    const anchors = new Set(live.map((l) => l.split(">")[0]));
    assert.equal(anchors.size, 1, "one anchor: the order");
    assert.ok(!live.some((l) => anchors.has(l.split(">")[1]!)), "no link from the order to a form of itself");
  });
});

describe("the backfill links the order and the checkout of a retained event to every person key that the stored event holds", () => {
  // A retained event of a visitor names a checkout. After the migration, a paid order of that checkout and a denial of that visitor must hide the order, as they do when all three messages arrive after the migration.
  const event = retained({ identity: { instance_id: "v2" }, consent: MARKETING, event_id: "checkout_3", properties: { checkout_id: "ck_9" } });
  const order = () => a.postOrder("o5", attrs("marketing", { cid: "v1" }), { checkout_token: "ck_9" });
  const denial = () => a.track({ event_id: "denial_03", event_name: "consent_updated", identity: { instance_id: "v2" }, occurred_at: "2026-12-06T11:30:00Z", consent: DENIED });
  it("the order, then the denial of the visitor of the event", async () => {
    await sameAfterUpgrade(event, async () => { await order(); await denial(); }, []);
  });
  it("the denial of the visitor, then the order", async () => {
    await sameAfterUpgrade(event, async () => { await denial(); await order(); }, []);
  });
  it("an erasure of the visitor hides the order too", async () => {
    const { erasePerson } = await import("../src/lifecycle.ts");
    await sameAfterUpgrade(event, async () => { await order(); await erasePerson(h.t.deps, h.w.workspaceId, { instance_id: "v2" }); }, []);
  });
  it("the hashes that the backfill writes are the hashes of the code, for every person key of the event, a user id that is a UUID in capitals included", async () => {
    await reset(h.t);
    const uid = "A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D";
    await retained({ identity: { instance_id: "v2", user_id: uid }, consent: MARKETING, event_id: "checkout_3", traits: { email: "backfill.hash@example.test", phone: "+15125550123" }, properties: { checkout_id: "ck_9" } })();
    const stored = (await h.t.db.execute<{ person_keys: string[] }>(sql`select person_keys from events where event_id = 'checkout_3'`)).rows[0]!.person_keys;
    assert.ok(stored.length >= 3, `the event holds its person keys: ${stored.join(",")}`);
    assert.ok(stored.some((key) => key === `uid:${uid}`), "the user id is held as written");
    await reapplyMigration();
    const expected = new Set(erasureGuardsForKeys(h.w.workspaceId, stored).tombstoneHashes);
    assert.ok(expected.size > stored.length, "a UUID user id adds its lower-case and profile forms");
    const anchor = erasureHashOf("checkout:ck_9");
    const linked = new Set((await h.t.db.execute<{ key_hash: string }>(sql`select key_hash from attribution_links where anchor_hash = ${anchor}`)).rows.map((r) => r.key_hash));
    assert.deepEqual([...linked].sort(), [...expected].sort());
  });
  /** The links as rows: the anchor and the key of each. */
  const links = async () => (await h.t.db.execute<{ l: string }>(sql`select anchor_hash || '>' || key_hash as l from attribution_links order by 1`)).rows.map((r) => r.l);
  it("an event below analytics keeps no checkout id, so it has no anchor and writes no link, whatever person keys it holds", async () => {
    await reset(h.t);
    await retained({ identity: { instance_id: "v2" }, consent: DENIED, event_id: "checkout_4", properties: { checkout_id: "ck_9" } })();
    const row = (await h.t.db.execute<{ person_keys: string[]; checkout: unknown }>(sql`select person_keys, payload -> 'properties' -> 'checkout_id' as checkout from events where event_id = 'checkout_4'`)).rows[0]!;
    assert.equal(row.checkout, null, "the gate removed the checkout id");
    await reapplyMigration();
    assert.deepEqual(await links(), []);
  });
  it("a denied purchase, whose event keeps its order in its event id: the step writes no link, and the prune removes the links that the backfill writes", async () => {
    await reset(h.t);
    await a.track(a.browserPurchase("o30", DENIED));
    assert.deepEqual(await links(), []);
    await reapplyMigration();
    assert.ok((await links()).length > 0, "the backfill linked the order to the key that its event holds");
    await pruneOnce(h.t.deps);
    assert.deepEqual(await links(), []);
    await paid("o30")();
    assert.deepEqual(await a.shape(), []);
  });
  it("the same links after the migration as before it, for an event with a checkout and every kind of person key", async () => {
    await reset(h.t);
    await retained({ identity: { instance_id: "v2", user_id: "A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D" }, consent: MARKETING, event_id: "checkout_5", traits: { email: "same.links@example.test" }, properties: { checkout_id: "ck_9", order_id: "o5" } })();
    const live = await links();
    assert.ok(live.length > 0);
    await reapplyMigration();
    assert.deepEqual(await links(), live);
  });
});
