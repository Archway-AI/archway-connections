import assert from "node:assert/strict";
import { it } from "node:test";
import { deliveryFilter } from "../src/app/destinations/delivery-filter.ts";

const a = { id: "a" };
const b = { id: "b" };
const summaries = new Map([
  ["a", { ...a, pending: 7, delivered_24h: 4 }],
  ["b", { ...b, pending: 0, delivered_24h: 1 }],
]);

it("counts destinations for the current selection, never individual deliveries", () => {
  assert.deepEqual(deliveryFilter([], summaries, "pending"), { rows: [], pending: 0, sent: 0, missing: 0 });
  assert.deepEqual(deliveryFilter([a, b], summaries, "pending"), { rows: [a], pending: 1, sent: 2, missing: 0 });
  assert.deepEqual(deliveryFilter([b], summaries, "sent"), { rows: [b], pending: 0, sent: 1, missing: 0 });
});

it("preserves unmeasured destinations in All and withholds incomplete counts", () => {
  const rows = [a, { id: "unknown" }];
  assert.deepEqual(deliveryFilter(rows, summaries, "all"), { rows, pending: undefined, sent: undefined, missing: 1 });
  assert.deepEqual(deliveryFilter(rows, summaries, "sent").rows, [a]);
});
