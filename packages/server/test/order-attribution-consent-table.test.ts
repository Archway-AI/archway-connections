// What a consent block states, by what the sender wrote. One table holds for the three places that a block can sit in: the event's own consent, the one that the Pixel nests in `context.archway.consent`,
// and the consent of a batch. A block that decided takes effect at the time of its event. A block that cannot be read is refused from the time of receipt. A placeholder and the empty block state nothing.
// Each row runs twice: with an event at 10:00 (before the order at 11:00) and with an event at 11:30 (after it). An order arrives before or after the event (every order of arrival, with and without a prune pass).
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { api, attrs, startAttribution } from "./attribution-harness.ts";
import { failingOrder } from "./attribution-arrival.ts";
import type { Step } from "./attribution-arrival.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
let posts = 0;
const app = async (cost: number) => {
  if (!h || posts + cost > 90) { await h?.t.drop(); h = await startAttribution(); a = api(h.t, h.w); posts = 0; }
  posts += cost;
};
after(async () => { await h?.t.drop(); });

const O: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" })) };
const M = [["o5", "marketing", { gclid: "g1" }]];
const NO_CLICKS = [["o5", "analytics", {}]];
const bare = (at: string, over: Record<string, unknown> = {}) => ({ event_id: "denial_03", event_name: "consent_updated", identity: { instance_id: "v1" }, occurred_at: at, ...over });
type Place = "own" | "nested" | "batch";
/** A message that holds the block in one place. `segment` adds an empty Segment block beside it. */
const send = (place: Place, block: unknown, at: string, segment: boolean): Step => ({
  name: `${place} ${JSON.stringify(block)}`,
  send: () => {
    const ctx = segment ? { consent: {} } : undefined;
    if (place === "own") return h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: bare(at, { consent: block, ...(ctx ? { context: ctx } : {}) }) });
    if (place === "nested") return h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: bare(at, { context: { archway: { consent: block }, ...(ctx ?? {}) } }) });
    return h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { events: [bare(at, ctx ? { context: ctx } : {})], consent: block } });
  },
});

type Row = { name: string; block: unknown; segment?: boolean; early: unknown[]; late: unknown[] };
// early: the event is dated 10:00, before the order. late: dated 11:30, after it. A block that decided is dated by its event, so the early one leaves the order. A block that cannot be read is dated by the receipt (12:00).
const ROWS: Row[] = [
  { name: "denied", block: { scope: "denied" }, early: M, late: [] },
  { name: "analytics", block: { scope: "analytics" }, early: M, late: NO_CLICKS },
  { name: "analytics beside an empty Segment block", block: { scope: "analytics" }, segment: true, early: M, late: NO_CLICKS },
  { name: "a placeholder", block: { scope: "unknown" }, early: M, late: M },
  { name: "the placeholder of the Pixel", block: { consent_scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown" }, early: M, late: M },
  { name: "the empty block", block: {}, early: M, late: M },
  { name: "unknown with one purpose denied", block: { scope: "unknown", ad_storage: "denied" }, early: M, late: [] },
  { name: "unknown with the sale of data denied", block: { scope: "unknown", sale_of_data: "denied" }, early: M, late: [] },
  { name: "members that no consent has", block: { a: 1 }, early: [], late: [] },
  { name: "a placeholder with a member that no consent has", block: { scope: "unknown", note: "x" }, early: [], late: [] },
  { name: "marketing with a member that no consent has", block: { scope: "marketing", a: 1 }, early: M, late: M },
];

describe("what a consent block states: one table for the own, the nested and the batch consent", () => {
  for (const place of ["own", "nested", "batch"] as const) {
    for (const row of ROWS) {
      for (const [when, at, expected] of [["before the order", "2026-12-06T10:00:00Z", row.early], ["after the order", "2026-12-06T11:30:00Z", row.late]] as const) {
        it(`${place}: ${row.name}, dated ${when}`, async () => {
          await app(12);
          assert.equal(await failingOrder(h.t, a.shape, [O, send(place, row.block, at, row.segment === true)], expected), undefined);
        });
      }
    }
  }
});

describe("the two sequences that were reported", () => {
  it("an analytics choice beside an empty Segment block takes the clicks off the order", async () => {
    await app(12);
    const D: Step = { name: "D", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: bare("2026-12-06T11:30:00Z", { consent: { scope: "analytics" }, context: { consent: {} } }) }) };
    assert.equal(await failingOrder(h.t, a.shape, [O, D], NO_CLICKS), undefined);
  });
  it("a Pixel veto of the sale of data, dated five seconds after an order that the engine accepts, hides the order", async () => {
    await app(12);
    const late: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" }), { processed_at: "2026-12-06T12:00:05Z" }) };
    const D: Step = { name: "D", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: bare("2026-12-06T12:00:10Z", { consent: { scope: "unknown", sale_of_data: "denied" } }) }) };
    assert.equal(await failingOrder(h.t, a.shape, [late, D], []), undefined);
  });
});
