// An odd value at any place that the step reads (an alias of an id, an order, a conversion key, a trait) never ends the reading of the others: a denial of the visitor still hides the order, and the route
// answers as it would without the step (no 5xx). The values are shapes that no honest sender writes, so a case here shows a reader that throws or stops on its first value.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { ALIAS_PATHS } from "@archwayai/connections-spec";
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

const ODD: [string, string][] = [
  ["null", "null"], ["an empty array", "[]"], ["an empty object", "{}"], ["an array of numbers", "[1,2]"], ["a nested object", '{"a":{"b":[[]]}}'], ["an empty text", '""'], ["a blank text", '"   "'],
  ["a text with a NUL", '"a\\u0000b"'], ["a text of 10,000 characters", `"${"x".repeat(10_000)}"`], ["a text __proto__", '"__proto__"'], ["minus zero", "-0"], ["a number past the range of a double", "1e400"], ["a boolean", "true"],
  ["an array nested 200 deep", `${"[".repeat(200)}1${"]".repeat(200)}`],
];
const place = (path: readonly string[], valueText: string): string => {
  const body: Record<string, unknown> = { event_id: "denial_odd_01", event_name: "consent_updated", identity: { instance_id: "v1" }, occurred_at: "2026-12-06T11:30:00Z", consent: DENIED };
  let node = body;
  for (const key of path.slice(0, -1)) node = (node[key] ??= {}) as Record<string, unknown>;
  node[path.at(-1)!] = "__odd__";
  return JSON.stringify(body).replace('"__odd__"', valueText);
};
const O: Step = { name: "O", send: () => a.postOrder("o5", attrs("marketing", { cid: "v1" })) };
const post = (raw: string): Step => ({ name: "D", send: async () => { const r = await h.t.call("POST", "/v1/track", { key: h.w.writeKey, raw }); assert.ok(r.status < 500, `the route answered ${r.status}`); } });

const PATHS = (Object.entries(ALIAS_PATHS) as [string, readonly (readonly string[])[]][])
  .flatMap(([kind, paths]) => paths.filter((p) => p.join(".") !== "identity.instance_id").filter((p) => !(p.length === 1 && p[0] === "event_id")).map((p) => ({ kind, path: p })));

describe("an odd value at a place that the step reads does not end the reading of the others", () => {
  for (const { kind, path } of PATHS) {
    it(`${path.join(".")} (${kind})`, async () => {
      await app(ODD.length * 2 + 2);
      for (const [label, valueText] of ODD) {
        const failure = await failingOrder(h.t, a.shape, [O, post(place(path, valueText))], [], [false]);
        assert.equal(failure, undefined, `${path.join(".")} = ${label}: ${failure}`);
      }
    });
  }
});
