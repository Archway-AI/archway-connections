// A message that the full parse cannot finish is still read. A value nested 9,000 deep makes the full parse (and the stable serialization of the message) throw, and the step must not read it as no message:
// the denial that it holds hides the order whatever the order of arrival.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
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

const DEEP = `${"[".repeat(9000)}0${"]".repeat(9000)}`;
const MARK = "__deep__";
/** The text of a body whose member `MARK` is replaced by the deep value. */
const withDeep = (body: unknown): string => JSON.stringify(body).replace(`"${MARK}"`, DEEP);
const D = (over: Record<string, unknown> = {}) => ({ event_id: "denial_deep_01", event_name: "consent_updated", identity: { instance_id: "v1" }, occurred_at: "2026-12-06T11:30:00Z", consent: DENIED, ...over });
const O: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" })) };
const post = (path: string, raw: string): Step => ({ name: "D", send: () => h.t.call("POST", path, { key: h.w.writeKey, raw }) });

describe("a message that holds a value nested 9,000 deep still states its denial", () => {
  for (const [where, body, path] of [
    ["properties", D({ properties: { deep: MARK } }), "/v1/track"],
    ["context", D({ context: { deep: MARK } }), "/v1/track"],
    ["traits", D({ traits: { deep: MARK } }), "/v1/track"],
    ["identity", D({ identity: { instance_id: "v1", deep: MARK } }), "/v1/track"],
    ["an element of a batch", { batch: [D({ properties: { deep: MARK } })] }, "/v1/b"],
    ["the second element of a batch", { batch: [D({ event_id: "denial_deep_00", identity: { instance_id: "other" } }), D({ properties: { deep: MARK } })] }, "/v1/b"],
  ] as [string, unknown, string][]) {
    it(where, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, post(path, withDeep(body))], []), undefined);
    });
  }
  it("the same deep message sent twice is one message, and still hides the order", async () => {
    await app(12);
    const raw = withDeep(D({ properties: { deep: MARK } }));
    assert.equal(await failingOrder(h.t, a.shape, [O, post("/v1/track", raw), post("/v1/track", raw)], []), undefined);
  });
});

describe("a signed body that holds a value nested 9,000 deep still states what it states", () => {
  const refund = (extra: string): Step => ({
    name: "R",
    send: () => a.post("refunds/create", `{"id":"r1","order_id":"o5","currency":"USD","processed_at":"2026-12-06T11:30:00Z","archway":{"consent_scope":"denied"},"x":${extra}}`),
  });
  it("a denial of its own consent, with the deep value in a member that nothing reads", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, refund(DEEP)], []), undefined);
  });
  it("the same body without the deep value gives the same rows", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, refund("1")], []), undefined);
  });
});
