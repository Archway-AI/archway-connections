import assert from "node:assert/strict";
import { it } from "node:test";
import { mappingIssue, matchesDraftChange, type MappingChange } from "../src/lib/profile-mapping.ts";

const sync = {
  primary_key_column: "key_id",
  column_mapping: {
    email: "address", user_id: "customer", consent_scope: "scope", first_name: "given_name",
    city: "town", traits: { plan: "current_plan" },
  },
};

it("permits new, changed and removed mappings only when the target changes", () => {
  assert.equal(mappingIssue(sync, "first_name", "preferred_name"), null);
  assert.equal(mappingIssue(sync, "first_name", "Given_Name"), null);
  assert.equal(mappingIssue(sync, "first_name", null), null);
  assert.equal(mappingIssue(sync, "region", "state_code"), null);
  assert.ok(mappingIssue(sync, "first_name", "given_name"));
  assert.ok(mappingIssue(sync, "region", null));
  assert.ok(mappingIssue({ ...sync, column_mapping: { first_name: "Full Name" } }, "first_name", null));
});

it("rejects unsafe identifiers and reuse of identity, consent or already mapped columns", () => {
  for (const source of ["KEY_ID", "address", "Customer", "scope", "TOWN", "current_PLAN", "__proto__",
    "constructor", "Prototype", "a".repeat(129), "name.id", "given name", "1", ""]) {
    assert.ok(mappingIssue(sync, "first_name", source), source);
  }
});

it("keeps a shared source intact when another draft could not restore it", () => {
  const shared = { ...sync, column_mapping: { ...sync.column_mapping, region: "Town" } };
  assert.ok(mappingIssue(shared, "city", null));
  assert.ok(mappingIssue(shared, "city", "locality"));
  assert.equal(mappingIssue(shared, "last_name", "surname"), null);
});

it("does not confirm a mapping receipt for a different field, column or schedule", () => {
  const removal: MappingChange = { field: "first_name", column: null };
  const saved = { field: "first_name", before: "given_name", after: null, current: null } as const;
  assert.ok(matchesDraftChange({ mapping_change: saved }, { mapping_change: removal }));
  assert.ok(!matchesDraftChange({ mapping_change: { ...saved, field: "last_name" } }, { mapping_change: removal }));
  assert.ok(!matchesDraftChange({ mapping_change: { ...saved, after: "name" } }, { mapping_change: removal }));
  assert.ok(!matchesDraftChange({ proposed_schedule_minutes: null }, { mapping_change: removal }));
  assert.ok(!matchesDraftChange({ mapping_change: saved }, { schedule_minutes: null }));
  const ambiguous = { mapping_change: saved, proposed_schedule_minutes: null };
  assert.ok(!matchesDraftChange(ambiguous, { mapping_change: removal }));
  assert.ok(matchesDraftChange({ proposed_schedule_minutes: null }, { schedule_minutes: null }));
});
