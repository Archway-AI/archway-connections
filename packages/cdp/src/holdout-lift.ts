// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";

/** Arms below this size report `insufficient_sample` and are never significant. */
export const DEFAULT_MIN_PROFILES_PER_ARM = 100;

/**
 * One experiment arm. `netRevenueVariance` is the sample variance of net revenue per profile, counting
 * profiles without revenue as zero.
 */
export interface HoldoutArmStats {
  profiles: number;
  converters: number;
  netRevenue: number;
  netRevenueVariance: number;
}

/** Treatment minus holdout. A `null` value is undefined for the arms supplied. */
export interface HoldoutLiftStats {
  treatmentConversionRate: number | null;
  holdoutConversionRate: number | null;
  conversionLift: number | null;
  conversionRelativeLiftPct: number | null;
  conversionCi95: [number, number] | null;
  conversionZ: number | null;
  conversionPValue: number | null;
  conversionSignificant: boolean;
  treatmentRevenuePerUser: number | null;
  holdoutRevenuePerUser: number | null;
  revenuePerUserLift: number | null;
  revenuePerUserRelativeLiftPct: number | null;
  revenuePerUserCi95: [number, number] | null;
  revenuePerUserT: number | null;
  revenuePerUserDf: number | null;
  revenuePerUserPValue: number | null;
  revenuePerUserSignificant: boolean;
  incrementalNetRevenue: number | null;
  incrementalNetRevenueCi95: [number, number] | null;
  insufficientSample: boolean;
}

const Z_95 = 1.959963984540054;
const ALPHA = 0.05;
const TINY = 1e-300;
const EPSILON = 1e-16;

function boundedPositive(value: number, max: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(value, max) : 0;
}

const GAMMA_COEFFICIENTS = [676.5203681218851, -1259.1392167224028, 771.3234287776531,
  -176.6150291621406, 12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7];

/** Lanczos log-gamma, matching the WASM kernel's. */
export function logGamma(x: number): number {
  const z = x - 1;
  const sum = GAMMA_COEFFICIENTS.reduce((sum, coefficient, i) => sum + coefficient / (z + i + 1), 0.9999999999998099);
  const t = z + 7.5;
  return 0.9189385332046727 + (z + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** Q(a, x), the regularized upper incomplete gamma function, by series or continued fraction. */
function gammaQ(a: number, x: number): number {
  if (x <= 0) return 1;
  const front = Math.exp(-x + a * Math.log(x) - logGamma(a));
  if (x < a + 1) {
    let term = 1 / a;
    let sum = term;
    let n = a;
    for (let i = 0; i < 1000; i++) {
      n += 1;
      term *= x / n;
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * EPSILON) break;
    }
    return Math.max(1 - sum * front, 0);
  }
  let b = x + 1 - a;
  let c = 1 / TINY;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 1000; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < TINY) d = TINY;
    c = b + an / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < EPSILON) break;
  }
  return Math.min(front * h, 1);
}

function betaFraction(a: number, b: number, x: number): number {
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - qab * x / qap;
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m < 10_000; m++) {
    const m2 = 2 * m;
    for (const numerator of [m * (b - m) * x / ((qam + m2) * (a + m2)), -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))]) {
      d = 1 + numerator * d;
      if (Math.abs(d) < TINY) d = TINY;
      c = 1 + numerator / c;
      if (Math.abs(c) < TINY) c = TINY;
      d = 1 / d;
      h *= d * c;
    }
    if (Math.abs(d * c - 1) < EPSILON) break;
  }
  return h;
}

/** I_x(a, b), the regularized incomplete beta function. */
function regularizedBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log1p(-x));
  const clamp = (value: number) => Math.min(Math.max(value, 0), 1);
  return x < (a + 1) / (a + b + 2)
    ? clamp(front * betaFraction(a, b, x) / a)
    : clamp(1 - front * betaFraction(b, a, 1 - x) / b);
}

const normalPValue = (z: number) => gammaQ(0.5, z * z / 2);
const studentPValue = (t: number, df: number) => regularizedBeta(df / 2, 0.5, df / (df + t * t));

function studentCritical95(df: number): number {
  let high = 1;
  while (studentPValue(high, df) > ALPHA && high < 1e6) high *= 2;
  let low = 0;
  for (let i = 0; i < 100; i++) {
    const mid = 0.5 * (low + high);
    if (studentPValue(mid, df) > ALPHA) low = mid;
    else high = mid;
  }
  return 0.5 * (low + high);
}

const relativePct = (lift: number, base: number) => base > 0 ? 100 * lift / base : null;

function normalizeArm(arm: HoldoutArmStats): HoldoutArmStats {
  const profiles = Math.floor(boundedPositive(arm.profiles, 1e12));
  return {
    profiles,
    converters: Math.floor(boundedPositive(arm.converters, profiles)),
    netRevenue: Number.isFinite(arm.netRevenue) ? arm.netRevenue : 0,
    netRevenueVariance: boundedPositive(arm.netRevenueVariance, Number.MAX_VALUE),
  };
}

/**
 * Two-proportion z test (pooled standard error for the test, unpooled for the Wald interval) on conversion,
 * and Welch's t test on net revenue per user. A significant result needs p < 0.05 and at least
 * `minProfilesPerArm` profiles (never fewer than two) in each arm.
 */
export function computeHoldoutLiftReference(
  treatment: HoldoutArmStats, holdout: HoldoutArmStats, options: { minProfilesPerArm?: number } = {},
): HoldoutLiftStats {
  const t = normalizeArm(treatment);
  const h = normalizeArm(holdout);
  const minimum = Math.max(boundedPositive(options.minProfilesPerArm ?? DEFAULT_MIN_PROFILES_PER_ARM, 1e12), 2);
  const insufficientSample = t.profiles < minimum || h.profiles < minimum;
  const rate = (arm: HoldoutArmStats) => arm.profiles > 0 ? arm.converters / arm.profiles : null;
  const rpu = (arm: HoldoutArmStats) => arm.profiles > 0 ? arm.netRevenue / arm.profiles : null;
  const lift: HoldoutLiftStats = {
    treatmentConversionRate: rate(t), holdoutConversionRate: rate(h),
    conversionLift: null, conversionRelativeLiftPct: null, conversionCi95: null, conversionZ: null,
    conversionPValue: null, conversionSignificant: false,
    treatmentRevenuePerUser: rpu(t), holdoutRevenuePerUser: rpu(h),
    revenuePerUserLift: null, revenuePerUserRelativeLiftPct: null, revenuePerUserCi95: null, revenuePerUserT: null,
    revenuePerUserDf: null, revenuePerUserPValue: null, revenuePerUserSignificant: false,
    incrementalNetRevenue: null, incrementalNetRevenueCi95: null, insufficientSample,
  };
  if (t.profiles === 0 || h.profiles === 0) return lift;

  const pt = t.converters / t.profiles;
  const ph = h.converters / h.profiles;
  const rateLift = pt - ph;
  const pooled = (t.converters + h.converters) / (t.profiles + h.profiles);
  const pooledSe = Math.sqrt(pooled * (1 - pooled) * (1 / t.profiles + 1 / h.profiles));
  const z = pooledSe > 0 ? rateLift / pooledSe : 0;
  const p = pooledSe > 0 ? normalPValue(z) : 1;
  const waldSe = Math.sqrt(pt * (1 - pt) / t.profiles + ph * (1 - ph) / h.profiles);
  lift.conversionLift = rateLift;
  lift.conversionRelativeLiftPct = relativePct(rateLift, ph);
  lift.conversionCi95 = [rateLift - Z_95 * waldSe, rateLift + Z_95 * waldSe];
  lift.conversionZ = z;
  lift.conversionPValue = p;
  lift.conversionSignificant = !insufficientSample && p < ALPHA;

  const difference = t.netRevenue / t.profiles - h.netRevenue / h.profiles;
  lift.revenuePerUserLift = difference;
  lift.revenuePerUserRelativeLiftPct = relativePct(difference, h.netRevenue / h.profiles);
  lift.incrementalNetRevenue = difference * t.profiles;
  if (t.profiles < 2 || h.profiles < 2) return lift;
  const vt = t.netRevenueVariance / t.profiles;
  const vh = h.netRevenueVariance / h.profiles;
  const se = Math.sqrt(vt + vh);
  let statistic = 0;
  let df = t.profiles + h.profiles - 2;
  // Both arms constant: the difference is exact.
  let pValue = difference === 0 ? 1 : 0;
  let halfWidth = 0;
  if (se > 0) {
    df = (vt + vh) * (vt + vh) / (vt * vt / (t.profiles - 1) + vh * vh / (h.profiles - 1));
    statistic = difference / se;
    pValue = studentPValue(statistic, df);
    halfWidth = studentCritical95(df) * se;
  }
  lift.revenuePerUserCi95 = [difference - halfWidth, difference + halfWidth];
  lift.revenuePerUserT = se > 0 ? statistic : null;
  lift.revenuePerUserDf = df;
  lift.revenuePerUserPValue = pValue;
  lift.revenuePerUserSignificant = !insufficientSample && pValue < ALPHA;
  lift.incrementalNetRevenueCi95 = [(difference - halfWidth) * t.profiles, (difference + halfWidth) * t.profiles];
  return lift;
}

interface LiftWasm {
  readonly memory: WebAssembly.Memory;
  holdout_lift_input(): number;
  compute_holdout_lift(): number;
}

let kernel: LiftWasm | null | undefined;

function loadLiftWasm(): LiftWasm | null {
  if (kernel === undefined) {
    try {
      const bytes = readFileSync(new URL("../wasm/archway_cdp_scoring.wasm", import.meta.url));
      kernel = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as LiftWasm;
    } catch {
      kernel = null;
    }
  }
  return kernel;
}

/** The WASM kernel's lift, or the TypeScript reference if the kernel is unavailable. */
export function computeHoldoutLift(
  treatment: HoldoutArmStats, holdout: HoldoutArmStats, options: { minProfilesPerArm?: number } = {},
): HoldoutLiftStats & { engine: "wasm" | "typescript" } {
  const wasm = loadLiftWasm();
  if (!wasm) return { ...computeHoldoutLiftReference(treatment, holdout, options), engine: "typescript" };
  const input = new DataView(wasm.memory.buffer, wasm.holdout_lift_input(), 9 * 8);
  [treatment, holdout].forEach((arm, i) => {
    [arm.profiles, arm.converters, arm.netRevenue, arm.netRevenueVariance]
      .forEach((value, j) => input.setFloat64((4 * i + j) * 8, value, true));
  });
  input.setFloat64(64, options.minProfilesPerArm ?? DEFAULT_MIN_PROFILES_PER_ARM, true);
  const output = new DataView(wasm.memory.buffer, wasm.compute_holdout_lift(), 23 * 8);
  const read = (i: number) => {
    const value = output.getFloat64(i * 8, true);
    return Number.isNaN(value) ? null : value;
  };
  const interval = (i: number): [number, number] | null => {
    const [low, high] = [read(i), read(i + 1)];
    return low === null || high === null ? null : [low, high];
  };
  return {
    treatmentConversionRate: read(0), holdoutConversionRate: read(1), conversionLift: read(2),
    conversionRelativeLiftPct: read(3), conversionCi95: interval(4), conversionZ: read(6), conversionPValue: read(7),
    conversionSignificant: read(8) === 1,
    treatmentRevenuePerUser: read(9), holdoutRevenuePerUser: read(10), revenuePerUserLift: read(11),
    revenuePerUserRelativeLiftPct: read(12), revenuePerUserCi95: interval(13), revenuePerUserT: read(15),
    revenuePerUserDf: read(16), revenuePerUserPValue: read(17), revenuePerUserSignificant: read(18) === 1,
    incrementalNetRevenue: read(19), incrementalNetRevenueCi95: interval(20), insufficientSample: read(22) === 1,
    engine: "wasm",
  };
}

/** Verified revenue for one arm, in minor units of the report currency. */
export interface HoldoutArmRevenue {
  profiles: number;
  converters: number;
  grossRevenueMinor: number;
  refundsMinor: number;
  netRevenueMinor: number;
  netRevenueVariance: number;
}

export interface HoldoutArmReport {
  profiles: number;
  converters: number;
  conversion_rate: number | null;
  gross_revenue_minor: number;
  refunds_minor: number;
  net_revenue_minor: number;
  net_revenue_per_user_minor: number | null;
}

/** Aggregate, profile-free holdout lift for one journey. */
export interface JourneyHoldoutLiftReport {
  journey_id: string;
  split_node_id?: string | null;
  currency: string;
  window_days: number;
  as_of: string;
  engine: "wasm" | "typescript";
  primary_metric: "net_revenue_per_user";
  min_profiles_per_arm: number;
  arms: { treatment: HoldoutArmReport; holdout: HoldoutArmReport };
  conversion: {
    absolute_lift: number | null;
    relative_lift_pct: number | null;
    ci95: [number, number] | null;
    z: number | null;
    p_value: number | null;
    statistically_significant: boolean;
  };
  net_revenue_per_user: {
    absolute_lift_minor: number | null;
    relative_lift_pct: number | null;
    ci95_minor: [number, number] | null;
    t: number | null;
    df: number | null;
    p_value: number | null;
    statistically_significant: boolean;
  };
  incremental_net_revenue_minor: number | null;
  incremental_net_revenue_ci95_minor: [number, number] | null;
  statistically_significant: boolean;
  insufficient_sample: boolean;
  warnings: "insufficient_sample"[];
  excluded_profiles: { suppressed: number; erased: number };
}

export function buildJourneyHoldoutLiftReport(input: {
  journeyId: string;
  splitNodeId?: string | null;
  currency: string;
  windowDays: number;
  asOf: string;
  minProfilesPerArm?: number;
  treatment: HoldoutArmRevenue;
  holdout: HoldoutArmRevenue;
  excluded: { suppressed: number; erased: number };
}): JourneyHoldoutLiftReport {
  const minProfilesPerArm = input.minProfilesPerArm ?? DEFAULT_MIN_PROFILES_PER_ARM;
  const stats = (arm: HoldoutArmRevenue): HoldoutArmStats => ({
    profiles: arm.profiles, converters: arm.converters, netRevenue: arm.netRevenueMinor, netRevenueVariance: arm.netRevenueVariance,
  });
  const lift = computeHoldoutLift(stats(input.treatment), stats(input.holdout), { minProfilesPerArm });
  const arm = (revenue: HoldoutArmRevenue, rate: number | null, rpu: number | null): HoldoutArmReport => ({
    profiles: revenue.profiles, converters: revenue.converters, conversion_rate: rate,
    gross_revenue_minor: revenue.grossRevenueMinor, refunds_minor: revenue.refundsMinor,
    net_revenue_minor: revenue.netRevenueMinor, net_revenue_per_user_minor: rpu,
  });
  const round = (pair: [number, number] | null): [number, number] | null => pair && [Math.round(pair[0]), Math.round(pair[1])];
  return {
    journey_id: input.journeyId,
    ...(input.splitNodeId !== undefined ? { split_node_id: input.splitNodeId } : {}),
    currency: input.currency, window_days: input.windowDays, as_of: input.asOf,
    engine: lift.engine, primary_metric: "net_revenue_per_user", min_profiles_per_arm: minProfilesPerArm,
    arms: {
      treatment: arm(input.treatment, lift.treatmentConversionRate, lift.treatmentRevenuePerUser),
      holdout: arm(input.holdout, lift.holdoutConversionRate, lift.holdoutRevenuePerUser),
    },
    conversion: {
      absolute_lift: lift.conversionLift, relative_lift_pct: lift.conversionRelativeLiftPct, ci95: lift.conversionCi95,
      z: lift.conversionZ, p_value: lift.conversionPValue, statistically_significant: lift.conversionSignificant,
    },
    net_revenue_per_user: {
      absolute_lift_minor: lift.revenuePerUserLift, relative_lift_pct: lift.revenuePerUserRelativeLiftPct,
      ci95_minor: lift.revenuePerUserCi95, t: lift.revenuePerUserT, df: lift.revenuePerUserDf,
      p_value: lift.revenuePerUserPValue, statistically_significant: lift.revenuePerUserSignificant,
    },
    incremental_net_revenue_minor: lift.incrementalNetRevenue === null ? null : Math.round(lift.incrementalNetRevenue),
    incremental_net_revenue_ci95_minor: round(lift.incrementalNetRevenueCi95),
    statistically_significant: lift.revenuePerUserSignificant,
    insufficient_sample: lift.insufficientSample,
    warnings: lift.insufficientSample ? ["insufficient_sample"] : [],
    excluded_profiles: input.excluded,
  };
}
