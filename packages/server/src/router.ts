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
import { destinations, sources } from "./db/schema.ts";
import type { deliveries, events } from "./db/schema.ts";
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

type ParsedDestConfig = { ok: true; data: unknown } | { ok: false };

function decideWithGated(
  adapter: AnyAdapter,
  dest: DestinationRow,
  scope: ConsentScope,
  gated: ArchwayEvent,
  now: Date,
  parsedConfig?: ParsedDestConfig,
): RouteDecision {
  if (!wantsEvent(dest.eventFilter, gated)) return { kind: "filtered" };
  const category = stricter(adapter.category, dest.consentCategory);
  if (!satisfies(scope, category)) return { kind: "blocked_consent", category, scope };
  let config: unknown;
  if (parsedConfig) {
    if (!parsedConfig.ok) return { kind: "skipped", reason: "invalid destination config" };
    config = parsedConfig.data;
  } else {
    const parsed = adapter.configSchema.safeParse(dest.config);
    if (!parsed.success) return { kind: "skipped", reason: "invalid destination config" };
    config = parsed.data;
  }
  const checked = adapter.route
    ? adapter.route(gated, { config, testMode: dest.testMode, now })
    : adapter.map(gated, { config, testMode: dest.testMode, now });
  if (checked.kind === "skip") return { kind: "skipped", reason: checked.reason.slice(0, 300) };
  return { kind: "pending", matchInputs: checked.matchInputs, vendorEventName: checked.vendorEventName };
}

/** Pure: what happens to this event at this destination. Used by routing, replay and test-send. */
export function decide(adapter: AnyAdapter, dest: DestinationRow, event: ArchwayEvent, now: Date, sourceId?: string): RouteDecision {
  const allowed = dest.eventFilter.source_ids;
  if (allowed && (!sourceId || !allowed.includes(sourceId))) return { kind: "filtered" };
  if (!allowsIntegration(event.integrations, dest.type)) return { kind: "filtered" };
  const scope = effectiveScope(event.consent);
  // Gate before evaluating `when` filter predicates so filters can never branch on unconsented traits or click IDs.
  const gated = applyConsentGate(event, scope);
  return decideWithGated(adapter, dest, scope, gated, now);
}

const STATUS_FOR: Record<Exclude<RouteDecision["kind"], "filtered">, DeliveryStatus> = { blocked_consent: "blocked_consent", skipped: "skipped", pending: "pending" };

type DeliveryInsert = typeof deliveries.$inferInsert;
type RouteOptions = { force?: boolean; allowSkippedUpgrade?: boolean };
type EventRouteOptions = RouteOptions & { withdrawn?: ConsentScope | null; pairedShop?: boolean };

function finalizeDelivery(
  adapter: AnyAdapter,
  dest: DestinationRow,
  row: EventRow,
  event: ArchwayEvent,
  now: Date,
  withdrawn: ConsentScope | null | undefined,
  pairedShop: boolean | undefined,
  initial: RouteDecision,
): { decision: RouteDecision; delivery?: DeliveryInsert } {
  let decision = initial;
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

export function planDelivery(
  adapter: AnyAdapter, dest: DestinationRow, row: EventRow, event: ArchwayEvent, now: Date,
  withdrawn: ConsentScope | null | undefined, pairedShop: boolean | undefined,
): { decision: RouteDecision; delivery?: DeliveryInsert } {
  return finalizeDelivery(adapter, dest, row, event, now, withdrawn, pairedShop, decide(adapter, dest, event, now, row.sourceId));
}

async function persistDeliveries(deps: Deps, values: DeliveryInsert[], opts: RouteOptions = {}): Promise<void> {
  if (values.length === 0) return;
  // A lower-trust observation must never overwrite a verified server delivery. Enrichment updates and re-routes the verified row.
  const resettable = opts.force
    ? sql`deliveries.status <> 'in_flight' and deliveries.trust <= excluded.trust`
    : opts.allowSkippedUpgrade
      ? sql`deliveries.trust <= excluded.trust and deliveries.status in ('skipped', 'blocked_consent') and excluded.status = 'pending'`
      : sql`(deliveries.trust < excluded.trust and (deliveries.status in ('skipped', 'blocked_consent') or (deliveries.status = 'pending' and excluded.status in ('pending', 'blocked_consent')))) or (deliveries.trust <= excluded.trust and deliveries.status = 'blocked_consent' and excluded.status = 'pending')`;
  // Workspaces can configure many destinations. Bound each statement to a fixed-size JSONB batch and log skips/blocks in the same round-trip.
  const chunkSize = 1000;
  for (let start = 0; start < values.length; start += chunkSize) {
    const chunk = values.slice(start, start + chunkSize).map((v) => ({
      workspace_id: v.workspaceId,
      destination_id: v.destinationId,
      event_row_id: v.eventRowId,
      event_id: v.eventId,
      status: v.status,
      trust: v.trust,
      match_inputs: v.matchInputs ?? null,
      ordering_key: v.orderingKey ?? null,
      last_error: v.lastError ?? null,
      next_attempt_at: v.nextAttemptAt instanceof Date ? v.nextAttemptAt.toISOString() : v.nextAttemptAt,
      created_at: v.createdAt instanceof Date ? v.createdAt.toISOString() : v.createdAt,
      updated_at: v.updatedAt instanceof Date ? v.updatedAt.toISOString() : v.updatedAt,
    }));
    await deps.db.execute(sql`
      WITH changed AS (
        INSERT INTO deliveries (
          workspace_id, destination_id, event_row_id, event_id, status, trust,
          match_inputs, ordering_key, last_error, next_attempt_at, created_at, updated_at
        )
        SELECT
          v.workspace_id, v.destination_id, v.event_row_id, v.event_id, v.status, v.trust,
          CASE WHEN v.match_inputs IS NULL THEN NULL ELSE COALESCE(ARRAY(SELECT jsonb_array_elements_text(v.match_inputs)), '{}'::text[]) END,
          v.ordering_key, v.last_error, v.next_attempt_at, v.created_at, v.updated_at
        FROM jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) AS v(
          workspace_id uuid, destination_id uuid, event_row_id uuid, event_id text, status text, trust smallint,
          match_inputs jsonb, ordering_key text, last_error text, next_attempt_at timestamptz, created_at timestamptz, updated_at timestamptz
        )
        ON CONFLICT (destination_id, event_id) DO UPDATE SET
          event_row_id = excluded.event_row_id,
          status = excluded.status,
          trust = excluded.trust,
          match_inputs = excluded.match_inputs,
          ordering_key = excluded.ordering_key,
          last_error = excluded.last_error,
          attempts = 0,
          isolate = false,
          lease_token = NULL,
          locked_until = NULL,
          send_started_at = NULL,
          next_attempt_at = excluded.next_attempt_at,
          updated_at = excluded.updated_at,
          delivered_at = NULL,
          last_error_class = NULL
        WHERE ${resettable}
        RETURNING id, workspace_id, destination_id, event_id, status, last_error, updated_at
      ),
      logged AS (
        INSERT INTO delivery_log (workspace_id, destination_id, delivery_id, event_id, attempt, outcome, error, created_at)
        SELECT c.workspace_id, c.destination_id, c.id, c.event_id, 0, c.status, c.last_error, c.updated_at
        FROM changed c
        WHERE c.status IN ('skipped', 'blocked_consent')
        RETURNING 1
      )
      SELECT count(*)::int AS logged_count FROM logged
    `);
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
  if (eventsToRoute.length === 0) return [];
  const preparedDests: { dest: DestinationRow; adapter?: AnyAdapter; parsedConfig?: ParsedDestConfig }[] = [];
  for (const dest of dests) {
    if (!dest.enabled) continue;
    const adapter = deps.adapters[dest.type];
    if (!adapter) {
      preparedDests.push({ dest });
    } else {
      const parsed = adapter.configSchema.safeParse(dest.config);
      preparedDests.push({ dest, adapter, parsedConfig: parsed.success ? { ok: true, data: parsed.data } : { ok: false } });
    }
  }
  const now = nowOf(deps);
  const deliveriesToWrite: DeliveryInsert[] = [];
  const results = eventsToRoute.map(({ row, withdrawn, pairedShop }) => {
    const out: Record<string, RouteDecision["kind"]> = {};
    if (preparedDests.length === 0) return out;
    const event = storedEvent(row.payload);
    let scope: ConsentScope | undefined;
    let gated: ArchwayEvent | undefined;
    for (const { dest, adapter, parsedConfig } of preparedDests) {
      if (!adapter) {
        out[dest.id] = "skipped";
        continue;
      }
      const allowed = dest.eventFilter.source_ids;
      if (allowed && (!row.sourceId || !allowed.includes(row.sourceId))) {
        out[dest.id] = "filtered";
        continue;
      }
      if (!allowsIntegration(event.integrations, dest.type)) {
        out[dest.id] = "filtered";
        continue;
      }
      if (!gated) {
        scope = effectiveScope(event.consent);
        gated = applyConsentGate(event, scope);
      }
      const initial = decideWithGated(adapter, dest, scope!, gated, now, parsedConfig);
      const { decision, delivery } = finalizeDelivery(adapter, dest, row, event, now, withdrawn, pairedShop, initial);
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
