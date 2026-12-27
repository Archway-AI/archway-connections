// A message that names a visitor and states a withdrawal is read whatever else in it is wrong. Attribution validates only the fields that it reads.
// Every field of the envelope, of the context and of the properties holds a value that fails validation, beside a denial of the visitor of an order: the order must be hidden in both orders of arrival.
// A part that attribution reads and cannot read (a consent) refuses what the message names.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { api, attrs, DENIED, reset, startAttribution } from "./attribution-harness.ts";
import { failingOrder } from "./attribution-arrival.ts";
import type { Step } from "./attribution-arrival.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
let posts = 0;
/** The engine limits the posts of a shop per minute and the clock is fixed, so a long table gets a new app now and then. */
const app = async (cost: number) => {
  if (!h || posts + cost > 90) { await h?.t.drop(); h = await startAttribution(); a = api(h.t, h.w); posts = 0; }
  posts += cost;
};
after(async () => { await h?.t.drop(); });

const V = "v_field_1";
const denial = (over: Record<string, unknown> = {}) => ({ event_id: "denial_field_01", event_name: "consent_updated", identity: { instance_id: V }, consent: DENIED, occurred_at: "2026-12-06T11:30:00Z", ...over });
const sendDenial = (body: Record<string, unknown>) => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body });
const steps = (body: Record<string, unknown>): Step[] => [
  { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: V })) },
  { name: "D", send: () => sendDenial(body) },
];

describe("a denial of the visitor of an order is read whatever a field of it holds that attribution does not read", () => {
  for (const [name, field] of [["environment", "environment"], ["source", "source"], ["protocol_version", "protocol_version"]] as const) {
    it(`an invalid ${name}`, async () => {
      await app(10);
      assert.equal(await failingOrder(h.t, a.shape, steps(denial({ [field]: field === "protocol_version" ? "archway.event.v9" : field === "source" ? "kiosk" : "staging" })), []), undefined);
    });
  }
});

const BAD: [string, unknown][] = [["a number", 5], ["an object", { a: 1 }], ["an empty string", ""], ["null", null], ["a string that is no valid value", "not a valid value"]];
const TOP = ["protocol_version", "event_id", "type", "event_name", "occurred_at", "sent_at", "source", "environment", "build", "traits", "context", "integrations", "properties", "segment_event", "tenant_id", "consent"];
const CONTEXT = ["page_url", "page_path", "title", "referrer", "referrer_origin", "user_agent", "ip", "locale", "timezone", "campaign", "touch", "click_ids", "device", "library"];
const NESTED: [string, string][] = [["campaign", "source"], ["campaign", "ad_id"], ["campaign", "utm_id"], ["click_ids", "gclid"], ["device", "platform"], ["device", "push_permission"], ["library", "name"]];
const PROPERTIES = ["title", "value_minor", "currency", "items", "coupon", "order_id", "checkout_id", "previous_id", "reason", "consent"];

const fieldCases: { name: string; make: (value: unknown) => Record<string, unknown> }[] = [
  ...TOP.map((f) => ({ name: `envelope field ${f}`, make: (v: unknown) => denial({ [f]: v }) })),
  ...CONTEXT.map((f) => ({ name: `context.${f}`, make: (v: unknown) => denial({ context: { [f]: v } }) })),
  ...NESTED.map(([f, g]) => ({ name: `context.${f}.${g}`, make: (v: unknown) => denial({ context: { [f]: { [g]: v } } }) })),
  ...PROPERTIES.map((f) => ({ name: `properties.${f}`, make: (v: unknown) => denial({ properties: { [f]: v } }) })),
];

describe("each field of the envelope, the context and the properties, with an invalid value, beside a denial of the visitor of an order", () => {
  for (const c of fieldCases) {
    it(`${c.name}: the order is hidden in both orders of arrival`, async () => {
      await app(BAD.length * 2);
      for (const [label, value] of BAD) {
        const failure = await failingOrder(h.t, a.shape, steps(c.make(value)), [], [false]);
        assert.equal(failure, undefined, `${c.name} = ${label}: ${failure}`);
      }
    });
  }
});

describe("a consent that is present and cannot be read refuses what the message names", () => {
  // The consent of the message cannot be read, so it states nothing that can be trusted: the order that it names, and the visitor from the time it was received, are refused.
  const unreadable: [string, Record<string, unknown>][] = [
    ["a consent that is a number", { consent: 5 }],
    ["a consent with a scope that is not one", { consent: { scope: "bogus" } }],
    ["a consent whose scope is an object", { consent: { scope: { a: 1 } } }],
    ["a nested consent of the Pixel that is not one", { consent: undefined, context: { archway: { consent: { scope: "bogus" } } } }],
    ["a nested consent of the Pixel that is a number", { consent: undefined, context: { archway: { consent: 7 } } }],
  ];
  for (const [name, over] of unreadable) {
    it(`${name}, in a message that names the visitor of the order`, async () => {
      await app(4);
      const body = denial({ ...over, event_name: "page_view" });
      assert.equal(await failingOrder(h.t, a.shape, steps(body), []), undefined);
    });
  }
  it("a message that names nothing states nothing, whatever its consent", async () => {
    await app(2);
    await reset(h.t);
    await a.postOrder("o6", attrs("marketing", { cid: "v_other" }));
    await sendDenial(denial({ identity: {}, consent: { scope: "bogus" } }));
    assert.deepEqual(await a.shape(), [["o6", "marketing", { gclid: "g1" }]]);
  });
  it("a batch whose consent cannot be read refuses what each of its events names", async () => {
    await app(4);
    const send = () => h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { consent: { scope: "bogus" }, events: [{ event_id: "page_field_001", event_name: "page_view", occurred_at: "2026-12-06T11:30:00Z", identity: { instance_id: V } }] } });
    assert.equal(await failingOrder(h.t, a.shape, [{ name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: V })) }, { name: "B", send }], []), undefined);
  });
});

describe("the same sets with the projection of the old reading", () => {
  it("lose the denial of the field table (a switch of the tests)", async () => {
    await app(10);
    h.t.deps.attributionVariant = "projection";
    try {
      assert.notEqual(await failingOrder(h.t, a.shape, steps(denial({ environment: "staging" })), [], [false]), undefined, "the break must be noticed");
    } finally { h.t.deps.attributionVariant = undefined; }
  });
  it("and the unreadable consent (a switch of the tests)", async () => {
    await app(10);
    h.t.deps.attributionVariant = "unreadable";
    try {
      assert.notEqual(await failingOrder(h.t, a.shape, steps(denial({ consent: { scope: "bogus" }, event_name: "page_view" })), [], [false]), undefined, "the break must be noticed");
    } finally { h.t.deps.attributionVariant = undefined; }
  });
});
