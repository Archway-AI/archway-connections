// The router: one stored event, every enabled destination. Order for each destination:
//   1. event filter (silent: an event the destination does not want leaves no row)
//   2. consent: the event's scope must satisfy the destination's category, else the delivery is `blocked_consent` and logged
//   3. map: a skip is recorded as `skipped` with its reason; an item is queued as `pending`
// The gate (applyConsentGate) runs before the map, so an adapter never sees an identifier the scope does not allow.
import { allowsIntegration, applyConsentGate, effectiveScope, personKeys, satisfies } from "@archwayai/connections-spec";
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
export function decide(adapter: AnyAdapter, dest: DestinationRow, event: ArchwayEvent, now: Date, sourceId?: string): RouteDecision {
  const allowed = dest.eventFilter.source_ids;
  if (allowed && (!sourceId || !allowed.includes(sourceId))) return { kind: "filtered" };
  if (!allowsIntegration(event.integrations, dest.type)) return { kind: "filtered" };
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

type DeliveryInsert = typeof deliveries.$inferInsert;
type RouteOptions = { force?: boolean; allowSkippedUpgrade?: boolean };
type EventRouteOptions = RouteOptions & { withdrawn?: ConsentScope | null; pairedShop?: boolean };

export function planDelivery(
  adapter: AnyAdapter, dest: DestinationRow, row: EventRow, event: ArchwayEvent, now: Date,
  withdrawn: ConsentScope | null | undefined, pairedShop: boolean | undefined,
): { decision: RouteDecision; delivery?: DeliveryInsert } {
  let decision = decide(adapter, dest, event, now, row.sourceId);
  const category = stricter(adapter.category, dest.consentCategory);
  if (withdrawn && decision.kind !== "filtered" && !satisfies(withdrawn, category)) {
    decision = { kind: "blocked_consent", category, scope: withdrawn, withdrawn: true };
  }
  if (decision.kind === "pending" && pairedShop && !OBSERVATIONAL_DESTINATIONS.has(dest.type)) {
    decision = { kind: "skipped", reason: PAIRED_BROWSER_PURCHASE_HOLD_REASON };
  }
  if (decision.kind === "filtered") return { decision };
  const status = STATUS_FOR[decision.kind];
  const matchInputs = decision.kind === "pending" ? decision.matchInputs : null;
  const orderingKey = decision.kind === "pending" && adapter.ordering === "person" ? (row.personKeys[0] ?? personKeys(event)[0] ?? null) : null;
  const reason = decision.kind === "skipped" ? decision.reason : decision.kind === "blocked_consent" ? (decision.withdrawn ? `${WITHDRAWN}: needs ${decision.category}, the person is now at ${decision.scope}` : `needs ${decision.category} consent, event scope is ${decision.scope}`) : null;
  return {
    decision,
    delivery: {
      workspaceId: dest.workspaceId, destinationId: dest.id, eventRowId: row.id, eventId: row.eventId, status, trust: row.trust, matchInputs, orderingKey, lastError: reason,
      nextAttemptAt: now, createdAt: now, updatedAt: now,
    },
  };
}

async function persistDeliveries(deps: Deps, values: DeliveryInsert[], opts: RouteOptions = {}): Promise<void> {
  // A lower-trust observation must never overwrite a verified server delivery. Enrichment updates and re-routes the verified row.
  const resettable = opts.force
    ? sql`${deliveries.status} <> 'in_flight' and ${deliveries.trust} <= excluded.trust`
    : opts.allowSkippedUpgrade
      ? sql`${deliveries.trust} <= excluded.trust and ${deliveries.status} in ('skipped', 'blocked_consent') and excluded.status = 'pending'`
      : sql`(${deliveries.trust} < excluded.trust and (${deliveries.status} in ('skipped', 'blocked_consent') or (${deliveries.status} = 'pending' and excluded.status in ('pending', 'blocked_consent')))) or (${deliveries.trust} <= excluded.trust and ${deliveries.status} = 'blocked_consent' and excluded.status = 'pending')`;
  // Workspaces can configure many destinations. Bound each statement well below Postgres's parameter limit.
  const chunkSize = 1000;
  for (let start = 0; start < values.length; start += chunkSize) {
    const changed = await deps.db.insert(deliveries).values(values.slice(start, start + chunkSize)).onConflictDoUpdate({
      target: [deliveries.destinationId, deliveries.eventId],
      set: {
        eventRowId: sql`excluded.event_row_id`, status: sql`excluded.status`, trust: sql`excluded.trust`, matchInputs: sql`excluded.match_inputs`,
        orderingKey: sql`excluded.ordering_key`, lastError: sql`excluded.last_error`, attempts: 0, isolate: false, leaseToken: null,
        lockedUntil: null, sendStartedAt: null, nextAttemptAt: sql`excluded.next_attempt_at`, updatedAt: sql`excluded.updated_at`,
        deliveredAt: null, lastErrorClass: null,
      },
      setWhere: resettable,
    }).returning({
      id: deliveries.id, workspaceId: deliveries.workspaceId, destinationId: deliveries.destinationId,
      eventId: deliveries.eventId, status: deliveries.status, error: deliveries.lastError, updatedAt: deliveries.updatedAt,
    });
    const log = changed.flatMap((row) => {
      const outcome = row.status;
      if (outcome !== "skipped" && outcome !== "blocked_consent") return [];
      return [{
        workspaceId: row.workspaceId, destinationId: row.destinationId, deliveryId: row.id, eventId: row.eventId,
        attempt: 0, outcome, error: row.error, createdAt: row.updatedAt,
      }];
    });
    if (log.length > 0) await deps.db.insert(deliveryLog).values(log);
  }
}

/** Replay and per-destination routes share the same queue conflict rules as ingest. */
export async function routeToDestination(deps: Deps, dest: DestinationRow, row: EventRow, opts: EventRouteOptions = {}): Promise<RouteDecision> {
  const adapter = deps.adapters[dest.type];
  if (!adapter) return { kind: "skipped", reason: `no adapter for type ${dest.type}` };
  const now = nowOf(deps);
  const event = storedEvent(row.payload);
  const withdrawn = opts.withdrawn === undefined ? await withdrawalFor(deps, row.workspaceId, row.personKeys, row.occurredAt) : opts.withdrawn;
  const isBrowserPurchase = row.trust < 2 && PURCHASE_EVENTS.has(row.eventName);
  const pairedShop = isBrowserPurchase && !OBSERVATIONAL_DESTINATIONS.has(dest.type)
    ? opts.pairedShop ?? await hasActiveEngineSource(deps, row.workspaceId)
    : false;
  const { decision, delivery } = planDelivery(adapter, dest, row, event, now, withdrawn, pairedShop);
  if (delivery) await persistDeliveries(deps, [delivery], opts);
  return decision;
}

type EventToRoute = { row: EventRow; withdrawn: ConsentScope | null; pairedShop?: boolean };

/** Routes events with distinct event IDs and preloaded consent to the supplied destinations. */
export async function routeEvents(deps: Deps, eventsToRoute: readonly EventToRoute[], dests: readonly DestinationRow[], opts: RouteOptions = {}): Promise<Record<string, RouteDecision["kind"]>[]> {
  const deliveriesToWrite: DeliveryInsert[] = [];
  const results = eventsToRoute.map(({ row, withdrawn, pairedShop }) => {
    const out: Record<string, RouteDecision["kind"]> = {};
    const event = storedEvent(row.payload);
    for (const dest of dests) {
      if (!dest.enabled) continue;
      const adapter = deps.adapters[dest.type];
      if (!adapter) {
        out[dest.id] = "skipped";
        continue;
      }
      const { decision, delivery } = planDelivery(adapter, dest, row, event, nowOf(deps), withdrawn, pairedShop);
      out[dest.id] = decision.kind;
      if (delivery) deliveriesToWrite.push(delivery);
    }
    return out;
  });
  await persistDeliveries(deps, deliveriesToWrite, opts);
  return results;
}

/** Routes one stored event to every enabled destination of its workspace. */
export async function routeEvent(deps: Deps, row: EventRow, known?: DestinationRow[], opts: EventRouteOptions = {}): Promise<Record<string, RouteDecision["kind"]>> {
  const dests = known ?? await deps.db.select().from(destinations).where(and(eq(destinations.workspaceId, row.workspaceId), eq(destinations.enabled, true)));
  const withdrawn = opts.withdrawn === undefined
    ? await withdrawalFor(deps, row.workspaceId, row.personKeys, row.occurredAt) ?? null
    : opts.withdrawn;
  const pairedShop = row.trust < 2 && PURCHASE_EVENTS.has(row.eventName) ? opts.pairedShop ?? await hasActiveEngineSource(deps, row.workspaceId) : undefined;
  return (await routeEvents(deps, [{ row, withdrawn, pairedShop }], dests, opts))[0]!;
}
