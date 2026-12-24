// SPDX-License-Identifier: Apache-2.0
import {
  buildScoringReference, MAX_SCORING_ROWS, SCORE_KEYS, scoreProfilesBatch, scoreProfilesWithReference,
} from "@archwayai/connections-cdp";
import type { ProfileScore, ScoringFeatures } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { runWithWorkspaceScope } from "../db/client.ts";
import { inTransaction } from "../deps.ts";
import type { Deps } from "../deps.ts";
import { loadDataGraph, materializerLockKey } from "./data-graph.ts";

export const ScoreOptionsSchema = z.strictObject({
  asOf: z.iso.datetime().refine((value) => !value.startsWith("0000-")).optional(),
  timezone: z.string().min(1).max(64).regex(/^[A-Za-z0-9_+/-]+$/).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
});

export class ScoreInputError extends Error {
  readonly code: string;
  constructor(code: "invalid_score_options" | "unknown_timezone" | "ambiguous_currency" | "unsupported_scoring_graph") {
    super(code);
    this.code = code;
  }
}

export const DEFAULT_SCORING_CHUNK_SIZE = 5_000;

/** Both default to values the scoring kernel accepts. Tests and operators may lower them. */
export interface ScoreRunLimits {
  /** Profiles scored and written per statement once the workspace outgrows the calibration sample. */
  readonly chunkSize?: number;
  /** Most profiles used to calibrate the model. A workspace this small or smaller is scored as one cohort. */
  readonly sampleSize?: number;
}

function limitOf(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > MAX_SCORING_ROWS) {
    throw new RangeError(`${name} must be an integer from 1 to ${MAX_SCORING_ROWS}`);
  }
  return value;
}

interface FeatureRow extends Record<string, unknown> {
  profile_id: string;
  unconverted_refunds: number;
  orders: number;
  monetary_net: number;
  monetary_avg: number;
  days_since_purchase: number | null;
  purchase_recency: number;
  purchase_age: number;
  verified_opens: number;
  human_clicks: number;
  sessions: number;
  purchases: number;
  local_hours: Record<string, number> | null;
}

/**
 * Scores every eligible profile of the workspace. Calibration uses a deterministic sample of at most `sampleSize`
 * profiles. A workspace no larger than the sample is scored as one cohort. A larger one is scored in chunks with the
 * sample's model, ranked against the sample, so memory stays bounded by the sample and a chunk.
 */
export async function computeScores(deps: Deps, workspaceId: string, options?: unknown, limits: ScoreRunLimits = {}) {
  const sampleSize = limitOf(limits.sampleSize, MAX_SCORING_ROWS, "sampleSize");
  const chunkSize = limitOf(limits.chunkSize, DEFAULT_SCORING_CHUNK_SIZE, "chunkSize");
  const parsed = ScoreOptionsSchema.safeParse(options === undefined ? {} : options);
  if (!parsed.success) throw new ScoreInputError("invalid_score_options");
  const { asOf, timezone = "UTC", currency } = parsed.data;
  return runWithWorkspaceScope(workspaceId, () => inTransaction(deps, async (tx) => {
    await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(workspaceId)}, 0))`);
    if (!(await loadDataGraph(tx.db, workspaceId, false)).isDefault) throw new ScoreInputError("unsupported_scoring_graph");
    const clock = await tx.db.execute<{ computed_at: Date; timezone_known: boolean }>(sql`
      SELECT clock_timestamp() AS computed_at,
        EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = ${timezone}) AS timezone_known
    `);
    if (!clock.rows[0]!.timezone_known) throw new ScoreInputError("unknown_timezone");
    const computedAt = (deps.now?.() ?? new Date(clock.rows[0]!.computed_at)).toISOString();
    const cutoff = asOf ?? computedAt;
    const isEligible = sql`p.workspace_id = ${workspaceId}::uuid AND p.suppressed_at IS NULL AND p.created_at <= ${cutoff}::timestamptz`;
    // One currency for the whole workspace, so chunks cannot each pick a different one.
    const denomination = (await tx.db.execute<{ currency: string | null; ambiguous: boolean }>(sql`
      SELECT coalesce(${currency ?? null}::text, min(o.currency)) AS currency,
        ${currency ?? null}::text IS NULL AND min(o.currency) <> max(o.currency) AS ambiguous
      FROM cdp_profiles p JOIN commerce_orders o ON o.workspace_id = p.workspace_id AND o.profile_id = p.profile_id
      WHERE ${isEligible} AND o.status = 'paid' AND o.created_at <= ${cutoff}::timestamptz
    `)).rows[0]!;
    if (denomination.ambiguous) throw new ScoreInputError("ambiguous_currency");

    const loadFeatures = (profileIds: readonly string[]) => tx.db.execute<FeatureRow>(sql`
      WITH eligible AS MATERIALIZED (
        SELECT p.profile_id, p.attributes ->> 'timezone' AS profile_zone
        FROM cdp_profiles p
        WHERE ${isEligible} AND p.profile_id = ANY(${sql.param([...profileIds])}::uuid[])
        ORDER BY p.profile_id
        FOR UPDATE OF p
      ), profiles AS MATERIALIZED (
        SELECT p.profile_id, coalesce(zone.name, ${timezone}) AS zone
        FROM eligible p LEFT JOIN pg_timezone_names zone ON zone.name = p.profile_zone
      ), paid AS MATERIALIZED (
        SELECT o.profile_id, o.order_id, o.currency, o.total_minor, o.created_at
        FROM profiles p JOIN commerce_orders o USING (profile_id)
        WHERE o.workspace_id = ${workspaceId}::uuid AND o.status = 'paid' AND o.created_at <= ${cutoff}::timestamptz
      ), selected_orders AS MATERIALIZED (
        SELECT o.*, row_number() OVER (PARTITION BY o.profile_id ORDER BY o.created_at, o.order_id) AS purchase_number
        FROM paid o WHERE o.currency = ${denomination.currency}::text
      ), denominated_orders AS MATERIALIZED (
        -- An order priced in one currency and paid in another carries both totals.
        SELECT o.*, paid_in.currency AS presentment_currency, paid_in.total_minor AS presentment_total_minor
        FROM selected_orders o LEFT JOIN LATERAL (
          SELECT e.properties ->> 'presentment_currency' AS currency,
            (e.properties ->> 'presentment_total_minor')::numeric AS total_minor
          FROM cdp_events e
          WHERE e.workspace_id = ${workspaceId}::uuid AND e.profile_id = o.profile_id AND e.event_name = 'purchase'
            AND e.source_trust >= 2 AND e.properties ->> 'order_id' = o.order_id
            AND (e.properties ->> 'presentment_total_minor') ~ '^[1-9][0-9]{0,15}$'
          ORDER BY e.effective_at DESC, e.event_id DESC LIMIT 1
        ) paid_in ON true
      ), refund_events AS (
        SELECT DISTINCT ON (o.profile_id, o.order_id, coalesce(nullif(e.properties ->> 'refund_id', ''), e.event_id))
          o.profile_id, o.order_id,
          CASE WHEN e.properties ->> 'currency' = o.currency THEN 'order'
               WHEN e.properties ->> 'currency' = o.presentment_currency THEN 'presentment'
               ELSE 'unconverted' END AS denomination,
          CASE WHEN jsonb_typeof(e.properties -> 'refund_minor') = 'number'
                    AND (e.properties ->> 'refund_minor') ~ '^[0-9]{1,16}$'
                    AND (e.properties -> 'refund_minor') <= '9007199254740991'::jsonb
               THEN (e.properties ->> 'refund_minor')::numeric
               ELSE (e.properties ->> 'value_minor')::numeric END AS refund_minor,
          coalesce(jsonb_typeof(e.properties -> 'cumulative_refund_minor') = 'number'
            AND e.properties -> 'cumulative_refund_minor' = e.properties -> 'value_minor'
            AND NOT e.properties ? 'refund_minor', false) AS snapshot
        FROM denominated_orders o
        JOIN cdp_events e ON e.workspace_id = ${workspaceId}::uuid AND e.profile_id = o.profile_id
          AND e.event_name = 'refund' AND e.effective_at BETWEEN o.created_at AND ${cutoff}::timestamptz
          AND e.properties ->> 'order_id' = o.order_id
        WHERE e.source_trust >= 2 AND jsonb_typeof(e.properties -> 'value_minor') = 'number'
        ORDER BY o.profile_id, o.order_id, coalesce(nullif(e.properties ->> 'refund_id', ''), e.event_id),
          e.effective_at DESC, e.event_id DESC
      ), denominated_refunds AS (
        -- A snapshot can overlap any or all individual refunds. Use the larger confirmed amount once.
        SELECT profile_id, order_id, denomination, greatest(
          sum(greatest(refund_minor, 0)) FILTER (WHERE NOT snapshot),
          max(refund_minor) FILTER (WHERE snapshot), 0
        ) AS total FROM refund_events WHERE denomination <> 'unconverted'
        GROUP BY profile_id, order_id, denomination
      ), refunds AS (
        -- Converted at the order's own two totals, after summing, so a full refund nets to exactly zero.
        SELECT r.profile_id, r.order_id, sum(CASE r.denomination WHEN 'order' THEN r.total
          ELSE round(r.total * o.total_minor / o.presentment_total_minor) END) AS total
        FROM denominated_refunds r JOIN denominated_orders o USING (profile_id, order_id)
        GROUP BY r.profile_id, r.order_id
      ), order_values AS (
        SELECT o.*, greatest(o.total_minor - coalesce(r.total, 0), 0) AS net_minor
        FROM selected_orders o LEFT JOIN refunds r USING (profile_id, order_id)
      ), purchase_features AS (
        SELECT profile_id, count(*)::float8 AS orders,
          sum(net_minor)::float8 AS monetary_net,
          coalesce(avg(net_minor) FILTER (WHERE purchase_number > 1),
            CASE WHEN count(*) = 1 THEN max(net_minor) END)::float8 AS monetary_avg,
          (extract(epoch FROM ${cutoff}::timestamptz - max(created_at)) / 86400)::float8 AS days_since_purchase,
          (extract(epoch FROM max(created_at) - min(created_at)) / 86400)::float8 AS purchase_recency,
          (extract(epoch FROM ${cutoff}::timestamptz - min(created_at)) / 86400)::float8 AS purchase_age
        FROM order_values GROUP BY profile_id
      ), signals AS (
        SELECT e.profile_id, p.zone, e.effective_at AS occurred_at,
          CASE e.event_name WHEN 'message_opened' THEN 'open' WHEN 'message_clicked' THEN 'click' ELSE 'session' END AS kind
        FROM profiles p JOIN cdp_events e USING (profile_id)
        WHERE e.workspace_id = ${workspaceId}::uuid
          AND e.effective_at BETWEEN ${cutoff}::timestamptz - interval '8760 hours' AND ${cutoff}::timestamptz
          AND lower(coalesce(e.properties ->> 'is_bot', 'false')) NOT IN ('true','1')
          AND (
            e.event_name IN ('session_start', 'session_started')
            OR (
              e.event_name IN ('message_opened', 'message_clicked')
              AND e.source_trust >= 2
              AND e.properties ->> 'channel' = 'email'
              AND e.properties @> '{"verified_human":true}'
              AND lower(coalesce(e.properties ->> 'apple_mpp', 'false')) NOT IN ('true','1')
              AND lower(coalesce(e.properties ->> 'is_mpp', 'false')) NOT IN ('true','1')
            )
          )
        UNION ALL
        SELECT o.profile_id, p.zone, o.created_at, 'purchase'
        FROM paid o JOIN profiles p USING (profile_id)
        WHERE o.created_at >= ${cutoff}::timestamptz - interval '8760 hours'
      ), localized AS (
        SELECT profile_id, kind, extract(hour FROM occurred_at AT TIME ZONE zone)::int AS local_hour,
          exp(-ln(2::float8) * extract(epoch FROM ${cutoff}::timestamptz - occurred_at)::float8 / 86400
            / CASE kind WHEN 'open' THEN 14 WHEN 'click' THEN 30 WHEN 'session' THEN 30 ELSE 60 END) AS decayed_weight,
          occurred_at
        FROM signals
      ), behavior AS (
        SELECT profile_id,
          sum(decayed_weight ORDER BY occurred_at) FILTER (WHERE kind = 'open') AS verified_opens,
          sum(decayed_weight ORDER BY occurred_at) FILTER (WHERE kind = 'click') AS human_clicks,
          sum(decayed_weight ORDER BY occurred_at) FILTER (WHERE kind = 'session') AS sessions,
          sum(decayed_weight ORDER BY occurred_at) FILTER (WHERE kind = 'purchase') AS purchases
        FROM localized GROUP BY profile_id
      ), histogram AS (
        SELECT profile_id, jsonb_object_agg(local_hour, events) AS hours
        FROM (
          SELECT profile_id, local_hour, count(*) AS events FROM localized GROUP BY profile_id, local_hour
        ) bins GROUP BY profile_id
      )
      SELECT p.profile_id,
        coalesce(o.orders, 0) AS orders, coalesce(o.monetary_net, 0) AS monetary_net, coalesce(o.monetary_avg, 0) AS monetary_avg,
        o.days_since_purchase, coalesce(o.purchase_recency, 0) AS purchase_recency, coalesce(o.purchase_age, 0) AS purchase_age,
        coalesce(b.verified_opens, 0) AS verified_opens, coalesce(b.human_clicks, 0) AS human_clicks,
        coalesce(b.sessions, 0) AS sessions, coalesce(b.purchases, 0) AS purchases, h.hours AS local_hours,
        (SELECT count(*)::int FROM refund_events WHERE denomination = 'unconverted') AS unconverted_refunds
      FROM eligible p
      LEFT JOIN purchase_features o USING (profile_id)
      LEFT JOIN behavior b USING (profile_id)
      LEFT JOIN histogram h USING (profile_id)
      ORDER BY p.profile_id
    `);
    const toFeatures = (r: FeatureRow): ScoringFeatures => ({
      rfm: { recencyDays: r.days_since_purchase ?? Infinity, frequencyCount: r.orders, monetaryNet: r.monetary_net },
      clv: { frequency: Math.max(0, r.orders - 1), recency: r.purchase_recency, age: r.purchase_age, monetaryAvg: r.monetary_avg },
      engagement: { verifiedOpens: r.verified_opens, humanClicks: r.human_clicks, sessions: r.sessions, purchases: r.purchases },
      localHours: Array.from({ length: 24 }, (_, hour) => r.local_hours?.[hour] ?? 0),
    });
    const toTraits = (rows: readonly FeatureRow[], scores: readonly ProfileScore[]) => rows.map((row, i) => {
      const s = scores[i]!;
      const hasPurchase = row.orders > 0;
      return {
        profile_id: row.profile_id,
        scores: {
          rfm_recency: s.rfmRecency, rfm_frequency: s.rfmFrequency, rfm_monetary: s.rfmMonetary, rfm_segment: s.rfmSegment,
          p_alive: hasPurchase ? s.pAlive : null,
          predicted_orders_90d: hasPurchase ? s.predictedOrders90d : null,
          predicted_clv_365d: hasPurchase ? s.predictedClv365d : null,
          predicted_aov: hasPurchase ? s.predictedAov : null,
          expected_next_order_days: hasPurchase ? s.expectedNextOrderDays : null,
          engagement_score: s.engagementScore, engagement_status: s.engagementStatus,
          best_send_hour: s.bestLocalHour, send_time_confidence: s.sendTimeConfidence, send_time_distribution: s.sendTimeDistribution,
        } satisfies Record<typeof SCORE_KEYS[number], unknown>,
      };
    });

    // Calibrate on the profiles with the smallest md5 of their id: the same sample on every rerun. One extra id says
    // whether the sample is the whole workspace.
    const picked = await tx.db.execute<{ profile_id: string }>(sql`
      SELECT p.profile_id FROM cdp_profiles p WHERE ${isEligible}
      ORDER BY md5(p.profile_id::text) COLLATE "C", p.profile_id
      LIMIT ${sampleSize + 1}
    `);
    const sampleIsWorkspace = picked.rows.length <= sampleSize;
    const sample = await loadFeatures(picked.rows.slice(0, sampleSize).map((row) => row.profile_id));
    const sampleFeatures = sample.rows.map(toFeatures);
    const calibrated = scoreProfilesBatch(sampleFeatures);
    await tx.db.execute(sql`
      WITH ineligible AS (
        SELECT profile_id FROM cdp_profiles
        WHERE workspace_id = ${workspaceId}::uuid AND (suppressed_at IS NOT NULL OR created_at > ${cutoff}::timestamptz)
      ), cleared AS (
        DELETE FROM cdp_profile_computed_traits t USING ineligible p
        WHERE t.workspace_id = ${workspaceId}::uuid AND t.profile_id = p.profile_id
          AND t.trait_key = ANY(${sql.param([...SCORE_KEYS])}::text[])
        RETURNING t.profile_id
      )
      UPDATE cdp_profiles p
      SET traits_cache = p.traits_cache - ${sql.param([...SCORE_KEYS])}::text[]
      FROM ineligible i
      WHERE p.workspace_id = ${workspaceId}::uuid AND p.profile_id = i.profile_id
        AND p.traits_cache ?| ${sql.param([...SCORE_KEYS])}::text[]
    `);
    const persist = async (profiles: ReturnType<typeof toTraits>) => (await tx.db.execute<{ count: number }>(sql`
      WITH upserted AS (
        INSERT INTO cdp_profile_computed_traits (workspace_id, profile_id, trait_key, value_json, computed_at)
        SELECT ${workspaceId}::uuid, p.profile_id, s.key, s.value, ${computedAt}::timestamptz
        FROM jsonb_to_recordset(${JSON.stringify(profiles)}::jsonb) AS p(profile_id uuid, scores jsonb)
        CROSS JOIN LATERAL jsonb_each(p.scores) s
        ON CONFLICT (workspace_id, profile_id, trait_key) DO UPDATE
          SET value_json = excluded.value_json, computed_at = excluded.computed_at
        RETURNING profile_id, trait_key, value_json
      ), refreshed AS (
        SELECT profile_id, jsonb_object_agg(trait_key, value_json) AS traits FROM upserted GROUP BY profile_id
      ), cache AS (
        UPDATE cdp_profiles p SET traits_cache = p.traits_cache || r.traits
        FROM refreshed r
        WHERE p.workspace_id = ${workspaceId}::uuid AND p.profile_id = r.profile_id
        RETURNING p.profile_id
      )
      SELECT count(*)::int AS count FROM upserted
    `)).rows[0]!.count;

    let scanned = 0;
    let persisted = 0;
    let unconvertedRefunds = 0;
    const write = async (rows: readonly FeatureRow[], scores: readonly ProfileScore[]) => {
      for (let start = 0; start < rows.length; start += chunkSize) {
        persisted += await persist(toTraits(rows.slice(start, start + chunkSize), scores.slice(start, start + chunkSize)));
      }
      scanned += rows.length;
      // Each chunk reports the refunds of its own profiles. They are left out of monetary values because their currency
      // matches neither of the order's totals.
      unconvertedRefunds += rows[0]?.unconverted_refunds ?? 0;
    };
    if (sampleIsWorkspace) {
      await write(sample.rows, calibrated.scores);
    } else {
      // The workspace is larger than the sample. Score all of it in chunks with the sample's model and rankings, paging
      // by profile_id so no chunk is skipped or repeated.
      const reference = buildScoringReference(sampleFeatures);
      let after: string | undefined;
      for (;;) {
        const page = await tx.db.execute<{ profile_id: string }>(sql`
          SELECT p.profile_id FROM cdp_profiles p
          WHERE ${isEligible} ${after === undefined ? sql.empty() : sql`AND p.profile_id > ${after}::uuid`}
          ORDER BY p.profile_id LIMIT ${chunkSize}
        `);
        if (page.rows.length === 0) break;
        const chunk = await loadFeatures(page.rows.map((row) => row.profile_id));
        await write(chunk.rows, scoreProfilesWithReference(chunk.rows.map(toFeatures), { model: calibrated.model, reference }).scores);
        after = page.rows.at(-1)!.profile_id;
        if (page.rows.length < chunkSize) break;
      }
    }
    return {
      scanned, persisted, computedAt, asOf: cutoff, currency: denomination.currency,
      unconvertedRefunds, engine: calibrated.engine, calibration: calibrated.model,
    };
  }));
}
