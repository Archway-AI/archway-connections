// An alias event names the identity that it replaces (`previous_id`), and ingest guards that key as it guards the others. The step links it too: an erasure of the previous identity reaches the order
// that the alias event names, whenever the alias event arrives, also when its body fails the full parse.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { erasePerson } from "../src/lifecycle.ts";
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
const eraseOld = (who: "instance_id" | "user_id" = "instance_id"): Step => ({ name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, { [who]: "old1" }) });
const alias = (over: Record<string, unknown> = {}): Step => ({
  name: "A", send: () => h.t.call("POST", "/v1/alias", { key: h.w.writeKey, body: { event_id: "alias_0001", previousId: "old1", userId: "new1", consent: { scope: "marketing" }, properties: { order_id: "o5" }, ...over } }),
});

describe("an alias event links the previous identity to the order that it names", () => {
  it("an erasure of the previous instance, in every order of arrival", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, eraseOld(), alias()], []), undefined);
  });
  it("an erasure of the previous user, in every order of arrival", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, eraseOld("user_id"), alias()], []), undefined);
  });
  it("the previous id as `previous_id` in the properties", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, eraseOld(), alias({ previousId: undefined, properties: { order_id: "o5", previous_id: "old1" } })], []), undefined);
  });
  it("an alias event that fails the full parse is read from what attribution reads of it", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, eraseOld(), alias({ context: { title: 123 }, environment: "staging" })], []), undefined);
  });
  it("a consent below analytics does not hide that the alias names the previous identity", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, eraseOld(), alias({ consent: { scope: "denied" } })], []), undefined);
  });
  it("without the previous identity in the keys of the step, the set is noticed (a switch of the tests)", async () => {
    await app(12);
    h.t.deps.attributionVariant = "guardkeys";
    try { assert.notEqual(await failingOrder(h.t, a.shape, [O, eraseOld(), alias()], [], [false]), undefined); } finally { h.t.deps.attributionVariant = undefined; }
  });
});
