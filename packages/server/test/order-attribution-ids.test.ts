// One reading of an id. An order, a checkout, a customer or a visitor that a message names has one text, whatever the form in which the message gives it (a string, a padded string, a number) and whichever
// route the message came by. The erasure reads ids the same way, so an erasure and an order meet in every order of arrival.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { erasePerson } from "../src/lifecycle.ts";
import { api, attrs, reset, startAttribution, webhook } from "./attribution-harness.ts";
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

const V = "v_id_2";
const browser = (properties: Record<string, unknown>): Step => ({
  name: "B", send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: { event_id: "browser_id_001", event_name: "page_view", occurred_at: "2026-12-06T10:59:00Z", identity: { instance_id: V }, consent: { scope: "marketing" }, properties } }),
});
const erase = (subject: Parameters<typeof erasePerson>[2]): Step => ({ name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, subject) });
/** A signed paid order sent as raw text, so that a number that a JavaScript object cannot hold (above 2^53) stays as the sender wrote it. */
const rawOrder = (idLiteral: string, extra = ""): Step => ({
  name: "O", send: () => a.post("orders/paid", `{"id":${idLiteral},"currency":"USD","totalMinor":"4250","processed_at":"2026-12-06T11:00:00Z","note_attributes":${JSON.stringify(attrs("marketing", { cid: "v_id_cart" }))}${extra}}`),
});

describe("an order id of a browser event, in every form, meets an erasure of the visitor in every order of arrival", () => {
  const forms: [string, unknown, string][] = [
    ["a padded string", "  o5  ", "o5"], ["an integer", 12345, "12345"], ["zero", 0, "0"], ["a negative integer", -5, "-5"], ["a Shopify gid", "gid://shopify/Order/777", "777"], ["a fraction", 1.5, "1.5"],
  ];
  for (const [name, value, orderId] of forms) {
    it(`${name}: the order ${orderId} is hidden in every order`, async () => {
      await app(12);
      const steps = [browser({ order_id: value }), erase({ instance_id: V }), rawOrder(JSON.stringify(orderId))];
      assert.equal(await failingOrder(h.t, a.shape, steps, []), undefined);
    });
  }
  it("a boolean is read as its text, as the match of ingest reads it: the order true is hidden in every order", async () => {
    await app(12);
    const steps = [browser({ order_id: true }), erase({ instance_id: V }), rawOrder(JSON.stringify("true"))];
    assert.equal(await failingOrder(h.t, a.shape, steps, []), undefined);
  });
});

describe("a numeric order id of a signed body names the order that a browser event names as text", () => {
  for (const [name, literal, text] of [["an integer", "12345", "12345"], ["an integer above 2^53", "9007199254740993", "9007199254740993"]] as const) {
    it(`${name}: the order is hidden in every order`, async () => {
      await app(12);
      const steps = [browser({ order_id: text }), erase({ instance_id: V }), rawOrder(literal)];
      assert.equal(await failingOrder(h.t, a.shape, steps, []), undefined);
    });
  }
});

describe("a customer id of a signed body, in every form, meets an erasure of the user in every order of arrival", () => {
  const forms: [string, string, string[]][] = [
    ["a string", `"cu_5"`, ["cu_5"]], ["a padded string", `"  cu_5 "`, ["cu_5"]], ["an integer", "12345", ["12345"]],
    // The route parses a number above 2^53 as every body is parsed, with digits lost. The order is named by the digits that the sender wrote and by the digits that the route read.
    ["an integer above 2^53, erased by the digits written", "9007199254740993", ["9007199254740993"]], ["an integer above 2^53, erased by the digits read", "9007199254740993", ["9007199254740992"]],
  ];
  for (const [name, literal, erased] of forms) {
    it(`${name}`, async () => {
      await app(8);
      const steps = [rawOrder("\"o9\"", `,"customer_id":${literal}`), erase({ user_id: erased[0]! })];
      assert.equal(await failingOrder(h.t, a.shape, steps, []), undefined);
    });
  }
  it("the same on the webhook route (a body of the shop provider under orders/create)", async () => {
    await app(8);
    const hook = await webhook(h.t, h.w);
    const body = `{"id":"o10","order_number":1,"updated_at":"2026-12-06T11:59:00Z","subtotal_price":"42.50","currency":"USD","customer_id":9007199254740993}`;
    const steps = [{ name: "W", send: () => hook("orders/create", body) }, rawOrder("\"o10\""), erase({ user_id: "9007199254740993" })];
    assert.equal(await failingOrder(h.t, a.shape, steps, []), undefined);
  });
});

describe("the reader of a number id is switched off", () => {
  it("then a number order id of a browser event is not read, and the table above notices (a switch of the tests)", async () => {
    await app(12);
    h.t.deps.attributionVariant = "ids";
    try {
      await reset(h.t);
      const steps = [browser({ order_id: 12345 }), erase({ instance_id: V }), rawOrder("\"12345\"")];
      assert.notEqual(await failingOrder(h.t, a.shape, steps, [], [false]), undefined);
    } finally { h.t.deps.attributionVariant = undefined; }
  });
});
