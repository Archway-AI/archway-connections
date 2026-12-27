// Round 10: four cases of the backfill of migration 0023 (outside review 10, cases 1 to 3, and the review of the merge of main, case 3). Each case sends an old message, applies the migration again over the
// rows that exist now (which runs the backfill), and then sends the new messages. The rows that a reader can read must be the rows that the step gives when every message arrives after the migration.
//   P1  a signed refund that states a consent below marketing names its order by its event id and its refund id only (the consent gate removed `properties.order_id`)
//   P2  a sent time with a fraction below one millisecond: the live step dates the withdrawal in milliseconds, so must the backfill
//   P3  the traits of an old `group` event hold an email and a phone that `person_keys` holds no key for
//   P10 an id with a character around it that `idForms` removes (any white space), and not only the spaces that `btrim` removes
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { legacyPhonePersonKeys } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { runWithSystemScope } from "../src/db/client.ts";
import { erasePerson, erasureHashOf } from "../src/lifecycle.ts";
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

/** The readable rows after the old messages, the migration when `upgrade` is true, and the new messages. */
async function rowsOf(upgrade: boolean, old: () => Promise<unknown>, next: () => Promise<unknown>) {
  await reset(h.t);
  await old();
  if (upgrade) await reapplyMigration();
  await next();
  return a.shape();
}
/** The two worlds must agree, and must give the rows that the test expects. */
async function sameAfterUpgrade(old: () => Promise<unknown>, next: () => Promise<unknown>, expected: unknown[]) {
  assert.deepEqual(await rowsOf(false, old, next), expected, "every message after the migration");
  assert.deepEqual(await rowsOf(true, old, next), expected, "the old messages before the migration, the new ones after it");
}
const marketingOrder = (id: string, visitor: string, extra: Record<string, unknown> = {}) => () => a.postOrder(id, attrs("marketing", { cid: visitor }), extra);

describe("P1: a refund that states a consent below marketing refuses its order, as the live step does", () => {
  const refund = (consent: string, extra: Record<string, unknown> = {}) => async () => {
    const r = await a.post("refunds/create", { order_id: "o5", refund_id: "r1", currency: "USD", amountMinor: "100", processed_at: "2026-12-06T11:30:00Z", archway: { consent_scope: consent }, ...extra });
    assert.equal(r.status, 202, r.text);
  };
  it("denied: the order is refused after the migration", async () => {
    await sameAfterUpgrade(refund("denied"), marketingOrder("o5", "v1", { checkout_token: "ck_9" }), []);
  });
  it("analytics: the order is read at analytics, without click ids", async () => {
    await sameAfterUpgrade(refund("analytics"), marketingOrder("o5", "v1", { checkout_token: "ck_9" }), [["o5", "analytics", {}]]);
  });
  it("marketing: the order stays readable at marketing", async () => {
    await sameAfterUpgrade(refund("marketing"), marketingOrder("o5", "v1", { checkout_token: "ck_9" }), [["o5", "marketing", { gclid: "g1" }]]);
  });
  it("a refund of another order refuses nothing of this one", async () => {
    await sameAfterUpgrade(refund("denied", { order_id: "o6" }), marketingOrder("o5", "v1"), [["o5", "marketing", { gclid: "g1" }]]);
  });
  it("a refund whose refund id holds underscores, and an order id that does", async () => {
    await sameAfterUpgrade(refund("denied", { order_id: "o_5_x", refund_id: "r_1_2" }), marketingOrder("o_5_x", "v1"), []);
  });
  it("the order of the refund is also linked to the keys that the refund holds: a later denial of its visitor reaches an order of that checkout", async () => {
    // The refund names the order only. The link is order -> person keys of the stored refund; the refusal for good of the order already hides every copy of it.
    await sameAfterUpgrade(refund("denied", { archway: { consent_scope: "denied", client_id: "v7" } }), marketingOrder("o5", "v7"), []);
  });
});

describe("P2: the backfill dates an old withdrawal in milliseconds, as the live step does", () => {
  // D is a denial of visitor v1 that the sender dated at 10:00:00 and sent at 10:00:00 plus a fraction; it arrives at the clock of the tests, 12:00:00. The live step reads the sent time in milliseconds
  // (`Date.parse` drops what is below one), so the withdrawal takes effect at 12:00:00.000 exactly. The order dated at that millisecond is covered (`ordered_at <= covers_until`).
  const denial = (sentAt: string) => () => a.track({ event_id: "denial_03", event_name: "consent_updated", identity: { instance_id: "v1" }, consent: DENIED, occurred_at: "2026-12-06T10:00:00Z", sent_at: sentAt });
  const orderAt = (processedAt: string) => marketingOrder("o5", "v1", { processed_at: processedAt });
  for (const sentAt of ["2026-12-06T10:00:00.000500Z", "2026-12-06T10:00:00.0009999Z", "2026-12-06T12:00:00.000500+02:00", "2026-12-06T10:00:00.000Z"]) {
    it(`sent at ${sentAt}: an order dated at the cutoff is refused`, async () => {
      await sameAfterUpgrade(denial(sentAt), orderAt("2026-12-06T12:00:00Z"), []);
    });
    it(`sent at ${sentAt}: an order dated one millisecond after the cutoff is read`, async () => {
      await sameAfterUpgrade(denial(sentAt), orderAt("2026-12-06T12:00:00.001Z"), [["o5", "marketing", { gclid: "g1" }]]);
    });
  }
  it("the withdrawal that the backfill writes is never earlier than the one that the live step writes, to the microsecond", async () => {
    const cutoff = async (upgrade: boolean) => {
      await reset(h.t);
      await denial("2026-12-06T10:00:00.000500Z")();
      if (upgrade) await reapplyMigration();
      return (await h.t.db.execute<{ t: string }>(sql`select to_char(max(covers_until) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') as t from attribution_refusals where kind = 'visitor'`)).rows[0]!.t;
    };
    assert.equal(await cutoff(true), await cutoff(false));
  });
});

describe("P10: the backfill trims an id as the live step does, every character that String.prototype.trim removes", () => {
  // The consent gate of main keeps the characters around an id, and the step reads the id through `idText`, which trims them. `btrim` removes spaces only.
  const PADS: [string, string][] = [["tabs", "\t"], ["a line feed and a carriage return", "\r\n"], ["no-break spaces", "\u00a0\u00a0"], ["a byte order mark", "\ufeff"], ["an ideographic space", "\u3000"], ["a line separator", "\u2028"], ["thin spaces", "\u2009\u200a"]];
  const retainedCheckout = (checkout: string) => () => a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_before" }, consent: ANALYTICS, properties: { checkout_id: checkout, currency: "USD" } });
  for (const [name, pad] of PADS) {
    it(`a checkout padded with ${name}, from an event that states analytics: a marketing order of the checkout is read at analytics`, async () => {
      await sameAfterUpgrade(retainedCheckout(`${pad}checkout42${pad}`), marketingOrder("o5", "v_other", { checkout_token: "checkout42" }), [["o5", "analytics", {}]]);
    });
  }
  it("an order id padded with tabs, from an event that states analytics", async () => {
    const old = () => a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_before" }, consent: ANALYTICS, properties: { order_id: "\to5\t", currency: "USD" } });
    await sameAfterUpgrade(old, marketingOrder("o5", "v_other"), [["o5", "analytics", {}]]);
  });
  it("a Shopify gid padded with tabs also names its bare id", async () => {
    await sameAfterUpgrade(retainedCheckout("\tgid://shopify/Checkout/12345\t"), marketingOrder("o5", "v_other", { checkout_token: "12345" }), [["o5", "analytics", {}]]);
  });
  it("the checkout and the order of one old event, padded, are linked to each other: a denial of the checkout reaches the order", async () => {
    const old = () => a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_before" }, consent: MARKETING, properties: { checkout_id: "\tck_9\t", order_id: "\to5\t", currency: "USD" } });
    const denial = () => a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:30Z", identity: { instance_id: "v_other" }, consent: DENIED, properties: { checkout_id: "ck_9", currency: "USD" } });
    await sameAfterUpgrade(old, async () => { await denial(); await a.postOrder("o5", attrs("marketing", { cid: "v_cart" })); }, []);
  });
  it("the previous id of an alias, padded with tabs, is stored trimmed by main, so the backfill refuses it as a visitor with the plain trim", async () => {
    const old = () => h.t.call("POST", "/v1/alias", { key: h.w.writeKey, body: { event_id: "old_alias_001", previousId: "\tprev_old\t", userId: "u_old_1", identity: { instance_id: "v_old" }, occurred_at: "2026-12-06T11:30:00Z", consent: ANALYTICS } });
    // The gate keeps the previous id of an alias only from analytics up, so an alias that states analytics takes the click ids of the previous visitor.
    await sameAfterUpgrade(old, marketingOrder("o5", "prev_old"), [["o5", "analytics", {}]]);
  });
  it("a padded id that is only white space names nothing", async () => {
    await sameAfterUpgrade(retainedCheckout("\t \u00a0"), marketingOrder("o5", "v_other"), [["o5", "marketing", { gclid: "g1" }]]);
  });
});

describe("P3: the backfill links the order of an old group event to the email and the phone of its traits", () => {
  // `main` stores the traits of a group event (the group's own, not a person's) and holds no person key for them; the live step links the order that the event names to the email and the phone that it holds,
  // so an erasure of that email or phone hides the order. The hash of an email is that of its trimmed lower-case text, the hash of a phone is that of its digits.
  const group = (traits: Record<string, unknown>, properties: Record<string, unknown> = { group_id: "grp", order_id: "o5" }, consent: unknown = MARKETING) => () =>
    h.t.call("POST", "/v1/group", { key: h.w.writeKey, body: { event_id: "group_001", occurred_at: "2026-12-06T10:59:00Z", properties, traits, consent } });
  const erase = (who: { email?: string; phone?: string }) => () => erasePerson(h.t.deps, h.w.workspaceId, who);
  const orderThenErase = (who: { email?: string; phone?: string }, order = marketingOrder("o5", "v1")) => async () => { await order(); await erase(who)(); };
  it("the reviewer's sequence: a group email, the order, an erasure of the email", async () => {
    await sameAfterUpgrade(group({ email: "x@example.org" }), orderThenErase({ email: "x@example.org" }), []);
  });
  it("the erasure first, then the order", async () => {
    await sameAfterUpgrade(group({ email: "x@example.org" }), async () => { await erase({ email: "x@example.org" })(); await marketingOrder("o5", "v1")(); }, []);
  });
  it("an email with capitals and spaces around it is the same email", async () => {
    await sameAfterUpgrade(group({ email: "  X@Example.ORG\t" }), orderThenErase({ email: "x@example.org" }), []);
  });
  it("a phone, written with signs and spaces, is its digits", async () => {
    await sameAfterUpgrade(group({ phone: "+1 (512) 555-0123" }), orderThenErase({ phone: "15125550123" }), []);
  });
  it("a phone of fewer than seven digits makes no key, and the order stays readable", async () => {
    await sameAfterUpgrade(group({ phone: "12-34" }), marketingOrder("o5", "v1"), [["o5", "marketing", { gclid: "g1" }]]);
  });
  it("the checkout that the event names carries the link to the order of that checkout", async () => {
    await sameAfterUpgrade(group({ email: "x@example.org" }, { group_id: "grp", checkout_id: "ck_9" }), orderThenErase({ email: "x@example.org" }, marketingOrder("o5", "v1", { checkout_token: "ck_9" })), []);
  });
  it("the links of the backfill are the links of the live step, row for row, for an email and a phone that need trimming and lower-casing", async () => {
    const links = async () => (await h.t.db.execute<{ l: string }>(sql`select anchor_hash || '>' || key_hash as l from attribution_links order by 1`)).rows.map((r) => r.l);
    const old = group({ email: " Mixed.Case+tag@Example.ORG ", phone: "+44 (0)20 7946 0958" });
    await reset(h.t);
    await old();
    // The live step also links the hash of the phone behind "00" (`legacyPhonePersonKeys`). The backfill holds the digits as written, which every erasure of the phone looks for.
    const [prefixed] = legacyPhonePersonKeys("+44 (0)20 7946 0958").map(erasureHashOf);
    const all = await links();
    const live = all.filter((l) => !l.endsWith(prefixed!));
    assert.equal(live.length, all.length - 1);
    assert.ok(live.length >= 2, "the live step links the order to the email and the phone");
    await reapplyMigration();
    assert.deepEqual(await links(), live);
  });
  it("the email that the message holds under the second place of the normalizer (`properties.traits`), which a track event keeps in its properties and a group event moves into its traits", async () => {
    const track = () => a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_before" }, consent: MARKETING, properties: { order_id: "o5", currency: "USD", traits: { email: "x@example.org", phone: "+15125550123" } } });
    await sameAfterUpgrade(track, orderThenErase({ email: "x@example.org" }), []);
    await sameAfterUpgrade(track, orderThenErase({ phone: "15125550123" }), []);
    await sameAfterUpgrade(group({}, { group_id: "grp", order_id: "o5", traits: { email: "x@example.org" } }), orderThenErase({ email: "x@example.org" }), []);
  });
  it("a phone that the sender wrote as a JSON number, in the properties of a track event, is linked as its digits", async () => {
    // A group event with a number as its phone is rejected (400): main stores nothing of it, and the step still links what it read (the limit "never stored").
    const old = () => a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_before" }, consent: MARKETING, properties: { order_id: "o5", currency: "USD", traits: { phone: 15125550123 } } });
    await sameAfterUpgrade(old, orderThenErase({ phone: "15125550123" }), []);
  });
  it("a phone number that JavaScript may read otherwise than its stored text (16 digits or a fraction) refuses the order of the event for good", async () => {
    const old = (phone: number) => () => a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_before" }, consent: MARKETING, properties: { order_id: "o5", currency: "USD", traits: { phone } } });
    for (const phone of [1234567890123456, 12345678.5]) assert.deepEqual(await rowsOf(true, old(phone), marketingOrder("o5", "v1")), [], String(phone));
  });
  it("an erasure of another email hides nothing", async () => {
    await sameAfterUpgrade(group({ email: "x@example.org" }), orderThenErase({ email: "y@example.org" }), [["o5", "marketing", { gclid: "g1" }]]);
  });
  it("an event that names another order does not hide this one", async () => {
    await sameAfterUpgrade(group({ email: "x@example.org" }, { group_id: "grp", order_id: "o6" }), orderThenErase({ email: "x@example.org" }), [["o5", "marketing", { gclid: "g1" }]]);
  });
  it("an email that the backfill cannot hash as the live step does (a character outside ASCII) refuses the order that the event names, for good", async () => {
    // JavaScript and PostgreSQL do not lower-case every such character alike, so the hash may differ. The order is refused whatever is sent after.
    const old = group({ email: "Ünï@Example.org" });
    assert.deepEqual(await rowsOf(true, old, marketingOrder("o5", "v1")), []);
    assert.deepEqual(await rowsOf(true, old, orderThenErase({ email: "ünï@example.org" })), []);
    assert.deepEqual(await rowsOf(true, old, marketingOrder("o6", "v1")), [["o6", "marketing", { gclid: "g1" }]], "another order is not refused");
  });
  it("the same for an email of the second place that a track event keeps in its properties", async () => {
    const track = () => a.track({ event_name: "checkout_started", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v_before" }, consent: MARKETING, properties: { order_id: "o5", currency: "USD", traits: { email: "Ünï@Example.org" } } });
    assert.deepEqual(await rowsOf(true, track, marketingOrder("o5", "v1")), []);
  });
});

describe("the visitor id that the backfill keeps trimming with btrim (main stores the trimmed key beside the untrimmed one)", () => {
  it("a denial of a visitor sent with tabs around the id refuses the order of the visitor in both worlds", async () => {
    const old = () => a.track({ event_id: "denial_03", event_name: "consent_updated", identity: { instance_id: "\tv1\t" }, consent: DENIED, occurred_at: "2026-12-06T11:30:00Z" });
    await sameAfterUpgrade(old, marketingOrder("o5", "v1"), []);
  });
});

describe("P11: an id that is a number followed by a query or a fragment also names the bare number (idForms of the merged head)", () => {
  // The Pixel's checkout names its order as `gid://shopify/Order/5551234568?key=1`, and the stored event keeps the id with the parameter. The step reads the number in front of the `?` or the `#` as a form of the same id, and so must the backfill.
  // The expected rows are stated here, and are checked in the upgraded world only: `idForms` of this branch has not the new form, so its live world reads the order under fewer names. (The merged head has it.)
  const pixel = (orderId: string, extra: Record<string, unknown> = {}) => () => a.track({
    event_id: "pixel_001", event_name: "checkout_completed", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: "v9" }, consent: ANALYTICS,
    data: { checkout: { order: { id: orderId }, totalPrice: { amount: "42.50", currencyCode: "USD" } } }, ...extra,
  });
  const denial = () => a.track({ event_id: "denial_09", event_name: "consent_updated", identity: { instance_id: "v9" }, occurred_at: "2026-12-06T11:30:00Z", consent: DENIED });
  for (const orderId of ["gid://shopify/Order/5551234568?key=1", "gid://shopify/Order/5551234568#frag", "5551234568?key=1", "5551234568#frag", "123456#x"]) {
    const bare = orderId.replace(/^.*\//, "").replace(/[?#].*$/, "");
    it(`${orderId}: the order ${bare} is refused marketing`, async () => {
      assert.deepEqual(await rowsOf(true, pixel(orderId), marketingOrder(bare, "v9")), [[bare, "analytics", {}]]);
    });
    it(`${orderId}: the order ${bare}, of another visitor, then a denial of the visitor of the event, is hidden`, async () => {
      assert.deepEqual(await rowsOf(true, pixel(orderId), async () => { await marketingOrder(bare, "v_other")(); await denial(); }), []);
    });
  }
  it("a text that holds no number in front of the parameter has no bare form: another order is not refused", async () => {
    assert.deepEqual(await rowsOf(true, pixel("abc?x=1"), marketingOrder("abc", "v_other")), [["abc", "marketing", { gclid: "g1" }]]);
    assert.deepEqual(await rowsOf(true, pixel("#1001"), marketingOrder("1001", "v_other")), [["1001", "marketing", { gclid: "g1" }]]);
  });
});
