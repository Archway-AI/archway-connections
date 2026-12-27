import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  buildScoringReference, createCohortScorer, MAX_CALIBRATION_ROWS, MAX_COHORT_ROWS, MAX_SCORING_ROWS, SCORE_KEYS,
  scoreProfilesBatch, scoreProfilesReference, scoreProfilesWithReference,
} from "./scoring.ts";
import type { CohortScorer, ProfileScore, ScoringFeatures, ScoringModel } from "./scoring.ts";

const model: ScoringModel = { r: 2, alpha: 15, a: 1, b: 1, p: 4, q: 3, gamma: 10 };

function fixture(i: number): ScoringFeatures {
  return {
    rfm: { recencyDays: 40 - i, frequencyCount: i % 6, monetaryNet: 100 + 2 * i },
    clv: { frequency: i % 5, recency: i, age: 40, monetaryAvg: 10 + i },
    engagement: { verifiedOpens: i / 20, humanClicks: i / 12, sessions: i / 15, purchases: i / 6 },
    localHours: Array.from({ length: 24 }, (_, h) => h === i % 24 ? i : 0),
  };
}

test("matches an independent BG/NBD closed form with a=1 and reports an undefined conditional next date", () => {
  const row = fixture(0);
  const result = scoreProfilesBatch([row], { model });
  const ratio = 90 / 55;
  assert.ok(Math.abs(result.scores[0]!.predictedOrders90d - (Math.log1p(ratio) + ratio / (1 + ratio))) < 1e-10);
  assert.equal(result.scores[0]!.pAlive, 1);
  assert.equal(result.scores[0]!.expectedNextOrderDays, 55);
  assert.equal(scoreProfilesBatch([row], { model: { ...model, r: 1 } }).scores[0]!.expectedNextOrderDays, null);
});

test("predicted_aov is the Gamma-Gamma expected spend per order in both engines", () => {
  const rows = [fixture(0), { ...fixture(0), clv: { frequency: 2, recency: 30, age: 40, monetaryAvg: 30 } }];
  for (const engine of [scoreProfilesBatch, scoreProfilesReference]) {
    const [first, repeat] = engine(rows, { model }).scores;
    // p (gamma + x * mean) / (p x + q - 1): the prior mean 4 * 10 / 2 with no repeat orders, then 4 * 70 / 10.
    assert.equal(first!.predictedAov, 20);
    assert.equal(repeat!.predictedAov, 28);
  }
  assert.ok(SCORE_KEYS.includes("predicted_aov"));
});

test("compiled WASM and the independent TypeScript reference agree across synthetic cohorts", () => {
  // Nine distinct repeat-purchase histories cover a full block and a tail.
  // Duplicates in both must contribute once per profile to the likelihood.
  const repeats = [8, 7, 0, 1, 2, 3, 4, 5, 6, 7, 8].map((day) => ({
    ...fixture(2),
    clv: { frequency: 1, recency: day, age: 45 + day / 10, monetaryAvg: 20 + day },
  }));
  const cohorts = [
    [],
    [fixture(0)],
    repeats,
    Array.from({ length: 40 }, (_, i) => fixture(i)),
    [fixture(0), fixture(0), {
      rfm: { recencyDays: Infinity, frequencyCount: -1, monetaryNet: NaN },
      clv: { frequency: Number.MAX_VALUE, recency: -1, age: 0, monetaryAvg: Infinity },
      engagement: { verifiedOpens: -1, humanClicks: Infinity, sessions: NaN, purchases: 0 },
      localHours: [NaN, -5, Infinity, Number.MAX_VALUE],
    }],
  ];
  let maxError = 0;
  function compare(actual: unknown, expected: unknown, key = "result") {
    if (/\.(rfmRecency|rfmFrequency|rfmMonetary|bestLocalHour)$/.test(key)) {
      assert.equal(actual, expected, key);
    } else if (typeof actual === "number" && typeof expected === "number") {
      maxError = Math.max(maxError, Math.abs(actual - expected));
      assert.ok(Math.abs(actual - expected) <= 1e-9, `${key}: ${actual} != ${expected}`);
    } else if (actual !== null && expected !== null && typeof actual === "object" && typeof expected === "object") {
      assert.deepEqual(Object.keys(actual), Object.keys(expected));
      for (const [child, value] of Object.entries(actual)) {
        compare(value, (expected as Record<string, unknown>)[child], `${key}.${child}`);
      }
    } else {
      assert.equal(actual, expected, key);
    }
  }
  for (const rows of cohorts) {
    for (const options of [{}, { model }, { model: { ...model, r: 0.25, a: 0.25, b: 0.25 } }]) {
      const actual = scoreProfilesBatch(rows, options);
      assert.equal(actual.engine, "wasm");
      const expected = scoreProfilesReference(rows, options);
      compare(actual.scores, expected.scores);
      compare(actual.model, expected.model);
      assert.deepEqual(scoreProfilesBatch(rows, options), actual);
    }
  }
  console.log(`Maximum absolute WASM/TS deviation across ${cohorts.length * 3} cohorts/models (tolerance 1e-9): ${maxError}`);
});

function assertScoresClose(actual: unknown, expected: unknown, key = "scores") {
  if (typeof actual === "number" && typeof expected === "number") {
    assert.ok(Math.abs(actual - expected) <= 1e-9, `${key}: ${actual} != ${expected}`);
  } else if (actual !== null && expected !== null && typeof actual === "object" && typeof expected === "object") {
    assert.deepEqual(Object.keys(actual), Object.keys(expected), key);
    for (const [child, value] of Object.entries(actual)) {
      assertScoresClose(value, (expected as Record<string, unknown>)[child], `${key}.${child}`);
    }
  } else {
    assert.equal(actual, expected, key);
  }
}

test("chunks scored against a reference of the whole cohort match scoring the cohort at once", () => {
  const rows = Array.from({ length: 53 }, (_, i) => fixture(i));
  const whole = scoreProfilesBatch(rows);
  const reference = buildScoringReference(rows);
  const chunked = [];
  for (let start = 0; start < rows.length; start += 7) {
    const chunk = scoreProfilesWithReference(rows.slice(start, start + 7), { model: whole.model, reference });
    assert.equal(chunk.engine, whole.engine);
    assert.deepEqual(chunk.model, whole.model);
    chunked.push(...chunk.scores);
  }
  assertScoresClose(chunked, whole.scores);
});

test("a chunk is ranked against the reference cohort, not against itself", () => {
  const rows = Array.from({ length: 40 }, (_, i) => fixture(i));
  const reference = buildScoringReference(rows);
  const lowest = rows[0]!;
  const alone = scoreProfilesBatch([lowest]).scores[0]!;
  const ranked = scoreProfilesWithReference([lowest], { model: scoreProfilesBatch(rows).model, reference }).scores[0]!;
  assert.equal(alone.rfmMonetary, 3);
  assert.equal(ranked.rfmMonetary, 1);
  assert.throws(() => scoreProfilesWithReference([lowest], { model, reference: buildScoringReference([]) }), RangeError);
  assert.deepEqual(scoreProfilesWithReference([], { model, reference }).scores, []);
});

test("an out-of-sample maximum profile on the chunked path scores 5, never 6", () => {
  const rows = Array.from({ length: 40 }, (_, i) => fixture(i));
  const reference = buildScoringReference(rows);
  const best: ScoringFeatures = {
    ...fixture(0),
    rfm: { recencyDays: 0, frequencyCount: 1_000, monetaryNet: 1e9 },
  };
  const worst: ScoringFeatures = {
    ...fixture(0),
    rfm: { recencyDays: 1e6, frequencyCount: 0, monetaryNet: -1e9 },
  };
  const { model: fitted } = scoreProfilesBatch(rows);
  const [top, bottom] = scoreProfilesWithReference([best, worst], { model: fitted, reference }).scores;
  assert.equal(top!.rfmRecency, 5);
  assert.equal(top!.rfmFrequency, 5);
  assert.equal(top!.rfmMonetary, 5);
  assert.equal(top!.rfmSegment, "champions");
  assert.ok(bottom!.rfmRecency >= 1 && bottom!.rfmFrequency >= 1 && bottom!.rfmMonetary >= 1);
});

test("bounds WASM input and validates the whole frame before scoring", () => {
  const bytes = readFileSync(new URL("../wasm/archway_cdp_scoring.wasm", import.meta.url));
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes));
  const memory = exports.memory as WebAssembly.Memory;
  const input = exports.scoring_input as (rows: number) => number;
  const score = exports.score_profiles as (rows: number) => number;
  assert.throws(() => memory.grow(2048), RangeError);
  assert.notEqual(input(MAX_SCORING_ROWS), 0);
  assert.equal(input(MAX_SCORING_ROWS + 1), 0);
  assert.equal(score(MAX_SCORING_ROWS), 0);
  assert.equal(input(-1), 0);
  assert.notEqual(input(2), 0);
  assert.equal(score(3), 0);
  assert.throws(() => scoreProfilesBatch(new Array(MAX_SCORING_ROWS + 1)), RangeError);
  assert.throws(() => scoreProfilesReference(new Array(MAX_SCORING_ROWS + 1)), RangeError);
});

function cohortFixture(i: number): ScoringFeatures {
  // A fixed LCG gives a repeatable, unsorted cohort with many ties and many non-buyers.
  let seed = (i * 2654435761 + 1013904223) >>> 0;
  const next = (modulus: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % modulus;
  };
  const orders = next(7);
  const hours = Array<number>(24).fill(0);
  hours[next(24)] = next(9);
  return {
    rfm: { recencyDays: orders > 0 ? next(400) : Infinity, frequencyCount: orders, monetaryNet: orders * next(9000) },
    clv: { frequency: Math.max(0, orders - 1), recency: next(200), age: 200 + next(300), monetaryAvg: next(9000) },
    engagement: { verifiedOpens: next(5) / 3, humanClicks: next(3) / 4, sessions: next(4) / 5, purchases: orders / 6 },
    localHours: hours,
  };
}

function runCohort(scorer: CohortScorer, rows: readonly ScoringFeatures[], chunk: number) {
  for (let start = 0; start < rows.length; start += chunk) scorer.push(rows.slice(start, start + chunk));
  const calibration = scorer.calibrate();
  const scores: ProfileScore[] = [];
  for (let start = 0; start < rows.length; start += chunk) scores.push(...scorer.score(rows.slice(start, start + chunk)));
  return { calibration, scores };
}

function assertParity(actual: readonly ProfileScore[], expected: readonly ProfileScore[]) {
  assert.equal(actual.length, expected.length);
  let maxError = 0;
  actual.forEach((score, i) => {
    const other = expected[i]!;
    for (const key of Object.keys(score) as (keyof ProfileScore)[]) {
      const [a, b] = [score[key], other[key]];
      if (typeof a === "number" && typeof b === "number" && !/^(rfm|bestLocalHour)/.test(key)) {
        maxError = Math.max(maxError, Math.abs(a - b));
        assert.ok(Math.abs(a - b) <= 1e-9, `${i}.${key}: ${a} != ${b}`);
      } else if (Array.isArray(a) && Array.isArray(b)) {
        a.forEach((value, h) => assert.ok(Math.abs(value - b[h]!) <= 1e-9, `${i}.${key}[${h}]`));
      } else {
        assert.equal(a, b, `${i}.${key}`);
      }
    }
  });
  return maxError;
}

test("a 25,000-profile cohort scores in 10,000-profile WASM chunks within 1e-9 of the TypeScript reference", () => {
  const rows = Array.from({ length: 25_000 }, (_, i) => cohortFixture(i));
  const wasm = runCohort(createCohortScorer(), rows, 10_000);
  assert.equal(wasm.calibration.rows, 25_000);
  assert.ok(wasm.calibration.fittingRows > MAX_CALIBRATION_ROWS);
  assert.equal(wasm.calibration.calibrationRows, MAX_CALIBRATION_ROWS);
  const reference = runCohort(createCohortScorer({ engine: "typescript" }), rows, 7_000);
  const { model: wasmModel, ...wasmCounts } = wasm.calibration;
  const { model: referenceModel, ...referenceCounts } = reference.calibration;
  assert.deepEqual(wasmCounts, referenceCounts);
  for (const key of Object.keys(model) as (keyof ScoringModel)[]) {
    assert.ok(Math.abs(wasmModel[key] - referenceModel[key]) <= 1e-9, key);
  }
  const maxError = assertParity(wasm.scores, reference.scores);
  // The same cohort chunked differently in the same engine is bit-for-bit identical.
  assert.deepEqual(runCohort(createCohortScorer(), rows, 3_333).scores, wasm.scores);
  console.log(`25,000-profile multi-chunk WASM/TS maximum absolute deviation (tolerance 1e-9): ${maxError}`);
});

test("multi-chunk cohorts within one batch match single-batch scoring exactly", () => {
  const rows = Array.from({ length: 4_001 }, (_, i) => cohortFixture(i));
  const single = scoreProfilesBatch(rows);
  for (const chunk of [1_000, 4_001]) {
    const chunked = runCohort(createCohortScorer(), rows, chunk);
    assert.deepEqual(chunked.calibration.model, single.model);
    assert.deepEqual(chunked.scores, single.scores);
  }
  const reference = scoreProfilesReference(rows);
  assert.deepEqual(runCohort(createCohortScorer({ engine: "typescript" }), rows, 999).scores, reference.scores);
  assertParity(single.scores, reference.scores);
  const fixed = createCohortScorer();
  fixed.push(rows);
  assert.deepEqual(fixed.calibrate({ model }).model, scoreProfilesBatch(rows, { model }).model);
  assert.deepEqual(fixed.score(rows), scoreProfilesBatch(rows, { model }).scores);
});

test("concurrent cohorts keep separate kernel state and enforce the two-pass order", () => {
  const first = createCohortScorer();
  const second = createCohortScorer();
  const rows = Array.from({ length: 50 }, (_, i) => cohortFixture(i));
  first.push(rows.slice(0, 25));
  second.push(rows.slice(25));
  first.push(rows.slice(25));
  assert.throws(() => first.score(rows), /not calibrated/);
  first.calibrate();
  second.calibrate();
  assert.throws(() => first.push(rows), /already calibrated/);
  assert.deepEqual(first.score(rows), scoreProfilesBatch(rows).scores);
  assert.deepEqual(second.score(rows.slice(25)), scoreProfilesBatch(rows.slice(25)).scores);
  const reference = createCohortScorer({ engine: "typescript" });
  assert.equal(reference.engine, "typescript");
  assert.throws(() => reference.push(new Array(MAX_COHORT_ROWS + 1)), RangeError);
});
