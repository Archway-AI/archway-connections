import assert from "node:assert/strict";
import { test } from "node:test";
import { currentLog, deliveryLogFacts, readDeliveryLog, type DeliveryLog } from "../src/lib/delivery-log.ts";

const entries = [{ id: 1, outcome: "dead" }];
function reader() {
  const sequence = { current: 0 };
  let result: DeliveryLog<string> | null = null;
  return {
    current: (key: string, typed = "", applied = "") => currentLog(result, key, typed, applied),
    load: (key: string, read: () => Promise<{ entries: typeof entries }>) =>
      readDeliveryLog<string>(key, sequence, read, update => { result = update(result); }, String),
  };
}

test("a typed event ID hides old results before the next read, clearing it restores the matching rows", async () => {
  const log = reader();
  await log.load("A", async () => ({ entries }));
  assert.equal(log.current("A", "new"), null);
  assert.equal(log.current("A", " ")?.entries, entries);
  assert.equal(log.current("B"), null);
});

test("a failed refresh retains only rows that match the active selection", async () => {
  const log = reader();
  const fail = async () => { throw new Error("Unavailable"); };
  await log.load("A", async () => ({ entries }));
  await log.load("A", fail);
  assert.equal(log.current("A")?.entries, entries);
  await log.load("B", fail);
  assert.deepEqual(log.current("B"), { key: "B", entries: [], loading: false, error: "Error: Unavailable" });
});

test("late successes and errors cannot replace a newer read even after returning to the first selection", async () => {
  const log = reader();
  const first = Promise.withResolvers<{ entries: typeof entries }>();
  const second = Promise.withResolvers<never>();
  const a = log.load("A", () => first.promise);
  const b = log.load("B", () => second.promise);
  await log.load("A", async () => ({ entries: [] }));
  first.resolve({ entries });
  second.reject(new Error("Too late"));
  await Promise.all([a, b]);
  assert.deepEqual(log.current("A"), { key: "A", entries: [], loading: false });
});

test("log facts use recorded event and attempt fields independently of the log entry ID", () => {
  const row = { id: 731, outcome: "dead", eventId: "purchase_123", responseStatus: 422 };
  assert.deepEqual(deliveryLogFacts({ ...row, attempt: 0 }), {
    eventId: "purchase_123", logId: 731, attempt: 0, http: 422,
  });
  assert.deepEqual(deliveryLogFacts({ id: 7, outcome: "delivered", event_id: "event-456", attempt: 2, response_status: 202 }), {
    eventId: "event-456", logId: 7, attempt: 2, http: 202,
  });
  assert.equal(deliveryLogFacts(row).attempt, null);
});

test("missing or malformed log fields never substitute a different identifier or reveal extra metadata", () => {
  const row = { id: 19, outcome: "dead", deliveryId: "delivery-124", error: "Example issue",
    http: ["example"], responseExcerpt: "example", responseStatus: 0, attempts: 3 };
  const expected = { eventId: null, logId: 19, attempt: null, http: null };
  assert.deepEqual(deliveryLogFacts(row), expected);
  for (const event_id of ["   ", "person@example.invalid", "https://example.invalid", "x".repeat(129)]) {
    assert.deepEqual(deliveryLogFacts({ ...row, event_id, attempt: -1 }), expected);
  }
  assert.equal(deliveryLogFacts({ ...row, id: Number.MAX_SAFE_INTEGER + 1 }).logId, null);
});
