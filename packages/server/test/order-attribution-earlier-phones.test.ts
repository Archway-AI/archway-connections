// An earlier release stored a phone under the hash of its digits as written: a US or Canadian phone without its country code, or any phone with the prefix 00. The present release stores one hash, with the country code
// and without a prefix.
// What was stored or erased under the earlier hash still counts for the same phone: an order that names it is hidden after an erasure, and a copy of an order that holds it agrees with it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { eraseAnonymousVisits, erasePerson, erasureHashOf } from "../src/lifecycle.ts";
import { api, attrs, reset, startAttribution, webhook } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
let stripe: Awaited<ReturnType<typeof webhook>>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); stripe = await webhook(h.t, h.w, "stripe"); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

const PHONE = "(555) 555-0142";
const OTHER = "+15555550199";
const keyHash = (digits: string) => erasureHashOf(`ph:${createHash("sha256").update(digits).digest("hex")}`);
const PRESENT = keyHash("15555550142");
const EARLIER = keyHash("5555550142");
const run = (q: ReturnType<typeof sql>) => h.t.db.execute(q);
/** The tombstone that an erasure by this phone left in an earlier release. */
const erasedEarlier = (hash = EARLIER) => run(sql`insert into privacy_erasure_tombstones (workspace_id, person_key_hash, erased_at, request_id) values (${h.w.workspaceId}::uuid, ${hash}, now(), 'earlier')`);
/** What is stored becomes what an earlier release stored. */
const storedEarlier = async () => {
  await run(sql`update order_attribution set person_hashes = array_replace(person_hashes, ${PRESENT}, ${EARLIER})`);
  await run(sql`delete from attribution_links where key_hash = ${EARLIER}`);
  await run(sql`update attribution_links set key_hash = ${EARLIER} where key_hash = ${PRESENT}`);
};
const readable = async () => (await a.read()).map((r) => r.order_id);
const paid = (extra: Record<string, unknown> = {}) => a.postOrder("p1", attrs("marketing"), { checkout_token: "ck_p1", ...extra });

describe("an order and an erasure that spell one phone in two ways", () => {
  const inBody: [string, Record<string, unknown>][] = [
    ["the first phone of the body", { phone: PHONE }],
    ["the second phone of the body", { phone: OTHER, billing_address: { phone: PHONE } }],
    ["the second phone of the body, written with its country code", { phone: OTHER, billing_address: { phone: "+1 555 555 0142" } }],
    ["the phone of the customer", { phone: OTHER, customer: { id: 7, phone: PHONE } }],
  ];
  for (const [name, extra] of inBody) {
    it(name, async () => {
      await erasedEarlier();
      await paid(extra);
      assert.deepEqual(await readable(), []);
    });
  }
  it("a phone that only the pixel names, in the billing address of the checkout of the order", async () => {
    await paid();
    assert.deepEqual(await readable(), ["p1"]);
    await erasedEarlier();
    const r = await h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: {
      event_id: "checkout_p1", event_name: "checkout_started", occurred_at: "2026-12-06T10:30:00Z", consent: { scope: "marketing" },
      data: { checkout: { token: "ck_p1", phone: OTHER, billingAddress: { phone: PHONE } } } } });
    assert.equal(r.status, 202, r.text);
    assert.deepEqual(await readable(), []);
  });
  it("a phone in the traits of the properties, beside another one in the traits of the event", async () => {
    await paid();
    await erasedEarlier();
    await a.track({ event_id: "checkout_p1", event_name: "checkout_started", consent: { scope: "marketing" }, traits: { phone: OTHER }, properties: { order_id: "p1", traits: { phone: PHONE } } });
    assert.deepEqual(await readable(), []);
  });
  it("a phone that only the body of another provider names", async () => {
    await paid();
    await erasedEarlier();
    const r = await stripe("", { id: "evt_p1", type: "checkout.session.completed", created: Math.floor(new Date("2026-12-06T12:00:00Z").getTime() / 1000),
      data: { object: { id: "cs_p1", amount_total: 4250, currency: "usd", customer: "cus_p1", metadata: { order_id: "p1" }, shipping: { phone: OTHER }, contact: { phone: PHONE } } } });
    assert.equal(r.status, 202, r.text);
    assert.deepEqual(await readable(), []);
  });
  it("an order with another phone is readable", async () => {
    await erasedEarlier();
    await paid({ phone: OTHER });
    assert.deepEqual(await readable(), ["p1"]);
  });
});

describe("an order that an earlier release stored", () => {
  const bodies: [string, Record<string, unknown>][] = [
    ["one phone", { phone: PHONE }],
    ["a second phone", { phone: OTHER, billing_address: { phone: PHONE } }],
  ];
  for (const [name, extra] of bodies) {
    it(`${name}: the same body sent again agrees with it`, async () => {
      await paid(extra);
      await storedEarlier();
      await paid(extra);
      assert.deepEqual(await readable(), ["p1"]);
    });
    it(`${name}: a copy with another phone in its place still closes the order`, async () => {
      await paid(extra);
      await storedEarlier();
      await paid(JSON.parse(JSON.stringify(extra).replace(PHONE, "(555) 555-0143")) as Record<string, unknown>);
      assert.deepEqual(await readable(), []);
    });
    it(`${name}: an erasure by the phone removes it`, async () => {
      await paid(extra);
      await storedEarlier();
      await erasePerson(h.t.deps, h.w.workspaceId, { phone: PHONE });
      assert.deepEqual(await readable(), []);
      assert.equal((await run(sql`select 1 from order_attribution where person_hashes <> '{}'`)).rows.length, 0);
    });
  }
  it("one phone in both spellings, which it stored as two hashes: the same body sent again agrees with it", async () => {
    const both = { phone: "+15555550142", billing_address: { phone: PHONE } };
    await paid(both);
    await run(sql`update order_attribution set person_hashes = person_hashes || ${EARLIER}::text`);
    await paid(both);
    assert.deepEqual(await readable(), ["p1"]);
  });
});

const written = (phone: string) => keyHash(phone.replace(/\D/g, ""));
/** What is stored becomes the hashes of these phones as they were written, which an earlier release stored. */
const storedAsWritten = async (...phones: string[]) => {
  await run(sql`update order_attribution set person_hashes = ${sql.param([...new Set(phones.map(written))].sort())}::text[]`);
  await run(sql`delete from attribution_links where key_hash not in (select order_hash from order_attribution union select checkout_hash from order_attribution)`);
  await run(sql`insert into attribution_links (workspace_id, anchor_hash, key_hash, day)
    select workspace_id, anchor, key, current_date from order_attribution, unnest(array[order_hash, checkout_hash]) anchor, unnest(person_hashes) key on conflict do nothing`);
};

describe("a phone with an international prefix, stored or erased under its digits as written", () => {
  const spellings: [string, string, string][] = [
    ["United Kingdom", "0044 20 7946 0018", "+44 20 7946 0018"], ["Germany", "0049 30 12345678", "+49 30 12345678"],
    ["United States", "001 555 555 0142", "(555) 555-0142"], ["Denmark", "0045 32 12 34 56", "45 32 12 34 56"],
  ];
  for (const [country, prefixed, other] of spellings) {
    for (const [erased, ordered] of [[prefixed, prefixed], [prefixed, other], [other, prefixed]] as const) {
      it(`${country}: erased earlier as ${erased}, then an order with ${ordered}`, async () => {
        await erasedEarlier(written(erased));
        await paid({ phone: ordered });
        assert.deepEqual(await readable(), []);
      });
      it(`${country}: stored earlier with ${ordered}, then an erasure by ${erased}`, async () => {
        await paid({ phone: ordered });
        await storedAsWritten(ordered);
        await erasePerson(h.t.deps, h.w.workspaceId, { phone: erased });
        assert.deepEqual(await readable(), []);
      });
    }
  }
  it("the anonymous visits of a browser are found by a phone that its events hold as it was written", async () => {
    const visit = (event_id: string, traits: object = {}) => a.track({ event_id, event_name: "page_viewed", identity: { instance_id: "cid_v" }, traits, consent: { scope: "marketing" } });
    await visit("visit_anonymous");
    await visit("visit_named", { phone: "+44 20 7946 0018" });
    await run(sql`update events set person_keys = array['iid:cid_v', ${`ph:${createHash("sha256").update("00442079460018").digest("hex")}`}] where event_id = 'visit_named'`);
    await eraseAnonymousVisits(h.t.deps, h.w.workspaceId, { phone: "+44 20 7946 0018" }, []);
    assert.deepEqual((await run(sql`select event_id from events`)).rows, [{ event_id: "visit_named" }]);
  });
  it("an order with another phone is readable", async () => {
    await erasedEarlier(written("0044 20 7946 0018"));
    await paid({ phone: "0044 20 7946 0019" });
    assert.deepEqual(await readable(), ["p1"]);
  });
});

describe("one phone in several spellings in one body, and the same body sent again", () => {
  const bodies: [string, string[]][] = [
    ["Denmark", ["+45 32 12 34 56", "45 32 12 34 56"]], ["Norway", ["+47 22 12 34 56", "4722123456"]], ["Singapore", ["+6591234567", "6591234567"]],
    ["Denmark, the one without a sign first", ["45 32 12 34 56", "+45 32 12 34 56"]],
    ["Denmark, with a prefix", ["0045 32 12 34 56", "45 32 12 34 56"]], ["Denmark, three ways", ["+45 32 12 34 56", "45 32 12 34 56", "0045 32 12 34 56"]],
    ["United Kingdom", ["0044 20 7946 0018", "+44 20 7946 0018"]], ["United States, three ways", ["+15555550142", "001 555 555 0142", "(555) 555-0142"]],
  ];
  it("a short number behind 00, stored earlier: the order stays readable", async () => {
    await paid({ phone: OTHER, billing_address: { phone: "0000000" } });
    await storedAsWritten(OTHER, "0000000");
    await paid({ phone: OTHER, billing_address: { phone: "0000000" } });
    assert.deepEqual(await readable(), ["p1"]);
  });
  for (const [name, phones] of bodies) {
    const extra = { phone: phones[0], billing_address: { phone: phones[1] }, ...(phones[2] ? { customer: { phone: phones[2] } } : {}) };
    it(`${name}: the order stays readable`, async () => {
      await paid(extra);
      await paid(extra);
      assert.deepEqual(await readable(), ["p1"]);
    });
    it(`${name}: so does one that an earlier release stored`, async () => {
      await paid(extra);
      await storedAsWritten(...phones);
      await paid(extra);
      assert.deepEqual(await readable(), ["p1"]);
    });
    it(`${name}: a copy with another phone beside the first closes the order`, async () => {
      await paid(extra);
      await paid({ ...extra, billing_address: { phone: OTHER } });
      assert.deepEqual(await readable(), []);
    });
  }
});

it("a new row holds only the present hash of a phone", async () => {
  await paid({ phone: OTHER, billing_address: { phone: PHONE } });
  const hashes = (await run(sql`select person_hashes from order_attribution`)).rows[0]!.person_hashes as string[];
  assert.deepEqual([hashes.includes(PRESENT), hashes.includes(EARLIER)], [true, false]);
});
