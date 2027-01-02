import assert from "node:assert/strict";
import { test } from "node:test";
import { currentQueue, deliveryQueueQuery, queueLimitNotice, queueRows } from "../src/lib/delivery-queue.ts";

test("a changed workspace, destination or filter hides previous rows and errors immediately", () => {
  const selection = { workspaceId: "alpha", destination: "demo", status: "pending" };
  for (const result of [{ ...selection, rows: ["old"] }, { ...selection, error: "unavailable" }]) {
    assert.equal(currentQueue(result, selection), result);
    assert.equal(currentQueue(result, { ...selection, workspaceId: null }), null);
    assert.equal(currentQueue(result, { ...selection, destination: "other" }), null);
    assert.equal(currentQueue(result, { ...selection, status: "failed" }), null);
  }
  assert.equal(currentQueue(null, selection), null);
});

test("Waiting requests pending and in-progress deliveries for the selected destination", () => {
  const query = deliveryQueueQuery("pending", "demo&test");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(query.toString())), {
    limit: "100", status: "pending,in_flight", destination_id: "demo&test",
  });
});

test("All removes only the matching filter and preserves other queue statuses", () => {
  assert.deepEqual(Object.fromEntries(deliveryQueueQuery("all", "all")), { limit: "100" });
  assert.deepEqual(Object.fromEntries(deliveryQueueQuery("all", "demo")), {
    limit: "100", destination_id: "demo",
  });
  for (const status of ["failed", "blocked_consent"]) {
    assert.deepEqual(Object.fromEntries(deliveryQueueQuery(status, "all")), { limit: "100", status });
  }
});

test("a full list warns of possibly missing older matches without inventing a total", () => {
  assert.equal(queueLimitNotice(99), null);
  assert.equal(queueLimitNotice(100), "Latest 100 deliveries by update time. Older matches may be missing.");
  assert.equal(queueLimitNotice(49, 50), null);
  assert.equal(queueLimitNotice(50, 50), "Latest 50 deliveries by update time. Older matches may be missing.");
});

test("an incomplete queue response cannot be mistaken for a successful empty read", () => {
  assert.deepEqual(queueRows({ deliveries: [] }), []);
  assert.throws(() => queueRows({}), /incomplete/);
});

test("a single malformed delivery fails the whole read even after a valid text ID", () => {
  const valid = { id: "1", status: "pending" };
  assert.deepEqual(queueRows(JSON.parse('{"deliveries":[{"id":"1","status":"pending"}]}')), [valid]);
  for (const row of [
    '{"status":"dead"}',
    '{"id":"2"}',
    '{"id":2,"status":"dead"}',
    '{"id":"","status":"dead"}',
    '{"id":"2","status":""}',
    '{"id":"2","status":1}',
    'null',
  ]) {
    const response = { deliveries: [valid, JSON.parse(row)] };
    assert.throws(() => queueRows(response), /incomplete/, row);
  }
});
