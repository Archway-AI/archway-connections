// The normalizer takes the `data` of an event for its properties when the event has no `properties`, whatever the event is. A message whose every other reading throws (an own consent with a value nested
// 9,000 levels deep) still names what the generic aliases of its `data` hold: `order_id`, `orderId`, `conversion_key`, `checkout_id`. Each is read from the raw message on its own, so a denial in the Segment
// place (`context.consent`) of that message reaches the order. Every set runs in every order of arrival, with and without a prune pass.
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
const deep = `${"[".repeat(9_000)}0${"]".repeat(9_000)}`;
const DENIED_CTX = `"context":{"consent":{"scope":"denied"}}`;
const O: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" }), { checkout_token: "ck_9" }) };
const hostile = (data: string, extra = ""): Step => ({
  name: "D",
  send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, raw: `{"event_id":"denial_03","event_name":"custom_event","occurred_at":"2026-12-06T10:00:00Z","data":${data},${extra}"consent":{"scope":"unknown","source":${deep}},${DENIED_CTX}}` }),
});

describe("a message whose own consent cannot be walked still names the order of a generic data place", () => {
  for (const [name, data] of [
    ["data.order_id", `{"order_id":"o5"}`],
    ["data.orderId", `{"orderId":"o5"}`],
    ["data.conversion_key", `{"conversion_key":"order:o5"}`],
    ["data.checkout_id", `{"checkout_id":"ck_9"}`],
    ["data.order_id as a padded text", `{"order_id":" o5 "}`],
  ] as const) {
    it(`${name}: the denial of the Segment place hides the order`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, hostile(data)], []), undefined);
    });
  }
  it("a member that holds a value nested deeply beside it does not hide the read of the others", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, hostile(`{"other":${deep},"order_id":"o5"}`)], []), undefined);
  });
  it("data that names another order hides nothing", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, hostile(`{"order_id":"o6"}`)], M), undefined);
  });
});
