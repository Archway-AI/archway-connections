// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_MIN_PROFILES_PER_ARM, evaluateOrderForecast, evaluateTraitAccess, MAX_SCORING_ROWS } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { withWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { nowOf } from "../deps.ts";
import type { Deps } from "../deps.ts";
import { loadDataGraph } from "./data-graph.ts";
import type { computeJourneyHoldoutLift } from "./lift-routes.ts";
import { lookupRecipients } from "./recipients.ts";
import { scoringGraphAccess } from "./scores.ts";

const instant = z.iso.datetime().refine(value => !value.startsWith("0000-"));
const options = z.strictObject({
  journeyId: z.uuid(), journeyVersionId: z.uuid(), splitNodeId: z.string().min(1).max(128),
  forecastAt: instant, ordersCompleteThrough: instant,
  currency: z.string().regex(/^[A-Z]{3}$/),
  budgetProfiles: z.number().int().min(0).max(MAX_SCORING_ROWS),
  minPredictedOrders: z.number().nonnegative(),
  minRevenueLiftMinor: z.number().int().nonnegative(), maxConversionLoss: z.number().min(0).max(1),
  dry_run: z.literal(true).default(true),
});

type ForecastInput = {
  profile_id: string;
  holdout: boolean;
  valid: boolean;
  orders: number;
  age_days: number;
  span_days: number;
  observed: number;
};

export function mountScoreEvaluation(
  admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>, lift: typeof computeJourneyHoldoutLift,
) {
  admin.post("/workspaces/:ws/cdp/scores/evaluate", async (c) => {
    const ws = await workspaceOf(c.req.param("ws"));
    if (!ws) return c.json({ error: "not_found" }, 404);
    const parsed = options.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_score_evaluation" }, 400);
    const { forecastAt, ordersCompleteThrough, journeyId, journeyVersionId, splitNodeId, currency,
      minRevenueLiftMinor, maxConversionLoss, budgetProfiles, minPredictedOrders } = parsed.data;
    const now = nowOf(deps);
    const cutoff = Date.parse(forecastAt);
    const through = Date.parse(ordersCompleteThrough);
    if (through > now.getTime() || through - cutoff < 90 * 86_400_000) return c.json({ error: "incomplete_window" }, 409);

    return withWorkspaceScope(deps.db, ws.id, async (tx) => {
      const db = tx as unknown as Db;
      const { graph, version } = await loadDataGraph(db, ws.id);
      if (!scoringGraphAccess(graph) || !evaluateTraitAccess(graph, graph.parentModel, "predicted_orders_90d", "segmentation").allowed) {
        return c.json({ error: "scores_blocked_by_data_graph" }, 403);
      }
      const report = await lift({ ...deps, db }, ws.id, journeyId, {
        currency, journeyVersionId, splitNodeId, asOf: ordersCompleteThrough, windowDays: 90,
        minProfilesPerArm: DEFAULT_MIN_PROFILES_PER_ARM, sequentialAlpha: 0.05, minRevenueLiftMinor, maxConversionLoss,
      });
      if (!report) return c.json({ error: "not_found" }, 404);
      const { experiment, excluded_profiles: excluded } = report;
      if (excluded.erased || excluded.suppressed || experiment.incomplete_profiles || report.insufficient_sample
          || experiment.allocation_source !== "journey_version" || !report.srm || report.srm.detected || experiment.assignment_srm?.detected) {
        return c.json({ error: "invalid_experiment_cohort" }, 409);
      }
      const expected = report.arms.treatment.profiles + report.arms.holdout.profiles;
      if (expected > MAX_SCORING_ROWS) return c.json({ error: "scoring_cohort_too_large" }, 409);
      // Reject re-entry and enrollment outside the forecast day instead of silently cherry-picking assignments.
      const { rows } = await tx.execute<ForecastInput>(sql`
        WITH assignments AS (
          SELECT r.profile_id, bool_and(s.detail -> 'is_holdout' = 'true'::jsonb) AS holdout,
            count(*) = 1 AND bool_and(jsonb_typeof(s.detail -> 'is_holdout') = 'boolean'
              AND s.executed_at >= ${forecastAt}::timestamptz
              AND s.executed_at < ${forecastAt}::timestamptz + interval '24 hours') AS valid
          FROM journey_runs r JOIN journey_run_steps s USING (workspace_id, run_id)
          WHERE r.workspace_id = ${ws.id}::uuid AND r.journey_id = ${journeyId}::uuid
            AND r.journey_version_id = ${journeyVersionId}::uuid AND s.node_id = ${splitNodeId}
            AND s.outcome = 'random_split' AND s.executed_at <= ${ordersCompleteThrough}::timestamptz
          GROUP BY r.profile_id
        ), purchases AS (
          SELECT a.profile_id, a.holdout, a.valid, o.created_at, o.created_at < ${forecastAt}::timestamptz AS history
          FROM assignments a LEFT JOIN commerce_orders o ON o.workspace_id = ${ws.id}::uuid AND o.profile_id = a.profile_id
            AND o.status = 'paid' AND o.currency = ${currency}
            AND o.created_at < ${forecastAt}::timestamptz + interval '2160 hours'
        )
        SELECT profile_id, holdout, valid, count(*) FILTER (WHERE history)::int AS orders,
          count(*) FILTER (WHERE NOT history)::int AS observed,
          extract(epoch FROM ${forecastAt}::timestamptz - min(created_at) FILTER (WHERE history))::float8 / 86400 AS age_days,
          extract(epoch FROM max(created_at) FILTER (WHERE history) - min(created_at) FILTER (WHERE history))::float8 / 86400 AS span_days
        FROM purchases GROUP BY profile_id, holdout, valid ORDER BY profile_id
      `);
      if (!expected || rows.length !== expected || rows.some(row => !row.valid || !row.orders)) {
        return c.json({ error: "invalid_forecast_cohort" }, 409);
      }
      if (!rows.some(row => row.observed)) return c.json({ error: "unverified_order_outcomes" }, 409);

      const recipients = await lookupRecipients(db, ws.id, rows.map(row => row.profile_id), "email", "marketing", now.toISOString());
      const evaluation = evaluateOrderForecast(rows.map((row, index) => {
        const recipient = recipients[index];
        return {
          orders: row.orders, ageDays: row.age_days, spanDays: row.span_days, holdout: row.holdout, observed: row.observed,
          eligible: recipient?.status === "ok" && recipient.sendable,
        };
      }), { budgetProfiles, minPredictedOrders });
      return c.json({
        dry_run: true, activation_allowed: false, action: "no_action", channel: "email", currency,
        forecast_at: forecastAt, orders_complete_through: ordersCompleteThrough, data_graph_version: version,
        journey_id: journeyId, split_node_id: splitNodeId, experiment, ...evaluation,
      });
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  });
}
