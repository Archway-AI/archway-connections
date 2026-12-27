// The engine route takes the allowance of the shop directly after the signature is checked, before its step, as `main` does. Two posts that overlap at the limit of the shop take their slots in the order
// in which they were authenticated, so the answers come in the order of the requests: the first is admitted and the second is refused. The step of the first post runs after its slot is taken, and its
// own answer is the answer of the route without the step.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { api, attrs, reset, setClock, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
before(async () => { h = await startAttribution(); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); setClock("2026-12-06T12:00:00Z"); });

describe("two signed posts that overlap at the limit of the shop", () => {
  it("599 of 600 slots used: a signed orders/paid that is held in its step, then a signed products/update: [200, 429], as on main", async () => {
    // The shop of the workspace `other`: the allowance of a shop lasts for the minute, and the clock of the tests does not move.
    const shop = api(h.t, h.other);
    for (let i = 0; i < 599; i++) assert.equal((await shop.post("products/update", { id: i })).status, 200);
    let reached!: () => void;
    const inStep = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    // The first post is held inside its step, after its refusals are written. The second post runs while it is held.
    h.t.deps.attributionAfterRefusals = async () => { if (!first) return; first = false; reached(); await held; };
    try {
      const one = shop.post("orders/paid", shop.order("o5", undefined, { total_price: "2.00", archway: { consent_scope: "denied" } }));
      await inStep;
      const two = await shop.post("products/update", {});
      release();
      const a = await one;
      assert.deepEqual([a.status, two.status], [200, 429], `${a.text} / ${two.text}`);
    } finally { h.t.deps.attributionAfterRefusals = undefined; release(); }
  });

  it("a held post that is admitted still stores what its body states: the denial of its cart hides the order", async () => {
    // Another minute: the pre-authentication allowance of the test client (1,200 a minute) is shared by every post of the file.
    setClock("2026-12-06T12:02:00Z");
    const shop = api(h.t, h.mk);
    await shop.postOrder("slot_e1", attrs("marketing", { cid: "v_slot_e" }));
    for (let i = 0; i < 598; i++) assert.equal((await shop.post("products/update", { id: i })).status, 200);
    let reached!: () => void;
    const inStep = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    h.t.deps.attributionAfterRefusals = async () => { if (!first) return; first = false; reached(); await held; };
    try {
      const one = shop.post("orders/paid", shop.order("slot_e1", attrs("denied", { cid: "v_slot_e" })));
      await inStep;
      const two = await shop.post("products/update", {});
      release();
      const a = await one;
      assert.equal(a.status, 202, a.text);
      assert.equal(two.status, 429, two.text);
      assert.deepEqual((await shop.read()).map((r) => r.order_id), []);
    } finally { h.t.deps.attributionAfterRefusals = undefined; release(); }
  });
});
