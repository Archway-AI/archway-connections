// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";

export const SCORE_KEYS = [
  "rfm_recency", "rfm_frequency", "rfm_monetary", "rfm_segment",
  "p_alive", "predicted_orders_90d", "predicted_clv_365d", "predicted_aov", "expected_next_order_days",
  "engagement_score", "engagement_status", "best_send_hour", "send_time_confidence", "send_time_distribution",
] as const;

/** The most rows one scoring call accepts, which is also the WASM frame limit. A workspace has no such limit: it is scored in chunks. */
export const MAX_SCORING_ROWS = 20_000;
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

const MODEL_KEYS = ["r", "alpha", "a", "b", "p", "q", "gamma"] as const;
const DEFAULT_MODEL: Readonly<ScoringModel> = { r: 0.8, alpha: 45, a: 1.5, b: 3, p: 4, q: 3, gamma: 0 };
const LIMITS = [[0.25, 128], [0.25, 36525], [0.25, 128], [0.25, 128], [0.25, 128], [1.25, 128], [0, 1e12]] as const;

function boundedPositive(value: number, max: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(value, max) : 0;
}

function assertBounded(rows: readonly ScoringFeatures[]) {
  if (rows.length > MAX_SCORING_ROWS) throw new RangeError("Scoring cohort exceeds the maximum batch size");
}

function quintiles(values: readonly number[]): number[] {
  const order = values.map((_, i) => i).sort((a, b) => values[a]! - values[b]!);
  const result = Array<number>(order.length);
  let start = 0;
  while (start < order.length) {
    let end = start + 1;
    while (end < order.length && values[order[start]!] === values[order[end]!]) end++;
    const score = 1 + Math.floor(5 * (start + end) / (2 * order.length));
    for (let i = start; i < end; i++) result[order[i]!] = score;
    start = end;
  }
  return result;
}

function segment(count: number, r: number, f: number, m: number): ProfileScore["rfmSegment"] {
  if (count <= 1) return "new";
  if (r >= 4 && f >= 4 && m >= 4) return "champions";
  if (r >= 3 && f >= 4) return "loyal";
  if (r <= 2) return f >= 3 ? "at_risk" : "hibernating";
  return "potential_loyalist";
}

function normalizeClv(row: ScoringFeatures["clv"]): ScoringFeatures["clv"] {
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

const GAMMA_COEFFICIENTS = [676.5203681218851, -1259.1392167224028, 771.3234287776531,
  -176.6150291621406, 12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7];

function logGamma(x: number): number {
  const z = x - 1;
  const sum = GAMMA_COEFFICIENTS.reduce((sum, coefficient, i) => sum + coefficient / (z + i + 1), 0.9999999999998099);
  const t = z + 7.5;
  return 0.9189385332046727 + (z + 0.5) * Math.log(t) - t + Math.log(sum);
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

function calibrate(rows: ScoringFeatures["clv"][]): ScoringModel {
  rows.sort((a, b) => a.frequency - b.frequency || a.age - b.age || a.recency - b.recency || a.monetaryAvg - b.monetaryAvg);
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

const recencyKey = ({ recencyDays, frequencyCount }: ScoringFeatures["rfm"]) =>
  Number.isFinite(recencyDays) && recencyDays >= 0 && boundedPositive(frequencyCount, 1e6) > 0 ? -recencyDays : -Infinity;
const orderCount = ({ frequencyCount }: ScoringFeatures["rfm"]) => Math.floor(boundedPositive(frequencyCount, 1e6));
const netKey = ({ monetaryNet }: ScoringFeatures["rfm"]) => Number.isFinite(monetaryNet) ? monetaryNet : 0;
const histogram = (localHours: readonly number[]) => Array.from({ length: 24 }, (_, h) => boundedPositive(localHours[h] ?? 0, 1e6));

/** `prior` holds the cohort's hourly counts plus one; it carries the weight of 12 observations. */
function sendTime(bins: readonly number[], prior: readonly number[], priorTotal: number) {
  const samples = bins.reduce((sum, count) => sum + count, 0);
  const distribution = bins.map((count, h) => (count + 12 * (prior[h]! / priorTotal)) / (samples + 12));
  const hour = distribution.reduce((best, probability, h) => probability > distribution[best]! ? h : best, 0);
  return { hour, confidence: samples / (samples + 12), distribution };
}

export function scoreProfilesReference(rows: readonly ScoringFeatures[], options: { model?: ScoringModel } = {}): ScoresBatch {
  assertBounded(rows);
  const clv = rows.map((row) => normalizeClv(row.clv));
  const m = options.model ? normalizeModel(options.model) : calibrate(clv.filter((_, i) => rows[i]!.rfm.frequencyCount >= 1));
  const r = quintiles(rows.map(({ rfm }) => recencyKey(rfm)));
  const counts = rows.map(({ rfm }) => orderCount(rfm));
  const f = quintiles(counts);
  const net = quintiles(rows.map(({ rfm }) => netKey(rfm)));
  const histograms = rows.map(({ localHours }) => histogram(localHours));
  const prior = Array.from({ length: 24 }, (_, h) => histograms.reduce((sum, bins) => sum + bins[h]!, 0) + 1);
  const priorTotal = prior.reduce((sum, count) => sum + count, 0);

  const scores = rows.map(({ engagement }, i): ProfileScore => {
    const { frequency: x, recency, age, monetaryAvg } = clv[i]!;
    const shape = m.r + x;
    const rate = m.alpha + age;
    const pAlive = x === 0 ? 1 : Math.exp(-softplus(logDropout(x, recency, age, m)));
    const [days90, days365] = expectedTransactions(shape, rate, m.a, m.b + x);
    const observed = monetaryAvg > 0 ? x : 0;
    const spend = m.p * (m.gamma + observed * monetaryAvg) / (m.p * observed + m.q - 1);
    const weighted = 0.1 * boundedPositive(engagement.verifiedOpens, 1e6)
      + 0.3 * boundedPositive(engagement.humanClicks, 1e6)
      + 0.4 * boundedPositive(engagement.sessions, 1e6)
      + 0.8 * boundedPositive(engagement.purchases, 1e6);
    const engagementScore = -100 * Math.expm1(-weighted) + 0;
    const { hour, confidence, distribution } = sendTime(histograms[i]!, prior, priorTotal);
    return {
      rfmRecency: r[i]!, rfmFrequency: f[i]!, rfmMonetary: net[i]!,
      rfmSegment: segment(counts[i]!, r[i]!, f[i]!, net[i]!),
      pAlive,
      predictedOrders90d: pAlive * days90,
      predictedClv365d: pAlive * days365 * spend, predictedAov: spend,
      expectedNextOrderDays: shape > 1 ? rate / (shape - 1) : null,
      engagementScore, engagementStatus: engagementScore >= 60 ? "active" : engagementScore >= 20 ? "cooling" : "sunset_candidate",
      bestLocalHour: hour, sendTimeConfidence: confidence, sendTimeDistribution: distribution,
    };
  });
  return { engine: "typescript", model: m, scores };
}

/**
 * The cohort-relative inputs of a scoring run: the sorted RFM keys behind the quintiles and the hourly counts behind the
 * send-time prior. Built from a calibration sample, it lets a large cohort be scored in chunks and still be ranked
 * against one common population. A sample that holds the whole cohort reproduces whole-cohort scoring exactly.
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
  return { size: rows.length, recency: sorted(recencyKey), frequency: sorted(orderCount), monetary: sorted(netKey), hourCounts };
}

/** The midrank quintile of `value` among the sorted `keys`, the same rule `quintiles` applies within a cohort. */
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
  // A value above every calibration key ranks at the very top (midrank = size), which the formula maps to 6: clamp to the 1-5 scale.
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
    const f = quintileAmong(reference.frequency, orderCount(rfm));
    const m = quintileAmong(reference.monetary, netKey(rfm));
    const { hour, confidence, distribution } = sendTime(histogram(localHours), prior, priorTotal);
    return {
      ...score, rfmRecency: r, rfmFrequency: f, rfmMonetary: m, rfmSegment: segment(orderCount(rfm), r, f, m),
      bestLocalHour: hour, sendTimeConfidence: confidence, sendTimeDistribution: distribution,
    };
  });
  return { ...batch, scores };
}

interface ScoringWasm {
  readonly memory: WebAssembly.Memory;
  scoring_input(rows: number): number;
  score_profiles(rows: number): number;
}

let wasm: ScoringWasm | null | undefined;

function loadScoringWasm(): ScoringWasm | null {
  if (wasm === undefined) {
    try {
      const bytes = readFileSync(new URL("../wasm/archway_cdp_scoring.wasm", import.meta.url));
      const module = new WebAssembly.Module(bytes);
      wasm = new WebAssembly.Instance(module).exports as unknown as ScoringWasm;
    } catch {
      wasm = null;
    }
  }
  return wasm;
}

const INPUT_HEADER = 8;
const INPUT_WIDTH = 35;
const OUTPUT_HEADER = 7;
const OUTPUT_WIDTH = 37;

export function scoreProfilesBatch(rows: readonly ScoringFeatures[], options: { model?: ScoringModel } = {}): ScoresBatch {
  assertBounded(rows);
  const kernel = loadScoringWasm();
  if (!kernel) return scoreProfilesReference(rows, options);
  const pointer = kernel.scoring_input(rows.length);
  if (pointer === 0) throw new Error("Scoring kernel rejected the input size");
  const input = new DataView(kernel.memory.buffer, pointer, (INPUT_HEADER + rows.length * INPUT_WIDTH) * 8);
  input.setFloat64(0, options.model ? 1 : 0, true);
  if (options.model) {
    const model = options.model;
    MODEL_KEYS.forEach((key, i) => input.setFloat64((i + 1) * 8, model[key], true));
  }
  rows.forEach(({ rfm, clv, engagement, localHours }, i) => {
    const offset = INPUT_HEADER + i * INPUT_WIDTH;
    const numbers = [rfm.recencyDays, rfm.frequencyCount, rfm.monetaryNet, clv.frequency, clv.recency, clv.age, clv.monetaryAvg,
      engagement.verifiedOpens, engagement.humanClicks, engagement.sessions, engagement.purchases];
    numbers.forEach((value, i) => input.setFloat64((offset + i) * 8, value, true));
    for (let h = 0; h < 24; h++) input.setFloat64((offset + 11 + h) * 8, localHours[h] ?? 0, true);
  });

  const outputPointer = kernel.score_profiles(rows.length);
  if (outputPointer === 0) throw new Error("Scoring kernel rejected the input frame");
  const output = new DataView(kernel.memory.buffer, outputPointer, (OUTPUT_HEADER + rows.length * OUTPUT_WIDTH) * 8);
  const model = { ...DEFAULT_MODEL };
  MODEL_KEYS.forEach((key, i) => { model[key] = output.getFloat64(i * 8, true); });
  const scores = Array.from({ length: rows.length }, (_, row): ProfileScore => {
    const offset = OUTPUT_HEADER + row * OUTPUT_WIDTH;
    const read = (i: number) => output.getFloat64((offset + i) * 8, true);
    const next = read(7);
    return {
      rfmRecency: read(0), rfmFrequency: read(1), rfmMonetary: read(2), rfmSegment: SEGMENTS[read(3)]!,
      pAlive: read(4), predictedOrders90d: read(5), predictedClv365d: read(6), predictedAov: read(36), expectedNextOrderDays: next < 0 ? null : next,
      engagementScore: read(8), engagementStatus: STATUSES[read(9)]!,
      bestLocalHour: read(10), sendTimeConfidence: read(11), sendTimeDistribution: Array.from({ length: 24 }, (_, h) => read(h + 12)),
    };
  });
  return { engine: "wasm", model, scores };
}
