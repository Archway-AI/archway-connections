import assert from "node:assert/strict";
import { test } from "node:test";
import { applyConsentGate, parseEvent, legacyPersonKeyAliases } from "./index.ts";

function parse(fields: object) {
  const parsed = parseEvent({ messageId: "seg_00000001", event: "View", ...fields });
  assert.ok(parsed.ok);
  return parsed.event;
}

test("anonymous aliases normalize to one identity, including legacy whitespace erasure keys", () => {
  for (const fields of [{ identity: { anonymous_id: " a " } }, { identity: { anonymousId: " a " } }, { instance_id: " a " }, { anonymousId: " a " }]) {
    const event = parse(fields);
    assert.deepEqual(event.identity, { instance_id: "a", user_id: null, session_id: null });
    assert.deepEqual(legacyPersonKeyAliases(fields, event), ["iid: a "]);
  }
});

test("existing identity wins over conflicting aliases and poison sentinels never create a link", () => {
  const fields = { identity: { instance_id: "a", anonymous_id: " b " }, anonymousId: "c" };
  const event = parse(fields);
  assert.equal(event.identity.instance_id, "a");
  assert.deepEqual(legacyPersonKeyAliases(fields, event), []);
  assert.equal(parse({ identity: { anonymous_id: "undefined" } }).identity.instance_id, null);
});

test("a duplicate orderId cannot escape consent stripping when the canonical order ID wins", () => {
  const event = parse({ event: "Order Completed", properties: { order_id: "canonical", orderId: "other", currency: "USD", total: 5 } });
  assert.equal(event.properties.order_id, "canonical");
  assert.equal(event.properties.orderId, undefined);
});

test("the gate keeps custom numeric order IDs only when identity linking is permitted", () => {
  const event = parse({ properties: { orderId: 47 } });
  assert.equal(applyConsentGate(event, "analytics").properties.orderId, 47);
  assert.equal(applyConsentGate(event, "denied").properties.orderId, undefined);
});
