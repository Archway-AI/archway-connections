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


it("keeps measured zeroes distinct from omitted counts", () => {
  const zero = new Map([[a.id, { pending: 0, delivered_24h: 0 }]]);
  assert.deepEqual(deliveryFilter([a], zero, "pending"), { rows: [], pending: 0, sent: 0, missing: 0 });
  const partial = new Map([[a.id, { delivered_24h: 0 }]]);
  assert.deepEqual(deliveryFilter([a], partial, "all"), { rows: [a], pending: undefined, sent: 0, missing: 0 });
  assert.deepEqual(deliveryFilter([a], new Map([[a.id, {}]]), "sent"), {
    rows: [], pending: undefined, sent: undefined, missing: 0,
  });
});

it("retains known matches and the other filter when only one count is invalid", () => {
  for (const value of [-1, 0.5, Number.NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const rows = new Map([
      [a.id, { pending: 3, delivered_24h: 1 }],
      [b.id, { pending: value, delivered_24h: 2 }],
    ]);
    assert.deepEqual(deliveryFilter([a, b], rows, "pending"), {
      rows: [a], pending: undefined, sent: 2, missing: 0,
    });
    rows.set(b.id, { pending: 0, delivered_24h: value });
    assert.deepEqual(deliveryFilter([a, b], rows, "sent"), {
      rows: [a], pending: 1, sent: undefined, missing: 0,
    });
  }
});

it("does not coerce nulls or numeric strings in a successful JSON response", () => {
  const row = JSON.parse('{"pending":"5","delivered_24h":null}');
  const summaries = new Map([[a.id, row]]);
  for (const filter of ["pending", "sent"]) {
    assert.deepEqual(deliveryFilter([a], summaries, filter), {
      rows: [], pending: undefined, sent: undefined, missing: 0,
    });
  }
});
