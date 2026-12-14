// The router: one stored event, every enabled destination. Order for each destination:
//   1. event filter (silent: an event the destination does not want leaves no row)
//   2. consent: the event's scope must satisfy the destination's category, else the delivery is `blocked_consent` and logged
//   3. map: a skip is recorded as `skipped` with its reason; an item is queued as `pending`
// The gate (applyConsentGate) runs before the map, so an adapter never sees an identifier the scope does not allow.
import { applyConsentGate, effectiveScope, personKeys, satisfies } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentCategory, ConsentScope } from "@archwayai/connections-spec";
import { evaluateFilter } from "@archwayai/connections-sdk";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { AnyAdapter, Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import { deliveries, deliveryLog, destinations, sources } from "./db/schema.ts";
import type { events } from "./db/schema.ts";
import type { DeliveryStatus } from "./db/schema.ts";
import { WITHDRAWN, stricter, withdrawalFor } from "./consent-withdrawal.ts";

/** Raw observational sinks that mirror incoming telemetry rather than counting conversions/revenue. */
const OBSERVATIONAL_DESTINATIONS = new Set(["webhook", "clickhouse"]);
const PURCHASE_EVENTS = new Set(["purchase", "purchase_observed"]);
export const PAIRED_BROWSER_PURCHASE_HOLD_REASON = "paired shop: browser purchase observation held for context; awaiting verified commerce purchase";

/** True when this workspace has an active signed commerce engine source (paired-shop mode). */
export async function hasActiveEngineSource(deps: Deps, workspaceId: string): Promise<boolean> {
  const [row] = await deps.db
    .select({ id: sources.id })
    .from(sources)
    .where(and(eq(sources.workspaceId, workspaceId), eq(sources.kind, "engine"), isNull(sources.disabledAt), isNotNull(sources.hmacSecretSealed)))
    .limit(1);
  return row !== undefined;
}

/** A stored payload is an ArchwayEvent that passed validation at ingest and then the consent gate. The gate can remove fields validation required (an order id), so it is not parsed again. */
export const storedEvent = (payload: Record<string, unknown>): ArchwayEvent => payload as unknown as ArchwayEvent;

export type DestinationRow = typeof destinations.$inferSelect;
export type EventRow = typeof events.$inferSelect;

export const wantsEvent = (filter: DestinationRow["eventFilter"], eventOrName: ArchwayEvent | string): boolean => {
  const name = typeof eventOrName === "string" ? eventOrName : eventOrName.event_name;
  if (filter.include?.length && !filter.include.includes(name)) return false;
  if (filter.exclude?.includes(name)) return false;
  if (filter.when && typeof eventOrName !== "string" && !evaluateFilter(filter.when, eventOrName)) return false;
  return true;
};

export type RouteDecision =
  | { kind: "filtered" }
  | { kind: "blocked_consent"; category: ConsentCategory; scope: ConsentScope; withdrawn?: true }
  | { kind: "skipped"; reason: string }
  | { kind: "pending"; matchInputs: string[]; vendorEventName: string };

/** Pure: what happens to this event at this destination. Used by routing, replay and test-send. */
export function decide(adapter: AnyAdapter, dest: DestinationRow, event: ArchwayEvent, now: Date): RouteDecision {
  const scope = effectiveScope(event.consent);
  // Gate before evaluating `when` filter predicates so filters can never branch on unconsented traits or click IDs.
  const gated = applyConsentGate(event, scope);
  if (!wantsEvent(dest.eventFilter, gated)) return { kind: "filtered" };
  const category = stricter(adapter.category, dest.consentCategory);
  if (!satisfies(scope, category)) return { kind: "blocked_consent", category, scope };
  const parsed = adapter.configSchema.safeParse(dest.config);
  if (!parsed.success) return { kind: "skipped", reason: "invalid destination config" };
  const mapped = adapter.map(gated, { config: parsed.data, testMode: dest.testMode, now });
  if (mapped.kind === "skip") return { kind: "skipped", reason: mapped.reason.slice(0, 300) };
  return { kind: "pending", matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName };
}

const STATUS_FOR: Record<Exclude<RouteDecision["kind"], "filtered">, DeliveryStatus> = { blocked_consent: "blocked_consent", skipped: "skipped", pending: "pending" };

/**
 * Queues (or records) the delivery for one event at one destination. Idempotent per (destination, event id):
 *  - a repeat leaves the existing delivery alone, except that a higher-trust source (the server's verified order) replaces a delivery that has not been sent yet;
 *  - A higher-trust copy replaces a lower-trust one that has not been sent, except that a copy the destination would skip never replaces a pending one: the browser's report stays deliverable.
 *  - `force` (replay) resets any delivery that is not being sent right now.
 */
export async function routeToDestination(
  deps: Deps,
  dest: DestinationRow,
  row: EventRow,
  opts: { force?: boolean; withdrawn?: ConsentScope | null; pairedShop?: boolean; allowSkippedUpgrade?: boolean } = {},
): Promise<RouteDecision> {
  const adapter = deps.adapters[dest.type];
  if (!adapter) return { kind: "skipped", reason: `no adapter for type ${dest.type}` };
  const now = nowOf(deps);
  const event = storedEvent(row.payload);
  let decision = decide(adapter, dest, event, now);
  // A person who withdrew consent after this event happened: it is not sent where the withdrawn scope no longer suffices (a late arrival and a replay obey it too).
  const withdrawn = opts.withdrawn === undefined ? await withdrawalFor(deps, row.workspaceId, row.personKeys, row.occurredAt) : opts.withdrawn;
  const category = stricter(adapter.category, dest.consentCategory);
  if (withdrawn && decision.kind !== "filtered" && !satisfies(withdrawn, category)) decision = { kind: "blocked_consent", category, scope: withdrawn, withdrawn: true };
  // On a paired shop (active signed engine source), browser purchase observations are kept for context/attribution and never fire as conversions at ad/analytics/CRM destinations.
  if (decision.kind === "pending" && !OBSERVATIONAL_DESTINATIONS.has(dest.type) && row.trust < 2 && PURCHASE_EVENTS.has(row.eventName)) {
    const pairedShop = opts.pairedShop ?? await hasActiveEngineSource(deps, row.workspaceId);
    if (pairedShop) decision = { kind: "skipped", reason: PAIRED_BROWSER_PURCHASE_HOLD_REASON };
  }
  if (decision.kind === "filtered") return decision;
  const status = STATUS_FOR[decision.kind];
  const matchInputs = decision.kind === "pending" ? decision.matchInputs : null;
  // Per-person order is only worth a row's cost for a destination that needs it. The key is the person's primary handle (email hash, else user id, else instance id).
  const orderingKey = decision.kind === "pending" && adapter.ordering === "person" ? (row.personKeys[0] ?? personKeys(event)[0] ?? null) : null;
  const reason = decision.kind === "skipped" ? decision.reason : decision.kind === "blocked_consent" ? (decision.withdrawn ? `${WITHDRAWN}: needs ${decision.category}, the person is now at ${decision.scope}` : `needs ${decision.category} consent, event scope is ${decision.scope}`) : null;
  // Never let a lower-trust browser observation overwrite a higher-trust server delivery (even one blocked for consent); timely browser enrichment updates the server row itself and re-routes with trust=2.
  const resettable = opts.force
    ? sql`${deliveries.status} <> 'in_flight' and ${deliveries.trust} <= excluded.trust`
    : opts.allowSkippedUpgrade
      ? sql`${deliveries.trust} <= excluded.trust and ${deliveries.status} in ('skipped', 'blocked_consent') and excluded.status = 'pending'`
      : sql`(${deliveries.trust} < excluded.trust and (${deliveries.status} in ('skipped', 'blocked_consent') or (${deliveries.status} = 'pending' and excluded.status in ('pending', 'blocked_consent')))) or (${deliveries.trust} <= excluded.trust and ${deliveries.status} = 'blocked_consent' and excluded.status = 'pending')`;
  const [d] = await deps.db.insert(deliveries).values({
    workspaceId: dest.workspaceId, destinationId: dest.id, eventRowId: row.id, eventId: row.eventId, status, trust: row.trust, matchInputs, orderingKey, lastError: reason,
    nextAttemptAt: now, createdAt: now, updatedAt: now,
  }).onConflictDoUpdate({
    target: [deliveries.destinationId, deliveries.eventId],
    set: {
      eventRowId: row.id, status, trust: row.trust, matchInputs, orderingKey, lastError: reason, attempts: 0, isolate: false, leaseToken: null, lockedUntil: null, sendStartedAt: null, nextAttemptAt: now, updatedAt: now,
      deliveredAt: null, lastErrorClass: null,
    },
    setWhere: resettable,
  }).returning({ id: deliveries.id });
  // d is undefined when the existing delivery was left alone (a plain repeat). Nothing to log then.
  if (d && decision.kind !== "pending") {
    await deps.db.insert(deliveryLog).values({
      workspaceId: dest.workspaceId, destinationId: dest.id, deliveryId: d.id, eventId: row.eventId, attempt: 0, outcome: decision.kind === "blocked_consent" ? "blocked_consent" : "skipped", error: reason, createdAt: now,
    });
  }
  return decision;
}

/** Routes one stored event to every enabled destination of its workspace. */
export async function routeEvent(deps: Deps, row: EventRow, known?: DestinationRow[], opts: { allowSkippedUpgrade?: boolean } = {}): Promise<Record<string, RouteDecision["kind"]>> {
  const dests = known ?? await deps.db.select().from(destinations).where(and(eq(destinations.workspaceId, row.workspaceId), eq(destinations.enabled, true)));
  const out: Record<string, RouteDecision["kind"]> = {};
  const withdrawn = await withdrawalFor(deps, row.workspaceId, row.personKeys, row.occurredAt) ?? null;
  const pairedShop = row.trust < 2 && PURCHASE_EVENTS.has(row.eventName) ? await hasActiveEngineSource(deps, row.workspaceId) : undefined;
  for (const dest of dests) out[dest.id] = (await routeToDestination(deps, dest, row, { withdrawn, pairedShop, allowSkippedUpgrade: opts.allowSkippedUpgrade })).kind;
  return out;
}
