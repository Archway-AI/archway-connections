// KNOWN LIMIT (docs/engine-source.md, "Known limits", "a key does not lead to another key"). This test states today's result so that a later change of it is seen; it does not say that the result is right.
//
// Order A has marketing consent for the visitor v1. A browser purchase B names v1. A signed purchase B then denies consent and names no visitor. Ingest gives that signed event the visitor of the browser
// purchase (it inherits the instance of the stored event of the same order) and records a withdrawal for v1. The step reads the signed body as it was sent: it names no visitor, so it refuses the order B
// for good and states no refusal of v1. Order A stays readable, in either order of arrival. Closing it needs one more hop in the view (an order's reach would have to follow the visitor that ingest inherited),
// which is a change of the design and of the cost of every read.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { api, attrs, CID, MARKETING, reset, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

describe("known limit: a withdrawal that ingest inherits from the browser purchase of the same order is not a refusal of the visitor", () => {
  const A = () => a.postOrder("lim_a", attrs("marketing", { cid: CID }));
  const browser = () => a.track(a.browserPurchase("lim_b", MARKETING));
  const signedDenied = () => a.postOrder("lim_b", undefined, { archway: { consent_scope: "denied" } });
  it("A, the browser purchase B, the signed purchase B that denies: B is refused, A stays readable (today's result)", async () => {
    await A(); await browser(); await signedDenied();
    // Ingest recorded the withdrawal of the visitor of the browser purchase for the signed event: this is the statement that the step does not read.
    const recorded = await h.t.deps.db.execute<{ scope: string }>(sql`select scope from consent_withdrawals where person_key = ${`iid:${CID}`}`);
    assert.deepEqual(recorded.rows.map((r) => r.scope), ["denied"]);
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["lim_a"]);
  });
  it("the browser purchase B, the signed purchase B that denies, then A: A stays readable too (today's result)", async () => {
    await browser(); await signedDenied(); await A();
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["lim_a"]);
  });
  it("a signed purchase B that denies and names the visitor itself (archway.client_id) refuses A: the design refuses the visitor that a statement names", async () => {
    await A(); await browser();
    await a.postOrder("lim_b", undefined, { archway: { consent_scope: "denied", client_id: CID } });
    assert.deepEqual((await a.read()).map((r) => r.order_id), []);
  });
});
