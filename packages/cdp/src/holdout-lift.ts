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

/** Pre-experiment covariate statistics per arm for CUPED variance reduction. */
export interface CupedCovariates {
  treatmentPreMean: number;
  holdoutPreMean: number;
  treatmentPreVariance: number;
  holdoutPreVariance: number;
  treatmentCovariance: number;
  holdoutCovariance: number;
}

/** Optional controls for CUPED, sequential always-valid testing (mSPRT), and SRM checks. */
export interface AdvancedHoldoutLiftOptions {
  minProfilesPerArm?: number;
  cuped?: CupedCovariates;
  expectedHoldoutShare?: number;
  sequentialAlpha?: number;
  conversionMixingVariance?: number;
  revenueMixingVariance?: number;
}

/** Pearson chi-squared goodness-of-fit check (1 df) for Sample-Ratio Mismatch. */
export interface SrmCheckStats {
  expectedHoldoutShare: number;
  observedHoldoutShare: number;
  chiSquared: number;
  pValue: number;
  detected: boolean;
}

/** CUPED-adjusted net revenue per user lift. */
export interface CupedLiftStats {
  theta: number;
  varianceReductionPct: number;
  adjustedLift: number;
  adjustedRelativeLiftPct: number | null;
  adjustedCi95: [number, number];
  adjustedT: number | null;
  adjustedDf: number;
  adjustedPValue: number;
  adjustedSignificant: boolean;
  incrementalNetRevenue: number;
  incrementalNetRevenueCi95: [number, number];
}

/** Normal-mixture SPRT (Johari et al.) always-valid inference. */
export interface SequentialInferenceStats {
  mixingVariance: number;
  alwaysValidPValue: number;
  confidenceSequence: [number, number];
  significant: boolean;
}

/** Base holdout lift plus SRM, CUPED, and sequential always-valid inference. */
export interface AdvancedHoldoutLiftStats {
  base: HoldoutLiftStats;
  srm: SrmCheckStats | null;
  cuped: CupedLiftStats | null;
  sequentialConversion: SequentialInferenceStats | null;
  sequentialRevenue: SequentialInferenceStats | null;
}

const Z_95 = 1.959963984540054;
const ALPHA = 0.05;
const SRM_ALPHA = 0.001;
const MIN_SRM_TOTAL = 20;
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

const relativePct = (lift: number, base: number) => {
  if (base <= 0) return null;
  const pct = 100 * lift / base;
  return Number.isFinite(pct) ? pct : null;
};

function welchSeAndDf(vt: number, nt: number, vh: number, nh: number): [number, number] {
  const scale = Math.max(vt, vh);
  if (scale <= 0 || !Number.isFinite(scale)) return [0, nt + nh - 2];
  const a = vt / scale;
  const b = vh / scale;
  const sum = a + b;
  const se = Math.sqrt(scale) * Math.sqrt(sum);
  const df = (sum * sum) / (a * a / (nt - 1) + b * b / (nh - 1));
  return [se, df];
}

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
  const [se, welchDf] = welchSeAndDf(vt, t.profiles, vh, h.profiles);
  let statistic = 0;
  let df = t.profiles + h.profiles - 2;
  // Both arms constant: the difference is exact.
  let pValue = difference === 0 ? 1 : 0;
  let halfWidth = 0;
  if (se > 0) {
    df = welchDf;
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

function clampCovariance(cov: number, varY: number, varX: number): number {
  if (!Number.isFinite(cov)) return 0;
  const limit = Math.sqrt(varY) * Math.sqrt(varX);
  return Number.isFinite(limit) ? Math.min(Math.max(cov, -limit), limit) : 0;
}

/** Pearson chi-squared goodness-of-fit test (1 df) detecting Sample-Ratio Mismatch at p < 0.001. */
export function computeSrmReference(
  treatmentProfiles: number, holdoutProfiles: number, expectedHoldoutShare: number,
): SrmCheckStats | null {
  if (!Number.isFinite(expectedHoldoutShare) || expectedHoldoutShare <= 0 || expectedHoldoutShare >= 1) return null;
  const nT = Math.floor(boundedPositive(treatmentProfiles, 1e12));
  const nH = Math.floor(boundedPositive(holdoutProfiles, 1e12));
  const total = nT + nH;
  if (total <= 0) return null;
  const expectedH = total * expectedHoldoutShare;
  const expectedT = total - expectedH;
  const chiSquared = (nT - expectedT) ** 2 / expectedT + (nH - expectedH) ** 2 / expectedH;
  const pValue = gammaQ(0.5, chiSquared / 2);
  if (!Number.isFinite(chiSquared) || !Number.isFinite(pValue)) return null;
  return {
    expectedHoldoutShare,
    observedHoldoutShare: nH / total,
    chiSquared,
    pValue,
    detected: total >= MIN_SRM_TOTAL && pValue < SRM_ALPHA,
  };
}

function computeMsprtReference(
  diff: number, varianceV: number, mixingVariance: number, alpha: number, allowSignificant: boolean,
): SequentialInferenceStats | null {
  if (!Number.isFinite(diff) || !Number.isFinite(varianceV) || varianceV <= 0
    || !Number.isFinite(mixingVariance) || mixingVariance <= 0) return null;
  const r = mixingVariance / varianceV;
  const invR = varianceV / mixingVariance;
  const w = 1 / (1 + invR);
  const lnRatio = Number.isFinite(r) ? Math.log1p(r) : Math.log(mixingVariance) - Math.log(varianceV);
  const z = diff / Math.sqrt(varianceV);
  const logLambda = -0.5 * lnRatio + 0.5 * z * z * w;
  if (Number.isNaN(logLambda)) return null;
  const alwaysValidPValue = logLambda <= 0 ? 1 : Math.min(Math.max(Math.exp(-logLambda), 0), 1);
  const halfWidth = Math.sqrt(varianceV) * Math.sqrt((1 + invR) * (2 * Math.log(1 / alpha) + lnRatio));
  const low = diff - halfWidth;
  const high = diff + halfWidth;
  if (!Number.isFinite(alwaysValidPValue) || !Number.isFinite(halfWidth) || !Number.isFinite(low) || !Number.isFinite(high)) {
    return null;
  }
  return {
    mixingVariance,
    alwaysValidPValue,
    confidenceSequence: [low, high],
    significant: allowSignificant && alwaysValidPValue < alpha,
  };
}

/** TypeScript reference matching the Rust/WASM `compute_advanced_holdout_lift` kernel within 1e-9. */
export function computeAdvancedHoldoutLiftReference(
  treatment: HoldoutArmStats, holdout: HoldoutArmStats, options: AdvancedHoldoutLiftOptions = {},
): AdvancedHoldoutLiftStats {
  const minProfilesPerArm = options.minProfilesPerArm ?? DEFAULT_MIN_PROFILES_PER_ARM;
  const base = computeHoldoutLiftReference(treatment, holdout, { minProfilesPerArm });
  const t = normalizeArm(treatment);
  const h = normalizeArm(holdout);
  const minimum = Math.max(boundedPositive(minProfilesPerArm, 1e12), 2);
  const alpha = options.sequentialAlpha !== undefined && Number.isFinite(options.sequentialAlpha)
    && options.sequentialAlpha >= 0.001 && options.sequentialAlpha <= 0.25 ? options.sequentialAlpha : ALPHA;

  const srm = options.expectedHoldoutShare !== undefined
    ? computeSrmReference(t.profiles, h.profiles, options.expectedHoldoutShare)
    : null;
  const srmDetected = srm?.detected === true;
  if (srmDetected) {
    base.conversionSignificant = false;
    base.revenuePerUserSignificant = false;
  }
  const allowSignificant = !base.insufficientSample && !srmDetected;

  let sequentialConversion: SequentialInferenceStats | null = null;
  if (t.profiles > 0 && h.profiles > 0) {
    const pt = t.converters / t.profiles;
    const ph = h.converters / h.profiles;
    const diff = pt - ph;
    const v = pt * (1 - pt) / t.profiles + ph * (1 - ph) / h.profiles;
    const pooled = (t.converters + h.converters) / (t.profiles + h.profiles);
    const defaultTauSq = Math.max(2 * pooled * (1 - pooled) / minimum, 1e-6);
    const tauSq = options.conversionMixingVariance !== undefined
      && Number.isFinite(options.conversionMixingVariance) && options.conversionMixingVariance > 0
      ? options.conversionMixingVariance : defaultTauSq;
    sequentialConversion = computeMsprtReference(diff, v, tauSq, alpha, allowSignificant);
  }

  let revVarTUsed = t.netRevenueVariance;
  let revVarHUsed = h.netRevenueVariance;
  let revDiffUsed = base.revenuePerUserLift;
  let cuped: CupedLiftStats | null = null;
  if (options.cuped && base.revenuePerUserLift !== null && Number.isFinite(base.revenuePerUserLift) && t.profiles >= 2 && h.profiles >= 2) {
    const preMeanT = Number.isFinite(options.cuped.treatmentPreMean) ? options.cuped.treatmentPreMean : 0;
    const preMeanH = Number.isFinite(options.cuped.holdoutPreMean) ? options.cuped.holdoutPreMean : 0;
    const varXT = boundedPositive(options.cuped.treatmentPreVariance, Number.MAX_VALUE);
    const varXH = boundedPositive(options.cuped.holdoutPreVariance, Number.MAX_VALUE);
    const covT = clampCovariance(options.cuped.treatmentCovariance, t.netRevenueVariance, varXT);
    const covH = clampCovariance(options.cuped.holdoutCovariance, h.netRevenueVariance, varXH);
    const denom = (t.profiles - 1) + (h.profiles - 1);
    const wt = (t.profiles - 1) / denom;
    const wh = (h.profiles - 1) / denom;
    const pooledVarX = wt * varXT + wh * varXH;
    const pooledCovXy = wt * covT + wh * covH;
    const theta = pooledVarX > 0 ? pooledCovXy / pooledVarX : 0;
    const quadT = varXT > 0 ? theta * (theta * varXT) : 0;
    const quadH = varXH > 0 ? theta * (theta * varXH) : 0;
    const rawAdjT = t.netRevenueVariance - 2 * theta * covT + quadT;
    const rawAdjH = h.netRevenueVariance - 2 * theta * covH + quadH;
    const adjustedLift = base.revenuePerUserLift - theta * (preMeanT - preMeanH);
    if (Number.isFinite(theta) && Number.isFinite(rawAdjT) && Number.isFinite(rawAdjH) && Number.isFinite(adjustedLift)) {
      const varAdjT = rawAdjT <= 1e-12 * t.netRevenueVariance ? 0 : rawAdjT;
      const varAdjH = rawAdjH <= 1e-12 * h.netRevenueVariance ? 0 : rawAdjH;
      const vtRaw = t.netRevenueVariance / t.profiles;
      const vhRaw = h.netRevenueVariance / h.profiles;
      const vtAdj = varAdjT / t.profiles;
      const vhAdj = varAdjH / h.profiles;
      const [seAdj, welchDf] = welchSeAndDf(vtAdj, t.profiles, vhAdj, h.profiles);
      if (Number.isFinite(seAdj) && Number.isFinite(welchDf)) {
        const scaleRaw = Math.max(vtRaw, vhRaw);
        let varianceReductionPct = 0;
        if (scaleRaw > 0) {
          const ratio = (vtAdj / scaleRaw + vhAdj / scaleRaw) / (vtRaw / scaleRaw + vhRaw / scaleRaw);
          if (Number.isFinite(ratio)) varianceReductionPct = Math.min(Math.max(100 * (1 - ratio), 0), 100);
        }
        let adjustedT: number | null = null;
        let adjustedDf = t.profiles + h.profiles - 2;
        let adjustedPValue = adjustedLift === 0 ? 1 : 0;
        let halfWidth = 0;
        if (seAdj > 0) {
          adjustedDf = welchDf;
          adjustedT = adjustedLift / seAdj;
          adjustedPValue = studentPValue(adjustedT, adjustedDf);
          halfWidth = studentCritical95(adjustedDf) * seAdj;
        }
        const ciLow = adjustedLift - halfWidth;
        const ciHigh = adjustedLift + halfWidth;
        const incRev = adjustedLift * t.profiles;
        const incCiLow = ciLow * t.profiles;
        const incCiHigh = ciHigh * t.profiles;
        if (
          Number.isFinite(adjustedDf) && Number.isFinite(adjustedPValue) && Number.isFinite(halfWidth)
          && Number.isFinite(ciLow) && Number.isFinite(ciHigh)
          && Number.isFinite(incRev) && Number.isFinite(incCiLow) && Number.isFinite(incCiHigh)
          && (adjustedT === null || Number.isFinite(adjustedT))
        ) {
          revVarTUsed = varAdjT;
          revVarHUsed = varAdjH;
          revDiffUsed = adjustedLift;
          cuped = {
            theta,
            varianceReductionPct,
            adjustedLift,
            adjustedRelativeLiftPct: relativePct(adjustedLift, h.netRevenue / h.profiles),
            adjustedCi95: [ciLow, ciHigh],
            adjustedT,
            adjustedDf,
            adjustedPValue,
            adjustedSignificant: allowSignificant && adjustedPValue < ALPHA,
            incrementalNetRevenue: incRev,
            incrementalNetRevenueCi95: [incCiLow, incCiHigh],
          };
        }
      }
    }
  }

  let sequentialRevenue: SequentialInferenceStats | null = null;
  if (revDiffUsed !== null && t.profiles >= 2 && h.profiles >= 2) {
    const v = revVarTUsed / t.profiles + revVarHUsed / h.profiles;
    const denom = (t.profiles - 1) + (h.profiles - 1);
    const pooledUnitVar = ((t.profiles - 1) / denom) * revVarTUsed + ((h.profiles - 1) / denom) * revVarHUsed;
    const defaultTauSq = Math.max(2 * pooledUnitVar / minimum, 1e-6);
    const tauSq = options.revenueMixingVariance !== undefined
      && Number.isFinite(options.revenueMixingVariance) && options.revenueMixingVariance > 0
      ? options.revenueMixingVariance : defaultTauSq;
    sequentialRevenue = computeMsprtReference(revDiffUsed, v, tauSq, alpha, allowSignificant);
  }

  return { base, srm, cuped, sequentialConversion, sequentialRevenue };
}

interface LiftWasm {
  readonly memory: WebAssembly.Memory;
  holdout_lift_input(): number;
  compute_holdout_lift(): number;
  holdout_lift_v2_input?(): number;
  compute_holdout_lift_v2?(): number;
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
    return Number.isFinite(value) ? value : null;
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

/** The WASM v2 kernel's SRM, CUPED, and sequential mSPRT inference, or TypeScript reference if unavailable. */
export function computeAdvancedHoldoutLift(
  treatment: HoldoutArmStats, holdout: HoldoutArmStats, options: AdvancedHoldoutLiftOptions = {},
): AdvancedHoldoutLiftStats & { engine: "wasm" | "typescript" } {
  const wasm = loadLiftWasm();
  if (!wasm?.holdout_lift_v2_input || !wasm?.compute_holdout_lift_v2) {
    return { ...computeAdvancedHoldoutLiftReference(treatment, holdout, options), engine: "typescript" };
  }
  const { engine: _baseEngine, ...base } = computeHoldoutLift(treatment, holdout, {
    ...(options.minProfilesPerArm !== undefined ? { minProfilesPerArm: options.minProfilesPerArm } : {}),
  });
  const input = new DataView(wasm.memory.buffer, wasm.holdout_lift_v2_input(), 20 * 8);
  const c = options.cuped;
  const vals = [
    treatment.profiles, treatment.converters, treatment.netRevenue, treatment.netRevenueVariance,
    holdout.profiles, holdout.converters, holdout.netRevenue, holdout.netRevenueVariance,
    options.minProfilesPerArm ?? DEFAULT_MIN_PROFILES_PER_ARM,
    c ? 1 : 0,
    c ? c.treatmentPreMean : 0, c ? c.holdoutPreMean : 0,
    c ? c.treatmentPreVariance : 0, c ? c.holdoutPreVariance : 0,
    c ? c.treatmentCovariance : 0, c ? c.holdoutCovariance : 0,
    options.expectedHoldoutShare ?? Number.NaN,
    options.sequentialAlpha ?? Number.NaN,
    options.conversionMixingVariance ?? Number.NaN,
    options.revenueMixingVariance ?? Number.NaN,
  ];
  vals.forEach((value, idx) => input.setFloat64(idx * 8, value, true));
  const output = new DataView(wasm.memory.buffer, wasm.compute_holdout_lift_v2(), 28 * 8);
  const read = (i: number) => {
    const value = output.getFloat64(i * 8, true);
    return Number.isFinite(value) ? value : null;
  };
  const srmExpected = read(0);
  const srm: SrmCheckStats | null = srmExpected === null ? null : {
    expectedHoldoutShare: srmExpected,
    observedHoldoutShare: read(1)!,
    chiSquared: read(2)!,
    pValue: read(3)!,
    detected: read(4) === 1,
  };
  if (srm?.detected) {
    base.conversionSignificant = false;
    base.revenuePerUserSignificant = false;
  }
  const cupedTheta = read(5);
  const cuped: CupedLiftStats | null = cupedTheta === null ? null : {
    theta: cupedTheta,
    varianceReductionPct: read(6)!,
    adjustedLift: read(7)!,
    adjustedRelativeLiftPct: read(8),
    adjustedCi95: [read(9)!, read(10)!],
    adjustedT: read(11),
    adjustedDf: read(12)!,
    adjustedPValue: read(13)!,
    adjustedSignificant: read(14) === 1,
    incrementalNetRevenue: read(15)!,
    incrementalNetRevenueCi95: [read(16)!, read(17)!],
  };
  const readSeq = (offset: number): SequentialInferenceStats | null => {
    const tau = read(offset);
    return tau === null ? null : {
      mixingVariance: tau,
      alwaysValidPValue: read(offset + 1)!,
      confidenceSequence: [read(offset + 2)!, read(offset + 3)!],
      significant: read(offset + 4) === 1,
    };
  };
  return {
    base,
    srm,
    cuped,
    sequentialConversion: readSeq(18),
    sequentialRevenue: readSeq(23),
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
  warnings: ("insufficient_sample" | "srm_detected")[];
  excluded_profiles: { suppressed: number; erased: number };
  srm?: {
    expected_holdout_share: number;
    observed_holdout_share: number;
    chi_squared: number;
    p_value: number;
    detected: boolean;
  };
  cuped?: {
    lookback_days?: number;
    theta: number;
    variance_reduction_pct: number;
    adjusted_lift_minor: number;
    adjusted_relative_lift_pct: number | null;
    adjusted_ci95_minor: [number, number];
    t: number | null;
    df: number;
    p_value: number;
    statistically_significant: boolean;
    incremental_net_revenue_minor: number;
    incremental_net_revenue_ci95_minor: [number, number];
  };
  sequential?: {
    method: "msprt";
    alpha: number;
    revenue_basis: "cuped" | "raw";
    conversion: {
      mixing_variance: number;
      always_valid_p_value: number;
      confidence_sequence: [number, number];
      statistically_significant: boolean;
    } | null;
    net_revenue_per_user: {
      mixing_variance: number;
      always_valid_p_value: number;
      confidence_sequence_minor: [number, number];
      statistically_significant: boolean;
    } | null;
  };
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
  cuped?: CupedCovariates & { lookbackDays?: number };
  expectedHoldoutShare?: number;
  sequentialAlpha?: number;
}): JourneyHoldoutLiftReport {
  const minProfilesPerArm = input.minProfilesPerArm ?? DEFAULT_MIN_PROFILES_PER_ARM;
  const sequentialAlpha = input.sequentialAlpha ?? ALPHA;
  const stats = (arm: HoldoutArmRevenue): HoldoutArmStats => ({
    profiles: arm.profiles, converters: arm.converters, netRevenue: arm.netRevenueMinor, netRevenueVariance: arm.netRevenueVariance,
  });
  const adv = computeAdvancedHoldoutLift(stats(input.treatment), stats(input.holdout), {
    minProfilesPerArm,
    ...(input.cuped ? { cuped: input.cuped } : {}),
    ...(input.expectedHoldoutShare !== undefined ? { expectedHoldoutShare: input.expectedHoldoutShare } : {}),
    sequentialAlpha,
  });
  const lift = adv.base;
  const arm = (revenue: HoldoutArmRevenue, rate: number | null, rpu: number | null): HoldoutArmReport => ({
    profiles: revenue.profiles, converters: revenue.converters, conversion_rate: rate,
    gross_revenue_minor: revenue.grossRevenueMinor, refunds_minor: revenue.refundsMinor,
    net_revenue_minor: revenue.netRevenueMinor, net_revenue_per_user_minor: rpu,
  });
  const round = (pair: [number, number] | null): [number, number] | null => pair && [Math.round(pair[0]), Math.round(pair[1])];
  const warnings: ("insufficient_sample" | "srm_detected")[] = [];
  if (lift.insufficientSample) warnings.push("insufficient_sample");
  if (adv.srm?.detected) warnings.push("srm_detected");
  const primarySignificant = adv.cuped ? adv.cuped.adjustedSignificant : lift.revenuePerUserSignificant;
  return {
    journey_id: input.journeyId,
    ...(input.splitNodeId !== undefined ? { split_node_id: input.splitNodeId } : {}),
    currency: input.currency, window_days: input.windowDays, as_of: input.asOf,
    engine: adv.engine, primary_metric: "net_revenue_per_user", min_profiles_per_arm: minProfilesPerArm,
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
    statistically_significant: primarySignificant,
    insufficient_sample: lift.insufficientSample,
    warnings,
    excluded_profiles: input.excluded,
    ...(adv.srm ? {
      srm: {
        expected_holdout_share: adv.srm.expectedHoldoutShare,
        observed_holdout_share: adv.srm.observedHoldoutShare,
        chi_squared: adv.srm.chiSquared,
        p_value: adv.srm.pValue,
        detected: adv.srm.detected,
      },
    } : {}),
    ...(adv.cuped ? {
      cuped: {
        ...(input.cuped?.lookbackDays !== undefined ? { lookback_days: input.cuped.lookbackDays } : {}),
        theta: adv.cuped.theta,
        variance_reduction_pct: adv.cuped.varianceReductionPct,
        adjusted_lift_minor: adv.cuped.adjustedLift,
        adjusted_relative_lift_pct: adv.cuped.adjustedRelativeLiftPct,
        adjusted_ci95_minor: adv.cuped.adjustedCi95,
        t: adv.cuped.adjustedT,
        df: adv.cuped.adjustedDf,
        p_value: adv.cuped.adjustedPValue,
        statistically_significant: adv.cuped.adjustedSignificant,
        incremental_net_revenue_minor: Math.round(adv.cuped.incrementalNetRevenue),
        incremental_net_revenue_ci95_minor: [
          Math.round(adv.cuped.incrementalNetRevenueCi95[0]),
          Math.round(adv.cuped.incrementalNetRevenueCi95[1]),
        ],
      },
    } : {}),
    ...(adv.sequentialConversion || adv.sequentialRevenue ? {
      sequential: {
        method: "msprt",
        alpha: sequentialAlpha,
        revenue_basis: adv.cuped ? "cuped" : "raw",
        conversion: adv.sequentialConversion ? {
          mixing_variance: adv.sequentialConversion.mixingVariance,
          always_valid_p_value: adv.sequentialConversion.alwaysValidPValue,
          confidence_sequence: adv.sequentialConversion.confidenceSequence,
          statistically_significant: adv.sequentialConversion.significant,
        } : null,
        net_revenue_per_user: adv.sequentialRevenue ? {
          mixing_variance: adv.sequentialRevenue.mixingVariance,
          always_valid_p_value: adv.sequentialRevenue.alwaysValidPValue,
          confidence_sequence_minor: adv.sequentialRevenue.confidenceSequence,
          statistically_significant: adv.sequentialRevenue.significant,
        } : null,
      },
    } : {}),
  };
}
