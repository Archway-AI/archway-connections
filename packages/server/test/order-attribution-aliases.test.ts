// The step reads every alias that the normalizer accepts, itself, with the reading of an id (a number, a padded text and a boolean are ids). The normalizer keeps only an alias whose value is a text,
// so a visitor that a message names as a number would otherwise be named by nothing.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { erasePerson } from "../src/lifecycle.ts";
import { api, attrs, DENIED, MARKETING, startAttribution } from "./attribution-harness.ts";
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

/** The value of an alias in a form, and the id that every reader takes from it. (A boolean is read as its text, which is a poison id for a person: see the last test.) */
const FORMS: [string, unknown, string][] = [["a number", 12345, "12345"], ["a padded text", "  v9  ", "v9"], ["a fraction", 1.5, "1.5"]];
const base = (over: Record<string, unknown>) => ({ event_id: "denial_alias_01", event_name: "consent_updated", consent: DENIED, occurred_at: "2026-12-06T11:30:00Z", ...over });
const send = (path: string, body: Record<string, unknown>): Step => ({ name: "M", send: () => h.t.call("POST", path, { key: h.w.writeKey, body }) });
const O = (cid: string): Step => ({ name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid })) });
const E = (who: Record<string, string>): Step => ({ name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, who) });

const INSTANCE: [string, (v: unknown) => Record<string, unknown>][] = [
  ["identity.instance_id", (v) => ({ identity: { instance_id: v } })], ["identity.anonymous_id", (v) => ({ identity: { anonymous_id: v } })], ["identity.anonymousId", (v) => ({ identity: { anonymousId: v } })],
  ["anonymousId", (v) => ({ anonymousId: v })], ["anonymous_id", (v) => ({ anonymous_id: v })], ["clientId", (v) => ({ clientId: v })], ["client_id", (v) => ({ client_id: v })], ["instance_id", (v) => ({ instance_id: v })],
];
describe("a denial that names its visitor under any alias, in any form, hides the order of that visitor", () => {
  it("a boolean is no person: `true` is a poison id, so it names nothing and the order stays (also on the other readers of the message)", async () => {
    await app(16);
    for (const [, make] of INSTANCE) assert.equal(await failingOrder(h.t, a.shape, [O("true"), send("/v1/track", base(make(true)))], [["o5", "marketing", { gclid: "g1" }]], [false]), undefined);
  });
  for (const [alias, make] of INSTANCE) {
    for (const [form, value, id] of FORMS) {
      it(`${alias} as ${form}`, async () => {
        await app(4);
        assert.equal(await failingOrder(h.t, a.shape, [O(id), send("/v1/track", base(make(value)))], [], [false]), undefined);
      });
    }
  }
  it("a visitor under two aliases: both are named", async () => {
    await app(8);
    assert.equal(await failingOrder(h.t, a.shape, [O("v1"), send("/v1/track", base({ identity: { instance_id: "v_first" }, anonymousId: "v1" }))], [], [false]), undefined);
    assert.equal(await failingOrder(h.t, a.shape, [O("v1"), send("/v1/track", base({ identity: { instance_id: "v_first" }, anonymousId: 7, clientId: "v1" }))], [], [false]), undefined);
  });
});

const USER: [string, (v: unknown) => Record<string, unknown>][] = [
  ["identity.user_id", (v) => ({ identity: { user_id: v } })], ["userId", (v) => ({ userId: v })], ["user_id", (v) => ({ user_id: v })], ["context.archway.user_id", (v) => ({ context: { archway: { user_id: v } } })],
];
describe("an erasure of a user hides the order that a message links to that user under any alias, in any form", () => {
  for (const [alias, make] of USER) {
    for (const [form, value, id] of FORMS) {
      it(`${alias} as ${form}`, async () => {
        await app(4);
        const link = send("/v1/track", base({ event_id: "evt_link_user_01", event_name: "page_view", consent: MARKETING, occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "v1" }, properties: { order_id: "o5" }, ...make(value) }));
        assert.equal(await failingOrder(h.t, a.shape, [O("v1"), link, E({ user_id: id })], [], [false]), undefined);
      });
    }
  }
});

const PREVIOUS: [string, (v: unknown) => Record<string, unknown>][] = [
  ["previousId", (v) => ({ previousId: v })], ["previous_id", (v) => ({ previous_id: v })], ["properties.previous_id", (v) => ({ properties: { order_id: "o5", previous_id: v } })],
];
describe("an erasure of the previous identity of an alias hides the order that the alias names, under any alias of the previous id, in any form", () => {
  for (const [alias, make] of PREVIOUS) {
    for (const [form, value, id] of FORMS) {
      it(`${alias} as ${form}`, async () => {
        await app(4);
        const link = send("/v1/alias", { event_id: "alias_0001", userId: "new1", consent: MARKETING, properties: { order_id: "o5" }, ...make(value) });
        assert.equal(await failingOrder(h.t, a.shape, [O("v1"), link, E({ instance_id: id })], [], [false]), undefined);
      });
    }
  }
});

describe("an order that a message names under any alias of the order or of the event", () => {
  it("properties.orderId as a number", async () => {
    await app(4);
    const link = send("/v1/track", base({ event_id: "evt_order_alias1", consent: DENIED, identity: { instance_id: "v7" }, properties: { orderId: 5 } }));
    assert.equal(await failingOrder(h.t, a.shape, [{ name: "O", send: () => a.postOrder("5", attrs("marketing", { cid: "v1" })) }, link], [], [false]), undefined);
  });
  for (const field of ["id", "messageId"] as const) {
    it(`the event id of the purchase under ${field}, beside another event_id`, async () => {
      await app(4);
      const link = send("/v1/track", base({ event_id: "evt_other_name", [field]: "purchase_o5", consent: DENIED, identity: { instance_id: "v7" } }));
      assert.equal(await failingOrder(h.t, a.shape, [O("v1"), link], [], [false]), undefined);
    });
  }
});

describe("an alias that gives its previous identity under `data` refuses that visitor, as under `properties`", () => {
  it("without the previous identity in the keys of the step, the refusal of that visitor is missed (a switch of the tests)", async () => {
    await app(4);
    h.t.deps.attributionVariant = "guardkeys";
    try { assert.notEqual(await failingOrder(h.t, a.shape, [O("v1"), send("/v1/track", base({ event_id: "denial_alias_03", type: "alias", event_name: "alias", identity: { user_id: "buyer_42" }, data: { previous_id: "v1" } }))], [], [false]), undefined); } finally { h.t.deps.attributionVariant = undefined; }
  });
  const alias = (place: "data" | "properties") => send("/v1/track", base({ event_id: "denial_alias_02", type: "alias", event_name: "alias", identity: { user_id: "buyer_42" }, [place]: { previous_id: "v1" } }));
  for (const place of ["properties", "data"] as const) {
    it(`previous_id under ${place}`, async () => {
      await app(12);
      assert.equal(await failingOrder(h.t, a.shape, [O("v1"), alias(place)], []), undefined);
    });
  }
});
