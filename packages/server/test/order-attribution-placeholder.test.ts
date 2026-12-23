// An undecided placeholder states nothing for attribution, wherever it sits: the event's own consent, the Pixel's nested block and the batch's. It is what the Pixel sends for an event that it buffers
// before the shopper answers the banner. Sent alone or in a batch, it gives the same rows, and an order that was readable stays readable.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { api, attrs, MARKETING, setClock, startAttribution } from "./attribution-harness.ts";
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
const O: Step = { name: "O", send: () => { setClock("2026-12-06T12:00:00Z"); return a.postOrder("o5", attrs("marketing", { cid: "v1" })); } };
const event = (over: Record<string, unknown> = {}) => ({ event_id: "evt_placeholder1", event_name: "page_view", identity: { instance_id: "v1" }, occurred_at: "2026-12-06T11:30:00Z", consent: { scope: "unknown" }, ...over });
const single = (over: Record<string, unknown> = {}): Step => ({ name: "P", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: event(over) }) });
const batch = (consent: unknown, over: Record<string, unknown> = {}): Step => ({ name: "B", send: () => h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { consent, batch: [event(over)] } }) });

describe("an event's own undecided placeholder states nothing", () => {
  it("sent alone, it hides no order", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, single()], M), undefined);
  });
  it("in a batch with a decided consent, it states the batch's consent: the same rows as sent alone", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch(MARKETING)], M), undefined);
  });
  it("in a batch that denies, it states the denial", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch({ scope: "denied" })], []), undefined);
  });
  it("in a batch whose consent decided nothing, it states nothing", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch({ scope: "unknown" })], M), undefined);
  });
  it("a placeholder with Global Privacy Control lowers the statement to analytics", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, single({ consent: { scope: "unknown", gpc: true } })], [["o5", "analytics", {}]]), undefined);
  });
  it("beside a decided nested consent that denies, the nested consent decides", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, single({ context: { archway: { consent: { scope: "denied" } } } })], []), undefined);
  });
  it("beside a decided nested consent that allows, the nested consent decides", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, single({ context: { archway: { consent: { scope: "marketing" } } } })], M), undefined);
  });
  it("an explicit veto of one purpose under an undecided scope is still a decision", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, single({ consent: { scope: "unknown", ad_storage: "denied" } })], []), undefined);
  });
  it("a placeholder in the Pixel's spelling of the scope (`consent_scope`) states nothing alone, and the batch's consent in a batch that decided", async () => {
    await app(36);
    const pixel = { consent: { consent_scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown" } };
    assert.equal(await failingOrder(h.t, a.shape, [O, single(pixel)], M), undefined);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch(MARKETING, pixel)], M), undefined);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch({ scope: "denied" }, pixel)], []), undefined);
  });
  it("a returning visitor: an order with marketing consent, then a page view with a placeholder a day later", async () => {
    await app(12);
    const later: Step = { name: "P", send: () => { setClock("2026-12-07T12:00:00Z"); return h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: event({ occurred_at: "2026-12-07T10:00:00Z" }) }); } };
    assert.equal(await failingOrder(h.t, a.shape, [O, later], M), undefined);
  });
  it("beside a decided consent in the Segment place (`context.consent`), the Segment block states analytics, sent alone and in a batch", async () => {
    await app(36);
    const segment = { categoryPreferences: { Analytics: true, Advertising: false } };
    const rows = [["o5", "analytics", {}]];
    assert.equal(await failingOrder(h.t, a.shape, [O, single({ context: { consent: segment } })], rows), undefined);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch(MARKETING, { context: { consent: segment } })], rows), undefined);
    assert.equal(await failingOrder(h.t, a.shape, [O, batch({ scope: "unknown" }, { context: { consent: segment } })], rows), undefined);
  });
  it("the Segment place alone, with no consent of the event, is unchanged", async () => {
    await app(12);
    const segment = { categoryPreferences: { Analytics: true, Advertising: false } };
    assert.equal(await failingOrder(h.t, a.shape, [O, single({ consent: undefined, context: { consent: segment } })], [["o5", "analytics", {}]]), undefined);
  });
  it("a Segment block that decided nothing states nothing", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, single({ context: { consent: { categoryPreferences: {} } } })], M), undefined);
  });
});
