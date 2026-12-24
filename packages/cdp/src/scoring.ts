// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { logGamma } from "./holdout-lift.ts";

// The package index reaches holdout lift through this module.
export * from "./holdout-lift.ts";

export const SCORE_KEYS = [
  "rfm_recency", "rfm_frequency", "rfm_monetary", "rfm_segment",
  "p_alive", "predicted_orders_90d", "predicted_clv_365d", "predicted_aov", "expected_next_order_days",
  "engagement_score", "engagement_status", "best_send_hour", "send_time_confidence", "send_time_distribution",
] as const;

/** Rows in one batch or WASM frame. Larger cohorts use `createCohortScorer`. */
export const MAX_SCORING_ROWS = 20_000;
/** Rows in one chunked cohort. */
export const MAX_COHORT_ROWS = 250_000;
/** Largest fitting cohort calibrated exactly. Larger cohorts calibrate on a stratified sample. */
export const MAX_CALIBRATION_ROWS = 20_000;
const SEGMENTS = ["champions", "loyal", "potential_loyalist", "at_risk", "hibernating", "new"] as const;
const STATUSES = ["active", "cooling", "sunset_candidate"] as const;

export interface ScoringFeatures {
  rfm: { recencyDays: number; frequencyCount: number; monetaryNet: number };
  clv: { frequency: number; recency: number; age: number; monetaryAvg: number };
  engagement: { verifiedOpens: number; humanClicks: number; sessions: number; purchases: number };
  localHours: readonly number[];
}

export interface ScoringModel {
  r: number;
  alpha: number;
  a: number;
  b: number;
  p: number;
  q: number;
  gamma: number;
}

export interface ProfileScore {
  rfmRecency: number;
  rfmFrequency: number;
  rfmMonetary: number;
  rfmSegment: typeof SEGMENTS[number];
  pAlive: number;
  predictedOrders90d: number;
  predictedClv365d: number;
  /** Gamma-Gamma expected spend per order, in the monetary unit supplied. Independent of `pAlive`. */
  predictedAov: number;
  expectedNextOrderDays: number | null;
  engagementScore: number;
  engagementStatus: typeof STATUSES[number];
  bestLocalHour: number;
  sendTimeConfidence: number;
  sendTimeDistribution: readonly number[];
}

export interface ScoresBatch {
  engine: "wasm" | "typescript";
  model: ScoringModel;
  scores: ProfileScore[];
}

export interface CohortCalibration {
  model: ScoringModel;
  /** Profiles pushed in pass one. */
  rows: number;
  /** Profiles with a paid order. */
  fittingRows: number;
  /** Profiles the model was fitted on: all fitting rows up to `MAX_CALIBRATION_ROWS`, then a stratified sample. */
  calibrationRows: number;
}

/**
 * Two-pass scoring for cohorts above one batch. Pass one pushes every profile so the cohort's RFM ranks,
 * send-time prior and calibration sample are exact. `calibrate` then fits the model once, and pass two scores
 * any chunk of the cohort with the same output as scoring the whole cohort in one batch.
 */
export interface CohortScorer {
  readonly engine: "wasm" | "typescript";
  push(rows: readonly ScoringFeatures[]): void;
  calibrate(options?: { model?: ScoringModel }): CohortCalibration;
  score(rows: readonly ScoringFeatures[]): ProfileScore[];
}

type Clv = ScoringFeatures["clv"];
const MODEL_KEYS = ["r", "alpha", "a", "b", "p", "q", "gamma"] as const;
const DEFAULT_MODEL: Readonly<ScoringModel> = { r: 0.8, alpha: 45, a: 1.5, b: 3, p: 4, q: 3, gamma: 0 };
const LIMITS = [[0.25, 128], [0.25, 36525], [0.25, 128], [0.25, 128], [0.25, 128], [1.25, 128], [0, 1e12]] as const;

function boundedPositive(value: number, max: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(value, max) : 0;
}

function assertBounded(rows: readonly ScoringFeatures[]) {
  if (rows.length > MAX_SCORING_ROWS) throw new RangeError("Scoring cohort exceeds the maximum batch size");
}

const ascending = (a: number, b: number) => a < b ? -1 : a > b ? 1 : 0;

// Adding zero folds -0 into +0, so sorting and equality agree on every key.
function recencyKey({ recencyDays, frequencyCount }: ScoringFeatures["rfm"]): number {
  return Number.isFinite(recencyDays) && recencyDays >= 0 && boundedPositive(frequencyCount, 1e6) > 0 ? -recencyDays + 0 : -Infinity;
}

function frequencyKey({ frequencyCount }: ScoringFeatures["rfm"]): number {
  return Math.floor(boundedPositive(frequencyCount, 1e6));
}

function monetaryKey({ monetaryNet }: ScoringFeatures["rfm"]): number {
  return Number.isFinite(monetaryNet) ? monetaryNet + 0 : 0;
}

/** Exact distribution of one RFM key: sorted distinct values with counts. Chunks merge without loss. */
class RankSketch {
  private values: number[] = [];
  private counts: number[] = [];
  private below: number[] = [];
  private total = 0;

  push(keys: number[]) {
    keys.sort(ascending);
    const values: number[] = [];
    const counts: number[] = [];
    let i = 0;
    let j = 0;
    while (i < this.values.length || j < keys.length) {
      const takeOld = j === keys.length || (i < this.values.length && this.values[i]! <= keys[j]!);
      const value = takeOld ? this.values[i]! : keys[j]!;
      const count = takeOld ? this.counts[i++]! : (j++, 1);
      if (values.length > 0 && values[values.length - 1] === value) counts[counts.length - 1]! += count;
      else {
        values.push(value);
        counts.push(count);
      }
    }
    this.total += keys.length;
    this.values = values;
    this.counts = counts;
    this.below = [];
  }

  seal() {
    let sum = 0;
    this.below = this.counts.map((count) => (sum += count) - count);
  }

  /** Midrank quintile from 1 to 5. Call after the last push. */
  quintile(value: number): number {
    let low = 0;
    let high = this.values.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.values[mid]! < value) low = mid + 1;
      else high = mid;
    }
    const present = this.values[low] === value;
    const start = low < this.values.length ? this.below[low]! : this.total;
    const count = present ? this.counts[low]! : 0;
    // Only a value absent from the cohort can reach 5 before the clamp.
    return 1 + Math.min(4, Math.floor(5 * (2 * start + count) / (2 * Math.max(this.total, 1))));
  }
}

function segment(count: number, r: number, f: number, m: number): ProfileScore["rfmSegment"] {
  if (count <= 1) return "new";
  if (r >= 4 && f >= 4 && m >= 4) return "champions";
  if (r >= 3 && f >= 4) return "loyal";
  if (r <= 2) return f >= 3 ? "at_risk" : "hibernating";
  return "potential_loyalist";
}

function normalizeClv(row: Clv): Clv {
  const age = boundedPositive(row.age, 36525);
  return {
    frequency: row.frequency <= 1e6 ? Math.floor(boundedPositive(row.frequency, 1e6)) : 0,
    recency: boundedPositive(row.recency, age),
    age,
    monetaryAvg: boundedPositive(row.monetaryAvg, 1e12),
  };
}

function normalizeModel(model: ScoringModel): ScoringModel {
  const normalized = { ...DEFAULT_MODEL };
  MODEL_KEYS.forEach((key, i) => {
    const [min, max] = LIMITS[i]!;
    if (Number.isFinite(model[key]) && model[key] >= min && model[key] <= max) normalized[key] = model[key];
  });
  return normalized;
}

function softplus(value: number): number {
  return Math.max(0, value) + Math.log1p(Math.exp(-Math.abs(value)));
}

function logDropout(x: number, recency: number, age: number, m: ScoringModel): number {
  return Math.log(m.a) - Math.log(m.b + x - 1) + (m.r + x) * Math.log1p((age - recency) / (m.alpha + recency));
}

const NODES = [-0.9602898564975363, -0.7966664774136267, -0.525532409916329, -0.1834346424956498,
  0.1834346424956498, 0.525532409916329, 0.7966664774136267, 0.9602898564975363] as const;
const WEIGHTS = [0.1012285362903763, 0.2223810344533745, 0.3137066458778873, 0.362683783378362,
  0.362683783378362, 0.3137066458778873, 0.2223810344533745, 0.1012285362903763] as const;

function expectedTransactions(shape: number, rate: number, a: number, b: number): [number, number] {
  const mode = Math.log(a) - Math.log(b);
  const logDensity = (s: number) => -a * softplus(-s) - b * softplus(s);
  const peak = logDensity(mode);
  const width = 6 * (1 / Math.sqrt(a) + 1 / Math.sqrt(b));
  const low = mode - 42 / a - width;
  const high = mode + 42 / b + width;
  const horizons = [90 / rate, 365 / rate] as const;
  const integrals: [number, number] = [0, 0];
  let denominator = 0;
  const panels = 64;
  for (const [left, right] of [[low, mode], [mode, high]] as const) {
    const half = (right - left) / (2 * panels);
    for (let j = 0; j < panels; j++) {
      const mid = left + (2 * j + 1) * half;
      for (const [i, node] of NODES.entries()) {
        const s = mid + node * half;
        const p = Math.exp(-softplus(-s));
        const weight = WEIGHTS[i]! * half * Math.exp(logDensity(s) - peak);
        denominator += weight;
        for (const i of [0, 1] as const) {
          const horizon = horizons[i];
          const conditional = p === 0 ? shape * horizon : -Math.expm1(-shape * Math.log1p(p * horizon)) / p;
          integrals[i] += weight * conditional;
        }
      }
    }
  }
  return [integrals[0] / denominator, integrals[1] / denominator];
}

function logBeta(a: number, b: number): number {
  return logGamma(a) + logGamma(b) - logGamma(a + b);
}

function optimize(start: ScoringModel, from: number, to: number, likelihood: (m: ScoringModel) => number): ScoringModel {
  let parameters = start;
  let best = likelihood(start);
  for (const step of [1, 0.5, 0.25, 0.125, 0.0625, 0.03125]) {
    for (let iteration = 0; iteration < 4; iteration++) {
      let improved = false;
      for (let i = from; i < to; i++) {
        const key = MODEL_KEYS[i]!;
        const initial = parameters[key];
        const [lo, hi] = LIMITS[i]!;
        for (const direction of [-1, 1]) {
          const candidate = { ...parameters, [key]: Math.max(lo, Math.min(hi, initial * Math.exp(direction * step))) };
          const score = likelihood(candidate);
          if (score > best + 1e-8) {
            parameters = candidate;
            best = score;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }
  }
  return parameters;
}

const calibrationOrder = (a: Clv, b: Clv) =>
  a.frequency - b.frequency || a.age - b.age || a.recency - b.recency || a.monetaryAvg - b.monetaryAvg;

function calibrate(rows: Clv[]): ScoringModel {
  rows.sort(calibrationOrder);
  const monetary = rows.filter((r) => r.frequency > 0 && r.monetaryAvg > 0);
  let m = { ...DEFAULT_MODEL };
  const priorSamples = monetary.length > 0 ? monetary : rows.filter((r) => r.monetaryAvg > 0);
  if (priorSamples.length > 0) {
    const mean = priorSamples.reduce((sum, row) => sum + row.monetaryAvg, 0) / priorSamples.length;
    m.gamma = mean * (m.q - 1) / m.p;
  }
  if (rows.length >= 5 && rows.filter((r) => r.frequency > 0).length >= 2) {
    m = optimize(m, 0, 4, (m) => {
      const baseline = m.r * Math.log(m.alpha) - logGamma(m.r) - logBeta(m.a, m.b);
      return rows.reduce((sum, row) => {
        const x = row.frequency;
        const shape = m.r + x;
        const survived = baseline + logGamma(shape) + logBeta(m.a, m.b + x) - shape * Math.log(m.alpha + row.age);
        return sum + (survived + (x > 0 ? softplus(logDropout(x, row.recency, row.age, m)) : 0));
      }, 0) / rows.length;
    });
  }
  if (monetary.length >= 5 && monetary.some((r) => r.monetaryAvg !== monetary[0]!.monetaryAvg)) {
    m = optimize(m, 4, 7, (m) => {
      const baseline = m.q * Math.log(m.gamma) - logGamma(m.q);
      return monetary.reduce((sum, row) => {
        const x = row.frequency;
        const mean = row.monetaryAvg;
        const px = m.p * x;
        return sum + (baseline + logGamma(px + m.q) - logGamma(px) + (px - 1) * Math.log(mean)
          + px * Math.log(x) - (px + m.q) * Math.log(m.gamma + mean * x));
      }, 0) / monetary.length;
    });
  }
  return m;
}

/**
 * The whole fitting cohort up to `MAX_CALIBRATION_ROWS`. Above that, row `floor(i * n / k)` of the cohort sorted
 * by frequency, age, recency and spend, for each i below k. The sample ignores row order.
 */
function calibrationSample(rows: readonly Clv[]): Clv[] {
  const normalized = rows.map(normalizeClv);
  if (normalized.length <= MAX_CALIBRATION_ROWS) return normalized;
  normalized.sort(calibrationOrder);
  const n = normalized.length;
  return Array.from({ length: MAX_CALIBRATION_ROWS }, (_, i) => normalized[Math.floor(i * n / MAX_CALIBRATION_ROWS)]!);
}

interface SealedCohort {
  recency: RankSketch;
  frequency: RankSketch;
  monetary: RankSketch;
  prior: number[];
  priorTotal: number;
  model: ScoringModel;
}

function scoreRows(rows: readonly ScoringFeatures[], cohort: SealedCohort): ProfileScore[] {
  const { model: m, prior, priorTotal } = cohort;
  return rows.map(({ rfm, clv: rawClv, engagement, localHours }): ProfileScore => {
    const r = cohort.recency.quintile(recencyKey(rfm));
    const count = frequencyKey(rfm);
    const f = cohort.frequency.quintile(count);
    const net = cohort.monetary.quintile(monetaryKey(rfm));
    const { frequency: x, recency, age, monetaryAvg } = normalizeClv(rawClv);
    const shape = m.r + x;
    const rate = m.alpha + age;
    const pAlive = x === 0 ? 1 : Math.exp(-softplus(logDropout(x, recency, age, m)));
    const [days90, days365] = expectedTransactions(shape, rate, m.a, m.b + x);
    const spend = expectedSpend(m, x, monetaryAvg);
    const weighted = 0.1 * boundedPositive(engagement.verifiedOpens, 1e6)
      + 0.3 * boundedPositive(engagement.humanClicks, 1e6)
      + 0.4 * boundedPositive(engagement.sessions, 1e6)
      + 0.8 * boundedPositive(engagement.purchases, 1e6);
    const engagementScore = -100 * Math.expm1(-weighted) + 0;
    const { hour, confidence, distribution } = sendTime(histogram(localHours), prior, priorTotal);
    return {
      rfmRecency: r, rfmFrequency: f, rfmMonetary: net, rfmSegment: segment(count, r, f, net),
      pAlive,
      predictedOrders90d: pAlive * days90,
      predictedClv365d: pAlive * days365 * spend, predictedAov: spend,
      expectedNextOrderDays: shape > 1 ? rate / (shape - 1) : null,
      engagementScore, engagementStatus: engagementScore >= 60 ? "active" : engagementScore >= 20 ? "cooling" : "sunset_candidate",
      bestLocalHour: hour, sendTimeConfidence: confidence, sendTimeDistribution: distribution,
    };
  });
}

/** Gamma-Gamma expected spend per order for normalized CLV inputs, the same expression as the Rust crate. */
function expectedSpend(m: ScoringModel, x: number, monetaryAvg: number): number {
  const observed = monetaryAvg > 0 ? x : 0;
  return m.p * (m.gamma + observed * monetaryAvg) / (m.p * observed + m.q - 1);
}

const histogram = (localHours: readonly number[]) => Array.from({ length: 24 }, (_, h) => boundedPositive(localHours[h] ?? 0, 1e6));

/** `prior` holds the cohort's hourly counts plus one; it carries the weight of 12 observations. */
function sendTime(bins: readonly number[], prior: readonly number[], priorTotal: number) {
  const samples = bins.reduce((sum, count) => sum + count, 0);
  const distribution = bins.map((count, h) => (count + 12 * (prior[h]! / priorTotal)) / (samples + 12));
  const hour = distribution.reduce((best, probability, h) => probability > distribution[best]! ? h : best, 0);
  return { hour, confidence: samples / (samples + 12), distribution };
}

function referenceCohortScorer(): CohortScorer {
  const sketches = { recency: new RankSketch(), frequency: new RankSketch(), monetary: new RankSketch() };
  const sums = Array<number>(24).fill(0);
  const fitting: Clv[] = [];
  let rows = 0;
  let sealed: SealedCohort | undefined;
  return {
    engine: "typescript",
    push(chunk) {
      if (sealed) throw new Error("Scoring cohort is already calibrated");
      if (rows + chunk.length > MAX_COHORT_ROWS) throw new RangeError("Scoring cohort exceeds the maximum cohort size");
      sketches.recency.push(chunk.map(({ rfm }) => recencyKey(rfm)));
      sketches.frequency.push(chunk.map(({ rfm }) => frequencyKey(rfm)));
      sketches.monetary.push(chunk.map(({ rfm }) => monetaryKey(rfm)));
      for (const row of chunk) {
        for (let h = 0; h < 24; h++) sums[h]! += boundedPositive(row.localHours[h] ?? 0, 1e6);
        if (row.rfm.frequencyCount >= 1) fitting.push(row.clv);
      }
      rows += chunk.length;
    },
    calibrate(options = {}) {
      if (sealed) throw new Error("Scoring cohort is already calibrated");
      for (const sketch of Object.values(sketches)) sketch.seal();
      const model = options.model ? normalizeModel(options.model) : calibrate(calibrationSample(fitting));
      const prior = sums.map((sum) => boundedPositive(sum, 1e12) + 1);
      sealed = { ...sketches, prior, priorTotal: prior.reduce((sum, count) => sum + count, 0), model };
      return { model, rows, fittingRows: fitting.length, calibrationRows: Math.min(fitting.length, MAX_CALIBRATION_ROWS) };
    },
    score(chunk) {
      if (!sealed) throw new Error("Scoring cohort is not calibrated");
      return scoreRows(chunk, sealed);
    },
  };
}

export function scoreProfilesReference(rows: readonly ScoringFeatures[], options: { model?: ScoringModel } = {}): ScoresBatch {
  assertBounded(rows);
  const cohort = referenceCohortScorer();
  cohort.push(rows);
  const { model } = cohort.calibrate(options);
  return { engine: "typescript", model, scores: cohort.score(rows) };
}

/**
 * The cohort-relative inputs of a scoring run: the sorted RFM keys behind the quintiles and the hourly counts behind the
 * send-time prior. Built from a calibration sample, it ranks chunks of a cohort of any size against one common
 * population. `createCohortScorer` is exact up to `MAX_COHORT_ROWS`; this trades exactness for unbounded size.
 */
export interface ScoringReference {
  readonly size: number;
  readonly recency: Float64Array;
  readonly frequency: Float64Array;
  readonly monetary: Float64Array;
  readonly hourCounts: readonly number[];
}

export function buildScoringReference(rows: readonly ScoringFeatures[]): ScoringReference {
  const sorted = (key: (rfm: ScoringFeatures["rfm"]) => number) => Float64Array.from(rows, ({ rfm }) => key(rfm)).sort();
  const hourCounts = Array<number>(24).fill(0);
  for (const { localHours } of rows) histogram(localHours).forEach((count, h) => { hourCounts[h]! += count; });
  return { size: rows.length, recency: sorted(recencyKey), frequency: sorted(frequencyKey), monetary: sorted(monetaryKey), hourCounts };
}

/** The midrank quintile of `value` among the sorted `keys`, clamped to 1-5 for a value outside the sample. */
function quintileAmong(keys: Float64Array, value: number): number {
  const search = (inclusive: boolean) => {
    let low = 0;
    let high = keys.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (keys[mid]! < value || (inclusive && keys[mid]! === value)) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  return Math.min(5, Math.max(1, 1 + Math.floor(5 * (search(false) + search(true)) / (2 * keys.length))));
}

/** Scores one chunk of a cohort with a fixed model. RFM quintiles and send-time priors come from `reference`, not the chunk. */
export function scoreProfilesWithReference(
  rows: readonly ScoringFeatures[],
  options: { model: ScoringModel; reference: ScoringReference },
): ScoresBatch {
  const { reference } = options;
  if (rows.length > 0 && reference.size === 0) throw new RangeError("Scoring reference is empty");
  const batch = scoreProfilesBatch(rows, { model: options.model });
  const prior = reference.hourCounts.map((count) => count + 1);
  const priorTotal = prior.reduce((sum, count) => sum + count, 0);
  const scores = batch.scores.map((score, i): ProfileScore => {
    const { rfm, localHours } = rows[i]!;
    const r = quintileAmong(reference.recency, recencyKey(rfm));
    const f = quintileAmong(reference.frequency, frequencyKey(rfm));
    const m = quintileAmong(reference.monetary, monetaryKey(rfm));
    const { hour, confidence, distribution } = sendTime(histogram(localHours), prior, priorTotal);
    return {
      ...score, rfmRecency: r, rfmFrequency: f, rfmMonetary: m, rfmSegment: segment(frequencyKey(rfm), r, f, m),
      bestLocalHour: hour, sendTimeConfidence: confidence, sendTimeDistribution: distribution,
    };
  });
  return { ...batch, scores };
}

interface ScoringWasm {
  readonly memory: WebAssembly.Memory;
  scoring_input(rows: number): number;
  score_profiles(rows: number): number;
  cohort_begin(): number;
  cohort_push(rows: number): number;
  calibrate_from_sample(): number;
  score_profiles_with_model(rows: number): number;
}

let wasmModule: WebAssembly.Module | null | undefined;
let wasm: ScoringWasm | null | undefined;

function loadScoringModule(): WebAssembly.Module | null {
  if (wasmModule === undefined) {
    try {
      wasmModule = new WebAssembly.Module(readFileSync(new URL("../wasm/archway_cdp_scoring.wasm", import.meta.url)));
    } catch {
      wasmModule = null;
    }
  }
  return wasmModule;
}

function instantiate(): ScoringWasm | null {
  const module = loadScoringModule();
  return module && new WebAssembly.Instance(module).exports as unknown as ScoringWasm;
}

function loadScoringWasm(): ScoringWasm | null {
  if (wasm === undefined) wasm = instantiate();
  return wasm;
}

const INPUT_HEADER = 8;
const INPUT_WIDTH = 35;
const OUTPUT_HEADER = 7;
const OUTPUT_WIDTH = 36;

function writeHeader(kernel: ScoringWasm, pointer: number, model: ScoringModel | undefined) {
  const header = new DataView(kernel.memory.buffer, pointer, INPUT_HEADER * 8);
  header.setFloat64(0, model ? 1 : 0, true);
  if (model) MODEL_KEYS.forEach((key, i) => header.setFloat64((i + 1) * 8, model[key], true));
}

function writeFrame(kernel: ScoringWasm, rows: readonly ScoringFeatures[], model?: ScoringModel) {
  const pointer = kernel.scoring_input(rows.length);
  if (pointer === 0) throw new Error("Scoring kernel rejected the input size");
  writeHeader(kernel, pointer, model);
  const input = new DataView(kernel.memory.buffer, pointer, (INPUT_HEADER + rows.length * INPUT_WIDTH) * 8);
  rows.forEach(({ rfm, clv, engagement, localHours }, i) => {
    const offset = INPUT_HEADER + i * INPUT_WIDTH;
    const numbers = [rfm.recencyDays, rfm.frequencyCount, rfm.monetaryNet, clv.frequency, clv.recency, clv.age, clv.monetaryAvg,
      engagement.verifiedOpens, engagement.humanClicks, engagement.sessions, engagement.purchases];
    numbers.forEach((value, i) => input.setFloat64((offset + i) * 8, value, true));
    for (let h = 0; h < 24; h++) input.setFloat64((offset + 11 + h) * 8, localHours[h] ?? 0, true);
  });
}

function readModel(view: DataView): ScoringModel {
  const model = { ...DEFAULT_MODEL };
  MODEL_KEYS.forEach((key, i) => { model[key] = view.getFloat64(i * 8, true); });
  return model;
}

/** The WASM frame has no AOV column. AOV depends only on the model the kernel returns and the row's CLV inputs. */
function readScores(kernel: ScoringWasm, pointer: number, rows: readonly ScoringFeatures[]): ScoresBatch {
  if (pointer === 0) throw new Error("Scoring kernel rejected the input frame");
  const output = new DataView(kernel.memory.buffer, pointer, (OUTPUT_HEADER + rows.length * OUTPUT_WIDTH) * 8);
  const model = readModel(output);
  const scores = rows.map((features, row): ProfileScore => {
    const offset = OUTPUT_HEADER + row * OUTPUT_WIDTH;
    const read = (i: number) => output.getFloat64((offset + i) * 8, true);
    const next = read(7);
    const { frequency, monetaryAvg } = normalizeClv(features.clv);
    return {
      rfmRecency: read(0), rfmFrequency: read(1), rfmMonetary: read(2), rfmSegment: SEGMENTS[read(3)]!,
      pAlive: read(4), predictedOrders90d: read(5), predictedClv365d: read(6),
      predictedAov: expectedSpend(model, frequency, monetaryAvg), expectedNextOrderDays: next < 0 ? null : next,
      engagementScore: read(8), engagementStatus: STATUSES[read(9)]!,
      bestLocalHour: read(10), sendTimeConfidence: read(11), sendTimeDistribution: Array.from({ length: 24 }, (_, h) => read(h + 12)),
    };
  });
  return { engine: "wasm", model, scores };
}

export function scoreProfilesBatch(rows: readonly ScoringFeatures[], options: { model?: ScoringModel } = {}): ScoresBatch {
  assertBounded(rows);
  const kernel = loadScoringWasm();
  if (!kernel) return scoreProfilesReference(rows, options);
  writeFrame(kernel, rows, options.model);
  return readScores(kernel, kernel.score_profiles(rows.length), rows);
}

function frames<T>(rows: readonly T[]): (readonly T[])[] {
  const result: (readonly T[])[] = [];
  for (let start = 0; start < rows.length; start += MAX_SCORING_ROWS) result.push(rows.slice(start, start + MAX_SCORING_ROWS));
  return result;
}

/** Each WASM cohort owns its own instance, so concurrent cohorts never share kernel state. */
function wasmCohortScorer(kernel: ScoringWasm): CohortScorer {
  kernel.cohort_begin();
  let rows = 0;
  let calibrated = false;
  return {
    engine: "wasm",
    push(chunk) {
      if (calibrated) throw new Error("Scoring cohort is already calibrated");
      if (rows + chunk.length > MAX_COHORT_ROWS) throw new RangeError("Scoring cohort exceeds the maximum cohort size");
      for (const frame of frames(chunk)) {
        writeFrame(kernel, frame);
        if (kernel.cohort_push(frame.length) !== 1) throw new Error("Scoring kernel rejected the cohort frame");
      }
      rows += chunk.length;
    },
    calibrate(options = {}) {
      if (calibrated) throw new Error("Scoring cohort is already calibrated");
      writeHeader(kernel, kernel.scoring_input(0), options.model);
      const pointer = kernel.calibrate_from_sample();
      if (pointer === 0) throw new Error("Scoring kernel rejected the calibration");
      calibrated = true;
      const output = new DataView(kernel.memory.buffer, pointer, 10 * 8);
      return {
        model: readModel(output), rows: output.getFloat64(56, true),
        fittingRows: output.getFloat64(64, true), calibrationRows: output.getFloat64(72, true),
      };
    },
    score(chunk) {
      if (!calibrated) throw new Error("Scoring cohort is not calibrated");
      return frames(chunk).flatMap((frame) => {
        writeFrame(kernel, frame);
        return readScores(kernel, kernel.score_profiles_with_model(frame.length), frame).scores;
      });
    },
  };
}

export function createCohortScorer(options: { engine?: "auto" | "typescript" } = {}): CohortScorer {
  const kernel = options.engine === "typescript" ? null : instantiate();
  return kernel ? wasmCohortScorer(kernel) : referenceCohortScorer();
}
