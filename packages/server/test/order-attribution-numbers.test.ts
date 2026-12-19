// Every spelling of a number is the same id. A number above 2^53 is read by different readers as the digits that the sender wrote, as the digits of the double, and as the text that JavaScript gives
// the double. An erasure of any of them, in any order of arrival, hides the order that names the number.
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

/** A paid order as the text that a sender writes, with `extra` as JSON text of more members (so that a number keeps the digits that the sender wrote). */
const body = (extra: string): string =>
  `{"id":"o5","currency":"USD","totalMinor":"4250","processed_at":"2026-12-06T11:00:00Z","note_attributes":${JSON.stringify(attrs("marketing", { cid: "v1" }))},${extra}}`;
const O = (extra: string): Step => ({ name: "O", send: async () => { const r = await a.post("orders/paid", body(extra)); assert.equal(r.status, 202, r.text); } });
const E = (who: Record<string, string>): Step => ({ name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, who) });

describe("an erasure of a user or an instance hides the order that names the same number in another spelling", () => {
  it("a customer id of 19 digits, erased as the text that JavaScript gives", async () => {
    await app(4);
    assert.equal(await failingOrder(h.t, a.shape, [E({ user_id: "1234567890123456800" }), O(`"consent_scope":"marketing","customer":{"id":1234567890123456789}`)], [], [false]), undefined);
  });
  it("a visitor of the Archway block above 2^53, erased as the digits of the double", async () => {
    await app(4);
    assert.equal(await failingOrder(h.t, a.shape, [E({ instance_id: "9007199254740992" }), O(`"archway":{"client_id":9007199254740993,"consent_scope":"marketing"}`)], [], [false]), undefined);
  });
  it("a visitor of the Archway block above 2^53, erased as the digits that the sender wrote", async () => {
    await app(4);
    assert.equal(await failingOrder(h.t, a.shape, [E({ instance_id: "9007199254740993" }), O(`"archway":{"client_id":9007199254740993,"consent_scope":"marketing"}`)], [], [false]), undefined);
  });
});

const LITERALS = ["9007199254740991", "9007199254740992", "9007199254740993", "9223372036854775807", "9223372036854775808", "1000000000000000000000", "1e21", "123456789012345678901234567890"];
/** Every text that a reader can give a number: the digits as sent, the digits of the double, and `String` of the double. */
const spellings = (literal: string): string[] => {
  const n = Number(literal);
  return [...new Set([...(/^-?\d+$/.test(literal) ? [literal] : []), ...(Number.isInteger(n) ? [BigInt(n).toString()] : []), String(n)])];
};

describe("a table of numbers around 2^53, 2^63 and 1e21", () => {
  for (const literal of LITERALS) {
    for (const [kind, member, who] of [["customer id", (l: string) => `"consent_scope":"marketing","customer_id":${l}`, "user_id"], ["visitor", (l: string) => `"archway":{"client_id":${l},"consent_scope":"marketing"}`, "instance_id"]] as const) {
      it(`${kind} ${literal}`, async () => {
        const all = spellings(literal);
        await app(2 * all.length);
        for (const text of all) {
          const failure = await failingOrder(h.t, a.shape, [E({ [who]: text }), O(member(literal))], [], [false]);
          assert.equal(failure, undefined, `erased as ${text}: ${failure}`);
        }
      });
    }
  }
});

describe("a signed denial of a visitor that is a number above 2^53 refuses the visitor in every spelling", () => {
  it("a signed customers/create with an Archway visitor of 9007199254740993 hides the orders of both spellings of the visitor", async () => {
    await app(18);
    const order = (id: string, cid: string): Step => ({ name: id, send: () => a.postOrder(id, attrs("marketing", { cid })) });
    const denial: Step = { name: "D", send: async () => { const r = await a.post("customers/create", `{"id":"u1","updated_at":"2026-12-06T11:30:00Z","archway":{"client_id":9007199254740993,"consent_scope":"denied"}}`); assert.equal(r.status, 202, r.text); } };
    assert.equal(await failingOrder(h.t, a.shape, [order("o5", "9007199254740992"), order("o6", "9007199254740993"), denial], [], [false]), undefined);
  });
});
