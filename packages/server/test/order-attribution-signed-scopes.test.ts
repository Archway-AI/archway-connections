// A signed body that states a consent that cannot be read refuses what it names: its order and checkout for good, its visitor from the time of receipt. A scope that is present and is no text (`false`, a number) cannot
// be read, as `null` and a text that is no scope cannot. A cart whose consent cannot be read refuses its visitor too, where a cart that says `denied` covers its own order only.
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

const V = "v1";
const O: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: V })) };
const M = [["o5", "marketing", { gclid: "g1" }]];

describe("a signed body whose consent_scope is no text refuses what it names", () => {
  // The body of a customer states a scope and names the visitor. Its time is 10:00, before the order at 11:00: what cannot be read takes effect at the time of receipt (12:00), so it covers the order.
  const customer = (scope: unknown, where: "archway" | "top"): Step => ({
    name: `C(${JSON.stringify(scope)})`,
    send: () => a.post("customers/create", { id: "cu1", updated_at: "2026-12-06T10:00:00Z", ...(where === "archway" ? { archway: { client_id: V, consent_scope: scope } } : { archway: { client_id: V }, consent_scope: scope }) }),
  });
  for (const [name, scope] of [["false", false], ["a number", 7], ["true", true], ["an empty text", ""], ["an object", { a: 1 }]] as const) {
    for (const where of ["archway", "top"] as const) {
      it(`${where === "archway" ? "archway.consent_scope" : "consent_scope"}: ${name}`, async () => {
        await app(8);
        assert.equal(await failingOrder(h.t, a.shape, [O, customer(scope, where)], []), undefined);
      });
    }
  }
  it("a scope that is a text that the schema reads still states it at its time (the body at 10:00 leaves the order at 11:00)", async () => {
    await app(8);
    assert.equal(await failingOrder(h.t, a.shape, [O, customer("denied", "archway")], M), undefined);
  });
});

describe("a cart whose consent cannot be read refuses its visitor too, and a cart that says denied covers its own order only", () => {
  const second = (note: unknown): Step => ({ name: "O6", send: () => a.post("orders/paid", { id: "o6", currency: "USD", totalMinor: "4250", processed_at: "2026-12-06T11:00:00Z", archway: { client_id: V }, note_attributes: note }) });
  it("a cart with __archway_consent=bogus refuses the visitor: the first order is hidden", async () => {
    await app(8);
    assert.equal(await failingOrder(h.t, a.shape, [O, second([{ name: "__archway_consent", value: "bogus" }])], []), undefined);
  });
  it("a cart with an attribute that holds no text refuses the visitor too", async () => {
    await app(8);
    assert.equal(await failingOrder(h.t, a.shape, [O, second([{ name: "__archway_cid", value: 7 }])], []), undefined);
  });
  it("a note_attributes that is no list refuses the visitor too", async () => {
    await app(8);
    assert.equal(await failingOrder(h.t, a.shape, [O, second("x")], []), undefined);
  });
  it("a cart with __archway_consent=denied hides its own order only", async () => {
    await app(8);
    assert.equal(await failingOrder(h.t, a.shape, [O, second([{ name: "__archway_consent", value: "denied" }])], M), undefined);
  });
});
