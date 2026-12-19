// A message whose time cannot be read takes effect at the time of receipt, exactly, and is not corrected again by the time that its sender sent it.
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

const O: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" })) };
const D = (over: Record<string, unknown> = {}): Step => ({
  name: "D", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: { event_id: "denial_time_01", event_name: "consent_updated", identity: { instance_id: "v1" }, consent: DENIED, occurred_at: "2026-12-06T11:30:00Z", ...over } }),
});

describe("a time that cannot be read is the time of receipt, with no correction", () => {
  it("an unreadable occurred_at beside a sent_at two hours late", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "bad", sent_at: "2026-12-06T14:00:00Z" })], []), undefined);
  });
  it("an unreadable occurred_at beside a sent_at two hours early", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "bad", sent_at: "2026-12-06T10:00:00Z" })], []), undefined);
  });
  it("an unreadable sent_at beside a valid occurred_at before the order", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "2026-12-06T10:00:00Z", sent_at: "bad" })], []), undefined);
  });
  it("both unreadable", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "bad", sent_at: "worse" })], []), undefined);
  });
  it("a time that Date.parse reads and the schema does not", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "12", sent_at: "2026-12-06T14:00:00Z" })], []), undefined);
  });
  it("an unreadable batch sentAt", async () => {
    await app(12);
    const batch: Step = { name: "D", send: () => h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { sentAt: "bad", batch: [{ event_id: "denial_time_02", event_name: "consent_updated", identity: { instance_id: "v1" }, consent: DENIED, occurred_at: "2026-12-06T10:00:00Z" }] } }) };
    assert.equal(await failingOrder(h.t, a.shape, [O, batch], []), undefined);
  });
  it("readable times are still corrected by the sender's clock", async () => {
    await app(12);
    // Sent two hours late by the sender's clock: the denial took effect at 09:30, before the order, so the order stays.
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "2026-12-06T11:30:00Z", sent_at: "2026-12-06T14:00:00Z" })], [["o5", "marketing", { gclid: "g1" }]]), undefined);
  });
});

describe("a message with a time place that is present and is not a time takes effect at the time of receipt, exactly", () => {
  const PLACES = ["occurred_at", "timestamp", "originalTimestamp", "sent_at", "sentAt"] as const;
  const without = (place: string) => (place === "occurred_at" ? {} : { occurred_at: "2026-12-06T10:00:00Z" });
  for (const place of PLACES) {
    it(`${place}: 7 beside a sent_at two hours late, or a time that stands`, async () => {
      await app(12);
      // The denial says 10:00 (or, for occurred_at, nothing) and the order is at 11:00: a time that cannot be read is the time of receipt (12:00), so the order is hidden.
      const late = place === "sent_at" ? {} : { sent_at: "2026-12-06T14:00:00Z" };
      assert.equal(await failingOrder(h.t, a.shape, [O, D({ ...without(place), ...late, [place]: 7 })], []), undefined);
    });
    it(`${place}: a valid time under this alias is unchanged`, async () => {
      await app(12);
      const valid = place === "occurred_at" || place === "timestamp" || place === "originalTimestamp" ? { [place]: "2026-12-06T10:00:00Z" } : { occurred_at: "2026-12-06T10:00:00Z", [place]: "2026-12-06T12:00:00Z" };
      assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: undefined, ...valid })], [["o5", "marketing", { gclid: "g1" }]]), undefined);
    });
  }
  it("a place that holds null is present and holds no time: the message takes effect at the time of receipt", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: null, sent_at: "2026-12-06T14:00:00Z" })], []), undefined);
  });
  it("no time place at all beside a sent_at two hours late: the message takes effect at the time of receipt, with no correction", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: undefined, sent_at: "2026-12-06T14:00:00Z" })], []), undefined);
  });
  it("a batch sentAt that is a number: the events take effect at the time of receipt", async () => {
    await app(12);
    const batch: Step = { name: "D", send: () => h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { sentAt: 7, batch: [{ event_id: "denial_time_03", event_name: "consent_updated", identity: { instance_id: "v1" }, consent: DENIED, occurred_at: "2026-12-06T10:00:00Z" }] } }) };
    assert.equal(await failingOrder(h.t, a.shape, [O, batch], []), undefined);
  });
});

describe("a padded time is no time that the schema reads: the message takes effect at the time of receipt", () => {
  it("a padded occurred_at before the order, in every order of arrival", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: " 2026-12-06T10:00:00Z " })], []), undefined);
  });
  it("a padded occurred_at beside a sent_at two hours late", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: " 2026-12-06T10:00:00Z", sent_at: "2026-12-06T14:00:00Z" })], []), undefined);
  });
  it("a valid occurred_at beside a padded sent_at", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "2026-12-06T10:00:00Z", sent_at: "2026-12-06T10:00:00Z\n" })], []), undefined);
  });
  it("a padded batch sentAt", async () => {
    await app(12);
    const batch: Step = { name: "D", send: () => h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { sentAt: " 2026-12-06T10:00:00Z", batch: [{ event_id: "denial_time_04", event_name: "consent_updated", identity: { instance_id: "v1" }, consent: DENIED, occurred_at: "2026-12-06T10:00:00Z" }] } }) };
    assert.equal(await failingOrder(h.t, a.shape, [O, batch], []), undefined);
  });
  it("a time that stands without padding is unchanged", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "2026-12-06T10:00:00Z" })], [["o5", "marketing", { gclid: "g1" }]]), undefined);
  });
});

describe("a dated refusal covers an order of the same millisecond", () => {
  // The order is at 11:00:00.000. Times are kept in milliseconds, so a withdrawal that the sender dates a fraction of a millisecond after it is stored at the order's millisecond.
  const M = [["o5", "marketing", { gclid: "g1" }]];
  it("a withdrawal dated 0.9 ms after the order hides it, in every order of arrival and with a prune pass", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "2026-12-06T11:00:00.000900Z" })], []), undefined);
  });
  it("a withdrawal dated at the order's own millisecond hides it", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "2026-12-06T11:00:00.000Z" })], []), undefined);
  });
  it("a withdrawal dated one millisecond after the order hides it", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "2026-12-06T11:00:00.001Z" })], []), undefined);
  });
  it("a withdrawal dated one millisecond before the order leaves it readable, also with a prune pass", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, D({ occurred_at: "2026-12-06T10:59:59.999Z" })], M), undefined);
  });
  it("a withdrawal of analytics at the order's millisecond takes its click ids and leaves the order", async () => {
    await app(12);
    const analytics: Step = { name: "D", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: { event_id: "denial_time_05", event_name: "consent_updated", identity: { instance_id: "v1" }, consent: { scope: "analytics" }, occurred_at: "2026-12-06T11:00:00.000Z" } }) };
    assert.equal(await failingOrder(h.t, a.shape, [O, analytics], [["o5", "analytics", {}]]), undefined);
  });
});

describe("a signed checkout takes effect at the time that its mapper gives the event", () => {
  const checkout = (over: Record<string, unknown> = {}): Step => ({
    name: "C", send: () => a.post("checkouts/abandoned", { cartId: "cart_9", checkoutId: "ck_9", created_at: "2026-12-06T10:00:00Z", lastActivityAt: "2026-12-06T11:30:00Z", archway: { client_id: "v1", consent_scope: "denied" }, ...over }),
  });
  it("lastActivityAt after the order: the denial takes effect then, not at created_at", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, checkout()], []), undefined);
  });
  it("lastActivityAt before the order: the denial does not hide it", async () => {
    await app(12);
    assert.equal(await failingOrder(h.t, a.shape, [O, checkout({ created_at: "2026-12-06T11:45:00Z", lastActivityAt: "2026-12-06T10:30:00Z" })], [["o5", "marketing", { gclid: "g1" }]]), undefined);
  });
  for (const [name, value] of [["a text that is no time", "yesterday"], ["a number", 7]] as const) {
    it(`lastActivityAt that is ${name}: the denial takes effect at the time of receipt`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O, checkout({ lastActivityAt: value })], []), undefined);
    });
  }
});
