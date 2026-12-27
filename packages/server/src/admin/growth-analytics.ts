// Read-only, strictly zero-PII workspace growth analytics overview.
// Reads ClickHouse `events FINAL` (with `readonly=1`) when configured and falls back cleanly to PostgreSQL 18.
// Link clicks always come from PostgreSQL: a click states no consent, so it is not sent to ClickHouse.
// Never returns emails, phones, names, IPs, user agents, raw query strings, or individual event/person IDs.
import { deliveryOutcome } from "./delivery-outcome.ts";
import { chQuery, chString, chTime, dbOf } from "@archwayai/connections-destinations";
import type { ClickHouseTarget } from "@archwayai/connections-destinations";
import { sql } from "drizzle-orm";
import { runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";

export const GROWTH_ENVIRONMENTS = ["production", "preview", "test"] as const;
export type GrowthEnvironment = (typeof GROWTH_ENVIRONMENTS)[number];

export const FUNNEL_STEPS = [
  "page_view",
  "content_view",
  "promotion_selected",
  "lead",
  "sign_up",
] as const;
export type FunnelStep = (typeof FUNNEL_STEPS)[number];

export type GrowthWorkspaceRef = {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
};

export type GrowthOverviewQuery = {
  readonly days?: number;
  readonly environment?: GrowthEnvironment;
};

export type GrowthAnalyticsOverview = {
  readonly workspace: GrowthWorkspaceRef;
  readonly window: {
    readonly days: number;
    readonly from: string;
    readonly to: string;
    readonly environment: GrowthEnvironment | null;
  };
  readonly engine: "clickhouse" | "postgres";
  readonly generated_at: string;
  readonly totals: {
    readonly events: number;
    readonly page_views: number;
    readonly unique_instances: number;
    readonly unique_sessions: number;
    readonly leads: number;
    readonly sign_ups: number;
    readonly link_clicks: number;
  };
  readonly daily: ReadonlyArray<{
    readonly day: string;
    readonly events: number;
    readonly page_views: number;
    readonly unique_instances: number;
    readonly leads: number;
    readonly sign_ups: number;
  }>;
  readonly funnel: ReadonlyArray<{
    readonly step: FunnelStep;
    readonly events: number;
    readonly unique_instances: number;
  }>;
  readonly consent: ReadonlyArray<{
    readonly scope: string;
    readonly events: number;
  }>;
  readonly top_pages: ReadonlyArray<{
    readonly page_path: string;
    readonly views: number;
    readonly unique_instances: number;
  }>;
  readonly top_sources: ReadonlyArray<{
    readonly utm_source: string;
    readonly utm_medium: string;
    readonly utm_campaign: string;
    readonly events: number;
    readonly unique_instances: number;
    readonly leads: number;
  }>;
  readonly top_referrers: ReadonlyArray<{
    readonly referrer_origin: string;
    readonly events: number;
    readonly unique_instances: number;
  }>;
  readonly short_links: ReadonlyArray<{
    readonly code: string;
    readonly target_url: string;
    readonly campaign_id: string | null;
    readonly utm_source: string | null;
    readonly utm_medium: string | null;
    readonly utm_campaign: string | null;
    readonly total_clicks: number;
    readonly window_clicks: number;
    readonly disabled: boolean;
  }>;
  readonly experiments: ReadonlyArray<{
    readonly experiment_id: string;
    readonly variants: ReadonlyArray<{
      readonly variant_id: string;
      readonly is_holdout: boolean;
      readonly exposures: number;
      readonly unique_instances: number;
      readonly pricing_views: number;
      readonly leads: number;
      readonly sign_ups: number;
    }>;
  }>;
  readonly destinations: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly type: string;
    readonly enabled: boolean;
    readonly test_mode: boolean;
    readonly paused_reason: string | null;
    readonly needs_reauth: boolean;
    readonly delivered: number;
    readonly uncertain: number;
    readonly failed: number;
    readonly blocked_consent: number;
    readonly pending: number;
    readonly success_rate: number | null;
  }>;
};

const SAFE_KEY_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const SAFE_TAG_RE = /^[A-Za-z0-9._:()/@ +-]{1,128}$/;
const SAFE_SHORT_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function num(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function sanitizePagePath(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed) return "/";
  const noQuery = trimmed.split(/[?#]/, 1)[0] ?? "/";
  const normalized = noQuery.startsWith("/") ? noQuery : `/${noQuery}`;
  return normalized.slice(0, 200);
}

function sanitizeOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function sanitizeTag(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_TAG_RE.test(trimmed)) return fallback;
  return trimmed;
}

function sanitizeExperimentKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return SAFE_KEY_RE.test(trimmed) ? trimmed : null;
}

function sanitizeTargetUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

async function chJsonRows<T extends Record<string, unknown>>(target: ClickHouseTarget, query: string): Promise<T[]> {
  const text = await chQuery(
    { ...target, database: dbOf(target) },
    `${query} FORMAT JSONEachRow`,
    { settings: { readonly: 1 }, timeoutMs: 15_000, maxResponseBytes: 4 * 1024 * 1024 },
  );
  if (!text.trim()) return [];
  const rows: T[] = [];
  for (const line of text.trimEnd().split("\n")) {
    if (!line.trim()) continue;
    rows.push(JSON.parse(line) as T);
  }
  return rows;
}

type RawTotals = {
  events?: unknown;
  page_views?: unknown;
  unique_instances?: unknown;
  unique_sessions?: unknown;
  leads?: unknown;
  sign_ups?: unknown;
};

type RawDaily = {
  day?: unknown;
  events?: unknown;
  page_views?: unknown;
  unique_instances?: unknown;
  leads?: unknown;
  sign_ups?: unknown;
};

type RawFunnel = {
  step?: unknown;
  events?: unknown;
  unique_instances?: unknown;
};

type RawConsent = {
  scope?: unknown;
  events?: unknown;
};

type RawPage = {
  page_path?: unknown;
  views?: unknown;
  unique_instances?: unknown;
};

type RawSource = {
  utm_source?: unknown;
  utm_medium?: unknown;
  utm_campaign?: unknown;
  events?: unknown;
  unique_instances?: unknown;
  leads?: unknown;
};

type RawReferrer = {
  referrer_origin?: unknown;
  events?: unknown;
  unique_instances?: unknown;
};

type RawLinkClick = {
  code?: unknown;
  clicks?: unknown;
  total?: unknown;
};

type RawExperimentVariant = {
  experiment_id?: unknown;
  variant_id?: unknown;
  is_holdout?: unknown;
  exposures?: unknown;
  unique_instances?: unknown;
  pricing_views?: unknown;
  leads?: unknown;
  sign_ups?: unknown;
};

type RawShortLink = {
  code: string;
  target_url: string;
  campaign_id: string | null;
  utm_params: Record<string, string> | null;
  click_count: number | string;
  disabled_at: string | Date | null;
};

type RawDestinationHealth = {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  test_mode: boolean;
  paused_reason: string | null;
  needs_reauth_at: string | Date | null;
  delivered: number | string;
  uncertain: number | string;
  failed: number | string;
  blocked_consent: number | string;
  pending: number | string;
};

type RawEventMetrics = {
  totals: RawTotals;
  daily: RawDaily[];
  funnel: RawFunnel[];
  consent: RawConsent[];
  topPages: RawPage[];
  topSources: RawSource[];
  topReferrers: RawReferrer[];
  experiments: RawExperimentVariant[];
};

async function queryClickHouseMetrics(
  target: ClickHouseTarget,
  workspaceId: string,
  from: Date,
  environment?: GrowthEnvironment,
): Promise<RawEventMetrics> {
  if (!UUID_RE.test(workspaceId)) throw new Error("workspaceId must be a UUID");
  const ws = chString(workspaceId);
  const since = chString(chTime(from));
  const envClause = environment ? `AND environment = ${chString(environment)}` : "";
  const baseWhere = `workspace_id = ${ws} AND occurred_at >= toDateTime64(${since}, 3, 'UTC') ${envClause}`;

  const [totalsRows, daily, funnel, consent, topPages, topSources, topReferrers, experiments] =
    await Promise.all([
      chJsonRows<RawTotals>(
        target,
        `SELECT
          count() AS events,
          countIf(event_name = 'page_view') AS page_views,
          uniqExactIf(instance_id, instance_id IS NOT NULL AND instance_id != '') AS unique_instances,
          uniqExactIf(session_id, session_id IS NOT NULL AND session_id != '') AS unique_sessions,
          countIf(event_name = 'lead') AS leads,
          countIf(event_name = 'sign_up') AS sign_ups
        FROM events FINAL
        WHERE ${baseWhere}`,
      ),
      chJsonRows<RawDaily>(
        target,
        `SELECT
          toString(toDate(occurred_at, 'UTC')) AS day,
          count() AS events,
          countIf(event_name = 'page_view') AS page_views,
          uniqExactIf(instance_id, instance_id IS NOT NULL AND instance_id != '') AS unique_instances,
          countIf(event_name = 'lead') AS leads,
          countIf(event_name = 'sign_up') AS sign_ups
        FROM events FINAL
        WHERE ${baseWhere}
        GROUP BY day
        ORDER BY day ASC`,
      ),
      chJsonRows<RawFunnel>(
        target,
        `SELECT
          event_name AS step,
          count() AS events,
          uniqExactIf(instance_id, instance_id IS NOT NULL AND instance_id != '') AS unique_instances
        FROM events FINAL
        WHERE ${baseWhere}
          AND event_name IN ('page_view', 'content_view', 'promotion_selected', 'lead', 'sign_up')
        GROUP BY step`,
      ),
      chJsonRows<RawConsent>(
        target,
        `SELECT
          consent_scope AS scope,
          count() AS events
        FROM events FINAL
        WHERE ${baseWhere}
        GROUP BY scope
        ORDER BY events DESC`,
      ),
      chJsonRows<RawPage>(
        target,
        `SELECT
          ifNull(nullIf(page_path, ''), '/') AS page_path,
          count() AS views,
          uniqExactIf(instance_id, instance_id IS NOT NULL AND instance_id != '') AS unique_instances
        FROM events FINAL
        WHERE ${baseWhere}
          AND event_name = 'page_view'
        GROUP BY page_path
        ORDER BY views DESC
        LIMIT 25`,
      ),
      chJsonRows<RawSource>(
        target,
        `SELECT
          ifNull(nullIf(utm_source, ''), '(direct)') AS utm_source,
          ifNull(nullIf(utm_medium, ''), '(none)') AS utm_medium,
          ifNull(nullIf(utm_campaign, ''), '(none)') AS utm_campaign,
          count() AS events,
          uniqExactIf(instance_id, instance_id IS NOT NULL AND instance_id != '') AS unique_instances,
          countIf(event_name = 'lead') AS leads
        FROM events FINAL
        WHERE ${baseWhere}
        GROUP BY utm_source, utm_medium, utm_campaign
        ORDER BY unique_instances DESC, events DESC
        LIMIT 25`,
      ),
      chJsonRows<RawReferrer>(
        target,
        `SELECT
          referrer_origin,
          count() AS events,
          uniqExactIf(instance_id, instance_id IS NOT NULL AND instance_id != '') AS unique_instances
        FROM events FINAL
        WHERE ${baseWhere}
          AND referrer_origin IS NOT NULL AND referrer_origin != ''
        GROUP BY referrer_origin
        ORDER BY unique_instances DESC, events DESC
        LIMIT 20`,
      ),
      chJsonRows<RawExperimentVariant>(
        target,
        `WITH
          exposures AS (
            SELECT
              JSONExtractString(properties_json, 'experiment_id') AS experiment_id,
              JSONExtractString(properties_json, 'variant_id') AS variant_id,
              max(toUInt8(JSONExtractBool(properties_json, 'is_holdout'))) AS is_holdout,
              instance_id,
              count() AS exposure_events,
              min(occurred_at) AS first_exposed_at
            FROM events FINAL
            WHERE ${baseWhere}
              AND event_name IN ('experiment_exposed', 'experiment_viewed')
              AND instance_id IS NOT NULL AND instance_id != ''
              AND JSONExtractString(properties_json, 'experiment_id') != ''
              AND JSONExtractString(properties_json, 'variant_id') != ''
            GROUP BY experiment_id, variant_id, instance_id
          ),
          conversions AS (
            SELECT
              instance_id,
              maxIf(toNullable(occurred_at), event_name = 'page_view' AND startsWith(coalesce(page_path, ''), '/pricing')) AS last_pricing_at,
              maxIf(toNullable(occurred_at), event_name = 'lead') AS last_lead_at,
              maxIf(toNullable(occurred_at), event_name = 'sign_up') AS last_signup_at
            FROM events FINAL
            WHERE ${baseWhere}
              AND event_name IN ('page_view', 'lead', 'sign_up')
              AND instance_id IS NOT NULL AND instance_id != ''
            GROUP BY instance_id
          )
        SELECT
          e.experiment_id AS experiment_id,
          e.variant_id AS variant_id,
          max(e.is_holdout) AS is_holdout,
          sum(e.exposure_events) AS exposures,
          count() AS unique_instances,
          countIf(c.last_pricing_at IS NOT NULL AND c.last_pricing_at >= e.first_exposed_at) AS pricing_views,
          countIf(c.last_lead_at IS NOT NULL AND c.last_lead_at >= e.first_exposed_at) AS leads,
          countIf(c.last_signup_at IS NOT NULL AND c.last_signup_at >= e.first_exposed_at) AS sign_ups
        FROM exposures AS e
        LEFT JOIN conversions AS c ON e.instance_id = c.instance_id
        GROUP BY e.experiment_id, e.variant_id
        ORDER BY e.experiment_id ASC, unique_instances DESC
        LIMIT 100`,
      ),
    ]);

  return {
    totals: totalsRows[0] ?? {},
    daily,
    funnel,
    consent,
    topPages,
    topSources,
    topReferrers,
    experiments,
  };
}

async function queryPostgresMetrics(
  deps: Deps,
  workspaceId: string,
  fromIso: string,
  environment?: GrowthEnvironment,
): Promise<RawEventMetrics> {
  const envFilter = environment ? sql`and (payload ->> 'environment') = ${environment}` : sql``;

  const [totalsRes, dailyRes, funnelRes, consentRes, pagesRes, sourcesRes, referrersRes, expRes] =
    await Promise.all([
      deps.db.execute<RawTotals>(sql`
        select
          count(*)::int as events,
          count(*) filter (where event_name = 'page_view')::int as page_views,
          count(distinct nullif(payload -> 'identity' ->> 'instance_id', ''))::int as unique_instances,
          count(distinct nullif(payload -> 'identity' ->> 'session_id', ''))::int as unique_sessions,
          count(*) filter (where event_name = 'lead')::int as leads,
          count(*) filter (where event_name = 'sign_up')::int as sign_ups
        from events
        where workspace_id = ${workspaceId}::uuid
          and occurred_at >= ${fromIso}::timestamptz
          ${envFilter}
      `),
      deps.db.execute<RawDaily>(sql`
        select
          to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD') as day,
          count(*)::int as events,
          count(*) filter (where event_name = 'page_view')::int as page_views,
          count(distinct nullif(payload -> 'identity' ->> 'instance_id', ''))::int as unique_instances,
          count(*) filter (where event_name = 'lead')::int as leads,
          count(*) filter (where event_name = 'sign_up')::int as sign_ups
        from events
        where workspace_id = ${workspaceId}::uuid
          and occurred_at >= ${fromIso}::timestamptz
          ${envFilter}
        group by day
        order by day asc
      `),
      deps.db.execute<RawFunnel>(sql`
        select
          event_name as step,
          count(*)::int as events,
          count(distinct nullif(payload -> 'identity' ->> 'instance_id', ''))::int as unique_instances
        from events
        where workspace_id = ${workspaceId}::uuid
          and occurred_at >= ${fromIso}::timestamptz
          and event_name in ('page_view', 'content_view', 'promotion_selected', 'lead', 'sign_up')
          ${envFilter}
        group by event_name
      `),
      deps.db.execute<RawConsent>(sql`
        select
          consent_scope as scope,
          count(*)::int as events
        from events
        where workspace_id = ${workspaceId}::uuid
          and occurred_at >= ${fromIso}::timestamptz
          ${envFilter}
        group by consent_scope
        order by events desc
      `),
      deps.db.execute<RawPage>(sql`
        select
          coalesce(
            nullif(split_part(regexp_replace(coalesce(payload -> 'context' ->> 'page_url', ''), '^https?://[^/?#]+', ''), '?', 1), ''),
            '/'
          ) as page_path,
          count(*)::int as views,
          count(distinct nullif(payload -> 'identity' ->> 'instance_id', ''))::int as unique_instances
        from events
        where workspace_id = ${workspaceId}::uuid
          and occurred_at >= ${fromIso}::timestamptz
          and event_name = 'page_view'
          ${envFilter}
        group by page_path
        order by views desc
        limit 25
      `),
      deps.db.execute<RawSource>(sql`
        select
          coalesce(nullif(payload -> 'context' -> 'campaign' ->> 'source', ''), '(direct)') as utm_source,
          coalesce(nullif(payload -> 'context' -> 'campaign' ->> 'medium', ''), '(none)') as utm_medium,
          coalesce(nullif(payload -> 'context' -> 'campaign' ->> 'name', ''), '(none)') as utm_campaign,
          count(*)::int as events,
          count(distinct nullif(payload -> 'identity' ->> 'instance_id', ''))::int as unique_instances,
          count(*) filter (where event_name = 'lead')::int as leads
        from events
        where workspace_id = ${workspaceId}::uuid
          and occurred_at >= ${fromIso}::timestamptz
          ${envFilter}
        group by utm_source, utm_medium, utm_campaign
        order by unique_instances desc, events desc
        limit 25
      `),
      deps.db.execute<RawReferrer>(sql`
        select
          substring(payload -> 'context' ->> 'referrer' from '^https?://[^/?#]+') as referrer_origin,
          count(*)::int as events,
          count(distinct nullif(payload -> 'identity' ->> 'instance_id', ''))::int as unique_instances
        from events
        where workspace_id = ${workspaceId}::uuid
          and occurred_at >= ${fromIso}::timestamptz
          and (payload -> 'context' ->> 'referrer') ~ '^https?://[^/?#]+'
          ${envFilter}
        group by referrer_origin
        order by unique_instances desc, events desc
        limit 20
      `),
      deps.db.execute<RawExperimentVariant>(sql`
        with exposures as (
          select
            payload -> 'properties' ->> 'experiment_id' as experiment_id,
            payload -> 'properties' ->> 'variant_id' as variant_id,
            bool_or(coalesce((payload -> 'properties' ->> 'is_holdout')::boolean, false)) as is_holdout,
            payload -> 'identity' ->> 'instance_id' as instance_id,
            count(*)::int as exposure_events,
            min(occurred_at) as first_exposed_at
          from events
          where workspace_id = ${workspaceId}::uuid
            and occurred_at >= ${fromIso}::timestamptz
            and event_name in ('experiment_exposed', 'experiment_viewed')
            and nullif(payload -> 'identity' ->> 'instance_id', '') is not null
            and nullif(payload -> 'properties' ->> 'experiment_id', '') is not null
            and nullif(payload -> 'properties' ->> 'variant_id', '') is not null
            ${envFilter}
          group by experiment_id, variant_id, instance_id
        ),
        conversions as (
          select
            payload -> 'identity' ->> 'instance_id' as instance_id,
            max(occurred_at) filter (
              where event_name = 'page_view'
                and split_part(regexp_replace(coalesce(payload -> 'context' ->> 'page_url', ''), '^https?://[^/?#]+', ''), '?', 1) like '/pricing%'
            ) as last_pricing_at,
            max(occurred_at) filter (where event_name = 'lead') as last_lead_at,
            max(occurred_at) filter (where event_name = 'sign_up') as last_signup_at
          from events
          where workspace_id = ${workspaceId}::uuid
            and occurred_at >= ${fromIso}::timestamptz
            and event_name in ('page_view', 'lead', 'sign_up')
            and nullif(payload -> 'identity' ->> 'instance_id', '') is not null
            ${envFilter}
          group by instance_id
        )
        select
          e.experiment_id,
          e.variant_id,
          bool_or(e.is_holdout) as is_holdout,
          sum(e.exposure_events)::int as exposures,
          count(*)::int as unique_instances,
          count(*) filter (where c.last_pricing_at is not null and c.last_pricing_at >= e.first_exposed_at)::int as pricing_views,
          count(*) filter (where c.last_lead_at is not null and c.last_lead_at >= e.first_exposed_at)::int as leads,
          count(*) filter (where c.last_signup_at is not null and c.last_signup_at >= e.first_exposed_at)::int as sign_ups
        from exposures e
        left join conversions c on c.instance_id = e.instance_id
        group by e.experiment_id, e.variant_id
        order by e.experiment_id asc, unique_instances desc
        limit 100
      `),
    ]);

  return {
    totals: totalsRes.rows[0] ?? {},
    daily: dailyRes.rows,
    funnel: funnelRes.rows,
    consent: consentRes.rows,
    topPages: pagesRes.rows,
    topSources: sourcesRes.rows,
    topReferrers: referrersRes.rows,
    experiments: expRes.rows,
  };
}

/** The top 100 link codes of the window. `total` on each row counts every click, also of other codes and of no code. */
async function queryLinkClicks(
  deps: Deps,
  workspaceId: string,
  fromIso: string,
  environment?: GrowthEnvironment,
): Promise<RawLinkClick[]> {
  const envFilter = environment ? sql`and (payload ->> 'environment') = ${environment}` : sql``;
  const res = await deps.db.execute<RawLinkClick>(sql`
    with clicks as (
      select nullif(payload -> 'properties' ->> 'code', '') as code, count(*)::int as clicks
      from events
      where workspace_id = ${workspaceId}::uuid
        and occurred_at >= ${fromIso}::timestamptz
        and event_name = 'link_clicked'
        ${envFilter}
      group by 1
    )
    select code, clicks, (sum(clicks) over ())::int as total
    from clicks
    order by (code is null), clicks desc
    limit 100
  `);
  return res.rows;
}

export async function getWorkspaceGrowthOverview(
  deps: Deps,
  workspace: GrowthWorkspaceRef,
  query: GrowthOverviewQuery = {},
): Promise<GrowthAnalyticsOverview> {
  return runWithWorkspaceScope(workspace.id, async () => {
  const days = Math.min(Math.max(Math.trunc(query.days ?? 30), 1), 90);
  const now = nowOf(deps);
  const from = new Date(now.getTime() - days * 86_400_000);
  const fromIso = from.toISOString();
  const engine: "clickhouse" | "postgres" = deps.clickHouse ? "clickhouse" : "postgres";

  const [metrics, linkClicks, linksRes, destsRes] = await Promise.all([
    deps.clickHouse
      ? queryClickHouseMetrics(deps.clickHouse, workspace.id, from, query.environment)
      : queryPostgresMetrics(deps, workspace.id, fromIso, query.environment),
    queryLinkClicks(deps, workspace.id, fromIso, query.environment),
    deps.db.execute<RawShortLink>(sql`
      select code, target_url, campaign_id, utm_params, click_count, disabled_at
      from short_links
      where workspace_id = ${workspace.id}::uuid
      order by click_count desc, created_at desc
      limit 100
    `),
    deps.db.execute<RawDestinationHealth>(sql`
      select
        d.id,
        d.name,
        d.type,
        d.enabled,
        d.test_mode,
        d.paused_reason,
        d.needs_reauth_at,
        coalesce(count(dl.id) filter (where ${deliveryOutcome("dl")} = 'delivered'), 0)::int as delivered,
        count(dl.id) filter (where dl.status = 'maybe_delivered')::int as uncertain,
        coalesce(count(dl.id) filter (where dl.status in ('dead', 'dropped')), 0)::int as failed,
        coalesce(count(dl.id) filter (where dl.status = 'blocked_consent'), 0)::int as blocked_consent,
        coalesce(count(dl.id) filter (where dl.status in ('pending', 'in_flight')), 0)::int as pending
      from destinations d
      left join deliveries dl
        on dl.destination_id = d.id
        and dl.created_at >= ${fromIso}::timestamptz
      where d.workspace_id = ${workspace.id}::uuid
      group by d.id
      order by d.name asc
    `),
  ]);

  // Funnel steps always appear in canonical order with explicit zero defaults.
  const funnelMap = new Map<string, { events: number; unique_instances: number }>();
  for (const row of metrics.funnel) {
    const step = typeof row.step === "string" ? row.step : "";
    if (!step) continue;
    funnelMap.set(step, { events: num(row.events), unique_instances: num(row.unique_instances) });
  }
  const funnel = FUNNEL_STEPS.map((step) => ({
    step,
    events: funnelMap.get(step)?.events ?? 0,
    unique_instances: funnelMap.get(step)?.unique_instances ?? 0,
  }));

  // Deduplicate/merge sanitized page paths so stripped query parameters collapse cleanly.
  const pageAgg = new Map<string, { views: number; unique_instances: number }>();
  for (const row of metrics.topPages) {
    const path = sanitizePagePath(row.page_path);
    const prev = pageAgg.get(path) ?? { views: 0, unique_instances: 0 };
    pageAgg.set(path, {
      views: prev.views + num(row.views),
      unique_instances: prev.unique_instances + num(row.unique_instances),
    });
  }
  const top_pages = [...pageAgg.entries()]
    .map(([page_path, stats]) => ({ page_path, ...stats }))
    .sort((a, b) => b.views - a.views)
    .slice(0, 25);

  const referrerAgg = new Map<string, { events: number; unique_instances: number }>();
  for (const row of metrics.topReferrers) {
    const origin = sanitizeOrigin(row.referrer_origin);
    if (!origin) continue;
    const prev = referrerAgg.get(origin) ?? { events: 0, unique_instances: 0 };
    referrerAgg.set(origin, {
      events: prev.events + num(row.events),
      unique_instances: prev.unique_instances + num(row.unique_instances),
    });
  }
  const top_referrers = [...referrerAgg.entries()]
    .map(([referrer_origin, stats]) => ({ referrer_origin, ...stats }))
    .sort((a, b) => b.unique_instances - a.unique_instances || b.events - a.events)
    .slice(0, 20);

  const top_sources = metrics.topSources.map((row) => ({
    utm_source: sanitizeTag(row.utm_source, "(direct)"),
    utm_medium: sanitizeTag(row.utm_medium, "(none)"),
    utm_campaign: sanitizeTag(row.utm_campaign, "(none)"),
    events: num(row.events),
    unique_instances: num(row.unique_instances),
    leads: num(row.leads),
  }));

  const windowClicksByCode = new Map<string, number>();
  for (const row of linkClicks) {
    const code = typeof row.code === "string" && SAFE_SHORT_CODE_RE.test(row.code.trim()) ? row.code.trim() : null;
    if (code) windowClicksByCode.set(code, num(row.clicks));
  }
  const short_links = linksRes.rows.map((row) => {
    const utm = row.utm_params && typeof row.utm_params === "object" ? row.utm_params : {};
    return {
      code: row.code,
      target_url: sanitizeTargetUrl(row.target_url),
      campaign_id: row.campaign_id,
      utm_source: typeof utm.utm_source === "string" ? sanitizeTag(utm.utm_source, "") || null : null,
      utm_medium: typeof utm.utm_medium === "string" ? sanitizeTag(utm.utm_medium, "") || null : null,
      utm_campaign: typeof utm.utm_campaign === "string" ? sanitizeTag(utm.utm_campaign, "") || null : null,
      total_clicks: num(row.click_count),
      window_clicks: windowClicksByCode.get(row.code) ?? 0,
      disabled: row.disabled_at !== null,
    };
  });

  const expMap = new Map<
    string,
    Array<{
      variant_id: string;
      is_holdout: boolean;
      exposures: number;
      unique_instances: number;
      pricing_views: number;
      leads: number;
      sign_ups: number;
    }>
  >();
  for (const row of metrics.experiments) {
    const expId = sanitizeExperimentKey(row.experiment_id);
    const varId = sanitizeExperimentKey(row.variant_id);
    if (!expId || !varId) continue;
    const list = expMap.get(expId) ?? [];
    list.push({
      variant_id: varId,
      is_holdout: row.is_holdout === true || row.is_holdout === 1 || row.is_holdout === "1",
      exposures: num(row.exposures),
      unique_instances: num(row.unique_instances),
      pricing_views: num(row.pricing_views),
      leads: num(row.leads),
      sign_ups: num(row.sign_ups),
    });
    expMap.set(expId, list);
  }
  const experiments = [...expMap.entries()].map(([experiment_id, variants]) => ({
    experiment_id,
    variants,
  }));

  const destinations = destsRes.rows.map((d) => {
    const delivered = num(d.delivered);
    const failed = num(d.failed);
    return {
      id: d.id,
      name: d.name,
      type: d.type,
      enabled: Boolean(d.enabled),
      test_mode: Boolean(d.test_mode),
      paused_reason: d.paused_reason ?? null,
      needs_reauth: d.needs_reauth_at !== null,
      delivered,
      uncertain: num(d.uncertain),
      failed,
      blocked_consent: num(d.blocked_consent),
      pending: num(d.pending),
      success_rate: delivered + failed === 0 ? null : delivered / (delivered + failed),
    };
  });

  return {
    workspace: { id: workspace.id, slug: workspace.slug, name: workspace.name },
    window: {
      days,
      from: fromIso,
      to: now.toISOString(),
      environment: query.environment ?? null,
    },
    engine,
    generated_at: now.toISOString(),
    totals: {
      events: num(metrics.totals.events),
      page_views: num(metrics.totals.page_views),
      unique_instances: num(metrics.totals.unique_instances),
      unique_sessions: num(metrics.totals.unique_sessions),
      leads: num(metrics.totals.leads),
      sign_ups: num(metrics.totals.sign_ups),
      link_clicks: num(linkClicks[0]?.total),
    },
    daily: metrics.daily
      .filter((r) => typeof r.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.day))
      .map((r) => ({
        day: String(r.day),
        events: num(r.events),
        page_views: num(r.page_views),
        unique_instances: num(r.unique_instances),
        leads: num(r.leads),
        sign_ups: num(r.sign_ups),
      })),
    funnel,
    consent: metrics.consent.map((r) => ({
      scope: sanitizeTag(r.scope, "unknown"),
      events: num(r.events),
    })),
    top_pages,
    top_sources,
    top_referrers,
    short_links,
    experiments,
    destinations,
  };
  });
}
