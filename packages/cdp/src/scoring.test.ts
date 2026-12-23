import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  buildScoringReference, MAX_SCORING_ROWS, SCORE_KEYS, scoreProfilesBatch, scoreProfilesReference, scoreProfilesWithReference,
} from "./scoring.ts";
import type { ScoringFeatures, ScoringModel } from "./scoring.ts";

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
  const cohorts = [
    [],
    [fixture(0)],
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
