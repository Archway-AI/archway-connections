// Read-only, PII-free operator snapshot and delivery queue / DLQ inspection for Connections Studio.
// All queries run inside PostgreSQL 18 `runWithWorkspaceScope` (FORCE RLS safe) and never return
// secrets, write keys, or raw customer PII.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { runWithWorkspaceScope } from "../db/client.ts";
import { deliveries, destinations, events } from "../db/schema.ts";
import { deliveryOutcome, type DeliveryOutcome } from "./delivery-outcome.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { resolveShadowFence } from "../shadow-fence.ts";
import { safeTraceDeliveryError } from "./inspect.ts";

export interface StudioWorkspaceRef {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly shopDomain: string | null;
}

export interface StudioOverviewCounts {
  readonly sources_total: number;
  readonly sources_active: number;
  readonly destinations_total: number;
  readonly destinations_enabled: number;
  readonly destinations_paused: number;
  readonly events_total: number;
  readonly events_24h: number;
  readonly deliveries_delivered_24h: number;
  readonly deliveries_uncertain_24h: number;
  readonly deliveries_failed_24h: number;
  readonly deliveries_pending: number;
  readonly deliveries_blocked_consent_24h: number;
  readonly deliveries_dead_total: number;
  readonly engine_rejections_24h: number;
  readonly tracking_plans_active: number;
  readonly tracking_violations_24h: number;
  readonly retl_syncs_total: number;
  readonly retl_syncs_enabled: number;
  readonly order_attribution_total: number;
  readonly cdp_profiles_total: number | null;
  readonly cdp_identities_total: number | null;
  readonly cdp_consent_total: number | null;
  readonly cdp_events_total: number | null;
  readonly cdp_audiences_total: number | null;
  readonly cdp_lists_total: number | null;
  readonly cdp_journeys_total: number | null;
  readonly cdp_commerce_orders_total: number | null;
}

export interface StudioSourceSummary {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly key_prefix: string | null;
  readonly default_consent_scope: string;
  readonly environment: string;
  readonly rate_limit_per_minute: number;
  readonly disabled: boolean;
  readonly events_total: number;
  readonly events_24h: number;
  readonly last_event_at: string | null;
}

export interface StudioDestinationSummary {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly test_mode: boolean;
  readonly consent_category: string | null;
  readonly paused_reason: string | null;
  readonly needs_reauth: boolean;
  readonly breaker_state: string;
  readonly delivered_24h: number;
  readonly uncertain_24h: number;
  readonly failed_24h: number;
  readonly pending: number;
  readonly blocked_consent_24h: number;
  readonly success_rate_24h: number | null;
  readonly last_delivered_at: string | null;
}

export interface StudioOverviewResponse {
  readonly workspace: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly shop_domain: string | null;
  };
  readonly dry_run_mode: boolean;
  readonly cdp_enabled: boolean;
  readonly generated_at: string;
  readonly counts: StudioOverviewCounts;
  readonly event_volume_daily: ReadonlyArray<{
    readonly day: string;
    readonly events: number;
  }>;
  readonly top_event_names: ReadonlyArray<{
    readonly event_name: string;
    readonly count: number;
  }>;
  readonly consent_breakdown: ReadonlyArray<{
    readonly scope: string;
    readonly count: number;
  }>;
  readonly sources_summary: readonly StudioSourceSummary[];
  readonly destinations_summary: readonly StudioDestinationSummary[];
}

export interface StudioDeliveryItem {
  readonly id: string;
  readonly event_id: string;
  readonly event_name: string | null;
  readonly destination_id: string;
  readonly destination_name: string;
  readonly destination_type: string;
  readonly status: DeliveryOutcome;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly last_error_class: string | null;
  readonly match_inputs: readonly string[];
  readonly next_attempt_at: string;
  readonly delivered_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

function int(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function iso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" && v.trim()) return new Date(v).toISOString();
  return null;
}

export async function getStudioOverview(
  deps: Deps,
  workspace: StudioWorkspaceRef,
): Promise<StudioOverviewResponse> {
  return runWithWorkspaceScope(workspace.id, async () => {
    const now = nowOf(deps);
    const nowIso = now.toISOString();
    const since24hIso = new Date(now.getTime() - 24 * 3_600_000).toISOString();
    const since14dIso = new Date(now.getTime() - 14 * 86_400_000).toISOString();
    const since30dIso = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const fence = resolveShadowFence(deps.shadowFence);

    const [
      coreCountsRes,
      dailyRes,
      topEventsRes,
      consentRes,
      sourcesRes,
      destsRes,
      cdpCountsRes,
    ] = await Promise.all([
      deps.db.execute<{
        sources_total: number;
        sources_active: number;
        destinations_total: number;
        destinations_enabled: number;
        destinations_paused: number;
        events_total: number;
        events_24h: number;
        deliveries_delivered_24h: number;
        deliveries_uncertain_24h: number;
        deliveries_failed_24h: number;
        deliveries_pending: number;
        deliveries_blocked_consent_24h: number;
        deliveries_dead_total: number;
        engine_rejections_24h: number;
        tracking_plans_active: number;
        tracking_violations_24h: number;
        retl_syncs_total: number;
        retl_syncs_enabled: number;
        order_attribution_total: number;
      }>(sql`
        select
          (select count(*)::int from sources where workspace_id = ${workspace.id}::uuid) as sources_total,
          (select count(*)::int from sources where workspace_id = ${workspace.id}::uuid and disabled_at is null) as sources_active,
          (select count(*)::int from destinations where workspace_id = ${workspace.id}::uuid) as destinations_total,
          (select count(*)::int from destinations where workspace_id = ${workspace.id}::uuid and enabled = true) as destinations_enabled,
          (select count(*)::int from destinations where workspace_id = ${workspace.id}::uuid and paused_reason is not null) as destinations_paused,
          (select count(*)::int from events where workspace_id = ${workspace.id}::uuid) as events_total,
          (select count(*)::int from events where workspace_id = ${workspace.id}::uuid and received_at >= ${since24hIso}::timestamptz) as events_24h,
          (select count(*)::int from deliveries where workspace_id = ${workspace.id}::uuid and ${deliveryOutcome("deliveries")} = 'delivered' and created_at >= ${since24hIso}::timestamptz) as deliveries_delivered_24h,
          (select count(*)::int from deliveries where workspace_id = ${workspace.id}::uuid and status = 'maybe_delivered' and created_at >= ${since24hIso}::timestamptz) as deliveries_uncertain_24h,
          (select count(*)::int from deliveries where workspace_id = ${workspace.id}::uuid and status in ('dead', 'dropped') and created_at >= ${since24hIso}::timestamptz) as deliveries_failed_24h,
          (select count(*)::int from deliveries where workspace_id = ${workspace.id}::uuid and status in ('pending', 'in_flight')) as deliveries_pending,
          (select count(*)::int from deliveries where workspace_id = ${workspace.id}::uuid and status = 'blocked_consent' and created_at >= ${since24hIso}::timestamptz) as deliveries_blocked_consent_24h,
          (select count(*)::int from deliveries where workspace_id = ${workspace.id}::uuid and status in ('dead', 'dropped')) as deliveries_dead_total,
          (select count(*)::int from engine_rejections where workspace_id = ${workspace.id}::uuid and created_at >= ${since24hIso}::timestamptz) as engine_rejections_24h,
          (select count(*)::int from tracking_plans where workspace_id = ${workspace.id}::uuid and status = 'active') as tracking_plans_active,
          (select count(*)::int from tracking_plan_violations where workspace_id = ${workspace.id}::uuid and occurred_at >= ${since24hIso}::timestamptz) as tracking_violations_24h,
          (select count(*)::int from retl_syncs where workspace_id = ${workspace.id}::uuid) as retl_syncs_total,
          (select count(*)::int from retl_syncs where workspace_id = ${workspace.id}::uuid and enabled = true) as retl_syncs_enabled,
          (select count(*)::int from order_attribution where workspace_id = ${workspace.id}::uuid) as order_attribution_total
      `),
      deps.db.execute<{ day: string; events: number }>(sql`
        select
          to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD') as day,
          count(*)::int as events
        from events
        where workspace_id = ${workspace.id}::uuid
          and occurred_at >= ${since14dIso}::timestamptz
        group by day
        order by day asc
      `),
      deps.db.execute<{ event_name: string; count: number }>(sql`
        select
          event_name,
          count(*)::int as count
        from events
        where workspace_id = ${workspace.id}::uuid
          and occurred_at >= ${since30dIso}::timestamptz
        group by event_name
        order by count desc, event_name asc
        limit 10
      `),
      deps.db.execute<{ scope: string; count: number }>(sql`
        select
          consent_scope as scope,
          count(*)::int as count
        from events
        where workspace_id = ${workspace.id}::uuid
          and occurred_at >= ${since30dIso}::timestamptz
        group by consent_scope
        order by count desc, scope asc
      `),
      deps.db.execute<{
        id: string;
        kind: string;
        name: string;
        key_prefix: string | null;
        default_consent_scope: string;
        environment: string;
        rate_limit_per_minute: number;
        disabled_at: Date | string | null;
        events_total: number;
        events_24h: number;
        last_event_at: Date | string | null;
      }>(sql`
        select
          s.id,
          s.kind,
          s.name,
          s.key_prefix,
          s.default_consent_scope,
          s.environment,
          s.rate_limit_per_minute,
          s.disabled_at,
          coalesce(ev.events_total, 0)::int as events_total,
          coalesce(ev.events_24h, 0)::int as events_24h,
          ev.last_event_at
        from sources s
        left join (
          select
            source_id,
            count(*)::int as events_total,
            count(*) filter (where received_at >= ${since24hIso}::timestamptz)::int as events_24h,
            max(received_at) as last_event_at
          from events
          where workspace_id = ${workspace.id}::uuid
          group by source_id
        ) ev on ev.source_id = s.id
        where s.workspace_id = ${workspace.id}::uuid
        order by s.disabled_at is not null asc, coalesce(ev.events_total, 0) desc, s.name asc
      `),
      deps.db.execute<{
        id: string;
        type: string;
        name: string;
        enabled: boolean;
        test_mode: boolean;
        consent_category: string | null;
        paused_reason: string | null;
        needs_reauth_at: Date | string | null;
        breaker_state: string | null;
        delivered_24h: number;
        uncertain_24h: number;
        failed_24h: number;
        pending: number;
        blocked_consent_24h: number;
        last_delivered_at: Date | string | null;
      }>(sql`
        select
          d.id,
          d.type,
          d.name,
          d.enabled,
          d.test_mode,
          d.consent_category,
          d.paused_reason,
          d.needs_reauth_at,
          rt.breaker_state,
          coalesce(dl.delivered_24h, 0)::int as delivered_24h,
          coalesce(dl.uncertain_24h, 0)::int as uncertain_24h,
          coalesce(dl.failed_24h, 0)::int as failed_24h,
          coalesce(dl.pending, 0)::int as pending,
          coalesce(dl.blocked_consent_24h, 0)::int as blocked_consent_24h,
          dl.last_delivered_at
        from destinations d
        left join destination_runtime rt on rt.destination_id = d.id
        left join (
          select
            destination_id,
            count(*) filter (where ${deliveryOutcome("deliveries")} = 'delivered' and created_at >= ${since24hIso}::timestamptz)::int as delivered_24h,
            count(*) filter (where status = 'maybe_delivered' and created_at >= ${since24hIso}::timestamptz)::int as uncertain_24h,
            count(*) filter (where status in ('dead', 'dropped') and created_at >= ${since24hIso}::timestamptz)::int as failed_24h,
            count(*) filter (where status in ('pending', 'in_flight'))::int as pending,
            count(*) filter (where status = 'blocked_consent' and created_at >= ${since24hIso}::timestamptz)::int as blocked_consent_24h,
            max(delivered_at) filter (where ${deliveryOutcome("deliveries")} = 'delivered') as last_delivered_at
          from deliveries
          where workspace_id = ${workspace.id}::uuid
          group by destination_id
        ) dl on dl.destination_id = d.id
        where d.workspace_id = ${workspace.id}::uuid
        order by d.enabled desc, d.name asc
      `),
      deps.cdpEnabled
        ? deps.db.execute<{
            cdp_profiles_total: number;
            cdp_identities_total: number;
            cdp_consent_total: number;
            cdp_events_total: number;
            cdp_audiences_total: number;
            cdp_lists_total: number;
            cdp_journeys_total: number;
            cdp_commerce_orders_total: number;
          }>(sql`
            select
              (select count(*)::int from cdp_profiles where workspace_id = ${workspace.id}::uuid) as cdp_profiles_total,
              (select count(*)::int from cdp_identities where workspace_id = ${workspace.id}::uuid) as cdp_identities_total,
              (select count(*)::int from cdp_consent_ledger where workspace_id = ${workspace.id}::uuid) as cdp_consent_total,
              (select count(*)::int from cdp_events where workspace_id = ${workspace.id}::uuid) as cdp_events_total,
              (select count(*)::int from cdp_audiences where workspace_id = ${workspace.id}::uuid) as cdp_audiences_total,
              (select count(*)::int from cdp_lists where workspace_id = ${workspace.id}::uuid) as cdp_lists_total,
              (select count(*)::int from journeys where workspace_id = ${workspace.id}::uuid) as cdp_journeys_total,
              (select count(*)::int from commerce_orders where workspace_id = ${workspace.id}::uuid) as cdp_commerce_orders_total
          `)
        : Promise.resolve(null),
    ]);

    const c = coreCountsRes.rows[0];
    const cdp = cdpCountsRes?.rows[0];

    const counts: StudioOverviewCounts = {
      sources_total: int(c?.sources_total),
      sources_active: int(c?.sources_active),
      destinations_total: int(c?.destinations_total),
      destinations_enabled: int(c?.destinations_enabled),
      destinations_paused: int(c?.destinations_paused),
      events_total: int(c?.events_total),
      events_24h: int(c?.events_24h),
      deliveries_delivered_24h: int(c?.deliveries_delivered_24h),
      deliveries_uncertain_24h: int(c?.deliveries_uncertain_24h),
      deliveries_failed_24h: int(c?.deliveries_failed_24h),
      deliveries_pending: int(c?.deliveries_pending),
      deliveries_blocked_consent_24h: int(c?.deliveries_blocked_consent_24h),
      deliveries_dead_total: int(c?.deliveries_dead_total),
      engine_rejections_24h: int(c?.engine_rejections_24h),
      tracking_plans_active: int(c?.tracking_plans_active),
      tracking_violations_24h: int(c?.tracking_violations_24h),
      retl_syncs_total: int(c?.retl_syncs_total),
      retl_syncs_enabled: int(c?.retl_syncs_enabled),
      order_attribution_total: int(c?.order_attribution_total),
      cdp_profiles_total: cdp ? int(cdp.cdp_profiles_total) : null,
      cdp_identities_total: cdp ? int(cdp.cdp_identities_total) : null,
      cdp_consent_total: cdp ? int(cdp.cdp_consent_total) : null,
      cdp_events_total: cdp ? int(cdp.cdp_events_total) : null,
      cdp_audiences_total: cdp ? int(cdp.cdp_audiences_total) : null,
      cdp_lists_total: cdp ? int(cdp.cdp_lists_total) : null,
      cdp_journeys_total: cdp ? int(cdp.cdp_journeys_total) : null,
      cdp_commerce_orders_total: cdp ? int(cdp.cdp_commerce_orders_total) : null,
    };

    const sources_summary: StudioSourceSummary[] = sourcesRes.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      key_prefix: row.key_prefix,
      default_consent_scope: row.default_consent_scope,
      environment: row.environment,
      rate_limit_per_minute: int(row.rate_limit_per_minute),
      disabled: row.disabled_at !== null,
      events_total: int(row.events_total),
      events_24h: int(row.events_24h),
      last_event_at: iso(row.last_event_at),
    }));

    const destinations_summary: StudioDestinationSummary[] = destsRes.rows.map((row) => {
      const delivered24h = int(row.delivered_24h);
      const failed24h = int(row.failed_24h);
      return {
        id: row.id,
        type: row.type,
        name: row.name,
        enabled: Boolean(row.enabled),
        test_mode: Boolean(row.test_mode),
        consent_category: row.consent_category,
        paused_reason: row.paused_reason,
        needs_reauth: row.needs_reauth_at !== null,
        breaker_state: row.breaker_state ?? "closed",
        delivered_24h: delivered24h,
        uncertain_24h: int(row.uncertain_24h),
        failed_24h: failed24h,
        pending: int(row.pending),
        blocked_consent_24h: int(row.blocked_consent_24h),
        success_rate_24h: delivered24h + failed24h === 0 ? null : delivered24h / (delivered24h + failed24h),
        last_delivered_at: iso(row.last_delivered_at),
      };
    });

    return {
      workspace: {
        id: workspace.id,
        slug: workspace.slug,
        name: workspace.name,
        shop_domain: workspace.shopDomain,
      },
      dry_run_mode: fence.dryRunAll,
      cdp_enabled: Boolean(deps.cdpEnabled),
      generated_at: nowIso,
      counts,
      event_volume_daily: dailyRes.rows.map((r) => ({ day: String(r.day), events: int(r.events) })),
      top_event_names: topEventsRes.rows.map((r) => ({ event_name: String(r.event_name), count: int(r.count) })),
      consent_breakdown: consentRes.rows.map((r) => ({ scope: String(r.scope), count: int(r.count) })),
      sources_summary,
      destinations_summary,
    };
  });
}

const VALID_DELIVERY_STATUSES = new Set<string>([
  "pending",
  "in_flight",
  "delivered",
  "dry_run",
  "maybe_delivered",
  "dead",
  "dropped",
  "skipped",
  "blocked_consent",
]);

export function parseDeliveryStatusFilter(raw: string | undefined): DeliveryOutcome[] | null {
  if (!raw || !raw.trim()) return [];
  const out: DeliveryOutcome[] = [];
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token === "failed" || token === "dlq") {
      if (!out.includes("dead")) out.push("dead");
      if (!out.includes("dropped")) out.push("dropped");
      continue;
    }
    if (!VALID_DELIVERY_STATUSES.has(token)) return null;
    const status = token as DeliveryOutcome;
    if (!out.includes(status)) out.push(status);
  }
  return out;
}

export async function listDeliveries(
  deps: Deps,
  workspaceId: string,
  q: { destinationId?: string; statuses?: readonly DeliveryOutcome[]; limit?: number },
): Promise<{ deliveries: readonly StudioDeliveryItem[] }> {
  return runWithWorkspaceScope(workspaceId, async () => {
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const statuses = q.statuses && q.statuses.length > 0 ? [...q.statuses] : undefined;
    const where = and(
      eq(deliveries.workspaceId, workspaceId),
      q.destinationId ? eq(deliveries.destinationId, q.destinationId) : undefined,
      statuses ? inArray(deliveryOutcome("deliveries"), statuses) : undefined,
    );
    const rows = await deps.db
      .select({
        id: deliveries.id,
        eventId: deliveries.eventId,
        eventName: events.eventName,
        destinationId: deliveries.destinationId,
        destinationName: destinations.name,
        destinationType: destinations.type,
        status: deliveryOutcome("deliveries"),
        attempts: deliveries.attempts,
        lastError: deliveries.lastError,
        lastErrorClass: deliveries.lastErrorClass,
        matchInputs: deliveries.matchInputs,
        nextAttemptAt: deliveries.nextAttemptAt,
        deliveredAt: deliveries.deliveredAt,
        createdAt: deliveries.createdAt,
        updatedAt: deliveries.updatedAt,
      })
      .from(deliveries)
      .innerJoin(destinations, eq(destinations.id, deliveries.destinationId))
      .leftJoin(events, eq(events.id, deliveries.eventRowId))
      .where(where)
      .orderBy(desc(deliveries.updatedAt), desc(deliveries.id))
      .limit(limit);

    return {
      deliveries: rows.map((row) => ({
        id: row.id,
        event_id: row.eventId,
        event_name: row.eventName ?? null,
        destination_id: row.destinationId,
        destination_name: row.destinationName,
        destination_type: row.destinationType,
        status: row.status,
        attempts: row.attempts,
        last_error: safeTraceDeliveryError(row.status, row.lastError, row.lastErrorClass),
        last_error_class: row.lastErrorClass,
        match_inputs: row.matchInputs ?? [],
        next_attempt_at: row.nextAttemptAt.toISOString(),
        delivered_at: row.status === "delivered" && row.deliveredAt ? row.deliveredAt.toISOString() : null,
        created_at: row.createdAt.toISOString(),
        updated_at: row.updatedAt.toISOString(),
      })),
    };
  });
}
