// Pure models behind the inspector and destination views: event stream merging and filters, health cards, reconciliation.

import type { DestinationHealth, GrowthOverview, InspectedEvent } from "../api-client.ts";

// ---- Live event stream ----------------------------------------------------------------------------------------------

export interface EventFilter { readonly name: string; readonly sourceId: string; readonly consentScope: string }

export const MAX_STREAM_EVENTS = 500;

/** Newest first, one row per event row id, capped. Polls return overlapping pages; this keeps the stream stable. */
export function mergeEvents(current: readonly InspectedEvent[], incoming: readonly InspectedEvent[], cap = MAX_STREAM_EVENTS): InspectedEvent[] {
  const byId = new Map<number, InspectedEvent>();
  for (const e of current) byId.set(e.id, e);
  for (const e of incoming) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => Date.parse(b.received_at) - Date.parse(a.received_at) || b.id - a.id).slice(0, cap);
}

export function filterEvents(events: readonly InspectedEvent[], filter: EventFilter): InspectedEvent[] {
  const name = filter.name.trim().toLowerCase();
  return events.filter((e) =>
    (!name || e.event_name.toLowerCase().includes(name)) &&
    (!filter.sourceId || e.source_id === filter.sourceId) &&
    (!filter.consentScope || e.consent_scope === filter.consentScope));
}

/** Delivery status counts for one event, for the stream row. */
export function deliveryTally(event: InspectedEvent): Readonly<Record<string, number>> {
  const tally: Record<string, number> = {};
  for (const d of event.deliveries) tally[d.status] = (tally[d.status] ?? 0) + 1;
  return tally;
}

// ---- Destination health ---------------------------------------------------------------------------------------------

export type Tone = "ok" | "warn" | "danger" | "neutral";

export interface HealthCard {
  readonly state: "healthy" | "degraded" | "paused" | "needs_reauth" | "disabled" | "idle";
  readonly tone: Tone;
  readonly delivered: number;
  readonly failed: number;
  readonly blockedConsent: number;
  /** `dead` deliveries: retries exhausted. The Studio calls this the dead letter count. */
  readonly deadLetter: number;
  readonly queued: number;
  /** Circuit breaker: the server pauses a destination and records why. */
  readonly circuitOpen: boolean;
  readonly pausedReason: string | null;
  readonly successRate: string;
}

export function healthCard(h: DestinationHealth): HealthCard {
  const n = (k: keyof DestinationHealth["counts"]) => h.counts[k] ?? 0;
  const delivered = n("delivered");
  const dead = n("dead");
  const failed = dead + n("dropped");
  const state: HealthCard["state"] = !h.enabled ? "disabled"
    : h.paused ? "paused"
    : h.needs_reauth ? "needs_reauth"
    : delivered + failed === 0 ? "idle"
    : (h.success_rate ?? 1) < 0.95 ? "degraded"
    : "healthy";
  const tone: Tone = state === "healthy" ? "ok" : state === "degraded" || state === "needs_reauth" ? "warn" : state === "paused" ? "danger" : "neutral";
  return {
    state, tone, delivered, failed, blockedConsent: n("blocked_consent"), deadLetter: dead, queued: h.queue.pending + h.queue.in_flight,
    circuitOpen: h.paused, pausedReason: h.paused_reason, successRate: h.success_rate === null ? "—" : h.success_rate === 1 ? "100%" : `${(h.success_rate * 100).toFixed(1)}%`,
  };
}

/** Match-input coverage: which identity inputs reached the destination, as a share of sendable events. */
export function matchCoverage(h: DestinationHealth): { readonly input: string; readonly share: number }[] {
  const total = h.match_inputs.events;
  return Object.entries(h.match_inputs.present)
    .map(([input, count]) => ({ input, share: total ? count / total : 0 }))
    .sort((a, b) => b.share - a.share || a.input.localeCompare(b.input));
}

// ---- Reconciliation & signal quality --------------------------------------------------------------------------------

export interface Reconciliation {
  readonly delivered: number;
  readonly failed: number;
  readonly blockedConsent: number;
  readonly pending: number;
  /** Delivered over everything the router tried to send. Blocked-by-consent is a correct outcome, not a failure. */
  readonly deliveryRate: string;
  /** Share of events whose consent scope allows marketing destinations. */
  readonly marketingConsentShare: string;
  readonly attention: readonly { readonly destination: string; readonly reason: string }[];
}

const pct = (num: number, den: number) => (den ? `${((num / den) * 100).toFixed(1)}%` : "—");

/** Built from `/analytics/overview`. The server has no separate reconciliation route. */
export function reconcile(overview: GrowthOverview): Reconciliation {
  let delivered = 0, failed = 0, blockedConsent = 0, pending = 0;
  const attention: { destination: string; reason: string }[] = [];
  for (const d of overview.destinations) {
    delivered += d.delivered;
    failed += d.failed;
    blockedConsent += d.blocked_consent;
    pending += d.pending;
    if (d.paused_reason) attention.push({ destination: d.name, reason: `paused: ${d.paused_reason}` });
    else if (d.needs_reauth) attention.push({ destination: d.name, reason: "needs re-authentication" });
    else if (d.success_rate !== null && d.success_rate < 0.95) attention.push({ destination: d.name, reason: `success rate ${pct(d.delivered, d.delivered + d.failed)}` });
  }
  const consentTotal = overview.consent.reduce((s, c) => s + c.events, 0);
  const marketing = overview.consent.find((c) => c.scope === "marketing")?.events ?? 0;
  return { delivered, failed, blockedConsent, pending, deliveryRate: pct(delivered, delivered + failed), marketingConsentShare: pct(marketing, consentTotal), attention };
}

// ---- Replay range ---------------------------------------------------------------------------------------------------

/** Validates a replay window from two `datetime-local` values (operator's local time) and returns ISO times with offset. */
export function replayRange(fromLocal: string, toLocal: string, now: Date): { readonly ok: true; readonly from: string; readonly to: string; readonly days: number } | { readonly ok: false; readonly message: string } {
  const from = new Date(fromLocal);
  const to = new Date(toLocal);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return { ok: false, message: "Choose a start and an end." };
  if (from >= to) return { ok: false, message: "The start must be before the end." };
  if (to.getTime() > now.getTime() + 60_000) return { ok: false, message: "The end cannot be in the future." };
  return { ok: true, from: from.toISOString(), to: to.toISOString(), days: Math.ceil((to.getTime() - from.getTime()) / 86_400_000) };
}
