import assert from "node:assert/strict";
import { test } from "node:test";
import { buildJourneyHoldoutLiftReport, computeHoldoutLift, computeHoldoutLiftReference } from "./holdout-lift.ts";
import type { HoldoutArmStats } from "./holdout-lift.ts";

const arm = (profiles: number, converters: number, netRevenue: number, netRevenueVariance: number): HoldoutArmStats =>
  ({ profiles, converters, netRevenue, netRevenueVariance });

// erf by its Taylor series: an independent check on the incomplete-gamma normal tail.
function erfc(x: number): number {
  let sum = 0;
  let term = x;
  for (let n = 0; n < 200; n++) {
    sum += term / (2 * n + 1);
    term *= -x * x / (n + 1);
  }
  return 1 - 2 / Math.sqrt(Math.PI) * sum;
}

test("matches closed-form two-proportion and Welch statistics", () => {
  const lift = computeHoldoutLift(arm(1000, 120, 600_000, 1e6), arm(1000, 90, 450_000, 1e6));
  assert.equal(lift.engine, "wasm");
  const z = 0.03 / Math.sqrt(0.105 * 0.895 * 0.002);
  assert.ok(Math.abs(lift.conversionZ! - z) < 1e-12);
  assert.ok(Math.abs(lift.conversionPValue! - erfc(z / Math.SQRT2)) < 1e-12);
  assert.ok(Math.abs(lift.conversionRelativeLiftPct! - 100 / 3) < 1e-12);
  assert.equal(lift.conversionSignificant, true);
  assert.ok(Math.abs(lift.revenuePerUserDf! - 1998) < 1e-9);
  assert.ok(Math.abs(lift.revenuePerUserT! - 150 / Math.sqrt(2000)) < 1e-12);
  const [low, high] = lift.revenuePerUserCi95!;
  assert.ok(Math.abs((high - low) / 2 / Math.sqrt(2000) - 1.961152) < 1e-5);
  assert.ok(Math.abs(lift.incrementalNetRevenue! - 150_000) < 1e-9);
  assert.equal(lift.revenuePerUserSignificant, true);
  assert.equal(lift.insufficientSample, false);
});

test("WASM and the TypeScript reference agree within 1e-9, including undefined values", () => {
  const cases: [HoldoutArmStats, HoldoutArmStats, number?][] = [
    [arm(1000, 120, 600_000, 1e6), arm(1000, 90, 450_000, 1e6)],
    [arm(40, 20, 4000, 1e4), arm(40, 2, 200, 1e3)],
    [arm(250_000, 9_000, 4.5e9, 2.5e8), arm(25_000, 800, 3.9e8, 2.4e8), 1000],
    [arm(3, 1, 10, 30), arm(2, 0, 0, 0), 2],
    [arm(5, 0, 0, 0), arm(5, 0, 0, 0), 2],
    [arm(5, 5, 50, 0), arm(5, 0, 0, 0), 2],
    [arm(0, 0, 0, 0), arm(10, 1, 5, 1)],
    [arm(1, 1, 10, 0), arm(1, 0, 0, 0)],
    [arm(NaN, 9, Infinity, -1), arm(3, 9, 1, NaN), NaN],
  ];
  let maxError = 0;
  for (const [treatment, holdout, minProfilesPerArm] of cases) {
    const options = minProfilesPerArm === undefined ? {} : { minProfilesPerArm };
    const { engine, ...actual } = computeHoldoutLift(treatment, holdout, options);
    assert.equal(engine, "wasm");
    const expected = computeHoldoutLiftReference(treatment, holdout, options);
    for (const [key, value] of Object.entries(actual)) {
      const other = (expected as unknown as Record<string, unknown>)[key];
      const pairs = Array.isArray(value) && Array.isArray(other) ? value.map((v, i) => [v, other[i]]) : [[value, other]];
      for (const [a, b] of pairs) {
        if (typeof a === "number" && typeof b === "number") {
          const error = Math.abs(a - b) / Math.max(1, Math.abs(b));
          maxError = Math.max(maxError, error);
          assert.ok(error <= 1e-9, `${key}: ${a} != ${b}`);
        } else {
          assert.equal(a, b, key);
        }
      }
    }
  }
  console.log(`Maximum WASM/TS holdout lift deviation across ${cases.length} cases (tolerance 1e-9): ${maxError}`);
});

test("builds a profile-free report that warns on small arms", () => {
  const revenue = (profiles: number, converters: number, net: number) =>
    ({ profiles, converters, grossRevenueMinor: net + 100, refundsMinor: 100, netRevenueMinor: net, netRevenueVariance: 2500 });
  const report = buildJourneyHoldoutLiftReport({
    journeyId: "00000000-0000-4000-8000-000000000001", currency: "USD", windowDays: 30, asOf: "2026-12-01T00:00:00.000Z",
    treatment: revenue(40, 10, 4000), holdout: revenue(40, 2, 800), excluded: { suppressed: 1, erased: 0 },
  });
  assert.equal(report.insufficient_sample, true);
  assert.deepEqual(report.warnings, ["insufficient_sample"]);
  assert.equal(report.statistically_significant, false);
  assert.equal(report.arms.treatment.net_revenue_per_user_minor, 100);
  assert.equal(report.incremental_net_revenue_minor, 3200);
  assert.equal(report.primary_metric, "net_revenue_per_user");
  assert.ok(!JSON.stringify(report).includes("profile_id"));
  const enough = buildJourneyHoldoutLiftReport({
    journeyId: report.journey_id, currency: "USD", windowDays: 30, asOf: report.as_of, minProfilesPerArm: 30,
    treatment: revenue(40, 10, 4000), holdout: revenue(40, 2, 800), excluded: { suppressed: 0, erased: 0 },
  });
  assert.equal(enough.insufficient_sample, false);
  assert.equal(enough.statistically_significant, enough.net_revenue_per_user.p_value! < 0.05);
});
