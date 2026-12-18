// A link is kept while any message that stated it is still retained. A message that states a link again on a later day renews it, so a prune pass does not forget a link whose latest message is still inside the retention.
// Every set runs with and without a prune pass, and must give the same rows.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { pruneOnce } from "../src/lifecycle.ts";
import { api, attrs, CLOCK, reset, setClock, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

const day = (n: number) => new Date(CLOCK.getTime() + n * 86_400_000);
const at = (n: number, hhmm: string) => `${day(n).toISOString().slice(0, 10)}T${hhmm}:00Z`;
const count = async (query: ReturnType<typeof sql>) => Number((await h.t.deps.db.execute<{ n: string }>(query)).rows[0]!.n);

/** A page view of the visitor v2 that names the order o5, received on the given day. */
const pageView = async (n: number, id: string) => {
  setClock(day(n));
  const r = await h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: { event_id: id, event_name: "page_view", occurred_at: at(n, "11:59"), identity: { instance_id: "v2" }, consent: { scope: "marketing" }, properties: { order_id: "o5" } } });
  assert.equal(r.status, 202, r.text);
};

describe("a link that a later message states again is kept while that message is retained", () => {
  for (const second of [1, 89]) {
    for (const prune of [false, true]) {
      it(`two page views on day 0 and day ${second}, a paid order on day 91 and a denial of the visitor: no row is readable${prune ? ", with a prune pass on day 91 before the order" : ""}`, async () => {
        await pageView(0, "browser_day_01");
        await pageView(second, "browser_day_02");
        setClock(day(91));
        if (prune) await pruneOnce(h.t.deps);
        const order = await a.post("orders/paid", { id: "o5", currency: "USD", totalMinor: "4250", processed_at: at(91, "11:00"), note_attributes: attrs("marketing", { cid: "v1" }) });
        assert.equal(order.status, 202, order.text);
        assert.equal((await a.read()).length, 1, "the order is readable before the denial");
        await a.track({ event_id: "denial_day_01", event_name: "consent_updated", occurred_at: at(91, "11:30"), sent_at: at(91, "11:30"), identity: { instance_id: "v2" }, consent: { scope: "denied" } });
        assert.deepEqual(await a.read(), []);
      });
    }
  }

  it("each statement of a link is a row of its own day, and a prune pass forgets each at its own day", async () => {
    await pageView(0, "browser_day_03");
    await pageView(89, "browser_day_04");
    assert.equal(await count(sql`select count(*) as n from attribution_links where anchor_hash = encode(sha256(convert_to('erasure:order:o5', 'UTF8')), 'hex')`), 2, "two rows for one link: one for each day on which it was stated");
    setClock(day(91));
    await pruneOnce(h.t.deps);
    assert.equal(await count(sql`select count(*) as n from attribution_links where anchor_hash = encode(sha256(convert_to('erasure:order:o5', 'UTF8')), 'hex')`), 1, "the statement of day 0 is forgotten, the one of day 89 stays");
    setClock(day(180));
    await pruneOnce(h.t.deps);
    assert.equal(await count(sql`select count(*) as n from attribution_links`), 0, "and past its own retention, the last one goes too");
  });

  it("the same link stated twice on one day is one row", async () => {
    await pageView(3, "browser_day_05");
    await pageView(3, "browser_day_06");
    assert.equal(await count(sql`select count(*) as n from attribution_links where anchor_hash = encode(sha256(convert_to('erasure:order:o5', 'UTF8')), 'hex')`), 1);
  });

  it("a link that keeps the day of its first statement loses the denial (a switch of the tests)", async () => {
    h.t.deps.attributionBreak = "oneday";
    try {
      await pageView(0, "browser_day_07");
      await pageView(89, "browser_day_08");
      setClock(day(91));
      await pruneOnce(h.t.deps);
      await a.post("orders/paid", { id: "o5", currency: "USD", totalMinor: "4250", processed_at: at(91, "11:00"), note_attributes: attrs("marketing", { cid: "v1" }) });
      await a.track({ event_id: "denial_day_02", event_name: "consent_updated", occurred_at: at(91, "11:30"), sent_at: at(91, "11:30"), identity: { instance_id: "v2" }, consent: { scope: "denied" } });
      assert.equal((await a.read()).length, 1, "the order is readable: the break is noticed");
    } finally { h.t.deps.attributionBreak = undefined; }
  });
});
