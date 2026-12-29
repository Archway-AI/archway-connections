import { formatMinor as decimal } from "@archwayai/connections-spec";
// Order trace model: turns the server's PII-safe trace (packages/server/src/admin/inspect.ts traceOrder) into one timeline
// with trust lanes, per-event deliveries and a consent verdict per observation.

import type { OrderTrace, TraceDelivery } from "../api-client.ts";

/** The router holds browser purchases for paired shops until the verified server order arrives. Same text as router.ts. */
export const PAIRED_HOLD_REASON = "paired shop: browser purchase observation held for context; awaiting verified commerce purchase";

export type TraceLane = "browser" | "verified" | "refund" | "rejection";
export type ConsentVerdict = "allowed" | "blocked" | "undecided";

export interface TimelineEntry {
  readonly at: string;
  readonly lane: TraceLane;
  /** 1 = browser observation, 2 = verified server order. Refunds and rejections come from the server side. */
  readonly trust: 1 | 2;
  readonly title: string;
  readonly eventId: string | null;
  readonly amount: string | null;
  readonly consent: ConsentVerdict | null;
  readonly consentScope: string | null;
  readonly deliveries: readonly TraceDelivery[];
  readonly note: string | null;
}

export interface TraceDay { readonly day: string; readonly entries: readonly TimelineEntry[] }

export type TraceVerdict = "verified" | "browser_only" | "rejected" | "not_found";

export interface TraceSummary {
  readonly verdict: TraceVerdict;
  readonly pairedShop: boolean;
  readonly heldBrowserDeliveries: number;
  readonly deliveredCount: number;
  readonly blockedConsentCount: number;
  readonly refundTotal: string | null;
  readonly days: readonly TraceDay[];
}

export function formatMinor(value: number | null, currency: string | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (!currency || !/^[a-z]{3}$/i.test(currency) || !Number.isSafeInteger(value)) return null;
  return `${decimal(value, currency)} ${currency}`;
}

/** Marketing scope is what ad and messaging destinations need; analytics allows measurement only; denied and unknown block. */
export function consentVerdict(scope: string | null | undefined, stated: boolean | undefined): ConsentVerdict {
  if (scope === "marketing" || scope === "analytics") return "allowed";
  if (scope === "denied") return "blocked";
  return stated ? "blocked" : "undecided";
}

export function summarizeTrace(trace: OrderTrace): TraceSummary {
  const byEvent = new Map<string, TraceDelivery[]>();
  for (const d of trace.deliveries) {
    const list = byEvent.get(d.event_id) ?? [];
    list.push(d);
    byEvent.set(d.event_id, list);
  }
  const entries: TimelineEntry[] = [];
  for (const b of trace.browser_observations) {
    entries.push({
      at: b.received_at, lane: "browser", trust: 1, title: `${b.event_name ?? "event"} from ${b.source_name}`, eventId: b.event_id,
      amount: formatMinor(b.value_minor, b.currency), consent: consentVerdict(b.consent_scope, b.consent_stated), consentScope: b.consent_scope,
      deliveries: byEvent.get(b.event_id) ?? [], note: null,
    });
  }
  const v = trace.verified_purchase;
  if (v) {
    entries.push({
      at: v.received_at, lane: "verified", trust: 2, title: `Verified order from ${v.source_name}`, eventId: v.event_id,
      amount: formatMinor(v.value_minor, v.currency), consent: consentVerdict(v.consent_scope, v.consent_stated), consentScope: v.consent_scope,
      deliveries: byEvent.get(v.event_id) ?? [], note: null,
    });
  }
  for (const r of trace.refunds) {
    entries.push({
      at: r.received_at, lane: "refund", trust: 2, title: `Refund${r.refund_id ? ` ${r.refund_id}` : ""}`, eventId: r.event_id,
      amount: formatMinor(r.value_minor, r.currency), consent: consentVerdict(r.consent_scope, undefined), consentScope: r.consent_scope,
      deliveries: byEvent.get(r.event_id) ?? [], note: null,
    });
  }
  for (const x of trace.engine_rejections) {
    entries.push({
      at: x.created_at, lane: "rejection", trust: 2, title: `Rejected ${x.topic}`, eventId: null, amount: null, consent: null, consentScope: null,
      deliveries: [], note: `${x.code}: ${x.error}`,
    });
  }
  entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || laneOrder(a.lane) - laneOrder(b.lane));

  const days: TraceDay[] = [];
  for (const e of entries) {
    const day = e.at.slice(0, 10);
    const last = days[days.length - 1];
    if (last && last.day === day) (last.entries as TimelineEntry[]).push(e);
    else days.push({ day, entries: [e] });
  }

  const currency = v?.currency ?? trace.refunds.find((r) => r.currency)?.currency ?? null;
  const verdict: TraceVerdict = v ? "verified" : trace.browser_observations.length ? "browser_only" : trace.engine_rejections.length ? "rejected" : "not_found";
  return {
    verdict,
    pairedShop: trace.paired_shop,
    heldBrowserDeliveries: trace.deliveries.filter((d) => d.last_error === PAIRED_HOLD_REASON).length,
    deliveredCount: trace.deliveries.filter((d) => d.status === "delivered").length,
    blockedConsentCount: trace.deliveries.filter((d) => d.status === "blocked_consent").length,
    refundTotal: trace.refunds.length ? formatMinor(trace.refund_total_minor, currency) : null,
    days,
  };
}

function laneOrder(lane: TraceLane): number {
  return lane === "browser" ? 0 : lane === "verified" ? 1 : lane === "refund" ? 2 : 3;
}
