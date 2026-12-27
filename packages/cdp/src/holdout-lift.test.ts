import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildJourneyHoldoutLiftReport,
  computeAdvancedHoldoutLift,
  computeAdvancedHoldoutLiftReference,
  computeHoldoutLift,
  computeHoldoutLiftReference,
} from "./holdout-lift.ts";
import type { AdvancedHoldoutLiftOptions, CupedCovariates, HoldoutArmStats } from "./holdout-lift.ts";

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

test("WASM v2 and TypeScript reference agree within 1e-9 across 20+ CUPED, mSPRT, and SRM cases", () => {
  const highCorr: CupedCovariates = {
    treatmentPreMean: 900, holdoutPreMean: 900,
    treatmentPreVariance: 1_000_000, holdoutPreVariance: 1_000_000,
    treatmentCovariance: 800_000, holdoutCovariance: 800_000,
  };
  const imbalancedPre: CupedCovariates = {
    treatmentPreMean: 1200, holdoutPreMean: 950,
    treatmentPreVariance: 900_000, holdoutPreVariance: 850_000,
    treatmentCovariance: 600_000, holdoutCovariance: 580_000,
  };
  const zeroCorr: CupedCovariates = {
    treatmentPreMean: 500, holdoutPreMean: 500,
    treatmentPreVariance: 250_000, holdoutPreVariance: 250_000,
    treatmentCovariance: 0, holdoutCovariance: 0,
  };
  const negCorr: CupedCovariates = {
    treatmentPreMean: 400, holdoutPreMean: 450,
    treatmentPreVariance: 400_000, holdoutPreVariance: 400_000,
    treatmentCovariance: -240_000, holdoutCovariance: -220_000,
  };
  const zeroPreVar: CupedCovariates = {
    treatmentPreMean: 0, holdoutPreMean: 0,
    treatmentPreVariance: 0, holdoutPreVariance: 0,
    treatmentCovariance: 0, holdoutCovariance: 0,
  };
  const impossibleCov: CupedCovariates = {
    treatmentPreMean: 100, holdoutPreMean: 100,
    treatmentPreVariance: 10_000, holdoutPreVariance: 10_000,
    treatmentCovariance: 9_999_999, holdoutCovariance: -9_999_999,
  };
  const hostileCuped: CupedCovariates = {
    treatmentPreMean: NaN, holdoutPreMean: Infinity,
    treatmentPreVariance: -50, holdoutPreVariance: NaN,
    treatmentCovariance: Infinity, holdoutCovariance: NaN,
  };

  const cases: [HoldoutArmStats, HoldoutArmStats, AdvancedHoldoutLiftOptions][] = [
    [arm(500, 90, 550_000, 1_000_000), arm(500, 70, 500_000, 1_000_000), { cuped: highCorr, expectedHoldoutShare: 0.5 }],
    [arm(500, 90, 550_000, 1_000_000), arm(500, 70, 500_000, 1_000_000), { cuped: imbalancedPre, expectedHoldoutShare: 0.5 }],
    [arm(500, 90, 550_000, 1_000_000), arm(500, 70, 500_000, 1_000_000), { cuped: zeroCorr, expectedHoldoutShare: 0.5 }],
    [arm(500, 90, 550_000, 1_000_000), arm(500, 70, 500_000, 1_000_000), { cuped: negCorr, expectedHoldoutShare: 0.5 }],
    [arm(500, 90, 550_000, 1_000_000), arm(500, 70, 500_000, 1_000_000), { cuped: zeroPreVar, expectedHoldoutShare: 0.5 }],
    [arm(200, 25, 100_000, 20_000), arm(200, 20, 90_000, 20_000), { cuped: impossibleCov, expectedHoldoutShare: 0.5 }],
    [arm(200, 25, 100_000, 20_000), arm(200, 20, 90_000, 20_000), { cuped: hostileCuped, expectedHoldoutShare: 0.5 }],
    [arm(9000, 900, 4_500_000, 900_000), arm(1000, 80, 400_000, 850_000), { cuped: highCorr, expectedHoldoutShare: 0.1 }],
    [arm(8600, 900, 4_500_000, 900_000), arm(1400, 80, 400_000, 850_000), { cuped: highCorr, expectedHoldoutShare: 0.1 }],
    [arm(600, 150, 600_000, 1_000_000), arm(400, 40, 200_000, 1_000_000), { cuped: highCorr, expectedHoldoutShare: 0.5 }],
    [arm(1000, 400, 10_000_000, 50_000), arm(1000, 50, 500_000, 50_000), { expectedHoldoutShare: 0.5, sequentialAlpha: 0.01 }],
    [arm(1000, 100, 500_000, 500_000), arm(1000, 100, 500_000, 500_000), { expectedHoldoutShare: 0.5, sequentialAlpha: 0.05 }],
    [arm(250_000, 9_000, 4.5e9, 2.5e8), arm(25_000, 800, 3.9e8, 2.4e8), { minProfilesPerArm: 1000, expectedHoldoutShare: 1 / 11, sequentialAlpha: 0.005 }],
    [arm(150, 30, 75_000, 40_000), arm(150, 12, 30_000, 35_000), { conversionMixingVariance: 0.0025, revenueMixingVariance: 1000, sequentialAlpha: 0.1 }],
    [arm(50, 10, 5000, 1000), arm(50, 2, 1000, 1000), { minProfilesPerArm: 100, expectedHoldoutShare: 0.5 }],
    [arm(10, 4, 400, 100), arm(5, 1, 50, 80), { minProfilesPerArm: 2, expectedHoldoutShare: 0.5 }],
    [arm(5, 0, 0, 0), arm(5, 0, 0, 0), { minProfilesPerArm: 2, expectedHoldoutShare: 0.5 }],
    [arm(5, 5, 50, 0), arm(5, 0, 0, 0), { minProfilesPerArm: 2, expectedHoldoutShare: 0.5 }],
    [arm(1, 1, 10, 0), arm(1, 0, 0, 0), { minProfilesPerArm: 2, expectedHoldoutShare: 0.5 }],
    [arm(0, 0, 0, 0), arm(10, 1, 5, 1), { expectedHoldoutShare: 0.5 }],
    [arm(300, 60, 180_000, 200_000), arm(300, 45, 135_000, 200_000), { expectedHoldoutShare: 0 }],
    [arm(300, 60, 180_000, 200_000), arm(300, 45, 135_000, 200_000), { expectedHoldoutShare: 1 }],
    [arm(300, 60, 180_000, 200_000), arm(300, 45, 135_000, 200_000), {}],
  ];

  const compare = (actual: unknown, expected: unknown, path: string): number => {
    if (actual === null || expected === null) {
      assert.equal(actual, expected, path);
      return 0;
    }
    if (typeof actual === "number" && typeof expected === "number") {
      const err = Math.abs(actual - expected) / Math.max(1, Math.abs(expected));
      assert.ok(err <= 1e-9, `${path}: ${actual} != ${expected} (rel err ${err})`);
      return err;
    }
    if (Array.isArray(actual) && Array.isArray(expected)) {
      assert.equal(actual.length, expected.length, path);
      return Math.max(0, ...actual.map((v, i) => compare(v, expected[i], `${path}[${i}]`)));
    }
    if (typeof actual === "object" && typeof expected === "object") {
      const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
      let worst = 0;
      for (const k of keys) {
        worst = Math.max(worst, compare((actual as Record<string, unknown>)[k], (expected as Record<string, unknown>)[k], `${path}.${k}`));
      }
      return worst;
    }
    assert.equal(actual, expected, path);
    return 0;
  };

  let maxError = 0;
  for (let i = 0; i < cases.length; i++) {
    const [treatment, holdout, opts] = cases[i]!;
    const { engine, ...actual } = computeAdvancedHoldoutLift(treatment, holdout, opts);
    assert.equal(engine, "wasm", `case ${i} must execute in WASM`);
    const expected = computeAdvancedHoldoutLiftReference(treatment, holdout, opts);
    maxError = Math.max(maxError, compare(actual, expected, `case[${i}]`));

    // Verify exact mSPRT duality (p < alpha iff 0 is strictly outside the confidence sequence) when finite.
    const alpha = opts.sequentialAlpha !== undefined && opts.sequentialAlpha >= 0.001 && opts.sequentialAlpha <= 0.25 ? opts.sequentialAlpha : 0.05;
    for (const seq of [actual.sequentialConversion, actual.sequentialRevenue]) {
      if (!seq) continue;
      assert.ok(seq.alwaysValidPValue >= 0 && seq.alwaysValidPValue <= 1);
      const excludesZero = seq.confidenceSequence[0] > 0 || seq.confidenceSequence[1] < 0;
      assert.equal(seq.alwaysValidPValue < alpha, excludesZero, `case ${i} mSPRT duality`);
    }
  }
  console.log(`Maximum WASM/TS advanced holdout lift deviation across ${cases.length} cases (tolerance 1e-9): ${maxError}`);

  // Report integration: SRM fires warning and suppresses significance; CUPED cuts variance by 64%.
  const revenue = (profiles: number, converters: number, net: number, variance: number) =>
    ({ profiles, converters, grossRevenueMinor: net, refundsMinor: 0, netRevenueMinor: net, netRevenueVariance: variance });
  const cupedReport = buildJourneyHoldoutLiftReport({
    journeyId: "00000000-0000-4000-8000-000000000002", currency: "USD", windowDays: 30, asOf: "2026-12-01T00:00:00.000Z",
    treatment: revenue(500, 90, 550_000, 1_000_000), holdout: revenue(500, 70, 500_000, 1_000_000),
    excluded: { suppressed: 0, erased: 0 },
    cuped: { ...highCorr, lookbackDays: 30 }, expectedHoldoutShare: 0.5,
  });
  assert.equal(cupedReport.engine, "wasm");
  assert.equal(cupedReport.srm?.detected, false);
  assert.ok(Math.abs(cupedReport.cuped!.variance_reduction_pct - 64) < 1e-6);
  assert.equal(cupedReport.cuped!.statistically_significant, true);
  assert.equal(cupedReport.statistically_significant, true);
  assert.equal(cupedReport.sequential?.revenue_basis, "cuped");
  assert.deepEqual(cupedReport.warnings, []);

  const srmReport = buildJourneyHoldoutLiftReport({
    journeyId: "00000000-0000-4000-8000-000000000003", currency: "USD", windowDays: 30, asOf: "2026-12-01T00:00:00.000Z",
    treatment: revenue(600, 150, 600_000, 1_000_000), holdout: revenue(400, 40, 200_000, 1_000_000),
    excluded: { suppressed: 0, erased: 0 },
    cuped: { ...highCorr, lookbackDays: 30 }, expectedHoldoutShare: 0.5,
  });
  assert.equal(srmReport.srm?.detected, true);
  assert.deepEqual(srmReport.warnings, ["srm_detected"]);
  assert.equal(srmReport.statistically_significant, false);
  assert.equal(srmReport.cuped?.statistically_significant, false);
  assert.equal(srmReport.sequential?.net_revenue_per_user?.statistically_significant, false);
});

test("WASM and TS resist Welch df 1e200, CUPED 1e20/1e-300/1e-140, and mSPRT 1e200/1e-300 overflow without NaN or false significance", () => {
  // 1. Welch df at 1e200 and 1e-300 variance.
  for (const [tArm, hArm] of [
    [arm(500, 50, 500_000, 1e200), arm(500, 50, 450_000, 1e200)],
    [arm(500, 50, 500, 1e-300), arm(500, 50, 500, 1e-300)],
  ] as const) {
    const wasm = computeHoldoutLift(tArm, hArm);
    const ref = computeHoldoutLiftReference(tArm, hArm);
    assert.equal(wasm.engine, "wasm");
    assert.ok(Number.isFinite(wasm.revenuePerUserDf) && Math.abs(wasm.revenuePerUserDf! - 998) < 1e-6);
    assert.ok(Number.isFinite(ref.revenuePerUserDf) && Math.abs(ref.revenuePerUserDf! - 998) < 1e-6);
    assert.ok(Number.isFinite(wasm.revenuePerUserPValue));
    assert.ok(Number.isFinite(ref.revenuePerUserPValue));
    assert.equal(wasm.revenuePerUserSignificant, false);
    assert.equal(ref.revenuePerUserSignificant, false);
  }

  // 2. CUPED extreme scale: 1e20 / 1e-300 / 1e-140 (and one-arm zero pre-variance + overflowing adjustedLift).
  const extremeCases: [HoldoutArmStats, HoldoutArmStats, AdvancedHoldoutLiftOptions, { expectCuped: boolean; expectSeqRev: boolean }][] = [
    [
      arm(500, 50, 500_000, 1e20), arm(500, 50, 450_000, 1e20),
      { cuped: { treatmentPreMean: 100, holdoutPreMean: 100, treatmentPreVariance: 1e-300, holdoutPreVariance: 1e-300, treatmentCovariance: 0.8e-140, holdoutCovariance: 0.8e-140 } },
      { expectCuped: true, expectSeqRev: true },
    ],
    [
      arm(500, 50, 500_000, 1e20), arm(500, 50, 450_000, 1e20),
      { cuped: { treatmentPreMean: 100, holdoutPreMean: 100, treatmentPreVariance: 1e-300, holdoutPreVariance: 0, treatmentCovariance: 1e-140, holdoutCovariance: 0 } },
      { expectCuped: true, expectSeqRev: true },
    ],
    [
      arm(500, 50, 500_000, 1e20), arm(500, 50, 450_000, 1e20),
      { cuped: { treatmentPreMean: 1e200, holdoutPreMean: 0, treatmentPreVariance: 1e-300, holdoutPreVariance: 1e-300, treatmentCovariance: 0.8e-140, holdoutCovariance: 0.8e-140 } },
      { expectCuped: false, expectSeqRev: true },
    ],
    // 3. mSPRT at 1e200 and 1e-300 variances, plus extreme mismatch returning null.
    [
      arm(500, 50, 5e102, 1e200), arm(500, 50, 0, 1e200),
      { revenueMixingVariance: 1e200 },
      { expectCuped: false, expectSeqRev: true },
    ],
    [
      arm(500, 50, 5e-147, 1e-297), arm(500, 50, 0, 1e-297),
      { revenueMixingVariance: 1e-300 },
      { expectCuped: false, expectSeqRev: true },
    ],
    [
      arm(500, 50, 500_000, 1e200), arm(500, 50, 450_000, 1e200),
      { revenueMixingVariance: 1e-300 },
      { expectCuped: false, expectSeqRev: false },
    ],
  ];

  const assertAllFinite = (value: unknown, label: string): void => {
    if (typeof value === "number") assert.ok(Number.isFinite(value), `${label} is non-finite: ${value}`);
    else if (Array.isArray(value)) value.forEach((v, i) => assertAllFinite(v, `${label}[${i}]`));
    else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) assertAllFinite(v, `${label}.${k}`);
    }
  };

  for (let i = 0; i < extremeCases.length; i++) {
    const [tArm, hArm, opts, expect] = extremeCases[i]!;
    const wasm = computeAdvancedHoldoutLift(tArm, hArm, opts);
    const ref = computeAdvancedHoldoutLiftReference(tArm, hArm, opts);
    assert.equal(wasm.engine, "wasm", `extreme[${i}]`);
    assertAllFinite(wasm, `wasm[${i}]`);
    assertAllFinite(ref, `ref[${i}]`);
    assert.equal(wasm.cuped !== null, expect.expectCuped, `wasm[${i}].cuped`);
    assert.equal(ref.cuped !== null, expect.expectCuped, `ref[${i}].cuped`);
    assert.equal(wasm.sequentialRevenue !== null, expect.expectSeqRev, `wasm[${i}].sequentialRevenue`);
    assert.equal(ref.sequentialRevenue !== null, expect.expectSeqRev, `ref[${i}].sequentialRevenue`);
    if (wasm.cuped && ref.cuped) {
      assert.equal(wasm.cuped.adjustedSignificant, false, `extreme[${i}] must not be falsely significant`);
      assert.equal(ref.cuped.adjustedSignificant, false, `extreme[${i}] ref must not be falsely significant`);
      assert.ok(Math.abs(wasm.cuped.varianceReductionPct - ref.cuped.varianceReductionPct) <= 1e-6);
    }
    if (wasm.sequentialRevenue && ref.sequentialRevenue) {
      assert.ok(Math.abs(wasm.sequentialRevenue.alwaysValidPValue - ref.sequentialRevenue.alwaysValidPValue) <= 1e-9);
    }
  }
});
