// SPDX-License-Identifier: Apache-2.0
import {
  createCohortScorer, evaluateColumnAccess, evaluateEventPropertyAccess, MAX_COHORT_ROWS, MAX_SCORING_ROWS, SCORE_KEYS,
} from "@archwayai/connections-cdp";
import type { ProfileScore, SchemaGraph, ScoringFeatures } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { runWithWorkspaceScope } from "../db/client.ts";
import { inTransaction } from "../deps.ts";
import type { Deps } from "../deps.ts";
import { loadDataGraph, materializerLockKey } from "./data-graph.ts";

export const DEFAULT_SCORING_CHUNK = 10_000;

const instant = z.iso.datetime().refine((value) => !value.startsWith("0000-"));
export const ScoreOptionsSchema = z.strictObject({
  asOf: instant.optional(),
  timezone: z.string().min(1).max(64).regex(/^[A-Za-z0-9_+/-]+$/).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  chunkSize: z.number().int().min(1).max(MAX_SCORING_ROWS).optional(),
  maxProfiles: z.number().int().min(1).max(MAX_COHORT_ROWS).optional(),
  incrementalSince: instant.optional(),
});

export class ScoreInputError extends Error {
  readonly code: string;
  constructor(code: "invalid_score_options" | "unknown_timezone" | "ambiguous_currency" | "scoring_cohort_too_large" | "unsupported_scoring_graph") {
    super(code);
    this.code = code;
  }
}

/** Source fields scoring reads. A Data Graph must allow each one for segmentation. */
export const SCORING_SOURCE_FIELDS = {
  orders: ["order_id", "profile_id", "total_minor", "currency", "status", "created_at"],
  events: ["event_id", "profile_id", "event_name", "effective_at", "properties"],
  eventProperties: [
    "order_id", "refund_id", "refund_minor", "value_minor", "cumulative_refund_minor", "currency",
    "presentment_currency", "presentment_total_minor", "channel", "verified_human", "is_bot", "apple_mpp", "is_mpp",
  ],
} as const;

/**
 * Resolves the graph's scoring sources, or null when any source field is unregistered or not allowed for
 * segmentation. A profile `timezone` the graph does not allow is ignored in favor of the request timezone.
 */
export function scoringGraphAccess(graph: SchemaGraph): { profileTimezone: boolean } | null {
  const parent = graph.parentModel;
  const allowed = (model: string, column: string) => evaluateColumnAccess(graph, model, column, "segmentation").allowed;
  if (graph.models[parent]?.tableName !== "cdp_profiles" || !allowed(parent, "profile_id")) return null;
  const modelsOn = (table: string) => Object.keys(graph.models).filter((name) => graph.models[name]!.tableName === table);
  const orders = modelsOn("commerce_orders");
  const events = modelsOn("cdp_events");
  if (orders.length === 0 || events.length === 0) return null;
  if (!orders.every((name) => SCORING_SOURCE_FIELDS.orders.every((column) => allowed(name, column)))) return null;
  for (const name of events) {
    if (!SCORING_SOURCE_FIELDS.events.every((column) => allowed(name, column))) return null;
    const asEvents = { ...graph, models: { ...graph.models, events: graph.models[name]! } };
    if (!SCORING_SOURCE_FIELDS.eventProperties.every((key) => evaluateEventPropertyAccess(asEvents, key, "segmentation").allowed)) return null;
  }
  return { profileTimezone: allowed(parent, "timezone") };
}

interface FeatureRow extends Record<string, unknown> {
  profile_id: string;
  changed: boolean;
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

// Pass one keeps each chunk as packed doubles, so a 250,000-profile cohort holds about 70 MB between passes.
const WIDTH = 35;

interface PackedChunk {
  profileIds: string[];
  changed: boolean[];
  features: Float64Array;
}

function pack(rows: readonly FeatureRow[]): PackedChunk {
  const features = new Float64Array(rows.length * WIDTH);
  rows.forEach((r, i) => {
    features.set([
      r.days_since_purchase ?? Infinity, r.orders, r.monetary_net,
      Math.max(0, r.orders - 1), r.purchase_recency, r.purchase_age, r.monetary_avg,
      r.verified_opens, r.human_clicks, r.sessions, r.purchases,
      ...Array.from({ length: 24 }, (_, hour) => r.local_hours?.[hour] ?? 0),
    ], i * WIDTH);
  });
  return { profileIds: rows.map((r) => r.profile_id), changed: rows.map((r) => r.changed), features };
}

function unpack({ features }: PackedChunk, indexes: readonly number[]): ScoringFeatures[] {
  return indexes.map((i) => {
    const v = features.subarray(i * WIDTH, (i + 1) * WIDTH);
    return {
      rfm: { recencyDays: v[0]!, frequencyCount: v[1]!, monetaryNet: v[2]! },
      clv: { frequency: v[3]!, recency: v[4]!, age: v[5]!, monetaryAvg: v[6]! },
      engagement: { verifiedOpens: v[7]!, humanClicks: v[8]!, sessions: v[9]!, purchases: v[10]! },
      localHours: Array.from(v.subarray(11)),
    };
  });
}

function traits(s: ProfileScore, hasPurchase: boolean) {
  return {
    rfm_recency: s.rfmRecency, rfm_frequency: s.rfmFrequency, rfm_monetary: s.rfmMonetary, rfm_segment: s.rfmSegment,
    p_alive: hasPurchase ? s.pAlive : null,
    predicted_orders_90d: hasPurchase ? s.predictedOrders90d : null,
    predicted_clv_365d: hasPurchase ? s.predictedClv365d : null,
    predicted_aov: hasPurchase ? s.predictedAov : null,
    expected_next_order_days: hasPurchase ? s.expectedNextOrderDays : null,
    engagement_score: s.engagementScore, engagement_status: s.engagementStatus,
    best_send_hour: s.bestLocalHour, send_time_confidence: s.sendTimeConfidence, send_time_distribution: s.sendTimeDistribution,
  } satisfies Record<typeof SCORE_KEYS[number], unknown>;
}

/**
 * Scores every eligible profile in two passes. Pass one reads keyset-paginated chunks of features and builds the
 * cohort's exact ranks, send-time prior and calibration sample. The model is then fitted once, and pass two scores
 * and saves each chunk. With `incrementalSince`, pass two rewrites only profiles with inputs newer than that time,
 * using the same cohort-wide statistics as a full run.
 */
export async function computeScores(deps: Deps, workspaceId: string, options?: unknown) {
  const parsed = ScoreOptionsSchema.safeParse(options === undefined ? {} : options);
  if (!parsed.success) throw new ScoreInputError("invalid_score_options");
  const {
    asOf, timezone = "UTC", currency, chunkSize = DEFAULT_SCORING_CHUNK, maxProfiles = MAX_COHORT_ROWS, incrementalSince,
  } = parsed.data;
  return runWithWorkspaceScope(workspaceId, () => inTransaction(deps, async (tx) => {
    await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(workspaceId)}, 0))`);
    const access = scoringGraphAccess((await loadDataGraph(tx.db, workspaceId, false)).graph);
    if (!access) throw new ScoreInputError("unsupported_scoring_graph");
    // pg_timezone_names enumerates the entire catalog, even for an exact lookup.
    const knownZone = timezone === "UTC" ? sql`true` : sql`EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = ${timezone})`;
    const clock = await tx.db.execute<{ computed_at: Date; timezone_known: boolean }>(sql`
      SELECT clock_timestamp() AS computed_at, ${knownZone} AS timezone_known
    `);
    if (!clock.rows[0]!.timezone_known) throw new ScoreInputError("unknown_timezone");
    const computedAt = (deps.now?.() ?? new Date(clock.rows[0]!.computed_at)).toISOString();
    const cutoff = asOf ?? computedAt;
    const since = incrementalSince ?? null;

    const cohort = await tx.db.execute<{ profiles: number; currency: string | null; ambiguous: boolean }>(sql`
      WITH eligible AS (
        SELECT profile_id FROM cdp_profiles
        WHERE workspace_id = ${workspaceId}::uuid AND suppressed_at IS NULL AND created_at <= ${cutoff}::timestamptz
      ), paid AS (
        SELECT o.currency FROM eligible p JOIN commerce_orders o USING (profile_id)
        WHERE o.workspace_id = ${workspaceId}::uuid AND o.status = 'paid' AND o.created_at <= ${cutoff}::timestamptz
      )
      SELECT (SELECT count(*)::int FROM eligible) AS profiles,
        coalesce(${currency ?? null}::text, (SELECT min(currency) FROM paid)) AS currency,
        coalesce(${currency ?? null}::text IS NULL AND (SELECT min(currency) <> max(currency) FROM paid), false) AS ambiguous
    `);
    const { profiles: eligibleCount, currency: scoreCurrency, ambiguous } = cohort.rows[0]!;
    if (eligibleCount > maxProfiles) throw new ScoreInputError("scoring_cohort_too_large");
    if (ambiguous) throw new ScoreInputError("ambiguous_currency");

    const profileZone = access.profileTimezone ? sql`p.attributes ->> 'timezone'` : sql`NULL::text`;
    const scorer = createCohortScorer();
    const chunks: PackedChunk[] = [];
    let unconvertedRefunds = 0;
    let scanned = 0;
    let after = "00000000-0000-0000-0000-000000000000";
    for (;;) {
      const features = await tx.db.execute<FeatureRow>(sql`
        WITH eligible AS MATERIALIZED (
          SELECT p.profile_id, p.updated_at, ${profileZone} AS profile_zone
          FROM cdp_profiles p
          WHERE p.workspace_id = ${workspaceId}::uuid AND p.suppressed_at IS NULL AND p.created_at <= ${cutoff}::timestamptz
            AND p.profile_id > ${after}::uuid
          ORDER BY p.profile_id
          LIMIT ${chunkSize}
          FOR UPDATE OF p
        ), profiles AS MATERIALIZED (
          SELECT p.profile_id, CASE
            WHEN p.profile_zone IS NULL THEN ${timezone}::text
            WHEN p.profile_zone IN ('UTC', ${timezone}) THEN p.profile_zone
            WHEN p.profile_zone IN (SELECT name FROM pg_timezone_names) THEN p.profile_zone
            ELSE ${timezone}::text
          END AS zone
          FROM eligible p
        ), paid AS MATERIALIZED (
          SELECT o.profile_id, o.order_id, o.currency, o.total_minor, o.created_at, p.zone
          FROM profiles p JOIN commerce_orders o USING (profile_id)
          WHERE o.workspace_id = ${workspaceId}::uuid AND o.status = 'paid' AND o.created_at <= ${cutoff}::timestamptz
        ), selected_orders AS MATERIALIZED (
          SELECT o.*, row_number() OVER (PARTITION BY o.profile_id ORDER BY o.created_at, o.order_id) AS purchase_number
          FROM paid o WHERE o.currency = ${scoreCurrency}::text
        ), latest_refunds AS (
          SELECT DISTINCT ON (o.profile_id, o.order_id, coalesce(nullif(e.properties ->> 'refund_id', ''), e.event_id))
            o.profile_id, o.order_id, o.total_minor, o.currency AS order_currency, e.properties ->> 'currency' AS currency,
            CASE WHEN jsonb_typeof(e.properties -> 'refund_minor') = 'number'
                      AND (e.properties ->> 'refund_minor') ~ '^[0-9]{1,16}$'
                      AND (e.properties -> 'refund_minor') <= '9007199254740991'::jsonb
                 THEN (e.properties ->> 'refund_minor')::numeric
                 ELSE (e.properties ->> 'value_minor')::numeric END AS refund_minor,
            coalesce(jsonb_typeof(e.properties -> 'cumulative_refund_minor') = 'number'
              AND e.properties -> 'cumulative_refund_minor' = e.properties -> 'value_minor'
              AND NOT e.properties ? 'refund_minor', false) AS snapshot
          FROM selected_orders o
          JOIN cdp_events e ON e.workspace_id = ${workspaceId}::uuid AND e.profile_id = o.profile_id
            AND e.event_name = 'refund' AND e.effective_at BETWEEN o.created_at AND ${cutoff}::timestamptz
            AND e.properties ->> 'order_id' = o.order_id
          WHERE e.source_trust >= 2 AND jsonb_typeof(e.properties -> 'value_minor') = 'number'
          ORDER BY o.profile_id, o.order_id, coalesce(nullif(e.properties ->> 'refund_id', ''), e.event_id),
            e.effective_at DESC, e.event_id DESC
        ), presentment AS (
          SELECT DISTINCT ON (r.profile_id, r.order_id) r.profile_id, r.order_id,
            e.properties ->> 'presentment_currency' AS currency,
            (e.properties ->> 'presentment_total_minor')::numeric AS presentment_total_minor
          FROM (SELECT DISTINCT profile_id, order_id FROM latest_refunds WHERE currency <> order_currency) r
          JOIN cdp_events e ON e.workspace_id = ${workspaceId}::uuid AND e.profile_id = r.profile_id
            AND e.event_name = 'purchase' AND e.properties ->> 'order_id' = r.order_id
          WHERE e.source_trust >= 2 AND e.effective_at <= ${cutoff}::timestamptz
            AND (e.properties ->> 'presentment_total_minor') ~ '^[1-9][0-9]{0,15}$'
          ORDER BY r.profile_id, r.order_id, e.effective_at DESC, e.event_id DESC
        ), refund_events AS (
          SELECT r.*, p.presentment_total_minor,
            CASE WHEN r.currency = r.order_currency THEN 'order'
                 WHEN r.currency = p.currency THEN 'presentment'
                 ELSE 'unconverted' END AS denomination
          -- presentment is keyed by latest_refunds, so no right-only rows exist. FULL keeps
          -- PostgreSQL on a merge or hash join even when it estimates one refund for a large page.
          FROM latest_refunds r FULL JOIN presentment p USING (profile_id, order_id)
        ), denominated_refunds AS (
          -- A snapshot can overlap any or all individual refunds. Use the larger confirmed amount once.
          SELECT profile_id, order_id, total_minor, presentment_total_minor, denomination, greatest(
            sum(greatest(refund_minor, 0)) FILTER (WHERE NOT snapshot),
            max(refund_minor) FILTER (WHERE snapshot), 0
          ) AS total FROM refund_events WHERE denomination <> 'unconverted'
          GROUP BY profile_id, order_id, total_minor, presentment_total_minor, denomination
        ), refunds AS (
          -- Converted at the order's own two totals, after summing, so a full refund nets to exactly zero.
          SELECT profile_id, order_id, sum(CASE denomination WHEN 'order' THEN total
            ELSE round(total * total_minor / presentment_total_minor) END) AS total
          FROM denominated_refunds GROUP BY profile_id, order_id
        ), order_values AS (
          SELECT o.*, greatest(o.total_minor - coalesce(r.total, 0), 0) AS net_minor
          -- As above, every refund came from selected_orders. Avoid rescanning all refunds per order.
          FROM selected_orders o FULL JOIN refunds r USING (profile_id, order_id)
        ), purchase_features AS MATERIALIZED (
          -- Materialized so the final join hashes it once instead of regrouping orders for every profile.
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
          SELECT o.profile_id, o.zone, o.created_at, 'purchase'
          FROM paid o
          WHERE o.created_at >= ${cutoff}::timestamptz - interval '8760 hours'
        ), localized AS (
          SELECT profile_id, kind, extract(hour FROM occurred_at AT TIME ZONE zone)::int AS local_hour,
            exp(-ln(2::float8) * extract(epoch FROM ${cutoff}::timestamptz - occurred_at)::float8 / 86400
              / CASE kind WHEN 'open' THEN 14 WHEN 'click' THEN 30 WHEN 'session' THEN 30 ELSE 60 END) AS decayed_weight,
            occurred_at
          FROM signals
        ), behavior AS MATERIALIZED (
          SELECT profile_id,
            sum(decayed_weight ORDER BY occurred_at) FILTER (WHERE kind = 'open') AS verified_opens,
            sum(decayed_weight ORDER BY occurred_at) FILTER (WHERE kind = 'click') AS human_clicks,
            sum(decayed_weight ORDER BY occurred_at) FILTER (WHERE kind = 'session') AS sessions,
            sum(decayed_weight ORDER BY occurred_at) FILTER (WHERE kind = 'purchase') AS purchases
          FROM localized GROUP BY profile_id
        ), histogram AS MATERIALIZED (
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
          (SELECT count(*)::int FROM refund_events WHERE denomination = 'unconverted') AS unconverted_refunds,
          (${since}::timestamptz IS NULL OR p.updated_at > ${since}::timestamptz
            OR NOT EXISTS (
              SELECT 1 FROM cdp_profile_computed_traits t
              WHERE t.workspace_id = ${workspaceId}::uuid AND t.profile_id = p.profile_id AND t.trait_key = 'rfm_segment'
            )
            OR EXISTS (
              SELECT 1 FROM commerce_orders c
              WHERE c.workspace_id = ${workspaceId}::uuid AND c.profile_id = p.profile_id AND c.created_at > ${since}::timestamptz
            )
            OR EXISTS (
              SELECT 1 FROM cdp_events e
              WHERE e.workspace_id = ${workspaceId}::uuid AND e.profile_id = p.profile_id AND e.created_at > ${since}::timestamptz
            )) AS changed
        FROM eligible p
        LEFT JOIN purchase_features o USING (profile_id)
        LEFT JOIN behavior b USING (profile_id)
        LEFT JOIN histogram h USING (profile_id)
        ORDER BY p.profile_id
      `);
      const rows = features.rows;
      if (rows.length === 0) break;
      scanned += rows.length;
      if (scanned > maxProfiles) throw new ScoreInputError("scoring_cohort_too_large");
      const chunk = pack(rows);
      scorer.push(unpack(chunk, rows.map((_, i) => i)));
      chunks.push(chunk);
      unconvertedRefunds += rows[0]!.unconverted_refunds;
      after = rows[rows.length - 1]!.profile_id;
      if (rows.length < chunkSize) break;
    }
    const calibration = scorer.calibrate();

    let scored = 0;
    let persisted = 0;
    for (const chunk of chunks) {
      const indexes = chunk.profileIds.flatMap((_, i) => (chunk.changed[i] ? [i] : []));
      if (indexes.length === 0) continue;
      const features = unpack(chunk, indexes);
      const scores = scorer.score(features);
      const profiles = indexes.map((index, i) => ({
        profile_id: chunk.profileIds[index]!, scores: traits(scores[i]!, features[i]!.rfm.frequencyCount > 0),
      }));
      scored += profiles.length;
      // Bound the target side of the join. A full page is ordered by profile_id,
      // but a few changed profiles can span the entire page.
      const target = profiles.length === chunk.profileIds.length
        ? sql`t.profile_id BETWEEN ${profiles[0]!.profile_id}::uuid AND ${profiles.at(-1)!.profile_id}::uuid`
        : sql`t.profile_id = ANY(${sql.param(profiles.map(p => p.profile_id))}::uuid[])`;
      const saved = await tx.db.execute<{ count: number }>(sql`
        WITH scored AS MATERIALIZED (
          SELECT profile_id, scores
          FROM jsonb_to_recordset(${JSON.stringify(profiles)}::jsonb) AS p(profile_id uuid, scores jsonb)
        ), upserted AS (
          MERGE INTO cdp_profile_computed_traits t
          USING (
            SELECT ${workspaceId}::uuid AS workspace_id, p.profile_id, s.key, s.value, ${computedAt}::timestamptz AS computed_at
            FROM scored p
            CROSS JOIN LATERAL jsonb_each(p.scores) s
          ) r
          ON t.workspace_id = r.workspace_id AND t.profile_id = r.profile_id AND t.trait_key = r.key
            AND ${target}
          WHEN MATCHED THEN UPDATE SET value_json = r.value, computed_at = r.computed_at
          WHEN NOT MATCHED THEN INSERT (workspace_id, profile_id, trait_key, value_json, computed_at)
            VALUES (r.workspace_id, r.profile_id, r.key, r.value, r.computed_at)
          RETURNING 1
        ), cache AS (
          UPDATE cdp_profiles p SET traits_cache = p.traits_cache || r.scores
          FROM scored r
          WHERE p.workspace_id = ${workspaceId}::uuid AND p.profile_id = r.profile_id
            AND p.traits_cache IS DISTINCT FROM (p.traits_cache || r.scores)
        )
        SELECT count(*)::int AS count FROM upserted
      `);
      persisted += saved.rows[0]!.count;
    }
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
    return {
      scanned, scored, persisted, computedAt, asOf: cutoff, currency: scoreCurrency ?? currency ?? null,
      // Refunds left out of monetary values: their currency matches neither of the order's totals.
      unconvertedRefunds, engine: scorer.engine, calibration: calibration.model,
      calibrationRows: calibration.calibrationRows, chunks: chunks.length, chunkSize, incremental: since !== null,
    };
  }));
}
