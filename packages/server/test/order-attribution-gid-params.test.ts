// A Shopify gid with a query or a fragment (`gid://shopify/Order/5551234568?key=1`) also names the bare id `5551234568`. The spec accepts that form, and the normalizer of a Shopify pixel checkout keeps
// the text after the last `/`, so the stored event names `5551234568?key=1`. One function reads an id for the step and for the erasure (`idForms`), so both name the bare id. Every set runs in every
// order of arrival, with and without a prune pass.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { idForms } from "../src/attribution-id.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { orderIdsOf } from "../src/order-attribution.ts";
import { api, attrs, DENIED, startAttribution } from "./attribution-harness.ts";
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

const O: Step = { name: "O", send: () => a.postOrder("5551234568", attrs("marketing", { cid: "v1" })) };
const GID = "gid://shopify/Order/5551234568?key=1";
const completed = (over: Record<string, unknown>): Record<string, unknown> => ({
  event_id: "pixel_001", event_name: "checkout_completed", occurred_at: "2026-12-06T11:30:00Z", consent: DENIED,
  data: { checkout: { order: { id: GID }, totalPrice: { amount: "42.50", currencyCode: "USD" } } }, ...over,
});
const send = (name: string, body: Record<string, unknown>): Step => ({ name, send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body }) });

describe("the one reading of an id gives the bare id of a number that carries a query or a fragment", () => {
  it("idForms", () => {
    assert.deepEqual(idForms("5551234568?key=1"), ["5551234568?key=1", "5551234568"]);
    assert.deepEqual(idForms("5551234568#frag"), ["5551234568#frag", "5551234568"]);
    assert.deepEqual(idForms(GID), [GID, "5551234568"]);
    // Nothing else changes: an id that is no number with a query keeps its one form.
    assert.deepEqual(idForms("o5"), ["o5"]);
    assert.deepEqual(idForms("#1001"), ["#1001"]);
    assert.deepEqual(idForms("abc?x=1"), ["abc?x=1"]);
    assert.deepEqual(idForms(5551234568), ["5551234568"]);
  });
  it("the order of a stored event is read as the step reads it (the erasure reads the stored ids with this function)", () => {
    assert.deepEqual(orderIdsOf({ event_id: "pixel_001", properties: { order_id: "5551234568?key=1" } }).sort(), ["5551234568", "5551234568?key=1"]);
  });
});

describe("a denied Pixel checkout that names its order by a gid with a parameter hides the order", () => {
  it("checkout_completed with consent denied and no properties", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, send("D", completed({}))], []), undefined);
  });
  it("with empty properties", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, send("D", completed({ properties: {} }))], []), undefined);
  });
  it("a gid with a fragment", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, send("D", completed({ data: { checkout: { order: { id: "gid://shopify/Order/5551234568#frag" } } } }))], []), undefined);
  });
  it("a gid of another order hides nothing", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, send("D", completed({ data: { checkout: { order: { id: "gid://shopify/Order/5551234569?key=1" } } } }))], [["5551234568", "marketing", { gclid: "g1" }]]), undefined);
  });
});

describe("the erasure of the person whose stored event names the order by a gid with a parameter hides the order", () => {
  // The stored event of a marketing Pixel checkout holds `5551234568?key=1`. The erasure deletes it and refuses the order that it names, read with the same function.
  const N = send("N", completed({ event_id: "pixel_002", consent: { scope: "marketing" }, identity: { instance_id: "v_erased" } }));
  const E: Step = { name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, { instance_id: "v_erased" }) };
  it("O, then the event, then the erasure of its visitor", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, N, E], []), undefined);
  });
});
