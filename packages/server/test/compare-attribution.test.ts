import assert from "node:assert/strict";
import { test } from "node:test";
import { compareAttribution } from "../src/admin/compare-attribution.ts";

const window = {
  workspace_id: "11000000-0000-4000-8000-000000000002",
  from: "2026-01-01T00:00:00Z", to: "2026-12-31T00:00:00Z", next_cursor: null,
};
const row = {
  order_id: "order-private", visitor_id: "person-private", consent_scope: "marketing",
  ordered_at: "2026-02-01T12:00:00Z", received_at: "2026-02-01T12:00:01Z",
  touches: [{ source: "private" }], click_ids: { a: "private" },
};
const snapshot = { ...window, rows: [row] };
test("a matching capture can have a different receipt time. Only totals leave the comparator", () => {
  const r = compareAttribution(snapshot, { ...window, rows: [{ ...row, received_at: "2026-02-03T00:00:00Z" }] });
  assert.equal(r.agreed, 1);
  assert.equal(r.held, 0);
  assert.equal(r.status, "matched");
  assert.doesNotMatch(JSON.stringify(r), /private|11000000/);
});
test("the same number of orders can conceal a replacement, changed consent, identity, click, time or touch", () => {
  const swapped = compareAttribution(snapshot, { ...window, rows: [{ ...row, order_id: "other" }] });
  assert.equal(swapped.held, 2);
  assert.equal(swapped.liveOnly, 1);
  assert.equal(swapped.backfillOnly, 1);
  for (const change of [{ consent_scope: "analytics" }, { visitor_id: null }, { click_ids: {} }, { touches: [] }, { ordered_at: window.from }]) {
    const r = compareAttribution(snapshot, { ...window, rows: [{ ...row, ...change }] });
    assert.equal(r.status, "hold");
    assert.equal(r.held, 1);
    assert.equal(r.agreed, 0);
    assert.equal(r.different, 1);
  }
});
test("partial, invalid, duplicate and mismatched snapshots never pass. Two empty views are inconclusive", () => {
  for (const change of [{ next_cursor: "more" }, { workspace_id: "11000000-0000-4000-8000-000000000003" },
    { from: row.ordered_at }, { rows: [row, row] }, { rows: [{ ...row, consent_scope: "invalid" }] },
    { rows: [{ ...row, touches: [null] }] }, { rows: [{ ...row, received_at: window.to }] }]) {
    assert.throws(() => compareAttribution(snapshot, { ...snapshot, ...change }));
  }
  const empty = { ...window, rows: [] };
  assert.equal(compareAttribution(empty, empty).status, "empty");
});
