// The router: one stored event, every enabled destination. Order for each destination:
//   1. event filter (silent: an event the destination does not want leaves no row)
//      Below the consent the destination needs, only the event name is filtered: the gate may have removed what a `when` filter reads.
//   2. consent: the event's scope must satisfy the destination's category, else the delivery is `blocked_consent` and logged
//   3. map: a skip is recorded as `skipped` with its reason; an item is queued as `pending`
// The gate (applyConsentGate) runs before the map, so an adapter never sees an identifier the scope does not allow.
import { allowsIntegration, applyConsentGate, effectiveScope, personKeys, satisfies } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentCategory, ConsentScope } from "@archwayai/connections-spec";
import { evaluateFilter, parseTransformSpec, runTransformPipeline } from "@archwayai/connections-sdk";
import type { CompiledTransformPipeline, FilterNode, TransformErrorCode, TransformSpec, TransformStepTrace } from "@archwayai/connections-sdk";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { currentRlsScope, runWithWorkspaceScope } from "./db/client.ts";
import type { AnyAdapter, Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import { destinations, sources } from "./db/schema.ts";
import type { deliveries, events } from "./db/schema.ts";
import type { DeliveryStatus } from "./db/schema.ts";
import { WITHDRAWN, stricter, withdrawalFor } from "./consent-withdrawal.ts";
import { scrubDeliveryReason } from "./safe-error.ts";

/** Raw observational sinks that mirror incoming telemetry rather than counting conversions/revenue. */
export const OBSERVATIONAL_DESTINATIONS = new Set(["webhook", "clickhouse"]);
export const PURCHASE_EVENTS = new Set(["purchase", "purchase_observed", "order_completed"]);
export const PAIRED_COMMERCE_EVENTS = new Set([...PURCHASE_EVENTS, "refund", "order_refunded"]);
export const PAIRED_BROWSER_REFUND_HOLD_REASON = "paired shop: browser refund observation held for context; awaiting verified commerce refund";
export const PAIRED_BROWSER_PURCHASE_HOLD_REASON = "paired shop: browser purchase observation held for context; awaiting verified commerce purchase";

export const isCommerceObservation = (row: Pick<EventRow, "trust" | "eventName">): boolean =>
  row.trust < 2 && PAIRED_COMMERCE_EVENTS.has(row.eventName);

export const pairedHoldReason = (eventName: string) =>
  PURCHASE_EVENTS.has(eventName) ? PAIRED_BROWSER_PURCHASE_HOLD_REASON : PAIRED_BROWSER_REFUND_HOLD_REASON;

/** True when this workspace has an active signed commerce engine source (paired-shop mode). */
export async function hasActiveEngineSource(deps: Deps, workspaceId: string): Promise<boolean> {
  const run = async () => {
    const [row] = await deps.db
      .select({ id: sources.id })
      .from(sources)
      .where(and(eq(sources.workspaceId, workspaceId), eq(sources.kind, "engine"), isNull(sources.disabledAt), isNotNull(sources.hmacSecretSealed)))
      .limit(1);
    return row !== undefined;
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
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

export const INVALID_TRANSFORM_REASON = "invalid destination transform config";

type ParsedDestConfig =
  | { ok: true; data: unknown; transformSpec?: TransformSpec }
  | { ok: false; reason: string };

function parseDestConfig(adapter: AnyAdapter, rawConfig: unknown): ParsedDestConfig {
  const rec = rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig) ? (rawConfig as Record<string, unknown>) : undefined;
  const hasTransform = Boolean(rec && Object.hasOwn(rec, "transform") && rec.transform !== undefined);
  let transformSpec: TransformSpec | undefined;
  if (hasTransform) {
    const parsedTransform = parseTransformSpec(rec!.transform);
    if (!parsedTransform.ok) return { ok: false, reason: INVALID_TRANSFORM_REASON };
    transformSpec = parsedTransform.spec;
  }
  const candidate = hasTransform && rec ? Object.fromEntries(Object.entries(rec).filter(([k]) => k !== "transform")) : rawConfig;
  const parsed = adapter.configSchema.safeParse(candidate);
  return parsed.success ? { ok: true, data: parsed.data, transformSpec } : { ok: false, reason: "invalid destination config" };
}

/** Envelope fields that consent gating and covering withdrawals can never alter. */
const REGATE_INVARIANT_FILTER_PATHS: ReadonlySet<string> = new Set([
  "event_name",
  "type",
  "source",
  "environment",
  "event_id",
  "tenant_id",
  "occurred_at",
]);

function isRegateInvariantFilter(node: FilterNode): boolean {
  switch (node.op) {
    case "and":
    case "or":
      return node.children.every(isRegateInvariantFilter);
    case "not":
      return isRegateInvariantFilter(node.child);
    default:
      return REGATE_INVARIANT_FILTER_PATHS.has(node.path);
  }
}

function isGuaranteedFalseUnderRegate(node: FilterNode, gated: ArchwayEvent): boolean {
  switch (node.op) {
    case "and":
      return node.children.some((child) => isGuaranteedFalseUnderRegate(child, gated));
    case "or":
      return node.children.every((child) => isGuaranteedFalseUnderRegate(child, gated));
    case "not":
      return isRegateInvariantFilter(node.child) && !evaluateFilter(node, gated);
    default:
      return REGATE_INVARIANT_FILTER_PATHS.has(node.path) && !evaluateFilter(node, gated);
  }
}

/**
 * Returns false when every op in `spec` carries a `when` filter proven false using only fields
 * that consent re-gating and covering withdrawals cannot change (e.g. `event_name`, `type`, `source`).
 * Because no step can run even after re-gating, routing can evaluate `adapter.route`/`map` immediately
 * instead of queueing unmappable events or fanning out to worker/WASM execution.
 */
function transformMayMutate(spec: TransformSpec, gated: ArchwayEvent): boolean {
  for (const op of spec.ops) {
    if (!("when" in op) || !op.when) return true;
    if (!isGuaranteedFalseUnderRegate(op.when, gated)) return true;
  }
  return false;
}

export type DestinationTransformOutcome =
  | { readonly kind: "keep"; readonly event: ArchwayEvent; readonly trace?: TransformStepTrace[] }
  | { readonly kind: "blocked_consent"; readonly category: ConsentCategory; readonly scope: ConsentScope }
  | { readonly kind: "drop"; readonly reason: string; readonly trace: TransformStepTrace[] }
  | { readonly kind: "error"; readonly code: TransformErrorCode; readonly message: string; readonly step?: number };

const CONSENT_SCOPE_RANK: Record<ConsentScope, number> = { denied: 0, unknown: 1, analytics: 2, marketing: 3 };

/** Lowers an event's delivery-only consent block so downstream adapters (webhooks, GA4) never see stale marketing grants after a withdrawal or GPC signal. */
export function capConsentForDelivery(consent: ArchwayEvent["consent"], scope: ConsentScope): ArchwayEvent["consent"] {
  if (scope === "marketing") return consent;
  if (scope === "analytics") {
    return {
      ...consent,
      scope: "analytics",
      analytics_storage: consent.analytics_storage ?? "granted",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    };
  }
  const purpose = scope === "denied" ? "denied" : "unknown";
  const adPurpose = scope === "denied" || consent.gpc ? "denied" : "unknown";
  return {
    ...consent,
    scope,
    analytics_storage: consent.analytics_storage === "denied" ? "denied" : purpose,
    ad_storage: consent.ad_storage === "denied" ? "denied" : adPurpose,
    ad_user_data: consent.ad_user_data === "denied" ? "denied" : adPurpose,
    ad_personalization: consent.ad_personalization === "denied" ? "denied" : adPurpose,
  };
}

/** Resolves the strictest effective consent scope across stated consent, GPC, and any covering withdrawal. */
export function effectiveDeliveryScope(consent: ArchwayEvent["consent"], withdrawn?: ConsentScope | null): ConsentScope {
  const stated = effectiveScope(consent);
  return withdrawn && CONSENT_SCOPE_RANK[withdrawn] < CONSENT_SCOPE_RANK[stated] ? withdrawn : stated;
}

/** True when a covering withdrawal or Global Privacy Control caps the delivery consent block below marketing. */
export function isDeliveryConsentCapped(
  consent: ArchwayEvent["consent"],
  scope: ConsentScope,
  withdrawn?: ConsentScope | null,
): boolean {
  if (scope === "marketing") return false;
  if (consent.gpc) return true;
  return Boolean(withdrawn && CONSENT_SCOPE_RANK[withdrawn] <= CONSENT_SCOPE_RANK[scope]);
}

/**
 * Runs a destination's post-consent transform pipeline after gating, enforces immutability of all
 * protected envelope fields (consent, identity, traits, context/click_ids, event_id, tenant_id, source),
 * and re-runs the consent gate on the transformed event before passing it to any destination adapter.
 */
export async function applyDestinationTransform(
  rawEvent: ArchwayEvent,
  pipeline: CompiledTransformPipeline | undefined,
  category?: ConsentCategory,
  withdrawn?: ConsentScope | null,
): Promise<DestinationTransformOutcome> {
  const scope = effectiveDeliveryScope(rawEvent.consent, withdrawn);
  const deliveryInput: ArchwayEvent = isDeliveryConsentCapped(rawEvent.consent, scope, withdrawn)
    ? { ...rawEvent, consent: capConsentForDelivery(rawEvent.consent, scope) }
    : rawEvent;
  const gated = applyConsentGate(deliveryInput, scope);
  if (category && !satisfies(scope, category)) {
    return { kind: "blocked_consent", category, scope };
  }
  if (!pipeline) {
    return { kind: "keep", event: gated };
  }
  const transformed = await runTransformPipeline(gated, pipeline);
  if (transformed.kind === "drop" || transformed.kind === "error") {
    return transformed;
  }
  const protectedEvent: ArchwayEvent = {
    ...gated,
    event_name: transformed.event.event_name,
    properties: transformed.event.properties,
  };
  const regated = applyConsentGate(protectedEvent, scope);
  const regatedScope = effectiveDeliveryScope(regated.consent, withdrawn);
  if (category && !satisfies(regatedScope, category)) {
    return { kind: "blocked_consent", category, scope: regatedScope };
  }
  return { kind: "keep", event: regated, trace: transformed.trace };
}

function decideWithGated(
  adapter: AnyAdapter,
  dest: DestinationRow,
  scope: ConsentScope,
  gated: ArchwayEvent,
  now: Date,
  category = stricter(adapter.category, dest.consentCategory),
  getParsedConfig?: () => ParsedDestConfig,
): RouteDecision {
  if (!satisfies(scope, category)) {
    // The gate may have removed what a `when` filter reads, so a `when` that does not match says nothing here. "filtered" would leave
    // an earlier copy of this event waiting to be sent. The name is never removed, so the name lists still apply.
    return wantsEvent(dest.eventFilter, gated.event_name) ? { kind: "blocked_consent", category, scope } : { kind: "filtered" };
  }
  if (!wantsEvent(dest.eventFilter, gated)) return { kind: "filtered" };
  const parsed = getParsedConfig ? getParsedConfig() : parseDestConfig(adapter, dest.config);
  if (!parsed.ok) return { kind: "skipped", reason: parsed.reason };
  // A destination with a post-consent transform may rename or reshape the event into a mappable event, so defer adapter mapping to the worker/test-send
  // unless every step's `when` predicate is guaranteed false on the gated event (avoiding unnecessary queue/WASM fanout).
  if (parsed.transformSpec && transformMayMutate(parsed.transformSpec, gated)) {
    return { kind: "pending", matchInputs: [], vendorEventName: gated.event_name };
  }
  const routeInput = isDeliveryConsentCapped(gated.consent, scope)
    ? { ...gated, consent: capConsentForDelivery(gated.consent, scope) }
    : gated;
  const checked = adapter.route
    ? adapter.route(routeInput, { config: parsed.data, testMode: dest.testMode, now })
    : adapter.map(routeInput, { config: parsed.data, testMode: dest.testMode, now });
  if (checked.kind === "skip") return { kind: "skipped", reason: scrubDeliveryReason(checked.reason, routeInput) };
  return { kind: "pending", matchInputs: checked.matchInputs, vendorEventName: checked.vendorEventName };
}

/** Pure: what happens to this event at this destination. Used by routing, replay and test-send. */
export function decide(adapter: AnyAdapter, dest: DestinationRow, event: ArchwayEvent, now: Date, sourceId?: string): RouteDecision {
  if (event.properties?.backfill === true) return { kind: "filtered" };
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

export type PlannedBatchDelivery = {
  readonly destinationId: string;
  readonly eventId: string;
  readonly status: DeliveryStatus;
  readonly trust: number;
  readonly matchInputs: string[] | null;
  readonly orderingKey: string | null;
  readonly lastError: string | null;
};

export type EventToPlan = {
  readonly sourceId: string;
  readonly eventId: string;
  readonly trust: number;
  readonly personKeys: readonly string[];
  readonly payload: Record<string, unknown>;
  readonly withdrawn: ConsentScope | null;
  readonly pairedShop?: boolean;
  readonly preGated?: { readonly scope: ConsentScope; readonly event: ArchwayEvent };
};

function finalizePlannedDecision(
  adapter: AnyAdapter,
  dest: DestinationRow,
  category: ConsentCategory,
  decision: RouteDecision,
  event: ArchwayEvent,
  personKeysList: readonly string[],
  withdrawn: ConsentScope | null | undefined,
  pairedShop: boolean | undefined,
): { decision: RouteDecision; status?: DeliveryStatus; matchInputs?: string[] | null; orderingKey?: string | null; reason?: string | null } {
  let finalDecision = decision;
  if (withdrawn && finalDecision.kind !== "filtered" && !satisfies(withdrawn, category)) {
    finalDecision = { kind: "blocked_consent", category, scope: withdrawn, withdrawn: true };
  }
  if (finalDecision.kind === "pending" && pairedShop && !OBSERVATIONAL_DESTINATIONS.has(dest.type)) {
    finalDecision = { kind: "skipped", reason: pairedHoldReason(event.event_name) };
  }
  if (finalDecision.kind === "filtered") return { decision: finalDecision };
  const status = STATUS_FOR[finalDecision.kind];
  const matchInputs = finalDecision.kind === "pending" ? finalDecision.matchInputs : null;
  const orderingKey = finalDecision.kind === "pending" && adapter.ordering === "person" ? (personKeysList[0] ?? personKeys(event)[0] ?? null) : null;
  const reason = finalDecision.kind === "skipped"
    ? (finalDecision.reason === pairedHoldReason(event.event_name)
      ? finalDecision.reason
      : scrubDeliveryReason(finalDecision.reason, event))
    : finalDecision.kind === "blocked_consent"
      ? (finalDecision.withdrawn ? `${WITHDRAWN}: needs ${finalDecision.category}, the person is now at ${finalDecision.scope}` : `needs ${finalDecision.category} consent, event scope is ${finalDecision.scope}`)
      : null;
  return { decision: finalDecision, status, matchInputs, orderingKey, reason };
}

export function planDelivery(
  adapter: AnyAdapter, dest: DestinationRow, row: EventRow, event: ArchwayEvent, now: Date,
  withdrawn: ConsentScope | null | undefined, pairedShop: boolean | undefined,
): { decision: RouteDecision; delivery?: DeliveryInsert } {
  const category = stricter(adapter.category, dest.consentCategory);
  const rawDecision = decide(adapter, dest, event, now, row.sourceId);
  const planned = finalizePlannedDecision(adapter, dest, category, rawDecision, event, row.personKeys, withdrawn, pairedShop);
  if (!planned.status) return { decision: planned.decision };
  return {
    decision: planned.decision,
    delivery: {
      workspaceId: dest.workspaceId, destinationId: dest.id, eventRowId: row.id, eventId: row.eventId, status: planned.status,
      trust: row.trust, matchInputs: planned.matchInputs ?? null, orderingKey: planned.orderingKey ?? null, lastError: planned.reason ?? null,
      nextAttemptAt: now, createdAt: now, updatedAt: now,
    },
  };
}

/** Pre-plans deliveries for a batch of events across all enabled destinations, parsing each destination config at most once and using hash-free adapter.route when available. */
export function planBatchDeliveries(
  deps: Pick<Deps, "adapters">,
  eventsToPlan: readonly EventToPlan[],
  dests: readonly DestinationRow[],
  now: Date,
): { routed: Record<string, RouteDecision["kind"]>[]; deliveries: PlannedBatchDelivery[] } {
  const activeDests: Array<{
    readonly dest: DestinationRow;
    readonly adapter?: AnyAdapter;
    readonly category?: ConsentCategory;
    parsedConfig?: ParsedDestConfig;
  }> = [];
  for (const dest of dests) {
    if (!dest.enabled) continue;
    const adapter = deps.adapters[dest.type];
    if (!adapter) {
      activeDests.push({ dest });
    } else {
      activeDests.push({ dest, adapter, category: stricter(adapter.category, dest.consentCategory) });
    }
  }
  const plannedDeliveries: PlannedBatchDelivery[] = [];
  const routed = eventsToPlan.map((item) => {
    const out: Record<string, RouteDecision["kind"]> = {};
    if (activeDests.length === 0) return out;
    const event = item.preGated?.event ?? storedEvent(item.payload);
    if (event.properties?.backfill === true) {
      for (const entry of activeDests) out[entry.dest.id] = "filtered";
      return out;
    }
    let scope: ConsentScope | undefined = item.preGated?.scope;
    let gated: ArchwayEvent | undefined = item.preGated?.event;
    for (const entry of activeDests) {
      if (!entry.adapter || !entry.category) {
        out[entry.dest.id] = "skipped";
        continue;
      }
      const allowed = entry.dest.eventFilter.source_ids;
      if (allowed && !allowed.includes(item.sourceId)) {
        out[entry.dest.id] = "filtered";
        continue;
      }
      if (!allowsIntegration(event.integrations, entry.dest.type)) {
        out[entry.dest.id] = "filtered";
        continue;
      }
      if (!gated) {
        scope = effectiveScope(event.consent);
        gated = applyConsentGate(event, scope);
      }
      const rawDecision = decideWithGated(
        entry.adapter,
        entry.dest,
        scope!,
        gated,
        now,
        entry.category,
        () => (entry.parsedConfig ??= parseDestConfig(entry.adapter!, entry.dest.config)),
      );
      const planned = finalizePlannedDecision(entry.adapter, entry.dest, entry.category, rawDecision, event, item.personKeys, item.withdrawn, item.pairedShop);
      out[entry.dest.id] = planned.decision.kind;
      if (planned.status) {
        plannedDeliveries.push({
          destinationId: entry.dest.id,
          eventId: item.eventId,
          status: planned.status,
          trust: item.trust,
          matchInputs: planned.matchInputs ?? null,
          orderingKey: planned.orderingKey ?? null,
          lastError: planned.reason ?? null,
        });
      }
    }
    return out;
  });
  return { routed, deliveries: plannedDeliveries };
}

async function persistDeliveries(deps: Deps, values: DeliveryInsert[], opts: RouteOptions = {}): Promise<void> {
  if (values.length === 0) return;
  // A lower-trust observation must never overwrite a verified server delivery. Enrichment updates and re-routes the verified row.
  const resettable = opts.force
    ? sql`deliveries.status <> 'in_flight' and deliveries.trust <= excluded.trust`
    : opts.allowSkippedUpgrade
      ? sql`deliveries.trust <= excluded.trust and deliveries.status in ('skipped', 'blocked_consent') and excluded.status = 'pending'`
      : sql`(deliveries.trust < excluded.trust and (deliveries.status in ('skipped', 'blocked_consent') or (deliveries.status = 'pending' and excluded.status in ('pending', 'blocked_consent')))) or (deliveries.trust <= excluded.trust and deliveries.status = 'blocked_consent' and excluded.status = 'pending')`;
  // Workspaces can configure many destinations. Sort deterministically by (destination_id, event_id),
  // bound each statement to a fixed-size JSONB batch, and log skips/blocks in the same round-trip.
  const ordered = [...values].sort((a, b) =>
    a.destinationId < b.destinationId
      ? -1
      : a.destinationId > b.destinationId
        ? 1
        : a.eventId < b.eventId
          ? -1
          : a.eventId > b.eventId
            ? 1
            : 0,
  );
  const chunkSize = 1000;
  for (let start = 0; start < ordered.length; start += chunkSize) {
    const chunk = ordered.slice(start, start + chunkSize).map((v) => ({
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
        ORDER BY v.destination_id, v.event_id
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
        WHERE c.status = 'blocked_consent' OR (c.status = 'skipped' AND ${deps.logSkippedDeliveries !== false}::boolean)
        RETURNING 1
      )
      SELECT count(*)::int AS logged_count FROM logged
    `);
  }
}

/** Replay and per-destination routes share the same queue conflict rules as ingest. */
export async function routeToDestination(deps: Deps, dest: DestinationRow, row: EventRow, opts: EventRouteOptions = {}): Promise<RouteDecision> {
  const run = async (): Promise<RouteDecision> => {
    const adapter = deps.adapters[dest.type];
    if (!adapter) return { kind: "skipped", reason: `no adapter for type ${dest.type}` };
    const now = nowOf(deps);
    const event = storedEvent(row.payload);
    const withdrawn = opts.withdrawn === undefined ? await withdrawalFor(deps, row.workspaceId, row.personKeys, row.occurredAt) : opts.withdrawn;
    const pairedShop = isCommerceObservation(row) && !OBSERVATIONAL_DESTINATIONS.has(dest.type)
      ? opts.pairedShop ?? await hasActiveEngineSource(deps, row.workspaceId)
      : false;
    const { decision, delivery } = planDelivery(adapter, dest, row, event, now, withdrawn, pairedShop);
    if (delivery) await persistDeliveries(deps, [delivery], opts);
    return decision;
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(row.workspaceId, run);
}

type EventToRoute = { row: EventRow; withdrawn: ConsentScope | null; pairedShop?: boolean };

/** Routes events with distinct event IDs and preloaded consent to one destination (enabled or ordinary disabled, as in replay). */
export async function routeEventsToDestination(
  deps: Deps,
  dest: DestinationRow,
  eventsToRoute: readonly EventToRoute[],
  opts: RouteOptions = {},
): Promise<RouteDecision[]> {
  if (eventsToRoute.length === 0) return [];
  const run = async (): Promise<RouteDecision[]> => {
    const adapter = deps.adapters[dest.type];
    if (!adapter) {
      const skipped: RouteDecision = { kind: "skipped", reason: `no adapter for type ${dest.type}` };
      return eventsToRoute.map(() => skipped);
    }
    const now = nowOf(deps);
    const category = stricter(adapter.category, dest.consentCategory);
    let parsedConfig: ParsedDestConfig | undefined;
    const decisions: RouteDecision[] = new Array<RouteDecision>(eventsToRoute.length);
    const deliveriesToWrite: DeliveryInsert[] = [];
    for (let i = 0; i < eventsToRoute.length; i++) {
      const { row, withdrawn, pairedShop } = eventsToRoute[i]!;
      const event = storedEvent(row.payload);
      let rawDecision: RouteDecision;
      if (event.properties?.backfill === true) {
        rawDecision = { kind: "filtered" };
      } else if (dest.eventFilter.source_ids && !dest.eventFilter.source_ids.includes(row.sourceId)) {
        rawDecision = { kind: "filtered" };
      } else if (!allowsIntegration(event.integrations, dest.type)) {
        rawDecision = { kind: "filtered" };
      } else {
        const scope = effectiveScope(event.consent);
        const gated = applyConsentGate(event, scope);
        rawDecision = decideWithGated(
          adapter,
          dest,
          scope,
          gated,
          now,
          category,
          () => (parsedConfig ??= parseDestConfig(adapter, dest.config)),
        );
      }
      const planned = finalizePlannedDecision(adapter, dest, category, rawDecision, event, row.personKeys, withdrawn, pairedShop);
      decisions[i] = planned.decision;
      if (planned.status) {
        deliveriesToWrite.push({
          workspaceId: dest.workspaceId,
          destinationId: dest.id,
          eventRowId: row.id,
          eventId: row.eventId,
          status: planned.status,
          trust: row.trust,
          matchInputs: planned.matchInputs ?? null,
          orderingKey: planned.orderingKey ?? null,
          lastError: planned.reason ?? null,
          nextAttemptAt: now,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
    await persistDeliveries(deps, deliveriesToWrite, opts);
    return decisions;
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(dest.workspaceId, run);
}

/** Routes events with distinct event IDs and preloaded consent to the supplied destinations. */
export async function routeEvents(deps: Deps, eventsToRoute: readonly EventToRoute[], dests: readonly DestinationRow[], opts: RouteOptions = {}): Promise<Record<string, RouteDecision["kind"]>[]> {
  if (eventsToRoute.length === 0) return [];
  const run = async (): Promise<Record<string, RouteDecision["kind"]>[]> => {
    const now = nowOf(deps);
    const rowByEventId = new Map<string, EventRow>();
    const toPlan: EventToPlan[] = eventsToRoute.map(({ row, withdrawn, pairedShop }) => {
      rowByEventId.set(row.eventId, row);
      return {
        sourceId: row.sourceId,
        eventId: row.eventId,
        trust: row.trust,
        personKeys: row.personKeys,
        payload: row.payload,
        withdrawn,
        pairedShop,
      };
    });
    const planned = planBatchDeliveries(deps, toPlan, dests, now);
    const deliveriesToWrite: DeliveryInsert[] = planned.deliveries.map((d) => {
      const row = rowByEventId.get(d.eventId)!;
      return {
        workspaceId: row.workspaceId,
        destinationId: d.destinationId,
        eventRowId: row.id,
        eventId: d.eventId,
        status: d.status,
        trust: d.trust,
        matchInputs: d.matchInputs,
        orderingKey: d.orderingKey,
        lastError: d.lastError,
        nextAttemptAt: now,
        createdAt: now,
        updatedAt: now,
      };
    });
    await persistDeliveries(deps, deliveriesToWrite, opts);
    return planned.routed;
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(eventsToRoute[0]!.row.workspaceId, run);
}

/** Routes one stored event to every enabled destination of its workspace. */
export async function routeEvent(deps: Deps, row: EventRow, known?: DestinationRow[], opts: EventRouteOptions = {}): Promise<Record<string, RouteDecision["kind"]>> {
  const run = async (): Promise<Record<string, RouteDecision["kind"]>> => {
    const dests = known ?? await deps.db.select().from(destinations).where(and(eq(destinations.workspaceId, row.workspaceId), eq(destinations.enabled, true)));
    const withdrawn = opts.withdrawn === undefined
      ? await withdrawalFor(deps, row.workspaceId, row.personKeys, row.occurredAt) ?? null
      : opts.withdrawn;
    const pairedShop = isCommerceObservation(row) ? opts.pairedShop ?? await hasActiveEngineSource(deps, row.workspaceId) : undefined;
    return (await routeEvents(deps, [{ row, withdrawn, pairedShop }], dests, opts))[0]!;
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(row.workspaceId, run);
}
