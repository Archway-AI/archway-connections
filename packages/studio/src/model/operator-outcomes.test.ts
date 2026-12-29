import assert from "node:assert/strict";
import test from "node:test";
import { ruleOutcomeLabel } from "./operator-labels.ts";

test("rule outcomes distinguish observation from held, stripped and dropped events", () => {
  assert.deepEqual(["observed", "quarantined", "stripped", "dropped", "blocked"].map(ruleOutcomeLabel),
    ["Kept and noted", "Held", "Removed extra fields", "Dropped", "Blocked"]);
});
