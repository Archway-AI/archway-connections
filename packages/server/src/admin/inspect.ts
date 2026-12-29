// Read side of the admin API: the event inspector, the delivery log and per-destination health. Nothing here returns a secret or a raw personal value.
import { deliveryOutcome } from "./delivery-outcome.ts";
import { and, asc, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { runWithWorkspaceScope } from "../db/client.ts";
import { matchesCommerceId } from "../db/commerce.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { deliveries, deliveryLog, destinations, engineRejections, events, sources } from "../db/schema.ts";
import { hasActiveEngineSource, PAIRED_BROWSER_PURCHASE_HOLD_REASON, PAIRED_BROWSER_REFUND_HOLD_REASON } from "../router.ts";

export const maskEmail = (e: string): string => { const [u, d] = e.split("@"); return d ? `${u!.slice(0, 1)}***@${d}` : "***"; };
export const maskPhone = (p: string): string => `***${p.replace(/\D/g, "").slice(-2)}`;
const maskIp = (ip: string): string => (ip.includes(":") ? ip.split(":").slice(0, 3).join(":") + ":*" : ip.split(".").slice(0, 3).join(".") + ".*");

/** An event as the inspector shows it: identity data masked, identifiers named but not valued. */
export function maskEvent(payload: Record<string, unknown>): Record<string, unknown> {
  const p = structuredClone(payload) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const t = p.traits ?? {};
  if (t.email) t.email = maskEmail(String(t.email));
  if (t.phone) t.phone = maskPhone(String(t.phone));
  for (const k of ["first_name", "last_name", "city", "postal_code", "birthdate"]) if (t[k]) t[k] = "***";
  if (t.extra) t.extra = "***";
  if (p.context?.ip) p.context.ip = maskIp(String(p.context.ip));
  if (p.context?.click_ids) p.context.click_ids = Object.fromEntries(Object.keys(p.context.click_ids).map((k) => [k, "present"]));
  if (p.context?.device?.id) p.context.device.id = "***";
  if (p.context?.device?.push_token) p.context.device.push_token = "***";
  return p;
}

const STREAM_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EventStreamCursor {
  readonly receivedAt: Date;
  readonly id: string;
}

export function formatEventStreamCursor(receivedAt: Date | string, id: string): string {
  const iso = receivedAt instanceof Date ? receivedAt.toISOString() : new Date(receivedAt).toISOString();
  return `${iso}|${id.toLowerCase()}`;
}

export function parseEventStreamCursor(raw: string | undefined | null): EventStreamCursor | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const sep = trimmed.indexOf("|");
  if (sep <= 0 || sep !== trimmed.lastIndexOf("|")) return null;
  const isoPart = trimmed.slice(0, sep);
  const idPart = trimmed.slice(sep + 1).toLowerCase();
  if (!STREAM_UUID_RE.test(idPart)) return null;
  const ms = Date.parse(isoPart);
  if (!Number.isFinite(ms)) return null;
  return { receivedAt: new Date(ms), id: idPart };
}

const eventDeliveries = {
  eventRowId: deliveries.eventRowId, destinationId: deliveries.destinationId,
  status: deliveryOutcome("deliveries"), attempts: deliveries.attempts, lastError: deliveries.lastError,
};

export async function listEvents(deps: Deps, workspaceId: string, q: { sourceId?: string; destinationId?: string; eventName?: string; limit?: number }) {
  return runWithWorkspaceScope(workspaceId, async () => {
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const where = and(eq(events.workspaceId, workspaceId), q.sourceId ? eq(events.sourceId, q.sourceId) : undefined, q.eventName ? eq(events.eventName, q.eventName) : undefined,
      q.destinationId ? sql`exists (select 1 from deliveries d where d.event_row_id = ${events.id} and d.destination_id = ${q.destinationId})` : undefined);
    const rows = await deps.db.select().from(events).where(where).orderBy(desc(events.receivedAt), desc(events.id)).limit(limit);
    const ds = rows.length ? await deps.db.select(eventDeliveries).from(deliveries).where(inArray(deliveries.eventRowId, rows.map((r) => r.id))) : [];
    return rows.map((r) => ({
      id: r.id, event_id: r.eventId, event_name: r.eventName, source_id: r.sourceId, occurred_at: r.occurredAt, received_at: r.receivedAt, consent_scope: r.consentScope, consent_stated: r.consentStated, payload: maskEvent(r.payload),
      deliveries: ds.filter((d) => d.eventRowId === r.id && (!q.destinationId || d.destinationId === q.destinationId)).map((d) => ({ destination_id: d.destinationId, status: d.status, attempts: d.attempts, last_error: d.lastError })),
    }));
  });
}

/** Returns masked events received strictly after `(afterReceivedAt, afterId)` in ascending arrival order for SSE streaming. */
export async function listEventsSince(
  deps: Deps,
  workspaceId: string,
  q: {
    after: EventStreamCursor;
    sourceId?: string;
    destinationId?: string;
    eventName?: string;
    limit?: number;
  },
) {
  return runWithWorkspaceScope(workspaceId, async () => {
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 100);
    const afterIso = q.after.receivedAt.toISOString();
    const where = and(
      eq(events.workspaceId, workspaceId),
      sql`(${events.receivedAt}, ${events.id}) > (${afterIso}::timestamptz, ${q.after.id}::uuid)`,
      q.sourceId ? eq(events.sourceId, q.sourceId) : undefined,
      q.eventName ? eq(events.eventName, q.eventName) : undefined,
      q.destinationId ? sql`exists (select 1 from deliveries d where d.event_row_id = ${events.id} and d.destination_id = ${q.destinationId})` : undefined,
    );
    const rows = await deps.db.select().from(events).where(where).orderBy(asc(events.receivedAt), asc(events.id)).limit(limit);
    const ds = rows.length ? await deps.db.select(eventDeliveries).from(deliveries).where(inArray(deliveries.eventRowId, rows.map((r) => r.id))) : [];
    return rows.map((r) => ({
      id: r.id,
      event_id: r.eventId,
      event_name: r.eventName,
      source_id: r.sourceId,
      occurred_at: r.occurredAt,
      received_at: r.receivedAt,
      consent_scope: r.consentScope,
      consent_stated: r.consentStated,
      payload: maskEvent(r.payload),
      deliveries: ds
        .filter((d) => d.eventRowId === r.id && (!q.destinationId || d.destinationId === q.destinationId))
        .map((d) => ({ destination_id: d.destinationId, status: d.status, attempts: d.attempts, last_error: d.lastError })),
    }));
  });
}

export interface SourceHourlyBucket {
  readonly hour: string;
  readonly received: number;
  readonly track: number;
  readonly page: number;
  readonly identify: number;
  readonly screen: number;
  readonly order: number;
}

export interface SourceEventCount {
  readonly label: string;
  readonly received: number | null;
  readonly did_not_match: number | null;
  readonly last_received_at: string | null;
}

/** 24-hour hourly event ingest series for a single workspace source, used for Source Overview sparklines. */
export async function sourceMetrics(deps: Deps, workspaceId: string, sourceId: string, hours = 24) {
  return runWithWorkspaceScope(workspaceId, async () => {
    const safeHours = Math.min(Math.max(Math.trunc(hours), 1), 168);
    const now = nowOf(deps);
    const nowIso = now.toISOString();
    const res = await deps.db.execute<{
      source_id: string;
      total_24h: number;
      hourly_24h: SourceHourlyBucket[] | null;
      by_name: SourceEventCount[] | null;
      by_type: SourceEventCount[] | null;
      did_not_match: number;
    }>(sql`
      with src as (
        select id
        from sources
        where id = ${sourceId}::uuid and workspace_id = ${workspaceId}::uuid
        limit 1
      ),
      bounds as (
        select (date_trunc('hour', ${nowIso}::timestamptz at time zone 'UTC') at time zone 'UTC') as end_hour
      ),
      buckets as (
        select generate_series(
          (select end_hour from bounds) - ((${safeHours - 1})::text || ' hours')::interval,
          (select end_hour from bounds),
          interval '1 hour'
        ) as bucket_hour
      ),
      ev_agg as (
        select
          (date_trunc('hour', e.received_at at time zone 'UTC') at time zone 'UTC') as bucket_hour,
          count(*)::int as received,
          count(*) filter (where e.event_name in ('purchase', 'purchase_observed', 'refund', 'checkout_started') or e.event_name like 'order_%')::int as ord,
          count(*) filter (
            where not (e.event_name in ('purchase', 'purchase_observed', 'refund', 'checkout_started') or e.event_name like 'order_%')
              and (e.type = 'identify' or e.event_name = 'identify')
          )::int as ident,
          count(*) filter (
            where not (e.event_name in ('purchase', 'purchase_observed', 'refund', 'checkout_started') or e.event_name like 'order_%')
              and not (e.type = 'identify' or e.event_name = 'identify')
              and (e.type = 'page' or e.event_name in ('page', 'page_viewed'))
          )::int as pg,
          count(*) filter (
            where not (e.event_name in ('purchase', 'purchase_observed', 'refund', 'checkout_started') or e.event_name like 'order_%')
              and not (e.type = 'identify' or e.event_name = 'identify')
              and not (e.type = 'page' or e.event_name in ('page', 'page_viewed'))
              and (e.type = 'screen' or e.event_name in ('screen', 'screen_viewed'))
          )::int as scr
        from events e
        join src on src.id = e.source_id
        where e.workspace_id = ${workspaceId}::uuid
          and e.received_at >= (select end_hour from bounds) - ((${safeHours - 1})::text || ' hours')::interval
        group by bucket_hour
      ),
      recent as (
        select e.event_name, e.received_at,
          case
            when e.event_name in ('purchase', 'purchase_observed', 'refund', 'checkout_started')
              or starts_with(e.event_name, 'order_') then 'Order'
            when e.type = 'identify' or e.event_name = 'identify' then 'Identify'
            when e.type = 'page' or e.event_name in ('page', 'page_viewed') then 'Page'
            when e.type = 'screen' or e.event_name in ('screen', 'screen_viewed') then 'Screen'
            when e.type = 'group' or e.event_name = 'group' then 'Group'
            else 'Track'
          end as kind
        from events e
        join src on src.id = e.source_id
        where e.workspace_id = ${workspaceId}::uuid
          and e.received_at >= ${nowIso}::timestamptz - (${safeHours} * interval '1 hour')
          and e.received_at <= ${nowIso}::timestamptz
      ),
      misses as (
        select v.event_name, count(distinct v.event_id)::int as did_not_match
        from tracking_plan_violations v
        join src on src.id = v.source_id
        where v.workspace_id = ${workspaceId}::uuid
          and v.occurred_at >= ${nowIso}::timestamptz - (${safeHours} * interval '1 hour')
          and v.occurred_at <= ${nowIso}::timestamptz
        group by v.event_name
      ),
      by_name as (
        select coalesce(r.event_name, m.event_name) as label, coalesce(r.received, 0) as received,
          coalesce(m.did_not_match, 0) as did_not_match, r.last_received_at
        from (
          select event_name, count(*)::int as received, max(received_at) as last_received_at
          from recent group by event_name
        ) r full join misses m on m.event_name = r.event_name
        order by received desc, label
        limit 50
      ),
      by_type as (
        select kind as label, count(*)::int as received, null::int as did_not_match,
          max(received_at) as last_received_at
        from recent group by kind
      ),
      series as (
        select
          b.bucket_hour,
          coalesce(a.received, 0)::int as received,
          greatest(coalesce(a.received, 0) - coalesce(a.ord, 0) - coalesce(a.ident, 0) - coalesce(a.pg, 0) - coalesce(a.scr, 0), 0)::int as track,
          coalesce(a.pg, 0)::int as page,
          coalesce(a.ident, 0)::int as identify,
          coalesce(a.scr, 0)::int as screen,
          coalesce(a.ord, 0)::int as ord
        from buckets b
        left join ev_agg a on a.bucket_hour = b.bucket_hour
        order by b.bucket_hour asc
      )
      select
        src.id::text as source_id,
        coalesce((select sum(received)::int from series), 0)::int as total_24h,
        coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'hour', to_char(bucket_hour at time zone 'UTC', 'YYYY-MM-DD"T"HH24:00:00Z'),
              'received', received,
              'track', track,
              'page', page,
              'identify', identify,
              'screen', screen,
              'order', ord
            ) order by bucket_hour asc
          )
          from series
        ), '[]'::jsonb) as hourly_24h,
        (select coalesce(sum(did_not_match), 0)::int from misses) as did_not_match,
        (select coalesce(jsonb_agg(to_jsonb(n) order by n.received desc, n.label), '[]'::jsonb) from by_name n) as by_name,
        (select coalesce(jsonb_agg(to_jsonb(t) order by t.received desc, t.label), '[]'::jsonb) from by_type t) as by_type
      from src
    `);
    const row = res.rows[0];
    if (!row) return null;
    return {
      source_id: row.source_id,
      window_hours: safeHours,
      total_24h: Number(row.total_24h ?? 0),
      hourly_24h: Array.isArray(row.hourly_24h) ? row.hourly_24h : [],
      did_not_match: row.did_not_match,
      by_name: row.by_name ?? [],
      by_type: row.by_type ?? [],
    };
  });
}

export async function listLog(deps: Deps, workspaceId: string, q: { destinationId?: string; status?: string; eventId?: string; eventRowId?: string; beforeId?: number; limit?: number }) {
  return runWithWorkspaceScope(workspaceId, async () => {
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
    const rows = await deps.db.select().from(deliveryLog).where(and(
      eq(deliveryLog.workspaceId, workspaceId), q.destinationId ? eq(deliveryLog.destinationId, q.destinationId) : undefined,
      q.eventRowId ? inArray(deliveryLog.deliveryId, deps.db.select({ id: deliveries.id }).from(deliveries)
        .where(and(eq(deliveries.workspaceId, workspaceId), eq(deliveries.eventRowId, q.eventRowId)))) : undefined,
      q.status ? sql`${deliveryLog.outcome} = ${q.status}` : undefined, q.eventId ? eq(deliveryLog.eventId, q.eventId) : undefined, q.beforeId ? lt(deliveryLog.id, q.beforeId) : undefined,
    )).orderBy(desc(deliveryLog.id)).limit(limit);
    const result = { entries: rows, next_before_id: rows.length === limit ? rows.at(-1)!.id : null };
    if (!q.eventRowId) return result;
    const current = await deps.db.select({
      destination_id: deliveries.destinationId, status: deliveryOutcome("deliveries"),
      attempts: deliveries.attempts, last_error: deliveries.lastError,
    }).from(deliveries).where(and(
      eq(deliveries.workspaceId, workspaceId), eq(deliveries.eventRowId, q.eventRowId),
      q.destinationId ? eq(deliveries.destinationId, q.destinationId) : undefined,
    ));
    return { ...result, deliveries: current };
  });
}

/** Counts deliveries created in the last `hours`. A later `since` (a cutover switch time) narrows the window; it never widens it. */
export async function destinationHealth(deps: Deps, workspaceId: string, destinationId: string, hours: number, since?: Date) {
  return runWithWorkspaceScope(workspaceId, async () => {
    const now = nowOf(deps);
    const nowIso = now.toISOString();
    const hoursCutoff = new Date(now.getTime() - hours * 3_600_000);
    const effectiveSince = since && since.getTime() > hoursCutoff.getTime() ? since : hoursCutoff;
    const sinceIso = effectiveSince.toISOString();
    const res = await deps.db.execute<{
      type: string;
      enabled: boolean;
      test_mode: boolean;
      needs_reauth_at: string | Date | null;
      paused_reason: string | null;
      counts: Record<string, number> | null;
      match_inputs_present: Record<string, number> | null;
      last_error: { at: string; outcome: string; message: string | null; http_status: number | null } | null;
      last_success_at: string | Date | null;
      hourly_24h: Array<{ hour: string; delivered: number; failed: number; blocked_consent: number; skipped: number }> | null;
    }>(sql`
      with dest as (
        select id, type, enabled, test_mode, needs_reauth_at, paused_reason
        from destinations
        where id = ${destinationId}::uuid and workspace_id = ${workspaceId}::uuid
        limit 1
      ),
      window_rows as (
        select ${deliveryOutcome("d")} as status, d.match_inputs, d.created_at
        from deliveries d
        join dest on dest.id = d.destination_id
        where d.created_at >= ${sinceIso}::timestamptz
      ),
      status_counts as (
        select status, count(*)::int as n from window_rows group by status
      ),
      input_counts as (
        select name, count(*)::int as n
        from window_rows w, unnest(w.match_inputs) as name
        where w.status in ('delivered', 'pending', 'in_flight')
        group by name
        order by name
      ),
      bounds as (
        select (date_trunc('hour', ${nowIso}::timestamptz at time zone 'UTC') at time zone 'UTC') as end_hour
      ),
      hour_buckets as (
        select generate_series(
          (select end_hour from bounds) - interval '23 hours',
          (select end_hour from bounds),
          interval '1 hour'
        ) as bucket_hour
      ),
      hourly_agg as (
        select
          (date_trunc('hour', w.created_at at time zone 'UTC') at time zone 'UTC') as bucket_hour,
          count(*) filter (where w.status = 'delivered')::int as delivered,
          count(*) filter (where w.status in ('dead', 'dropped'))::int as failed,
          count(*) filter (where w.status = 'blocked_consent')::int as blocked_consent,
          count(*) filter (where w.status = 'skipped')::int as skipped
        from window_rows w
        where w.created_at >= (select end_hour from bounds) - interval '23 hours'
        group by bucket_hour
      )
      select
        dest.type, dest.enabled, dest.test_mode, dest.needs_reauth_at, dest.paused_reason,
        coalesce((select jsonb_object_agg(status, n) from status_counts), '{}'::jsonb) as counts,
        coalesce((select jsonb_object_agg(name, n order by name) from input_counts), '{}'::jsonb) as match_inputs_present,
        (select jsonb_build_object('at', l.created_at, 'outcome', l.outcome, 'message', l.error, 'http_status', l.response_status)
         from delivery_log l
         where l.destination_id = dest.id and l.outcome in ('retry', 'dropped', 'dead', 'reauth')
         order by l.id desc limit 1) as last_error,
        (select d.delivered_at
         from deliveries d
         where d.destination_id = dest.id and ${deliveryOutcome("d")} = 'delivered'
         order by d.delivered_at desc limit 1) as last_success_at,
        coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'hour', to_char(b.bucket_hour at time zone 'UTC', 'YYYY-MM-DD"T"HH24:00:00Z'),
              'delivered', coalesce(h.delivered, 0),
              'failed', coalesce(h.failed, 0),
              'blocked_consent', coalesce(h.blocked_consent, 0),
              'skipped', coalesce(h.skipped, 0)
            ) order by b.bucket_hour asc
          )
          from hour_buckets b
          left join hourly_agg h on h.bucket_hour = b.bucket_hour
        ), '[]'::jsonb) as hourly_24h
      from dest`);
    const row = res.rows[0];
    if (!row) return null;
    const by = row.counts ?? {};
    const delivered = by.delivered ?? 0;
    const failed = (by.dead ?? 0) + (by.dropped ?? 0);
    const withInputs = delivered + (by.pending ?? 0) + (by.in_flight ?? 0);
    const presentEntries = Object.entries(row.match_inputs_present ?? {}).sort(([a], [b]) => a.localeCompare(b));
    return {
      destination_id: destinationId,
      type: row.type,
      enabled: row.enabled,
      test_mode: row.test_mode,
      window_hours: hours,
      window_since: sinceIso,
      needs_reauth: row.needs_reauth_at !== null,
      paused: row.paused_reason !== null,
      paused_reason: row.paused_reason,
      counts: by,
      success_rate: delivered + failed === 0 ? null : delivered / (delivered + failed),
      queue: { pending: by.pending ?? 0, in_flight: by.in_flight ?? 0 },
      last_error: row.last_error
        ? { at: new Date(row.last_error.at), outcome: row.last_error.outcome, message: row.last_error.message, http_status: row.last_error.http_status }
        : null,
      last_success_at: row.last_success_at ? new Date(row.last_success_at) : null,
      /** Per identity input (for Meta: em, ph, fn, ln, ct, st, zp, country, external_id, client_ip_address, client_user_agent, fbc, fbp): how many sendable events carried it. */
      match_inputs: { events: withInputs, present: Object.fromEntries(presentEntries) },
      hourly_24h: Array.isArray(row.hourly_24h) ? row.hourly_24h : [],
    };
  });
}

export async function listEngineRejections(deps: Deps, workspaceId: string, q: { orderId?: string; limit?: number } = {}) {
  return runWithWorkspaceScope(workspaceId, async () => {
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const rows = await deps.db
      .select()
      .from(engineRejections)
      .where(and(eq(engineRejections.workspaceId, workspaceId), q.orderId ? eq(engineRejections.orderId, q.orderId) : undefined))
      .orderBy(desc(engineRejections.createdAt), desc(engineRejections.id))
      .limit(limit);
    return rows.map((r) => ({
      id: r.id,
      source_id: r.sourceId,
      topic: r.topic,
      code: r.code,
      error: r.error,
      order_id: r.orderId,
      refund_id: r.refundId,
      created_at: r.createdAt,
    }));
  });
}

const TRACE_SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TRACE_SAFE_CURRENCY_RE = /^[A-Z]{3}$/;

const STATIC_SAFE_DELIVERY_ERRORS = new Set<string>([
  PAIRED_BROWSER_PURCHASE_HOLD_REASON,
  PAIRED_BROWSER_REFUND_HOLD_REASON,
  "invalid destination config",
  "invalid destination transform config",
  "consent withdrawn",
  "source disconnected",
  "event skipped by eventMap",
  "no tenant_id (workspace) on the event",
  "occurred_at is not a date",
  "no click id or identifier",
  "no profile identifier (email, phone_number or external_id)",
  "Segment forwarding requires marketing consent",
  "Segment excluded",
  "No eligible Segment destination",
  "Segment requires userId or anonymousId",
  "Segment messageId exceeds 100 characters",
  "Unsupported or incomplete Segment message",
  "Segment event exceeds payload limit",
  "Reverse ETL output (properties.retl_sync) never loops back into a warehouse",
  "event_time older than Meta accepts (Meta rejects the whole request)",
  "website events need client_user_agent and an absolute event_source_url (Meta required parameters)",
  "an earlier send of this event may have reached the vendor before paired-shop hold; not sent again",
  "an earlier send of this event may have reached the vendor and the destination cannot deduplicate it; not sent again",
]);

/**
 * Maps delivery `lastError` to strictly allowlisted, PII-safe diagnostic text so producer-controlled
 * adapter skip strings, transform drop reasons, or upstream vendor error bodies never leak in
 * operator APIs (`traceOrder`, `listDeliveries`).
 */
export function safeTraceDeliveryError(
  status: string,
  lastError: string | null,
  lastErrorClass?: string | null,
): string | null {
  if (!lastError) return null;
  if (STATIC_SAFE_DELIVERY_ERRORS.has(lastError)) return lastError;
  if (/^consent withdrawn: needs (marketing|analytics|service), the person is now at (denied|unknown|analytics|marketing)$/.test(lastError)) return lastError;
  if (/^needs (marketing|analytics|service) consent, event scope is (denied|unknown|analytics|marketing)$/.test(lastError)) return lastError;
  if (/^consent scope (denied|unknown|analytics|marketing) does not allow (marketing|analytics|service)$/.test(lastError)) return lastError;
  if (/^no adapter for (?:destination )?type [a-z0-9_-]+$/i.test(lastError)) return lastError;
  if (/^no ga client id\b/i.test(lastError)) return "no ga client id";
  if (/^(?:unsupported checkout step\b|checkout_step\b.*has no GA4 recommended event$)/i.test(lastError)) return "unsupported checkout step";
  const httpMatch = /^HTTP ([1-5]\d{2})(?:$|\b)/.exec(lastError);
  if (httpMatch) return `HTTP ${httpMatch[1]}`;
  if (/^transform failed: [a-z0-9_:-]{1,64}$/i.test(lastError)) return lastError;
  if (/^transform dropped\b/i.test(lastError)) return "transform_dropped";
  if (/^(?:map failed|transform compile failed|credential source failed|adapter threw):? [A-Za-z][A-Za-z0-9_]{0,63}$/.test(lastError)) return lastError;
  if (/^(?:eventMap|conversionNames) skips\b/i.test(lastError)) return "event_skipped_by_event_map";
  if (/^user_data \([a-z0-9_, ]*\) is below Meta's baseline for matching$/.test(lastError)) return lastError;
  if (status === "skipped") return "adapter_skipped";
  if (status === "blocked_consent") return "blocked_consent";
  if (status === "maybe_delivered" || lastErrorClass === "ambiguous") return "delivery_outcome_ambiguous";
  if (lastErrorClass === "reauth") return "destination_reauth_required";
  if (status === "dead") return lastErrorClass === "retry" ? "delivery_retry_exhausted" : "delivery_dead";
  if (status === "dropped" || lastErrorClass === "drop") return "delivery_dropped";
  if (status === "pending" && lastErrorClass === "retry") return "delivery_retry_scheduled";
  return "delivery_error_redacted";
}

const TRACE_CONSENT_KEYS = ["scope", "consent_scope", "analytics_storage", "ad_storage", "ad_user_data", "ad_personalization", "source"] as const;

/** Strict allowlist for order trace payloads: never exposes raw identity values, traits, checkout tokens, URLs, or arbitrary properties. */
function safeTracePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const objOf = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const identity = objOf(payload.identity);
  const traits = objOf(payload.traits);
  const context = objOf(payload.context);
  const clickIds = objOf(context.click_ids);
  const consentRaw = objOf(payload.consent);
  const props = objOf(payload.properties);

  const consent: Record<string, string> = {};
  for (const k of TRACE_CONSENT_KEYS) {
    if (typeof consentRaw[k] === "string") consent[k] = consentRaw[k];
  }
  const safeProps: Record<string, unknown> = {};
  for (const idKey of ["order_id", "order_number", "refund_id"] as const) {
    if (typeof props[idKey] === "string" && TRACE_SAFE_ID_RE.test(props[idKey])) safeProps[idKey] = props[idKey];
  }
  if (typeof props.currency === "string" && TRACE_SAFE_CURRENCY_RE.test(props.currency)) safeProps.currency = props.currency;
  if (typeof props.value_minor === "number" && Number.isFinite(props.value_minor)) safeProps.value_minor = props.value_minor;
  if (Array.isArray(props.items)) safeProps.item_count = props.items.length;

  return {
    source: typeof payload.source === "string" ? payload.source : null,
    environment: typeof payload.environment === "string" ? payload.environment : null,
    consent,
    identity_present: Object.entries(identity).filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k]) => k).sort(),
    traits_present: Object.entries(traits).filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k]) => k).sort(),
    click_ids_present: Object.entries(clickIds).filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k]) => k).sort(),
    context_present: [
      ...(context.ip ? ["ip"] : []),
      ...(context.user_agent ? ["user_agent"] : []),
      ...(context.page_url ? ["page_url"] : []),
      ...(context.referrer ? ["referrer"] : []),
    ],
    properties: safeProps,
  };
}

/**
 * Marketer- and agent-readable, PII-safe explanation of one order:
 * shows browser observations (and why held), verified Commerce purchase, settled refunds,
 * per-destination delivery outcomes/match input names/reasons, and any permanent/pending engine rejections.
 */
export async function traceOrder(deps: Deps, workspaceId: string, orderId: string) {
  return runWithWorkspaceScope(workspaceId, async () => {
  // Exact properties.order_id match when present; consent-gated rows (where properties.order_id was stripped) match unambiguously via exact purchase_<orderId> or refund_<orderId>_<properties.refund_id>.
  const [pairedShop, eventRows, rejectionRows] = await Promise.all([
    hasActiveEngineSource(deps, workspaceId),
    deps.db
      .select({ event: events, sourceKind: sources.kind, sourceName: sources.name })
      .from(events)
      .innerJoin(sources, eq(sources.id, events.sourceId))
      .where(and(
        eq(events.workspaceId, workspaceId),
        or(
          matchesCommerceId("order_id", orderId),
          and(
            sql`(${events.payload} -> 'properties' ->> 'order_id') is null`,
            or(
              eq(events.eventId, `purchase_${orderId}`),
              and(
                eq(events.eventName, "refund"),
                sql`(${events.payload} -> 'properties' ->> 'refund_id') is not null`,
                sql`${events.eventId} = ${`refund_${orderId}_`} || (${events.payload} -> 'properties' ->> 'refund_id')`,
              ),
            ),
          ),
        ),
      ))
      .orderBy(asc(events.receivedAt), asc(events.id)),
    deps.db
      .select()
      .from(engineRejections)
      .where(and(eq(engineRejections.workspaceId, workspaceId), eq(engineRejections.orderId, orderId)))
      .orderBy(asc(engineRejections.createdAt), asc(engineRejections.id)),
  ]);

  const eventRowIds = eventRows.map((r) => r.event.id);
  const deliveryRows = eventRowIds.length
    ? await deps.db
      .select({ delivery: deliveries, outcome: deliveryOutcome("deliveries"), destName: destinations.name, destType: destinations.type })
      .from(deliveries)
      .innerJoin(destinations, eq(destinations.id, deliveries.destinationId))
      .where(inArray(deliveries.eventRowId, eventRowIds))
      .orderBy(asc(deliveries.createdAt), asc(deliveries.id))
    : [];

  const eventById = new Map(eventRows.map((r) => [r.event.id, r]));
  const propOf = (payload: Record<string, unknown>) => (payload.properties ?? {}) as Record<string, unknown>;

  const verifiedRow = eventRows.find((r) => r.event.eventName === "purchase" && r.event.trust >= 2);
  const browserRows = eventRows.filter((r) => r.event.trust < 2);
  // Deduplicate refunds by event_id, preferring the highest-trust copy so browser + engine copies of one refund never double-count.
  const dedupedRefunds = new Map<string, (typeof eventRows)[number]>();
  for (const r of eventRows) {
    if (r.event.eventName !== "refund") continue;
    const prev = dedupedRefunds.get(r.event.eventId);
    if (!prev || r.event.trust > prev.event.trust) dedupedRefunds.set(r.event.eventId, r);
  }
  const refundRows = [...dedupedRefunds.values()];
  const refundTotalMinor = refundRows.reduce((sum, r) => {
    const v = propOf(r.event.payload).value_minor;
    return sum + (typeof v === "number" && Number.isFinite(v) ? v : 0);
  }, 0);

  const safeCurrency = (v: unknown): string | null => (typeof v === "string" && TRACE_SAFE_CURRENCY_RE.test(v) ? v : null);
  const safeId = (v: unknown): string | null => (typeof v === "string" && TRACE_SAFE_ID_RE.test(v) ? v : null);

  return {
    order_id: orderId,
    paired_shop: pairedShop,
    verified_purchase: verifiedRow
      ? {
        event_id: verifiedRow.event.eventId,
        source_kind: verifiedRow.sourceKind,
        source_name: verifiedRow.sourceName,
        occurred_at: verifiedRow.event.occurredAt,
        received_at: verifiedRow.event.receivedAt,
        consent_scope: verifiedRow.event.consentScope,
        consent_stated: verifiedRow.event.consentStated,
        currency: safeCurrency(propOf(verifiedRow.event.payload).currency),
        value_minor: typeof propOf(verifiedRow.event.payload).value_minor === "number" ? propOf(verifiedRow.event.payload).value_minor : null,
        payload: safeTracePayload(verifiedRow.event.payload),
      }
      : null,
    browser_observations: browserRows.map((r) => ({
      event_id: r.event.eventId,
      event_name: r.event.eventName,
      source_kind: r.sourceKind,
      source_name: r.sourceName,
      occurred_at: r.event.occurredAt,
      received_at: r.event.receivedAt,
      consent_scope: r.event.consentScope,
      consent_stated: r.event.consentStated,
      currency: safeCurrency(propOf(r.event.payload).currency),
      value_minor: typeof propOf(r.event.payload).value_minor === "number" ? propOf(r.event.payload).value_minor : null,
      payload: safeTracePayload(r.event.payload),
    })),
    refunds: refundRows.map((r) => ({
      event_id: r.event.eventId,
      refund_id: safeId(propOf(r.event.payload).refund_id),
      occurred_at: r.event.occurredAt,
      received_at: r.event.receivedAt,
      consent_scope: r.event.consentScope,
      currency: safeCurrency(propOf(r.event.payload).currency),
      value_minor: typeof propOf(r.event.payload).value_minor === "number" ? propOf(r.event.payload).value_minor : null,
    })),
    refund_total_minor: refundTotalMinor,
    deliveries: deliveryRows.map((d) => {
      const ev = eventById.get(d.delivery.eventRowId)?.event;
      return {
        event_id: d.delivery.eventId,
        event_name: ev?.eventName ?? null,
        trust: d.delivery.trust,
        destination_id: d.delivery.destinationId,
        destination_name: d.destName,
        destination_type: d.destType,
        status: d.outcome,
        attempts: d.delivery.attempts,
        delivered_at: d.outcome === "delivered" ? d.delivery.deliveredAt : null,
        last_error: safeTraceDeliveryError(d.delivery.status, d.delivery.lastError, d.delivery.lastErrorClass),
        match_inputs: d.delivery.matchInputs,
      };
    }),
    engine_rejections: rejectionRows.map((r) => ({
      id: r.id,
      topic: r.topic,
      code: r.code,
      error: r.error,
      refund_id: r.refundId,
      created_at: r.createdAt,
    })),
  };
  });
}
