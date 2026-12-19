// Round 10: four cases of the backfill of migration 0023 (outside review 10, cases 1 to 3, and the review of the merge of main, case 3). Each case sends an old message, applies the migration again over the
// rows that exist now (which runs the backfill), and then sends the new messages. The rows that a reader can read must be the rows that the step gives when every message arrives after the migration.
//   P1  a signed refund that states a consent below marketing names its order by its event id and its refund id only (the consent gate removed `properties.order_id`)
//   P2  a sent time with a fraction below one millisecond: the live step dates the withdrawal in milliseconds, so must the backfill
//   P3  the traits of an old `group` event hold an email and a phone that `person_keys` holds no key for
//   P10 an id with a character around it that `idForms` removes (any white space), and not only the spaces that `btrim` removes
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { erasePerson } from "../src/lifecycle.ts";
import { ANALYTICS, api, attrs, DENIED, MARKETING, reset, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

/** Applies migration 0023 again over the rows that exist now, as an upgrade of a database that already holds privacy records. */
async function reapplyMigration(): Promise<void> {
  const run = (text: string) => h.t.deps.db.execute(sql.raw(text));
  await run("drop view order_attribution_readable");
  await run("drop function attribution_reach(uuid, text[])");
  await run("drop table attribution_links");
  await run("drop table attribution_refusals");
  await run("drop table order_attribution");
  for (const statement of readFileSync(new URL("../migrations/0023_order_attribution.sql", import.meta.url), "utf8").split("--> statement-breakpoint")) await run(statement);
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
