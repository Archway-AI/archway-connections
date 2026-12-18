// The alias lists that the normalizer exports are the places from which it reads an id. A reader that must see every id that a message names reads these places itself, so the lists and the normalizer must agree.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ALIAS_PATHS, toCanonicalInput, valueAtPath, valuesAtPaths } from "./index.ts";
import type { RawPath } from "./index.ts";

const BASE = { event_id: "evt_alias_0001", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z" };
/** A message that holds `value` at `path` and nothing else that names the same field. */
function at(path: RawPath, value: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = { ...BASE, ...extra };
  let node = out;
  path.forEach((name, i) => {
    if (i === path.length - 1) node[name] = value;
    else { node[name] = { ...((node[name] as object | undefined) ?? {}) }; node = node[name] as Record<string, unknown>; }
  });
  if (path[0] === "event_id") out.event_id = value;
  return out;
}
const canonical = (raw: Record<string, unknown>) => toCanonicalInput(raw) as { event_id: string; identity: { instance_id?: unknown; user_id?: unknown }; properties: Record<string, unknown>; traits: Record<string, unknown> };

test("every alias of an instance id and of a user id that the normalizer reads gives the canonical id, and a value that is no text is dropped", () => {
  for (const path of ALIAS_PATHS.instance_id) {
    assert.equal(canonical(at(path, "v_alias_1")).identity.instance_id, "v_alias_1", path.join("."));
    if (path.join(".") !== "identity.instance_id") assert.equal(canonical(at(path, 12345)).identity.instance_id ?? null, null, `${path.join(".")} as a number is dropped`);
  }
  for (const path of ALIAS_PATHS.user_id) {
    assert.equal(canonical(at(path, "u_alias_1")).identity.user_id, "u_alias_1", path.join("."));
    if (path.join(".") !== "identity.user_id") assert.equal(canonical(at(path, 12345)).identity.user_id ?? null, null, `${path.join(".")} as a number is dropped`);
  }
});

test("every alias of a previous id, an event id and an order id gives the canonical value", () => {
  for (const path of ALIAS_PATHS.previous_id) assert.equal(canonical(at(path, "old_alias_1", { type: "alias" })).properties.previous_id, "old_alias_1", path.join("."));
  for (const path of ALIAS_PATHS.event_id.slice(1)) assert.equal(canonical(at(path, "evt_alias_other", { event_id: undefined })).event_id, "evt_alias_other", path.join("."));
  for (const path of ALIAS_PATHS.order_id) assert.equal(canonical(at(path, "o_alias_1")).properties.order_id, "o_alias_1", path.join("."));
  for (const path of ALIAS_PATHS.conversion_key) assert.equal(canonical(at(path, "order:o_alias_2")).properties.order_id, "o_alias_2", path.join("."));
});

test("every alias of an email and a phone gives the canonical trait", () => {
  for (const path of ALIAS_PATHS.email) assert.equal(canonical(at(path, "a@example.test", { type: "identify" })).traits.email, "a@example.test", path.join("."));
  for (const path of ALIAS_PATHS.phone) assert.equal(canonical(at(path, "+15550100", { type: "identify" })).traits.phone, "+15550100", path.join("."));
});

test("valuesAtPaths returns every value, in the order of the paths, and skips absent and null ones", () => {
  const raw = { identity: { instance_id: "a", anonymousId: 7 }, clientId: null, anonymous_id: "c" };
  assert.deepEqual(valuesAtPaths(raw, ALIAS_PATHS.instance_id), ["a", "c", 7]);
  assert.equal(valueAtPath(raw, ["identity", "missing", "deeper"]), undefined);
  assert.equal(valueAtPath({ a: [1] }, ["a", "0"]), undefined, "an array is not walked");
});
