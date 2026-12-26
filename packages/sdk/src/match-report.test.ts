import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { compareMatchRates } from "./match-report.ts";
import type { MatchSample } from "./match-report.ts";

test("a match comparison separates eligibility, missing observations, and holdout exposure", () => {
  const grant = { workspaceId: randomUUID(), provider: "fixture", region: "us-test", revision: "v1" };
  const row = { subject: randomUUID(), arm: "treatment", consent: { scope: "marketing" }, match: "matched", suppressed: false, exposed: false } as const;
  const run = (observations: MatchSample["observations"], target = grant) =>
    compareMatchRates([grant], { ...target, asOf: "2026-12-01T00:00:00Z", observations });
  const control = { ...row, subject: randomUUID(), arm: "holdout", match: "unmatched" } as const;
  const result = run([
    { ...row, exposed: true }, control, { ...row, subject: randomUUID(), match: "unmatched" },
    { ...row, subject: randomUUID(), suppressed: true }, { ...row, subject: randomUUID(), match: "unobservable" },
    { ...row, subject: randomUUID(), consent: { scope: "marketing", gpc: true } },
  ]);
  assert.deepEqual(result.treatment, {
    assigned: 5, suppressed: 1, withheld: 1, unobservable: 1, matched: 1, unmatched: 1, exposed: 1, observable: 2, matchRate: 0.5,
  });
  assert.equal(result.observedDifference, 0.5);
  assert.equal(result.activationAllowed, false);
  assert.equal(JSON.stringify(result).includes(row.subject), false);
  assert.equal(run([control]).observedDifference, null);
  for (const change of [{ region: "eu-test" }, { workspaceId: randomUUID() }, { provider: "unknown" }, { revision: "v2" }]) {
    assert.throws(() => run([row], { ...grant, ...change }), /not approved/);
  }
  assert.throws(() => run([row, { ...control, subject: row.subject.toUpperCase() }]), /Duplicate/);
  assert.throws(() => run([{ ...control, exposed: true }]), /Ineligible/);
  assert.throws(() => run([{ ...row, consent: { scope: "denied" }, exposed: true }]), /Ineligible/);
});
