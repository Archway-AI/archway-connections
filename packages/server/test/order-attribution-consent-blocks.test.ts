// A consent block that a sender wrote and that cannot be read is read the same in every place that a consent can sit: the event's own, the one that the Pixel nests in `context.archway.consent`, and the batch's.
// A block with no member that a consent has, or only members that no consent has, is rebuilt by the normalizer as a placeholder and passes the parse; it is still a consent that cannot be read, and it refuses what
// the message names. A placeholder, and the empty block, state nothing. The Segment place states nothing for a block that names no category. Each set runs in both orders of arrival and with a prune pass.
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
/** The event of a withdrawal that states no consent of its own: the consent is in the place that a test puts it in. */
const bare = (over: Record<string, unknown> = {}) => ({ event_id: "denial_03", event_name: "consent_updated", identity: { instance_id: "v1" }, occurred_at: "2026-12-06T11:30:00Z", ...over });
const track = (over: Record<string, unknown>): Step => ({ name: "D", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: bare(over) }) });
const batch = (consent: unknown, key: "events" | "batch" = "events", over: Record<string, unknown> = {}): Step => ({
  name: "B", send: () => h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { [key]: [bare(over)], consent } }),
});

const UNREADABLE: [string, unknown][] = [["members that no consent has", { a: 1 }], ["a note only", { note: "x" }], ["a placeholder with a member of its own", { scope: "unknown", note: "x" }], ["a Segment shape that names no category", { categoryPreferences: { Foo: true } }]];
const NOTHING: [string, unknown][] = [["a placeholder", { scope: "unknown" }], ["a placeholder in the spelling of the Pixel", { consent_scope: "unknown" }], ["a placeholder with every purpose unknown", { scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown" }], ["the empty block", {}]];

describe("a consent block that cannot be read refuses what the message names, wherever it sits", () => {
  for (const [name, block] of UNREADABLE) {
    it(`the event's own consent: ${name}`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, track({ consent: block })], []), undefined);
    });
    it(`the consent that the Pixel nests in context.archway.consent: ${name}`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, track({ context: { archway: { consent: block } } })], []), undefined);
    });
    it(`the consent of a batch: ${name}`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, batch(block)], []), undefined);
    });
  }
  it("the consent of a batch in the Segment spelling of the list (`batch`)", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch({ a: 1 }, "batch")], []), undefined);
  });
  it("a batch whose consent cannot be read, beside an event with a decided consent of its own, still refuses what the event names", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch({ a: 1 }, "events", { consent: { scope: "marketing" } })], []), undefined);
  });
});

describe("a consent block that cannot be read refuses from the time of receipt, wherever it sits", () => {
  // The withdrawal says 10:00 and the order is at 11:00: what cannot be read is refused from the time that it arrived (12:00), not from the time that it claims.
  const early = { occurred_at: "2026-12-06T10:00:00Z" };
  it("the event's own consent", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, track({ ...early, consent: { a: 1 } })], []), undefined);
  });
  it("the consent that the Pixel nests in context.archway.consent", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, track({ ...early, context: { archway: { consent: { a: 1 } } } })], []), undefined);
  });
  it("the consent of a batch", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch({ a: 1 }, "events", early)], []), undefined);
  });
  it("a placeholder in the same place, at the same time, refuses nothing", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, track({ ...early, consent: { scope: "unknown" } })], M), undefined);
  });
});

describe("what states nothing still states nothing, wherever it sits", () => {
  for (const [name, block] of NOTHING) {
    it(`the event's own consent: ${name}`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, track({ consent: block })], M), undefined);
    });
    it(`the consent that the Pixel nests in context.archway.consent: ${name}`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, track({ context: { archway: { consent: block } } })], M), undefined);
    });
    it(`the consent of a batch: ${name}`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, batch(block)], M), undefined);
    });
  }
  it("the Segment place states nothing for a block that names no category, as documented", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, track({ context: { consent: { a: 1 } } })], M), undefined);
  });
  it("a decided consent in each place still refuses", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, track({ context: { archway: { consent: { scope: "denied" } } } })], []), undefined);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch({ scope: "denied" })], []), undefined);
  });
});
