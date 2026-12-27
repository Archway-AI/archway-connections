// A consent that cannot be read hides at least what the same block would hide as a decision below analytics. When the time of the message can be read, the visitor is refused until the later of the
// time of receipt and the time that the message took effect. So a block that is wrongly called "cannot be read" can only hide more, never less, also when the sender's clock is ahead of the receipt.
// The clock of the tests is 12:00:00 UTC. Each case runs in every order of arrival, with and without a prune pass after each message.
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

const M = [["o5", "marketing", { gclid: "g1" }]];
const orderAt = (processedAt: string): Step => ({ name: `O@${processedAt.slice(11, 19)}`, send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" }), { processed_at: processedAt }) });
const bare = (at: string, over: Record<string, unknown> = {}) => ({ event_id: "denial_03", event_name: "consent_updated", identity: { instance_id: "v1" }, occurred_at: at, ...over });
type Place = "own" | "nested" | "batch";
const PLACES: readonly Place[] = ["own", "nested", "batch"];
const send = (place: Place, block: unknown, at: string): Step => ({
  name: `${place} ${JSON.stringify(block)}`,
  send: () => {
    if (place === "own") return h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: bare(at, { consent: block }) });
    if (place === "nested") return h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: bare(at, { context: { archway: { consent: block } } }) });
    return h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { events: [bare(at)], consent: block } });
  },
});

// The three blocks of the sequence that was reported: each is a veto of one purpose that the spec reads, beside a member that makes the block "unknown".
const BLOCKS: readonly unknown[] = [
  { scope: "unknown", analytics: false },
  { scope: "unknown", categoryPreferences: { Analytics: false } },
  { categoryPreferences: {}, sale_of_data: false },
];

describe("a consent that cannot be read hides what the same block hides as a decision", () => {
  for (const place of PLACES) {
    for (const block of BLOCKS) {
      it(`${place} ${JSON.stringify(block)}: an order dated 5 seconds after the receipt, a block dated 10 seconds after it`, async () => {
        await app(12);
        assert.equal(await failingOrder(h.t, a.shape, [orderAt("2026-12-06T12:00:05Z"), send(place, block, "2026-12-06T12:00:10Z")], []), undefined);
      });
    }
    it(`${place} {"a":1}: an order dated 5 seconds after the receipt, a block dated 10 seconds after it`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [orderAt("2026-12-06T12:00:05Z"), send(place, { a: 1 }, "2026-12-06T12:00:10Z")], []), undefined);
    });
    it(`${place} {"a":1} dated before its receipt covers until the receipt: an order before the receipt is hidden, an order after it is not`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [orderAt("2026-12-06T11:59:00Z"), send(place, { a: 1 }, "2026-12-06T10:00:00Z")], []), undefined);
      assert.equal(await failingOrder(h.t, a.shape, [orderAt("2026-12-06T12:00:05Z"), send(place, { a: 1 }, "2026-12-06T10:00:00Z")], M), undefined);
    });
  }
  it("a block that cannot be read, in a message whose time cannot be read, still covers until the receipt and no further", async () => {
    await app(12);
    const noTime: Step = { name: "D", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: bare("not a time", { consent: { a: 1 } }) }) };
    assert.equal(await failingOrder(h.t, a.shape, [orderAt("2026-12-06T11:59:00Z"), noTime], []), undefined);
    assert.equal(await failingOrder(h.t, a.shape, [orderAt("2026-12-06T12:00:05Z"), noTime], M), undefined);
  });
});
