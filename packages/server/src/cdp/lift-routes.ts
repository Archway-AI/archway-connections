// SPDX-License-Identifier: Apache-2.0
import { buildJourneyHoldoutLiftReport, computeSrmReference, DEFAULT_MIN_PROFILES_PER_ARM, evaluateTraitAccess, JourneyGraphSchema } from "@archwayai/connections-cdp";
import type { CupedCovariates, HoldoutArmRevenue, JourneyHoldoutLiftReport } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { runWithWorkspaceScope } from "../db/client.ts";
import { nowOf } from "../deps.ts";
import type { Deps } from "../deps.ts";
import { loadDataGraph } from "./data-graph.ts";
import { lookupRecipients } from "./recipients.ts";
import { mountScoreEvaluation } from "./score-evaluation.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const instant = z.iso.datetime().refine((value) => !value.startsWith("0000-"));

export const LiftOptionsSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  windowDays: z.coerce.number().int().min(1).max(365).default(30),
  minProfilesPerArm: z.coerce.number().int().min(2).max(1_000_000).default(DEFAULT_MIN_PROFILES_PER_ARM),
  asOf: instant.optional(),
  journeyVersionId: z.string().regex(UUID_RE).toLowerCase().optional(),
  splitNodeId: z.string().min(1).max(128).optional(),
  cupedLookbackDays: z.coerce.number().int().min(1).max(365).optional(),
  expectedHoldoutShare: z.coerce.number().gt(0).lt(1).optional(),
  sequentialAlpha: z.coerce.number().min(0.001).max(0.25).default(0.05),
  minRevenueLiftMinor: z.string().trim().min(1).pipe(z.coerce.number<string>().int().nonnegative()).optional(),
  maxConversionLoss: z.string().trim().min(1).pipe(z.coerce.number<string>().min(0).max(1)).optional(),
}).refine((o) => (o.minRevenueLiftMinor === undefined) === (o.maxConversionLoss === undefined));

export class LiftInputError extends Error {
  readonly code: "ambiguous_split_node" | "ambiguous_journey_version" | "conflicting_holdout_share";
  readonly splitNodeIds: string[];
  readonly journeyVersionIds: string[];
  constructor(code: LiftInputError["code"], ids: string[] = []) {
    super(code);
    this.code = code;
    this.splitNodeIds = code === "ambiguous_split_node" ? ids : [];
    this.journeyVersionIds = code === "ambiguous_journey_version" ? ids : [];
  }
}

type ArmRow = {
  is_holdout: boolean;
  profiles: number;
  converters: number;
  gross: string;
  refunds: string;
  net: string;
  variance: number;
  pre_mean: number;
  pre_variance: number;
  covariance: number;
};

function expectedHoldoutShareFromGraph(graphJson: unknown, splitNodeId: string | null): number | undefined {
  if (!splitNodeId || !graphJson) return undefined;
  const parsed = JourneyGraphSchema.safeParse(graphJson);
  if (!parsed.success) return undefined;
  const node = parsed.data.nodes.find((n) => n.type === "random_split" && n.id === splitNodeId);
  if (!node || node.type !== "random_split") return undefined;
  const totalWeight = node.arms.reduce((sum, a) => sum + a.weightPct, 0);
  const holdoutWeight = node.arms.filter((a) => a.isHoldout).reduce((sum, a) => sum + a.weightPct, 0);
  if (totalWeight <= 0 || holdoutWeight <= 0 || holdoutWeight >= totalWeight) return undefined;
  return holdoutWeight / totalWeight;
}

type LiftRow = {
  journey_found: boolean;
  split_nodes: string[];
  versions: string[];
  graph_json: unknown;
  assigned_treatment: number;
  assigned_holdout: number;
  suppressed: number;
  erased: number;
  incomplete: number;
  arms: ArmRow[] | null;
};

function experimentDiagnostics(
  report: JourneyHoldoutLiftReport, row: LiftRow, declaredShare: number | undefined, options: z.output<typeof LiftOptionsSchema>,
) {
  const target = declaredShare ?? options.expectedHoldoutShare;
  const assigned = target === undefined ? null : computeSrmReference(row.assigned_treatment, row.assigned_holdout, target);
  const revenue = report.cuped?.adjusted_ci95_minor ?? report.net_revenue_per_user.ci95_minor;
  const conversion = report.conversion.ci95;
  const thresholds = options.minRevenueLiftMinor !== undefined && options.maxConversionLoss !== undefined
    ? { min_revenue_lift_minor: options.minRevenueLiftMinor, max_conversion_loss: options.maxConversionLoss } : null;
  function status() {
    if (!row.versions.length) return "no_assignments";
    if (assigned?.detected || report.srm?.detected) return "allocation_mismatch";
    if (report.insufficient_sample) return "insufficient_sample";
    if (declaredShare === undefined || !assigned || !report.srm) return "unknown_allocation";
    if (row.incomplete) return "window_open";
    if (thresholds && conversion && conversion[1] < -thresholds.max_conversion_loss) return "harm";
    if (!report.statistically_significant || !revenue) return "inconclusive";
    if (revenue[1] < 0) return "harm";
    return revenue[0] > 0 ? "positive" : "inconclusive";
  }
  const decision = status();
  // Query thresholds are retrospective. Even a favorable result needs a prospective evaluation before activation.
  const review = decision === "positive" && thresholds && revenue && conversion
    && revenue[0] > thresholds.min_revenue_lift_minor && conversion[0] >= -thresholds.max_conversion_loss;
  return {
    status: decision,
    journey_version_id: row.versions[0] ?? options.journeyVersionId ?? null,
    allocation_source: declaredShare !== undefined ? "journey_version" : target !== undefined ? "query" : "unknown",
    assigned_profiles: { treatment: row.assigned_treatment, holdout: row.assigned_holdout },
    assignment_srm: assigned ? {
      expected_holdout_share: assigned.expectedHoldoutShare, observed_holdout_share: assigned.observedHoldoutShare,
      chi_squared: assigned.chiSquared, p_value: assigned.pValue, detected: assigned.detected,
    } : null,
    incomplete_profiles: row.incomplete,
    thresholds,
    recommendation: review ? "review_only" : "withhold",
    activation_allowed: false,
  } as const;
}

/**
 * Verified net revenue per profile in each `random_split` arm of a journey. When a journey contains multiple
 * `random_split` nodes, `options.splitNodeId` is required so distinct experiments are never pooled; omitting it
 * throws `LiftInputError("ambiguous_split_node")`. Multiple assigned versions require `journeyVersionId`.
 * A profile's first assignment at the selected split node is its
 * enrollment. Revenue counts verified (`source_trust >= 2`) purchases in the report currency from enrollment until
 * `windowDays` later, less verified refunds of those orders in the same window, with each order's net floored at
 * zero. When `cupedLookbackDays` is supplied, pre-period verified net revenue over `[enrolled_at - lookback, enrolled_at)`
 * drives CUPED variance reduction. Suppressed and erased profiles are left out. Returns null for an unknown journey.
 */
export async function computeJourneyHoldoutLift(
  deps: Deps, workspaceId: string, journeyId: string, options: z.output<typeof LiftOptionsSchema>,
): Promise<(JourneyHoldoutLiftReport & { experiment: ReturnType<typeof experimentDiagnostics> }) | null> {
  const now = nowOf(deps).toISOString();
  const asOf = options.asOf ?? now;
  const versionId = options.journeyVersionId ?? null;
  const splitNodeId = options.splitNodeId ?? null;
  const cupedLookbackDays = options.cupedLookbackDays ?? 0;
  const result = await runWithWorkspaceScope(workspaceId, () =>
    deps.db.execute<LiftRow>(sql`
    WITH split_steps AS (
      SELECT r.journey_version_id, r.profile_id, s.node_id, (s.detail ->> 'is_holdout')::boolean AS is_holdout,
        s.executed_at, s.step_log_id
      FROM journey_runs r
      JOIN journey_run_steps s ON s.workspace_id = r.workspace_id AND s.run_id = r.run_id
      WHERE r.workspace_id = ${workspaceId}::uuid AND r.journey_id = ${journeyId}::uuid
        AND (${versionId}::uuid IS NULL OR r.journey_version_id = ${versionId}::uuid)
        AND s.outcome = 'random_split' AND jsonb_typeof(s.detail -> 'is_holdout') = 'boolean'
        AND s.executed_at <= ${asOf}::timestamptz
    ), split_nodes AS (
      SELECT DISTINCT node_id FROM split_steps
    ), experiment_versions AS (
      SELECT DISTINCT journey_version_id FROM split_steps
      WHERE ${splitNodeId}::text IS NULL OR node_id = ${splitNodeId}::text
    ), assignments AS (
      SELECT DISTINCT ON (s.profile_id) s.profile_id, s.is_holdout, s.executed_at AS enrolled_at
      FROM split_steps s
      WHERE (${splitNodeId}::text IS NULL OR s.node_id = ${splitNodeId}::text)
        AND (SELECT count(*) FROM experiment_versions) = 1
      ORDER BY s.profile_id, s.executed_at, s.step_log_id
    ), classified AS (
      SELECT a.*, p.suppressed_at IS NOT NULL AS suppressed,
        p.profile_id IS NULL OR EXISTS (
          SELECT 1 FROM privacy_erasure_tombstones t WHERE t.workspace_id = ${workspaceId}::uuid
            AND t.person_key_hash IN (encode(sha256(convert_to('erasure:profile:' || a.profile_id, 'UTF8')), 'hex'),
                                      encode(sha256(convert_to('erasure:uid:' || a.profile_id, 'UTF8')), 'hex'))
        ) AS erased
      FROM assignments a
      LEFT JOIN cdp_profiles p ON p.workspace_id = ${workspaceId}::uuid AND p.profile_id = a.profile_id
    ), enrolled AS MATERIALIZED (
      SELECT profile_id, is_holdout, enrolled_at,
        enrolled_at - make_interval(days => ${cupedLookbackDays}::int) AS pre_window_start,
        least(enrolled_at + make_interval(days => ${options.windowDays}::int), ${asOf}::timestamptz) AS window_end
      FROM classified WHERE NOT erased AND NOT suppressed
    ), first_purchases AS (
      -- An order counts once, at its earliest verified purchase event.
      SELECT DISTINCT ON (e.profile_id, coalesce(nullif(e.properties ->> 'order_id', ''), e.event_id))
        e.profile_id, coalesce(nullif(e.properties ->> 'order_id', ''), e.event_id) AS order_key,
        nullif(e.properties ->> 'order_id', '') AS order_id, e.effective_at AS purchased_at,
        e.properties ->> 'currency' AS currency, e.properties -> 'value_minor' AS value
      FROM enrolled n
      JOIN cdp_events e ON e.workspace_id = ${workspaceId}::uuid AND e.profile_id = n.profile_id
        AND e.event_name = 'purchase' AND e.source_trust >= 2 AND e.effective_at <= n.window_end
      ORDER BY e.profile_id, coalesce(nullif(e.properties ->> 'order_id', ''), e.event_id), e.effective_at, e.event_id
    ), purchases AS (
      SELECT f.profile_id, f.order_key, f.order_id, f.purchased_at, n.window_end, (f.value #>> '{}')::numeric AS gross
      FROM first_purchases f JOIN enrolled n USING (profile_id)
      WHERE f.purchased_at >= n.enrolled_at AND f.currency = ${options.currency}
        AND jsonb_typeof(f.value) = 'number' AND (f.value #>> '{}') ~ '^[0-9]{1,16}$'
    ), refund_events AS (
      SELECT DISTINCT ON (p.profile_id, p.order_key, coalesce(nullif(e.properties ->> 'refund_id', ''), e.event_id))
        p.profile_id, p.order_key,
        CASE WHEN jsonb_typeof(e.properties -> 'refund_minor') = 'number' AND (e.properties ->> 'refund_minor') ~ '^[0-9]{1,16}$'
             THEN (e.properties ->> 'refund_minor')::numeric
             ELSE (e.properties ->> 'value_minor')::numeric END AS amount,
        coalesce(jsonb_typeof(e.properties -> 'cumulative_refund_minor') = 'number'
          AND e.properties -> 'cumulative_refund_minor' = e.properties -> 'value_minor'
          AND NOT e.properties ? 'refund_minor', false) AS snapshot
      FROM purchases p
      JOIN cdp_events e ON e.workspace_id = ${workspaceId}::uuid AND e.profile_id = p.profile_id
        AND e.event_name = 'refund' AND e.source_trust >= 2 AND e.properties ->> 'order_id' = p.order_id
        AND e.effective_at BETWEEN p.purchased_at AND p.window_end
      WHERE e.properties ->> 'currency' = ${options.currency} AND jsonb_typeof(e.properties -> 'value_minor') = 'number'
      ORDER BY p.profile_id, p.order_key, coalesce(nullif(e.properties ->> 'refund_id', ''), e.event_id),
        e.effective_at DESC, e.event_id DESC
    ), order_refunds AS (
      -- A cumulative snapshot can overlap individual refunds. Use the larger confirmed amount once.
      SELECT profile_id, order_key, greatest(
        sum(greatest(amount, 0)) FILTER (WHERE NOT snapshot), max(amount) FILTER (WHERE snapshot), 0
      ) AS refunded
      FROM refund_events GROUP BY profile_id, order_key
    ), pre_purchases AS (
      SELECT f.profile_id, f.order_key, f.order_id, f.purchased_at, n.enrolled_at, (f.value #>> '{}')::numeric AS gross
      FROM first_purchases f JOIN enrolled n USING (profile_id)
      WHERE ${cupedLookbackDays}::int > 0
        AND f.purchased_at >= n.pre_window_start AND f.purchased_at < n.enrolled_at
        AND f.currency = ${options.currency}
        AND jsonb_typeof(f.value) = 'number' AND (f.value #>> '{}') ~ '^[0-9]{1,16}$'
    ), pre_refund_events AS (
      SELECT DISTINCT ON (p.profile_id, p.order_key, coalesce(nullif(e.properties ->> 'refund_id', ''), e.event_id))
        p.profile_id, p.order_key,
        CASE WHEN jsonb_typeof(e.properties -> 'refund_minor') = 'number' AND (e.properties ->> 'refund_minor') ~ '^[0-9]{1,16}$'
             THEN (e.properties ->> 'refund_minor')::numeric
             ELSE (e.properties ->> 'value_minor')::numeric END AS amount,
        coalesce(jsonb_typeof(e.properties -> 'cumulative_refund_minor') = 'number'
          AND e.properties -> 'cumulative_refund_minor' = e.properties -> 'value_minor'
          AND NOT e.properties ? 'refund_minor', false) AS snapshot
      FROM pre_purchases p
      JOIN cdp_events e ON e.workspace_id = ${workspaceId}::uuid AND e.profile_id = p.profile_id
        AND e.event_name = 'refund' AND e.source_trust >= 2 AND e.properties ->> 'order_id' = p.order_id
        AND e.effective_at >= p.purchased_at AND e.effective_at < p.enrolled_at
      WHERE e.properties ->> 'currency' = ${options.currency} AND jsonb_typeof(e.properties -> 'value_minor') = 'number'
      ORDER BY p.profile_id, p.order_key, coalesce(nullif(e.properties ->> 'refund_id', ''), e.event_id),
        e.effective_at DESC, e.event_id DESC
    ), pre_order_refunds AS (
      SELECT profile_id, order_key, greatest(
        sum(greatest(amount, 0)) FILTER (WHERE NOT snapshot), max(amount) FILTER (WHERE snapshot), 0
      ) AS refunded
      FROM pre_refund_events GROUP BY profile_id, order_key
    ), per_profile_pre AS (
      SELECT p.profile_id,
        coalesce(sum(p.gross - least(coalesce(r.refunded, 0), p.gross)), 0) AS pre_net
      FROM pre_purchases p
      LEFT JOIN pre_order_refunds r USING (profile_id, order_key)
      GROUP BY p.profile_id
    ), per_profile AS (
      SELECT n.profile_id, n.is_holdout,
        coalesce(sum(p.gross), 0) AS gross,
        coalesce(sum(least(coalesce(r.refunded, 0), p.gross)), 0) AS refunds,
        coalesce(sum(p.gross - least(coalesce(r.refunded, 0), p.gross)), 0) AS net,
        coalesce(max(pp.pre_net), 0) AS pre_net
      FROM enrolled n
      LEFT JOIN purchases p USING (profile_id)
      LEFT JOIN order_refunds r USING (profile_id, order_key)
      LEFT JOIN per_profile_pre pp USING (profile_id)
      GROUP BY n.profile_id, n.is_holdout
    ), arms AS (
      SELECT is_holdout, count(*)::int AS profiles, count(*) FILTER (WHERE net > 0)::int AS converters,
        sum(gross)::text AS gross, sum(refunds)::text AS refunds, sum(net)::text AS net,
        coalesce(var_samp(net), 0)::float8 AS variance,
        coalesce(avg(pre_net), 0)::float8 AS pre_mean,
        coalesce(var_samp(pre_net), 0)::float8 AS pre_variance,
        coalesce(covar_samp(net, pre_net), 0)::float8 AS covariance
      FROM per_profile GROUP BY is_holdout
    )
    SELECT EXISTS (
        SELECT 1 FROM journeys WHERE workspace_id = ${workspaceId}::uuid AND journey_id = ${journeyId}::uuid
      ) AS journey_found,
      coalesce((SELECT array_agg(node_id ORDER BY node_id) FROM split_nodes), ARRAY[]::text[]) AS split_nodes,
      ARRAY(SELECT journey_version_id::text FROM experiment_versions ORDER BY 1) AS versions,
      (SELECT count(*) FROM assignments WHERE is_holdout)::int AS assigned_holdout,
      (SELECT count(*) FROM assignments WHERE NOT is_holdout)::int AS assigned_treatment,
      (SELECT count(*) FROM enrolled WHERE enrolled_at + make_interval(days => ${options.windowDays}::int)
        > least(${asOf}::timestamptz, ${now}::timestamptz))::int AS incomplete,
      (SELECT jsonb_agg(arms) FROM arms) AS arms,
      (SELECT count(*) FILTER (WHERE suppressed AND NOT erased) FROM classified)::int AS suppressed,
      (SELECT count(*) FILTER (WHERE erased) FROM classified)::int AS erased,
      (SELECT jv.graph_json FROM journey_versions jv
       WHERE jv.workspace_id = ${workspaceId}::uuid AND jv.journey_id = ${journeyId}::uuid
       AND jv.version_id = coalesce(${versionId}::uuid, (SELECT journey_version_id FROM experiment_versions LIMIT 1))) AS graph_json
  `),
  );
  const row = result.rows[0]!;
  if (!row.journey_found || (versionId && !row.graph_json && !row.versions.length)) return null;
  if (splitNodeId === null && row.split_nodes.length > 1) {
    throw new LiftInputError("ambiguous_split_node", row.split_nodes);
  }
  if (row.versions.length > 1) throw new LiftInputError("ambiguous_journey_version", row.versions);
  const resolvedSplitNodeId = splitNodeId ?? (row.split_nodes.length === 1 ? row.split_nodes[0]! : null);
  const foundArm = (isHoldout: boolean) => row.arms?.find((a) => a.is_holdout === isHoldout);
  const arm = (isHoldout: boolean): HoldoutArmRevenue => {
    const found = foundArm(isHoldout);
    return {
      profiles: found?.profiles ?? 0, converters: found?.converters ?? 0,
      grossRevenueMinor: Number(found?.gross ?? 0), refundsMinor: Number(found?.refunds ?? 0),
      netRevenueMinor: Number(found?.net ?? 0), netRevenueVariance: found?.variance ?? 0,
    };
  };
  const cuped: (CupedCovariates & { lookbackDays: number }) | undefined = options.cupedLookbackDays ? {
    lookbackDays: options.cupedLookbackDays,
    treatmentPreMean: foundArm(false)?.pre_mean ?? 0,
    holdoutPreMean: foundArm(true)?.pre_mean ?? 0,
    treatmentPreVariance: foundArm(false)?.pre_variance ?? 0,
    holdoutPreVariance: foundArm(true)?.pre_variance ?? 0,
    treatmentCovariance: foundArm(false)?.covariance ?? 0,
    holdoutCovariance: foundArm(true)?.covariance ?? 0,
  } : undefined;
  const declaredShare = expectedHoldoutShareFromGraph(row.graph_json, resolvedSplitNodeId);
  if (declaredShare !== undefined && options.expectedHoldoutShare !== undefined
    && Math.abs(declaredShare - options.expectedHoldoutShare) > 1e-12) {
    throw new LiftInputError("conflicting_holdout_share");
  }
  const expectedHoldoutShare = declaredShare ?? options.expectedHoldoutShare;
  const report = buildJourneyHoldoutLiftReport({
    journeyId, splitNodeId: resolvedSplitNodeId, currency: options.currency, windowDays: options.windowDays, asOf, minProfilesPerArm: options.minProfilesPerArm,
    treatment: arm(false), holdout: arm(true), excluded: { suppressed: row.suppressed, erased: row.erased },
    ...(cuped ? { cuped } : {}),
    ...(expectedHoldoutShare !== undefined ? { expectedHoldoutShare } : {}),
    sequentialAlpha: options.sequentialAlpha,
  });
  return { ...report, experiment: experimentDiagnostics(report, row, declaredShare, options) };
}

const ENGAGEMENT_STATUSES = ["active", "cooling", "sunset_candidate"] as const;
const TRIGGER_SCORES = ["p_alive", "rfm_monetary", "engagement_status", "expected_next_order_days", "best_send_hour", "send_time_confidence"] as const;

export const TriggerOptionsSchema = z.strictObject({
  triggers: z.strictObject({
    churn_risk: z.strictObject({
      enabled: z.boolean().default(true),
      maxPAlive: z.number().min(0).max(1).default(0.35),
      minMonetaryQuintile: z.number().int().min(1).max(5).default(3),
      engagementStatuses: z.array(z.enum(ENGAGEMENT_STATUSES)).min(1).default(["cooling", "sunset_candidate"]),
    }).default({ enabled: true, maxPAlive: 0.35, minMonetaryQuintile: 3, engagementStatuses: ["cooling", "sunset_candidate"] }),
    reorder_window: z.strictObject({
      enabled: z.boolean().default(true),
      windowDays: z.number().positive().max(365).default(7),
      minPAlive: z.number().min(0).max(1).default(0.5),
    }).default({ enabled: true, windowDays: 7, minPAlive: 0.5 }),
  }).default({
    churn_risk: { enabled: true, maxPAlive: 0.35, minMonetaryQuintile: 3, engagementStatuses: ["cooling", "sunset_candidate"] },
    reorder_window: { enabled: true, windowDays: 7, minPAlive: 0.5 },
  }),
  channel: z.enum(["email", "sms", "push", "in_app"]).default("email"),
  limit: z.number().int().min(1).max(5000).default(1000),
  cursor: z.string().regex(UUID_RE).optional(),
  asOf: instant.optional(),
  // Evaluation never sends or enrolls. Campaigns or the JourneyEngine act on the candidates.
  dry_run: z.literal(true).default(true),
});

type TriggerRow = {
  profile_id: string; p_alive: number | null; rfm_monetary: number | null; engagement_status: string | null;
  expected_next_order_days: number | null; best_send_hour: number | null; send_time_confidence: number | null;
  churn_risk: boolean; reorder_window: boolean;
};

export class TriggerInputError extends Error {
  readonly code: "invalid_trigger_options" | "scores_blocked_by_data_graph";
  constructor(code: TriggerInputError["code"]) {
    super(code);
    this.code = code;
  }
}

/**
 * Matches saved predictive scores against transparent thresholds, then keeps only profiles that are found, not
 * erased, not suppressed and subscribed to marketing on the channel. Candidates carry profile IDs and scores only.
 */
export async function evaluatePredictiveTriggers(deps: Deps, workspaceId: string, body: unknown) {
  const parsed = TriggerOptionsSchema.safeParse(body ?? {});
  if (!parsed.success) throw new TriggerInputError("invalid_trigger_options");
  const { triggers: { churn_risk: churn, reorder_window: reorder }, channel, limit, cursor, dry_run } = parsed.data;
  if (!churn.enabled && !reorder.enabled) throw new TriggerInputError("invalid_trigger_options");
  return runWithWorkspaceScope(workspaceId, async () => {
    const { graph } = await loadDataGraph(deps.db, workspaceId);
    if (TRIGGER_SCORES.some((key) => !evaluateTraitAccess(graph, graph.parentModel, key, "segmentation").allowed)) {
      throw new TriggerInputError("scores_blocked_by_data_graph");
    }
    const asOf = parsed.data.asOf ?? nowOf(deps).toISOString();
    const matches = await deps.db.execute<TriggerRow>(sql`
    WITH scores AS (
      SELECT t.profile_id,
        max(t.value_json #>> '{}') FILTER (WHERE t.trait_key = 'p_alive')::float8 AS p_alive,
        max(t.value_json #>> '{}') FILTER (WHERE t.trait_key = 'rfm_monetary')::float8 AS rfm_monetary,
        max(t.value_json #>> '{}') FILTER (WHERE t.trait_key = 'engagement_status') AS engagement_status,
        max(t.value_json #>> '{}') FILTER (WHERE t.trait_key = 'expected_next_order_days')::float8 AS expected_next_order_days,
        max(t.value_json #>> '{}') FILTER (WHERE t.trait_key = 'best_send_hour')::float8 AS best_send_hour,
        max(t.value_json #>> '{}') FILTER (WHERE t.trait_key = 'send_time_confidence')::float8 AS send_time_confidence
      FROM cdp_profile_computed_traits t
      WHERE t.workspace_id = ${workspaceId}::uuid AND t.trait_key = ANY(${sql.param([...TRIGGER_SCORES])}::text[])
        AND t.profile_id > coalesce(${cursor ?? null}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
      GROUP BY t.profile_id
    ), matched AS (
      SELECT s.*,
        ${churn.enabled}::boolean AND s.p_alive <= ${churn.maxPAlive}::float8
          AND s.rfm_monetary >= ${churn.minMonetaryQuintile}::float8
          AND s.engagement_status = ANY(${sql.param(churn.engagementStatuses)}::text[]) AS churn_risk,
        ${reorder.enabled}::boolean AND s.expected_next_order_days <= ${reorder.windowDays}::float8
          AND s.p_alive >= ${reorder.minPAlive}::float8 AS reorder_window
      FROM scores s
    )
    SELECT * FROM matched WHERE churn_risk OR reorder_window ORDER BY profile_id LIMIT ${limit}
  `);
    const rows = matches.rows;
    const recipients = rows.length === 0 ? [] : await lookupRecipients(deps.db, workspaceId, rows.map((r) => r.profile_id), channel, "marketing", asOf);
    const excluded = { erased: 0, not_found: 0, suppressed: 0, unconsented: 0 };
    const candidates = rows.flatMap((row, i) => {
      const recipient = recipients[i];
      if (!recipient || recipient.status === "not_found") return excluded.not_found++, [];
      if (recipient.status === "erased") return excluded.erased++, [];
      if (recipient.suppressed) return excluded.suppressed++, [];
      if (!recipient.has_marketing_consent) return excluded.unconsented++, [];
      const send = {
        recommended_send_hour: row.best_send_hour, send_time_confidence: row.send_time_confidence,
        consent_status: recipient.consent_status,
      };
      return [
        ...(row.churn_risk ? [{
          profile_id: row.profile_id, trigger: "churn_risk" as const,
          reason: `p_alive ${row.p_alive} <= ${churn.maxPAlive}, rfm_monetary ${row.rfm_monetary} >= ${churn.minMonetaryQuintile}, engagement_status ${row.engagement_status}`,
          signals: { p_alive: row.p_alive, rfm_monetary: row.rfm_monetary, engagement_status: row.engagement_status },
          ...send,
        }] : []),
        ...(row.reorder_window ? [{
          profile_id: row.profile_id, trigger: "reorder_window" as const,
          reason: `expected_next_order_days ${row.expected_next_order_days} <= ${reorder.windowDays}, p_alive ${row.p_alive} >= ${reorder.minPAlive}`,
          signals: { expected_next_order_days: row.expected_next_order_days, p_alive: row.p_alive },
          ...send,
        }] : []),
      ];
    });
    return {
      dry_run, as_of: asOf, channel, purpose: "marketing" as const, thresholds: { churn_risk: churn, reorder_window: reorder },
      candidates, excluded, next_cursor: rows.length === limit ? rows[rows.length - 1]!.profile_id : null,
    };
  });
}

export function mountLiftRoutes(admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>) {
  mountScoreEvaluation(admin, deps, workspaceOf, computeJourneyHoldoutLift);
  admin.get("/workspaces/:ws/cdp/journeys/:journeyId/lift", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const journeyId = c.req.param("journeyId");
    if (!w || !UUID_RE.test(journeyId)) return c.json({ error: "not_found" }, 404);
    const options = LiftOptionsSchema.safeParse(c.req.query());
    if (!options.success) return c.json({ error: "invalid_lift_options" }, 400);
    try {
      const report = await computeJourneyHoldoutLift(deps, w.id, journeyId.toLowerCase(), options.data);
      return report ? c.json(report) : c.json({ error: "not_found" }, 404);
    } catch (error) {
      if (error instanceof LiftInputError) {
        if (error.code === "ambiguous_split_node") return c.json({ error: error.code, split_node_ids: error.splitNodeIds }, 409);
        if (error.code === "ambiguous_journey_version") return c.json({ error: error.code, journey_version_ids: error.journeyVersionIds }, 409);
        return c.json({ error: error.code }, 409);
      }
      throw error;
    }
  });

  admin.post("/workspaces/:ws/cdp/triggers/evaluate", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const payload = await c.req.text();
    try {
      return c.json(await evaluatePredictiveTriggers(deps, w.id, payload.trim() ? JSON.parse(payload) : {}));
    } catch (error) {
      if (error instanceof SyntaxError) return c.json({ error: "invalid_trigger_options" }, 400);
      if (error instanceof TriggerInputError) {
        return c.json({ error: error.code }, error.code === "scores_blocked_by_data_graph" ? 403 : 400);
      }
      throw error;
    }
  });
}
