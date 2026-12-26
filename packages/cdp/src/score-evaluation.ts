// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { MAX_SCORING_ROWS, scoreProfilesBatch } from "./scoring.ts";
import type { ScoringFeatures } from "./scoring.ts";

export interface OrderForecastObservation {
  orders: number;
  ageDays: number;
  spanDays: number;
  observed: number;
  holdout: boolean;
  eligible: boolean;
}

type Prediction = OrderForecastObservation & { predicted: number };

function summarize(rows: readonly Prediction[]) {
  const sum = (value: (row: Prediction) => number) => rows.reduce((total, row) => total + value(row), 0);
  const error = sum(row => Math.abs(row.observed - row.predicted));
  return {
    profiles: rows.length,
    predicted_orders: sum(row => row.predicted),
    observed_orders: sum(row => row.observed),
    mean_absolute_error: rows.length ? error / rows.length : null,
  };
}

function byArm(rows: readonly Prediction[]) {
  return {
    profiles: rows.length,
    treatment: summarize(rows.filter(row => !row.holdout)),
    holdout: summarize(rows.filter(row => row.holdout)),
  };
}

/**
 * Replay a fixed budget over paid buyers, supplied in stable profile order for ties.
 * BG/NBD order counts use only purchase frequency, age and recency. No spend or engagement feature enters the fit.
 */
export function evaluateOrderForecast(
  cohort: readonly OrderForecastObservation[], policy: { minPredictedOrders: number; budgetProfiles: number },
) {
  if (!Number.isSafeInteger(policy.budgetProfiles) || policy.budgetProfiles < 0 || policy.budgetProfiles > MAX_SCORING_ROWS
      || !Number.isFinite(policy.minPredictedOrders) || policy.minPredictedOrders < 0) {
    throw new RangeError("Invalid order forecast policy");
  }
  if (!cohort.some(row => row.holdout) || !cohort.some(row => !row.holdout) || cohort.some(row =>
    !Number.isSafeInteger(row.orders) || row.orders < 1 || !Number.isSafeInteger(row.observed) || row.observed < 0
    || !Number.isFinite(row.ageDays) || !Number.isFinite(row.spanDays) || row.spanDays < 0 || row.spanDays > row.ageDays
    || typeof row.holdout !== "boolean" || typeof row.eligible !== "boolean")) {
    throw new RangeError("Invalid order forecast cohort");
  }
  const hours = Array<number>(24).fill(0);
  const features: ScoringFeatures[] = cohort.map(row => ({
    rfm: { frequencyCount: row.orders, recencyDays: row.ageDays - row.spanDays, monetaryNet: 0 },
    clv: { frequency: row.orders - 1, recency: row.spanDays, age: row.ageDays, monetaryAvg: 0 },
    engagement: { verifiedOpens: 0, humanClicks: 0, sessions: 0, purchases: 0 },
    localHours: hours,
  }));
  const { engine, scores, model: { r, alpha, a, b } } = scoreProfilesBatch(features);
  const predictions = cohort.map((row, i) => ({ ...row, position: i, predicted: scores[i]!.predictedOrders90d }));
  const eligible = predictions.filter(row => row.eligible && row.predicted >= policy.minPredictedOrders);
  const selected = eligible.slice().sort((left, right) => right.predicted - left.predicted).slice(0, policy.budgetProfiles);
  const selectedByArm = byArm(selected);
  const eligibleControl = summarize(eligible.filter(row => row.holdout));
  // Sample without replacement in the original profile order. Match the ranked
  // count within each arm so a different arm mix cannot explain the comparison.
  const seed = "order-replay-v1";
  const shuffled = eligible.map(row => ({
    row, key: createHash("sha256").update(`${seed}/${row.position}`).digest(),
  })).sort((a, b) => a.key.compare(b.key));
  const remaining = { holdout: selectedByArm.holdout.profiles, treatment: selectedByArm.treatment.profiles };
  const sample: Prediction[] = [];
  for (const { row } of shuffled) {
    const arm = row.holdout ? "holdout" : "treatment";
    if (!remaining[arm]) continue;
    remaining[arm]--;
    sample.push(row);
  }
  const bands = [0, 0.5, 1, 2].map((lower, index, breaks) => {
    const upper = breaks[index + 1] ?? null;
    return {
      lower, upper,
      ...summarize(predictions.filter(row => row.holdout && row.predicted >= lower && (upper === null || row.predicted < upper))),
    };
  });
  return {
    model: { key: "predicted_orders_90d", revision: "bg-nbd-count-replay-v1", engine, parameters: { r, alpha, a, b } },
    calibration: { ...byArm(predictions), holdout_bands: bands },
    policy: {
      eligible: eligible.length, budget_profiles: policy.budgetProfiles, min_predicted_orders: policy.minPredictedOrders,
      ranking: "predicted_orders_90d_desc_then_profile_id_asc", exploration_budget: 0,
      no_action: { contacts: 0, historical_holdout: eligibleControl },
      randomized: { seed, sampling: "without_replacement_by_arm", ...byArm(sample) },
      selected: selectedByArm, lowest_selected_score: selected.at(-1)?.predicted ?? null,
      uniform_holdout_expected_orders: eligibleControl.profiles
        ? selectedByArm.holdout.profiles * eligibleControl.observed_orders / eligibleControl.profiles : null,
    },
  };
}
