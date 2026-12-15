// Read side of the admin API: the event inspector, the delivery log and per-destination health. Nothing here returns a secret or a raw personal value.
import { and, asc, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { matchesCommerceId } from "../db/commerce.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { deliveries, deliveryLog, destinations, engineRejections, events, sources } from "../db/schema.ts";
import { hasActiveEngineSource, PAIRED_BROWSER_PURCHASE_HOLD_REASON } from "../router.ts";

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

export async function listEvents(deps: Deps, workspaceId: string, q: { sourceId?: string; destinationId?: string; eventName?: string; limit?: number }) {
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  const where = and(eq(events.workspaceId, workspaceId), q.sourceId ? eq(events.sourceId, q.sourceId) : undefined, q.eventName ? eq(events.eventName, q.eventName) : undefined,
    q.destinationId ? sql`exists (select 1 from deliveries d where d.event_row_id = ${events.id} and d.destination_id = ${q.destinationId})` : undefined);
  const rows = await deps.db.select().from(events).where(where).orderBy(desc(events.receivedAt), desc(events.id)).limit(limit);
  const ds = rows.length ? await deps.db.select().from(deliveries).where(inArray(deliveries.eventRowId, rows.map((r) => r.id))) : [];
  return rows.map((r) => ({
    id: r.id, event_id: r.eventId, event_name: r.eventName, source_id: r.sourceId, occurred_at: r.occurredAt, received_at: r.receivedAt, consent_scope: r.consentScope, payload: maskEvent(r.payload),
    deliveries: ds.filter((d) => d.eventRowId === r.id && (!q.destinationId || d.destinationId === q.destinationId)).map((d) => ({ destination_id: d.destinationId, status: d.status, attempts: d.attempts, last_error: d.lastError })),
  }));
}

export async function listLog(deps: Deps, workspaceId: string, q: { destinationId?: string; status?: string; eventId?: string; beforeId?: number; limit?: number }) {
  const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
  const rows = await deps.db.select().from(deliveryLog).where(and(
    eq(deliveryLog.workspaceId, workspaceId), q.destinationId ? eq(deliveryLog.destinationId, q.destinationId) : undefined,
    q.status ? sql`${deliveryLog.outcome} = ${q.status}` : undefined, q.eventId ? eq(deliveryLog.eventId, q.eventId) : undefined, q.beforeId ? lt(deliveryLog.id, q.beforeId) : undefined,
  )).orderBy(desc(deliveryLog.id)).limit(limit);
  return { entries: rows, next_before_id: rows.length === limit ? rows.at(-1)!.id : null };
}

export async function destinationHealth(deps: Deps, workspaceId: string, destinationId: string, hours: number) {
  const since = new Date(nowOf(deps).getTime() - hours * 3_600_000);
  const [dest] = await deps.db.select().from(destinations).where(and(eq(destinations.id, destinationId), eq(destinations.workspaceId, workspaceId)));
  if (!dest) return null;
  const counts = await deps.db.select({ status: deliveries.status, n: sql<number>`count(*)::int` }).from(deliveries)
    .where(and(eq(deliveries.destinationId, destinationId), gte(deliveries.createdAt, since))).groupBy(deliveries.status);
  const by = Object.fromEntries(counts.map((c) => [c.status, c.n])) as Record<string, number>;
  const delivered = by.delivered ?? 0;
  const failed = (by.dead ?? 0) + (by.dropped ?? 0);
  const [lastErr] = await deps.db.select({ at: deliveryLog.createdAt, outcome: deliveryLog.outcome, error: deliveryLog.error, status: deliveryLog.responseStatus }).from(deliveryLog)
    .where(and(eq(deliveryLog.destinationId, destinationId), sql`${deliveryLog.outcome} in ('retry','dropped','dead','reauth')`)).orderBy(desc(deliveryLog.id)).limit(1);
  const [lastOk] = await deps.db.select({ at: deliveries.deliveredAt }).from(deliveries).where(and(eq(deliveries.destinationId, destinationId), eq(deliveries.status, "delivered"))).orderBy(desc(deliveries.deliveredAt)).limit(1);
  const inputs = await deps.db.execute<{ name: string; n: number }>(sql`
    select name, count(*)::int as n from deliveries d, unnest(d.match_inputs) as name
    where d.destination_id = ${destinationId} and d.created_at >= ${since} and d.status in ('delivered', 'pending', 'in_flight') group by name order by name`);
  const withInputs = delivered + (by.pending ?? 0) + (by.in_flight ?? 0);
  return {
    destination_id: destinationId, type: dest.type, enabled: dest.enabled, test_mode: dest.testMode, window_hours: hours, needs_reauth: dest.needsReauthAt !== null, paused: dest.pausedReason !== null, paused_reason: dest.pausedReason,
    counts: by, success_rate: delivered + failed === 0 ? null : delivered / (delivered + failed),
    queue: { pending: by.pending ?? 0, in_flight: by.in_flight ?? 0 },
    last_error: lastErr ? { at: lastErr.at, outcome: lastErr.outcome, message: lastErr.error, http_status: lastErr.status } : null,
    last_success_at: lastOk?.at ?? null,
    /** Per identity input (for Meta: em, ph, fn, ln, ct, st, zp, country, external_id, client_ip_address, client_user_agent, fbc, fbp): how many sendable events carried it. */
    match_inputs: { events: withInputs, present: Object.fromEntries(inputs.rows.map((r) => [r.name, r.n])) },
  };
}

export async function listEngineRejections(deps: Deps, workspaceId: string, q: { orderId?: string; limit?: number } = {}) {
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
}

const TRACE_SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TRACE_SAFE_CURRENCY_RE = /^[A-Z]{3}$/;
/** Maps delivery lastError to PII-safe allowlisted diagnostic text so producer-controlled adapter skip strings (e.g. arbitrary checkout step names) never leak in order traces. */
function safeTraceDeliveryError(status: string, lastError: string | null): string | null {
  if (!lastError) return null;
  if (lastError === PAIRED_BROWSER_PURCHASE_HOLD_REASON) return lastError;
  if (/^consent withdrawn: needs (marketing|analytics|service), the person is now at (denied|unknown|analytics|marketing)$/.test(lastError)) return lastError;
  if (/^needs (marketing|analytics|service) consent, event scope is (denied|unknown|analytics|marketing)$/.test(lastError)) return lastError;
  if (lastError === "invalid destination config" || lastError === "consent withdrawn") return lastError;
  if (/^no adapter for type [a-z0-9_-]+$/i.test(lastError)) return lastError;
  if (/^no ga client id\b/i.test(lastError)) return "no ga client id";
  if (/^(?:unsupported checkout step\b|checkout_step\b.*has no GA4 recommended event$)/i.test(lastError)) return "unsupported checkout step";
  if (/^HTTP \d{3}$/.test(lastError)) return lastError;
  if (status === "skipped") return "adapter_skipped";
  if (status === "blocked_consent") return "blocked_consent";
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
      .select({ delivery: deliveries, destName: destinations.name, destType: destinations.type })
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
        status: d.delivery.status,
        attempts: d.delivery.attempts,
        delivered_at: d.delivery.deliveredAt,
        last_error: safeTraceDeliveryError(d.delivery.status, d.delivery.lastError),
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
}
