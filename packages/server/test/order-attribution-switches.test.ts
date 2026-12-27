// Each rule of the step, switched off once, is noticed by a case of its own. A switch is a test-only value of `deps.attributionVariant` that brings back the reading that the rule replaced;
// the case that the rule was written for must then give other rows than it gives with the rule.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { erasePerson } from "../src/lifecycle.ts";
import type { Deps } from "../src/deps.ts";
import { api, attrs, DENIED, MARKETING, setClock, startAttribution } from "./attribution-harness.ts";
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

type Switch = NonNullable<Deps["attributionVariant"]>;
/** Runs a case with a rule switched off, and gives the description of the first order of arrival that gives other rows than `expected`. The rule is on again afterwards. */
async function withSwitch(sw: Switch, steps: () => Step[], expected: unknown[], prunes: readonly boolean[] = [false]): Promise<string | undefined> {
  h.t.deps.attributionVariant = sw;
  try { return await failingOrder(h.t, a.shape, steps(), expected, prunes); } finally { delete h.t.deps.attributionVariant; }
}

const O = (cid = "v1", id = "o5"): Step => ({ name: `O${id}`, send: () => { setClock("2026-12-06T12:00:00Z"); return a.postOrder(id, attrs("marketing", { cid })); } });
const track = (name: string, body: Record<string, unknown>): Step => ({ name, send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body }) });
const raw = (name: string, text: string): Step => ({ name, send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, raw: text }) });
const D = (over: Record<string, unknown> = {}) => ({ event_id: "denial_sw_01", event_name: "consent_updated", identity: { instance_id: "v1" }, occurred_at: "2026-12-06T10:00:00Z", consent: DENIED, ...over });

describe("each rule switched off once is noticed", () => {
  it("a message is known by everything its statement is computed from: with the event id as its only name, a denial and the same denial with another consent are one message", async () => {
    await app(12);
    assert.ok(await withSwitch("untimed", () => [O(), track("D", D()), track("D7", D({ consent: 7 }))], [], [false]));
  });
  it("a message names every order that any reader takes from it: with one name, the other order stays readable", async () => {
    await app(12);
    const T = { event_id: "purchase_o5", event_name: "page_view", identity: { instance_id: "v2" }, occurred_at: "2026-12-06T10:00:00Z", consent: DENIED, properties: { order_id: "other" } };
    assert.ok(await withSwitch("onename", () => [O("v9", "other"), O("v9", "o5"), track("T", T)], []));
  });
  it("every spelling of a number is one id: with the digits as sent alone, the erasure of the digits of the double does not reach the order", async () => {
    await app(4);
    const body = `{"id":"o5","currency":"USD","totalMinor":"4250","processed_at":"2026-12-06T11:00:00Z","note_attributes":${JSON.stringify(attrs("marketing", { cid: "v1" }))},"consent_scope":"marketing","customer":{"id":1234567890123456789}}`;
    const order: Step = { name: "O", send: async () => { const r = await a.post("orders/paid", body); assert.equal(r.status, 202, r.text); } };
    const erase: Step = { name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, { user_id: "1234567890123456800" }) };
    assert.ok(await withSwitch("numbers", () => [erase, order], []));
  });
  it("a message that the full parse cannot finish is still read: with one try around every reading, a value nested 9,000 deep states nothing", async () => {
    await app(12);
    const deep = `${"[".repeat(9000)}0${"]".repeat(9000)}`;
    const text = JSON.stringify(D({ properties: { deep: "__deep__" } })).replace('"__deep__"', deep);
    assert.ok(await withSwitch("throws", () => [O(), raw("D", text)], []));
  });
  it("a time that cannot be read is the time of receipt with no correction: corrected again by the sent time, the denial takes effect two hours late", async () => {
    await app(12);
    const D2 = D({ occurred_at: "bad", sent_at: "2026-12-06T14:00:00Z", occurred_at_note: undefined });
    assert.ok(await withSwitch("doublecorrect", () => [O(), track("D", D2)], []));
  });
  it("the step reads every alias itself: with the normalizer alone, a visitor that a message names as a number names nothing", async () => {
    await app(12);
    assert.ok(await withSwitch("aliases", () => [O("12345"), track("D", D({ identity: undefined, anonymousId: 12345 }))], []));
  });
  it("an undecided placeholder states nothing: read as a refusal, it hides the order", async () => {
    await app(12);
    const P = { event_id: "evt_sw_p1", event_name: "page_view", identity: { instance_id: "v1" }, occurred_at: "2026-12-06T11:30:00Z", consent: { scope: "unknown" } };
    assert.ok(await withSwitch("placeholder", () => [O(), track("P", P)], [["o5", "marketing", { gclid: "g1" }]]));
    // the same case with the rule on gives the rows that it expects
    assert.equal(await failingOrder(h.t, a.shape, [O(), track("P", P)], [["o5", "marketing", { gclid: "g1" }]], [false]), undefined);
  });
  it("a decided consent is no placeholder: the case above sends the consent that decided, and the order stays", async () => {
    await app(12);
    const P = { event_id: "evt_sw_p2", event_name: "page_view", identity: { instance_id: "v1" }, occurred_at: "2026-12-06T11:30:00Z", consent: MARKETING };
    assert.equal(await failingOrder(h.t, a.shape, [O(), track("P", P)], [["o5", "marketing", { gclid: "g1" }]], [false]), undefined);
  });
});
