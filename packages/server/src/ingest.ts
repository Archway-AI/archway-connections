// Ingest: raw producer input -> validated, consent-gated, stored once, routed. The same function serves the track API, the engine source and the pixel forward.
import { createHash } from "node:crypto";
import { applyConsentGate, ConsentBlock, consentFromCategories, effectiveScope, firstUnstorable, hasStatedConsent, legacyPersonKeyAliases, parseEvent, personKeys, sourceTrust } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope, NormalizeDefaults } from "@archwayai/connections-spec";
import { and, desc, eq, gte, lt, lte, ne, or, sql } from "drizzle-orm";
import { matchesCommerceId } from "./db/commerce.ts";
import type { Deps } from "./deps.ts";
import { inTransaction, nowOf } from "./deps.ts";
import { destinations, events } from "./db/schema.ts";
import type { sources } from "./db/schema.ts";
import { errorFacts, isTransient } from "./safe-error.ts";
import type { WithdrawalSnapshot } from "./consent-withdrawal.ts";
import { revokeCohorts } from "./cdp/cohort-sync.ts";
import { loadWithdrawalSnapshot, recordWithdrawal, withdrawalFor } from "./consent-withdrawal.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, findErasureTombstones, hasAnyErasureTombstone, profileLockKey } from "./lifecycle.ts";
import type { BatchCdpProjection } from "./cdp/bridge.ts";
import { aliasPreviousPersonKeys, prepareBatchCdpProjection, projectEventsToCdpAndJourneys, projectEventToCdpAndJourneys, recordCdpConsentWithdrawal, resolveBatchCdpProfileIds } from "./cdp/bridge.ts";
import { hasActiveEngineSource, routeEvent, routeEvents, storedEvent } from "./router.ts";
import type { DestinationRow, EventRow, RouteDecision } from "./router.ts";
import { enforceTrackingPlan } from "./contracts/enforce.ts";
import type { BlockedContract, TrackingPlan } from "./contracts/enforce.ts";
import { activeTrackingPlan } from "./contracts/plans.ts";
import { groupLockKeys, poisonIdentityFromRaw } from "./cdp/idr.ts";
import type { PoisonIdentity } from "./cdp/idr.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Timely attribution/consent correlation bounds around the verified commerce timestamp: up to 24h before (checkout session) and 5m after (thank-you page latency; never retroactive future grants). */
const TIMELY_BROWSER_BEFORE_MS = 24 * 3600_000;
const TIMELY_BROWSER_AFTER_MS = 5 * 60_000;
const PURCHASE_EVENTS = new Set(["purchase", "purchase_observed"]);

function canonicalStoredPersonKeys(gated: ArchwayEvent, raw?: unknown): string[] {
  const base = [...personKeys(gated), ...legacyPersonKeyAliases(raw, gated)];
  const out = new Set<string>(base);
  for (const k of base) {
    if (k.startsWith("uid:")) {
      const val = k.slice(4);
      if (UUID_RE.test(val)) out.add(`uid:${canonicalUuid(val)}`);
    }
  }
  return [...out];
}

function prepareEvent(tx: Deps, source: SourceRow, event: ArchwayEvent, stated: boolean, raw?: unknown) {
  const scope = effectiveScope(event.consent);
  const gated = applyConsentGate({ ...event, tenant_id: source.workspaceId }, scope);
  const group = gated.type === "group" || gated.event_name === "group";
  const keys = canonicalStoredPersonKeys(group ? { ...gated, traits: {} } : gated, raw);
  const revocationKeys = gated.event_name === "consent_updated" && stated && (scope === "denied" || scope === "unknown")
    ? personKeys(group ? { ...event, traits: {} } : event)
    : undefined;
  // A denied user identifier is only used to find existing owners for revocation.
  // Lock it without letting its tombstone suppress a live device's withdrawal.
  const storedKeys = [...keys, ...aliasPreviousPersonKeys(gated)];
  const guardKeys = [...new Set([...storedKeys, ...(revocationKeys ?? [])])];
  const guards = erasureGuardsForKeys(source.workspaceId, guardKeys);
  if (tx.cdpEnabled && group) guards.lockKeys.push(...groupLockKeys(source.workspaceId, gated));
  if (revocationKeys?.length) guards.tombstoneHashes = erasureGuardsForKeys(source.workspaceId, storedKeys).tombstoneHashes;
  return {
    values: {
      workspaceId: source.workspaceId, sourceId: source.id, eventId: gated.event_id, eventName: gated.event_name, type: gated.type,
      occurredAt: new Date(gated.occurred_at), trust: sourceTrust(gated.source), consentScope: scope, consentStated: stated,
      payload: gated as unknown as Record<string, unknown>, personKeys: keys,
    },
    guardKeys,
    poison: poisonIdentityFromRaw(raw),
    guards,
    revocationKeys,
  };
}

type PreparedEvent = ReturnType<typeof prepareEvent>;

async function prelockPreparedEvents(tx: Deps, workspaceId: string, items: readonly PreparedEvent[]): Promise<Set<string>> {
  const allPersonKeys = [...new Set(items.flatMap((item) => item.guardKeys))];
  const mappedProfileIds = await resolveBatchCdpProfileIds(tx, workspaceId, allPersonKeys);
  const lockKeys = [...items.flatMap((item) => item.guards.lockKeys), ...mappedProfileIds.map((id) => profileLockKey(workspaceId, id))];
  await acquireErasureLocks(tx.db, lockKeys);
  const profilePrefix = `${workspaceId.toLowerCase()}:profile:`;
  return new Set(lockKeys.filter((key) => key.startsWith(profilePrefix)).map((key) => key.slice(profilePrefix.length)));
}

/** Acquires the sorted union of group, erasure and mapped CDP profile locks for a batch/chunk transaction before storing any event. */
export async function prelockEventsBatch(
  tx: Deps,
  source: SourceRow,
  items: readonly { event: ArchwayEvent; stated?: boolean; raw?: unknown }[],
): Promise<void> {
  await prelockPreparedEvents(tx, source.workspaceId, items.map(({ event, stated, raw }) => prepareEvent(tx, source, event, stated ?? false, raw)));
}

// Only internal emitters set userIdKind in memory. A persisted source, its kind and the
// event payload never confer authority to reference a profile instead of a customer ID.
export type SourceRow = typeof sources.$inferSelect & { readonly userIdKind?: "profile" };

export type IngestResult =
  | { event_id: string | null; status: "accepted"; consent_scope: string; routed: Record<string, RouteDecision["kind"]> }
  | BlockedContract
  | { event_id: string | null; status: "duplicate" }
  | { event_id: string | null; status: "rejected"; issues: { path: string; message: string }[] };

/** What the request, not the body, says: used for ip, user agent, origin, batch sentAt, and the source's own defaults. */
export type RequestMeta = { ip?: string; userAgent?: string; origin?: string; sentAt?: string };

export function defaultsFor(source: SourceRow, meta: RequestMeta, deps: Pick<Deps, "now">): NormalizeDefaults {
  const serverKind = source.kind !== "http" && source.kind !== "pixel";
  return {
    source: serverKind ? "server" : "web",
    environment: source.environment,
    consent: { scope: source.defaultConsentScope },
    now: nowOf(deps),
    ...(meta.sentAt ? { sentAt: meta.sentAt } : {}),
    ...(serverKind ? {} : { ip: meta.ip, userAgent: meta.userAgent, origin: meta.origin }),
  };
}

const strProp = (props: Record<string, unknown> | undefined, key: string): string | undefined => {
  const v = props?.[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

/** Sorted correlation keys shared between concurrent browser and engine transactions for the same order/checkout. */
function correlationKeysFor(event: ArchwayEvent): string[] {
  const keys = new Set<string>();
  const orderId = strProp(event.properties, "order_id") ?? (event.event_id.startsWith("purchase_") ? event.event_id.slice("purchase_".length) : undefined);
  const checkoutId = strProp(event.properties, "checkout_id");
  if (orderId) keys.add(`order:${orderId}`);
  if (checkoutId) keys.add(`checkout:${checkoutId}`);
  return [...keys].sort();
}

/** Acquires transaction-scoped Postgres advisory locks in global sorted key order so overlapping engine/browser arrivals serialize without deadlocking. */
async function acquireCorrelationLocks(tx: Deps, workspaceId: string, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  const first: number[] = [];
  const second: number[] = [];
  for (const key of [...new Set(keys)].sort()) {
    const digest = createHash("sha256").update(`${workspaceId}|${key}`, "utf8").digest();
    first.push(digest.readInt32BE(0));
    second.push(digest.readInt32BE(4));
  }
  await tx.db.execute(sql`
    SELECT pg_advisory_xact_lock(key_a, key_b)
    FROM unnest(${sql.param(first)}::int[], ${sql.param(second)}::int[]) WITH ORDINALITY AS locks(key_a, key_b, ord)
    ORDER BY ord`
  );
}

/**
 * Store and route one parsed event. Gate first: nothing the scope forbids is stored or queued.
 * The event row and one delivery row per destination are written in ONE transaction: a crash or a database restart leaves either both or neither, and a producer's
 * retry after a failure re-sends the event and gets the full fan-out. (A retry after a commit is a duplicate, and the fan-out already exists.)
 */
export const storeAndRoute = (deps: Deps, source: SourceRow, parsed: ArchwayEvent, stated = false, raw?: unknown): Promise<IngestResult> =>
  inTransaction(deps, async (tx) => {
    const plan = await activeTrackingPlan(tx, source.workspaceId);
    const [result] = await storeIngressBatch(tx, source, [{ event: parsed, stated, raw }], plan, nowOf(tx));
    return result!;
  });

/** Atomically correlates a verified engine event against browser observations and stores/routes it inside one serialized transaction. */
export const storeEngineEvent = (deps: Deps, source: SourceRow, parsed: ArchwayEvent, ownConsent: boolean): Promise<IngestResult> =>
  inTransaction(deps, async (tx) => {
    const plan = await activeTrackingPlan(tx, source.workspaceId);
    const item: { event: ArchwayEvent; stated: boolean; blocked?: BlockedContract } = { event: parsed, stated: ownConsent };
    const result = plan ? (await enforceTrackingPlan(tx, source, plan, [item], nowOf(tx)))[0]! : item;
    const { event } = result;
    if (result.blocked && (!ownConsent || effectiveScope(event.consent) === "marketing")) {
      return storeAndRouteIn(tx, source, event, ownConsent, undefined, undefined, { blocked: result.blocked });
    }
    await acquireCorrelationLocks(tx, source.workspaceId, correlationKeysFor(event));
    const inherited = await inheritFromBrowser(tx, source, event, ownConsent);
    return storeAndRouteIn(tx, source, inherited, ownConsent, undefined, undefined, { blocked: result.blocked });
  });

/** The body of `storeAndRoute`, for a caller that already holds the transaction (a batch writes all its events in one). `dests` saves one lookup per event. */
export async function storeAndRouteIn(
  tx: Deps,
  source: SourceRow,
  parsed: ArchwayEvent,
  stated: boolean,
  dests?: DestinationRow[],
  raw?: unknown,
  opts: { prelocked?: boolean; blocked?: BlockedContract } = {},
): Promise<IngestResult> {
  const item = prepareEvent(tx, source, parsed, stated, raw);
  if (!opts.prelocked) await acquireErasureLocks(tx.db, item.guards.lockKeys);
  if (await hasAnyErasureTombstone(tx.db, source.workspaceId, item.guards.tombstoneHashes)) return erasedEvent(opts.blocked?.event_id ?? item.values.eventId);
  if (opts.blocked) {
    await applyBlockedWithdrawal(tx, item, opts.blocked, dests);
    return opts.blocked;
  }
  const [row] = await insertEvents(tx, [item]);
  if (!row) return { event_id: item.values.eventId, status: "duplicate" };
  return finishEvent(tx, source, item, row, dests);
}

function erasedEvent(eventId: string): IngestResult {
  return { event_id: eventId, status: "rejected", issues: [{ path: "identity", message: "person_erased" }] };
}

function insertEvents(tx: Deps, items: readonly PreparedEvent[]): Promise<EventRow[]> {
  return tx.db.insert(events)
    .values(items.map(({ values }) => ({ ...values, receivedAt: nowOf(tx) })))
    .onConflictDoNothing({ target: [events.sourceId, events.eventId] }).returning();
}

const isBrowserPurchase = ({ trust, eventName }: Pick<EventRow, "trust" | "eventName">): boolean => trust < 2 && PURCHASE_EVENTS.has(eventName);

async function applyEventWithdrawal(tx: Deps, item: PreparedEvent, dests?: DestinationRow[], snapshot?: WithdrawalSnapshot) {
  const { workspaceId, consentStated, consentScope, personKeys, occurredAt } = item.values;
  if (!consentStated || consentScope === "marketing" || personKeys.length === 0) return dests;
  dests ??= await tx.db.select().from(destinations).where(and(eq(destinations.workspaceId, workspaceId), eq(destinations.enabled, true)));
  await recordWithdrawal(tx, workspaceId, personKeys, consentScope, occurredAt, dests, snapshot);
  if (tx.cdpEnabled && occurredAt <= nowOf(tx)) {
    await revokeCohorts(tx, workspaceId, await resolveBatchCdpProfileIds(tx, workspaceId, personKeys));
  }
  return dests;
}

async function applyBlockedWithdrawal(
  tx: Deps, item: PreparedEvent, blocked: BlockedContract, dests?: DestinationRow[], snapshot?: WithdrawalSnapshot,
): Promise<void> {
  const { workspaceId, consentStated, consentScope, eventName, personKeys, occurredAt, payload } = item.values;
  if (!consentStated || consentScope === "marketing") return;
  await applyEventWithdrawal(tx, item, dests, snapshot);
  if (eventName !== "consent_updated") return;
  await recordCdpConsentWithdrawal(tx, {
    workspaceId,
    eventId: blocked.event_id,
    scope: consentScope,
    personKeys: [...new Set([...personKeys, ...(item.revocationKeys ?? [])])],
    occurredAt,
    receivedAt: nowOf(tx),
    sentAt: storedEvent(payload).sent_at,
  });
}

async function finishEvent(
  tx: Deps, source: SourceRow, item: PreparedEvent, row: EventRow, dests?: DestinationRow[],
  withdrawals?: WithdrawalSnapshot, batch?: BatchCdpProjection, skipCdpProjection?: boolean,
): Promise<IngestResult> {
  dests = await applyEventWithdrawal(tx, item, dests, withdrawals);
  const withdrawn = withdrawals ? withdrawals.forEvent(row.personKeys, row.occurredAt) ?? null : undefined;
  const pairedShop = isBrowserPurchase(row) ? await hasActiveEngineSource(tx, row.workspaceId) : undefined;
  const routed = await routeEvent(tx, row, dests, { withdrawn, pairedShop });
  if (!skipCdpProjection) {
    await projectEventToCdpAndJourneys(tx, row, { revocationKeys: item.revocationKeys, withdrawn, batch, pairedShop, poison: item.poison, userIdKind: source.userIdKind });
  }
  if (isBrowserPurchase(row)) await enrichServerPurchaseFromLateBrowser(tx, source, row, row.consentStated, dests, batch);
  return { event_id: row.eventId, status: "accepted", consent_scope: row.consentScope, routed };
}

export type BatchIngestItem = {
  readonly event: ArchwayEvent;
  readonly stated?: boolean;
  readonly raw?: unknown;
  readonly blocked?: BlockedContract;
};

type BatchIngestOptions = {
  readonly prelocked?: boolean;
  readonly dests?: DestinationRow[];
  readonly skipCdpProjection?: boolean;
};

async function storePreparedBatch(
  tx: Deps,
  source: SourceRow,
  items: readonly (PreparedEvent & { blocked?: BlockedContract })[],
  opts: BatchIngestOptions = {},
): Promise<IngestResult[]> {
  let lockedProfileIds: Set<string>;
  if (opts.prelocked) {
    lockedProfileIds = new Set<string>();
  } else if (opts.skipCdpProjection) {
    await acquireErasureLocks(tx.db, items.flatMap((item) => item.guards.lockKeys));
    lockedProfileIds = new Set<string>();
  } else {
    lockedProfileIds = await prelockPreparedEvents(tx, source.workspaceId, items);
  }
  const batch = prepareBatchCdpProjection(tx, source.workspaceId, lockedProfileIds);
  const tombstones = await findErasureTombstones(tx.db, source.workspaceId, [...new Set(items.flatMap((item) => item.guards.tombstoneHashes))]);
  const dests = opts.dests ?? await tx.db.select().from(destinations).where(and(eq(destinations.workspaceId, source.workspaceId), eq(destinations.enabled, true)));
  const withdrawals = await loadWithdrawalSnapshot(tx, source.workspaceId, [...new Set(items.flatMap((item) => item.values.personKeys))]);
  const out: IngestResult[] = new Array<IngestResult>(items.length);
  const pending: { index: number; item: PreparedEvent }[] = [];

  const flush = async () => {
    if (pending.length === 0) return;
    const inserted = new Map((await insertEvents(tx, pending.map(({ item }) => item))).map((row) => [row.eventId, row]));
    const accepted: { index: number; row: EventRow; withdrawn: ConsentScope | null; poison?: PoisonIdentity }[] = [];
    for (const { index, item } of pending) {
      const id = item.values.eventId;
      const row = inserted.get(id);
      if (row) {
        inserted.delete(id);
        accepted.push({ index, row, withdrawn: withdrawals.forEvent(row.personKeys, row.occurredAt) ?? null, poison: item.poison });
      } else {
        out[index] = { event_id: id, status: "duplicate" };
      }
    }
    const routes = await routeEvents(tx, accepted, dests);
    if (!opts.skipCdpProjection) {
      await projectEventsToCdpAndJourneys(tx, source.workspaceId, accepted, batch, source.userIdKind);
    }
    for (const [i, { index, row }] of accepted.entries()) {
      out[index] = { event_id: row.eventId, status: "accepted", consent_scope: row.consentScope, routed: routes[i]! };
    }
    pending.length = 0;
  };

  for (const [index, item] of items.entries()) {
    const { eventId, consentStated, consentScope } = item.values;
    if (item.guards.tombstoneHashes.some((hash) => tombstones.has(hash))) {
      out[index] = erasedEvent(item.blocked?.event_id ?? eventId);
      continue;
    }
    if (item.blocked) {
      if (consentStated && consentScope !== "marketing") {
        await flush();
        await applyBlockedWithdrawal(tx, item, item.blocked, dests, withdrawals);
      }
      out[index] = item.blocked;
      continue;
    }
    // Publish all prior deliveries before withdrawing consent or enriching a previously stored server purchase.
    if ((consentStated && consentScope !== "marketing") || isBrowserPurchase(item.values)) {
      await flush();
      const [row] = await insertEvents(tx, [item]);
      out[index] = row ? await finishEvent(tx, source, item, row, dests, withdrawals, batch, opts.skipCdpProjection) : { event_id: eventId, status: "duplicate" };
    } else {
      pending.push({ index, item });
    }
  }
  await flush();
  return out;
}

/** Stores and routes a batch of already-parsed events inside an existing transaction. */
export async function storeAndRouteBatchIn(
  tx: Deps,
  source: SourceRow,
  items: readonly BatchIngestItem[],
  opts: BatchIngestOptions = {},
): Promise<IngestResult[]> {
  if (items.length === 0) return [];
  const prepared = items.map(({ event, stated, raw, blocked }) => ({
    ...prepareEvent(tx, source, event, stated ?? false, raw),
    blocked,
  }));
  return storePreparedBatch(tx, source, prepared, opts);
}

/**
 * A server event that carries no consent or browser context borrows timely evidence from the same workspace:
 *  - `purchase`: matches browser events by event_id, order_id, or checkout_id inside [-24h, +5m] of the verified order timestamp (never future grants, and honoring consent withdrawals).
 *  - `refund`: inherits order consent, identity, traits, and browser context from the stored verified `purchase` of the same order_id (re-checked against withdrawals).
 */
export async function inheritFromBrowser(deps: Deps, source: SourceRow, event: ArchwayEvent, ownConsent: boolean): Promise<ArchwayEvent> {
  const orderId = strProp(event.properties, "order_id");
  if (event.event_name === "refund" && orderId) {
    const refundOccurredAt = new Date(event.occurred_at);
    const [purchaseRow] = await deps.db.select().from(events)
      .where(and(
        eq(events.workspaceId, source.workspaceId),
        eq(events.eventName, "purchase"),
        gte(events.trust, 2),
        lte(events.occurredAt, refundOccurredAt),
        or(eq(events.eventId, `purchase_${orderId}`), matchesCommerceId("order_id", orderId)),
      ))
      .orderBy(desc(events.occurredAt))
      .limit(1);
    if (!purchaseRow) return event;
    const p = storedEvent(purchaseRow.payload);
    let consent = event.consent;
    if (!ownConsent && purchaseRow.consentScope !== "unknown") {
      const withdrawn = await withdrawalFor(deps, source.workspaceId, purchaseRow.personKeys, purchaseRow.occurredAt);
      consent = withdrawn ? { scope: withdrawn } : p.consent;
    }
    return {
      ...event,
      consent,
      identity: { instance_id: event.identity.instance_id ?? p.identity.instance_id, session_id: event.identity.session_id ?? p.identity.session_id, user_id: event.identity.user_id ?? p.identity.user_id },
      traits: { ...p.traits, ...event.traits },
      context: { ...event.context, user_agent: event.context.user_agent ?? p.context.user_agent, ip: event.context.ip ?? p.context.ip, page_url: event.context.page_url ?? p.context.page_url, referrer: event.context.referrer ?? p.context.referrer, click_ids: { ...p.context.click_ids, ...event.context.click_ids } },
    };
  }

  const checkoutId = strProp(event.properties, "checkout_id");
  const serverMs = Date.parse(event.occurred_at);
  const windowFrom = new Date(serverMs - TIMELY_BROWSER_BEFORE_MS);
  const windowTo = new Date(serverMs + TIMELY_BROWSER_AFTER_MS);
  const matchClauses = [eq(events.eventId, event.event_id)];
  if (orderId) matchClauses.push(matchesCommerceId("order_id", orderId));
  if (checkoutId) matchClauses.push(matchesCommerceId("checkout_id", checkoutId));

  const compatibleBrowserForServer = (candPayload: ArchwayEvent): boolean => {
    const bCheckout = strProp(candPayload.properties, "checkout_id");
    if (checkoutId && bCheckout && checkoutId !== bCheckout) return false;
    const sUid = event.identity.user_id?.trim();
    const bUid = candPayload.identity.user_id?.trim();
    if (sUid && bUid && sUid !== bUid) return false;
    return true;
  };

  const candidates = (await deps.db.select().from(events)
    .where(and(
      eq(events.workspaceId, source.workspaceId),
      ne(events.sourceId, source.id),
      lt(events.trust, 2),
      gte(events.occurredAt, windowFrom),
      lte(events.occurredAt, windowTo),
      or(...matchClauses),
    ))
    .orderBy(desc(events.occurredAt))
    .limit(10))
    .filter((row) => compatibleBrowserForServer(storedEvent(row.payload)));
  if (candidates.length === 0) return event;

  const rankOf = (r: EventRow): number => (r.eventId === event.event_id ? 3 : PURCHASE_EVENTS.has(r.eventName) ? 2 : 1);
  candidates.sort((a, b) => rankOf(b) - rankOf(a) || b.occurredAt.getTime() - a.occurredAt.getTime());

  let consent = event.consent;
  if (!ownConsent) {
    const consentCandidate = candidates.find((c) => c.consentStated);
    if (consentCandidate) {
      const cb = storedEvent(consentCandidate.payload);
      const withdrawn = await withdrawalFor(deps, source.workspaceId, consentCandidate.personKeys, consentCandidate.occurredAt);
      consent = withdrawn ? { scope: withdrawn } : cb.consent;
    }
  }

  // Merge permitted missing attribution across eligible timely browser candidates in priority order (highest-ranked candidate wins on conflicts).
  let instanceId = event.identity.instance_id;
  let sessionId = event.identity.session_id;
  let userId = event.identity.user_id;
  let userAgent = event.context.user_agent;
  let ip = event.context.ip;
  let pageUrl = event.context.page_url;
  let referrer = event.context.referrer;
  const clickIds: Record<string, string | undefined> = { ...event.context.click_ids };

  for (const cand of candidates) {
    if (cand.consentScope !== "analytics" && cand.consentScope !== "marketing") continue;
    const candWithdrawn = await withdrawalFor(deps, source.workspaceId, cand.personKeys, cand.occurredAt);
    if (candWithdrawn === "denied" || candWithdrawn === "unknown") continue;
    const b = storedEvent(cand.payload);
    instanceId ??= b.identity.instance_id;
    sessionId ??= b.identity.session_id;
    userId ??= b.identity.user_id;
    userAgent ??= b.context.user_agent;
    ip ??= b.context.ip;
    pageUrl ??= b.context.page_url;
    referrer ??= b.context.referrer;
    const allowMarketingClicks = cand.consentScope === "marketing" && candWithdrawn !== "analytics";
    for (const [k, v] of Object.entries(b.context.click_ids ?? {})) {
      if (!v || clickIds[k]) continue;
      if (k !== "ga" && !allowMarketingClicks) continue;
      clickIds[k] = v;
    }
  }

  return {
    ...event,
    consent,
    identity: { instance_id: instanceId, session_id: sessionId, user_id: userId },
    context: { ...event.context, user_agent: userAgent, ip, page_url: pageUrl, referrer, click_ids: clickIds },
  };
}

/**
 * When a timely browser purchase observation arrives AFTER Commerce's verified `orders/paid`:
 *  - keeps Commerce's verified amount, currency, items, source and trust=2 untouched;
 *  - merges allowed missing attribution context (`_ga`, click IDs, UA, URL) — and timely stated consent ONLY when Commerce arrived with unstated `unknown` scope;
 *  - never applies a future consent grant retroactively (> 5m after the verified purchase) and never overrides an explicit server consent or withdrawal;
 *  - re-routes ONLY `skipped` or `blocked_consent` deliveries of the trust=2 server purchase so already-delivered destinations never duplicate.
 */
async function enrichServerPurchaseFromLateBrowser(
  tx: Deps, source: SourceRow, browserRow: EventRow, browserStated: boolean, dests?: DestinationRow[], batch?: BatchCdpProjection,
): Promise<void> {
  const b = storedEvent(browserRow.payload);
  const orderId = strProp(b.properties, "order_id") ?? (browserRow.eventId.startsWith("purchase_") ? browserRow.eventId.slice("purchase_".length) : undefined);
  const checkoutId = strProp(b.properties, "checkout_id");
  if (!orderId && !checkoutId) return;

  const serverMatches = [];
  if (orderId) {
    serverMatches.push(eq(events.eventId, `purchase_${orderId}`));
    serverMatches.push(matchesCommerceId("order_id", orderId));
  }
  if (checkoutId) serverMatches.push(matchesCommerceId("checkout_id", checkoutId));

  const [serverRow] = await tx.db.select().from(events)
    .where(and(eq(events.workspaceId, source.workspaceId), eq(events.eventName, "purchase"), gte(events.trust, 2), or(...serverMatches)))
    .orderBy(desc(events.occurredAt))
    .limit(1)
    .for("update");
  if (!serverRow) return;

  const diffMs = browserRow.occurredAt.getTime() - serverRow.occurredAt.getTime();
  if (diffMs < -TIMELY_BROWSER_BEFORE_MS || diffMs > TIMELY_BROWSER_AFTER_MS) return;

  const s = storedEvent(serverRow.payload);
  const sCheckoutId = strProp(s.properties, "checkout_id");
  if (sCheckoutId && checkoutId && sCheckoutId !== checkoutId) return;
  if (s.identity.user_id && b.identity.user_id && s.identity.user_id.trim() !== b.identity.user_id.trim()) return;
  const canUnlockConsent = !serverRow.consentStated && serverRow.consentScope === "unknown" && browserStated && (browserRow.consentScope === "analytics" || browserRow.consentScope === "marketing");
  let nextConsent = s.consent;
  if (canUnlockConsent) {
    const withdrawn = await withdrawalFor(tx, source.workspaceId, browserRow.personKeys, browserRow.occurredAt);
    nextConsent = withdrawn ? { scope: withdrawn } : b.consent;
  }
  const nextScope = effectiveScope(nextConsent);
  if (nextScope !== "analytics" && nextScope !== "marketing") return;

  const merged: ArchwayEvent = {
    ...s,
    consent: nextConsent,
    identity: { instance_id: s.identity.instance_id ?? b.identity.instance_id, session_id: s.identity.session_id ?? b.identity.session_id, user_id: s.identity.user_id ?? b.identity.user_id },
    traits: { ...b.traits, ...s.traits },
    context: { ...s.context, user_agent: s.context.user_agent ?? b.context.user_agent, ip: s.context.ip ?? b.context.ip, page_url: s.context.page_url ?? b.context.page_url, referrer: s.context.referrer ?? b.context.referrer, click_ids: { ...b.context.click_ids, ...s.context.click_ids } },
    properties: { ...s.properties, ...(orderId && !s.properties.order_id ? { order_id: orderId } : {}) },
  };
  const gatedMerged = applyConsentGate(merged, nextScope);
  const mergedKeys = [...new Set([...serverRow.personKeys, ...personKeys(gatedMerged)])];
  const [updated] = await tx.db.update(events)
    .set({ consentScope: nextScope, payload: gatedMerged as unknown as Record<string, unknown>, personKeys: mergedKeys })
    .where(eq(events.id, serverRow.id))
    .returning();
  if (!updated) return;
  await routeEvent(tx, updated, dests, { allowSkippedUpgrade: true });
  await projectEventToCdpAndJourneys(tx, updated, { batch });

  // Reconcile previously stored server refunds for this order (occurred_at >= purchase.occurred_at) that were blocked on unknown consent or skipped for missing attribution.
  const enrichedOrderId = strProp(gatedMerged.properties, "order_id") ?? orderId;
  if (!enrichedOrderId) return;
  const refundRows = await tx.db.select().from(events)
    .where(and(
      eq(events.workspaceId, source.workspaceId),
      eq(events.eventName, "refund"),
      gte(events.trust, 2),
      gte(events.occurredAt, updated.occurredAt),
      or(
        matchesCommerceId("order_id", enrichedOrderId),
        and(
          sql`(${events.payload} -> 'properties' ->> 'order_id') is null`,
          sql`(${events.payload} -> 'properties' ->> 'refund_id') is not null`,
          sql`${events.eventId} = ${`refund_${enrichedOrderId}_`} || (${events.payload} -> 'properties' ->> 'refund_id')`,
        ),
      ),
    ))
    .for("update");
  for (const refundRow of refundRows) {
    const r = storedEvent(refundRow.payload);
    const canUnlockRefund = !refundRow.consentStated && refundRow.consentScope === "unknown";
    let refConsent = r.consent;
    if (canUnlockRefund) {
      const withdrawn = await withdrawalFor(tx, source.workspaceId, [...new Set([...updated.personKeys, ...refundRow.personKeys])], updated.occurredAt);
      refConsent = withdrawn ? { scope: withdrawn } : gatedMerged.consent;
    }
    const refScope = effectiveScope(refConsent);
    if (refScope !== "analytics" && refScope !== "marketing") continue;
    const mergedRefund: ArchwayEvent = {
      ...r,
      consent: refConsent,
      identity: { instance_id: r.identity.instance_id ?? gatedMerged.identity.instance_id, session_id: r.identity.session_id ?? gatedMerged.identity.session_id, user_id: r.identity.user_id ?? gatedMerged.identity.user_id },
      traits: { ...gatedMerged.traits, ...r.traits },
      context: { ...r.context, user_agent: r.context.user_agent ?? gatedMerged.context.user_agent, ip: r.context.ip ?? gatedMerged.context.ip, page_url: r.context.page_url ?? gatedMerged.context.page_url, referrer: r.context.referrer ?? gatedMerged.context.referrer, click_ids: { ...gatedMerged.context.click_ids, ...r.context.click_ids } },
      properties: { ...r.properties, ...(r.properties.order_id ? {} : { order_id: enrichedOrderId }) },
    };
    const gatedRefund = applyConsentGate(mergedRefund, refScope);
    const refKeys = [...new Set([...refundRow.personKeys, ...personKeys(gatedRefund)])];
    const [updatedRefund] = await tx.db.update(events)
      .set({ consentScope: refScope, payload: gatedRefund as unknown as Record<string, unknown>, personKeys: refKeys })
      .where(eq(events.id, refundRow.id))
      .returning();
    if (updatedRefund) {
      await routeEvent(tx, updatedRefund, dests, { allowSkippedUpgrade: true });
      await projectEventToCdpAndJourneys(tx, updatedRefund, { batch });
    }
  }
}

type ParsedIngress = { event: ArchwayEvent; stated: boolean; raw: unknown };

async function storeIngressBatch(
  tx: Deps, source: SourceRow, incoming: readonly ParsedIngress[], plan: TrackingPlan | undefined, receivedAt: Date,
): Promise<IngestResult[]> {
  const items: readonly (ParsedIngress & { blocked?: BlockedContract })[] = plan
    ? await enforceTrackingPlan(tx, source, plan, incoming, receivedAt)
    : incoming;
  const keys = items.flatMap(({ event, blocked }) => blocked ? [] : correlationKeysFor(event));
  // Correlation locks precede erasure locks on every ingress path.
  await acquireCorrelationLocks(tx, source.workspaceId, keys);
  if (items.length === 1) {
    const item = items[0]!;
    await prelockEventsBatch(tx, source, [item]);
    return [await storeAndRouteIn(tx, source, item.event, item.stated, undefined, item.raw, { prelocked: true, blocked: item.blocked })];
  }
  return storePreparedBatch(tx, source, items.map(({ event, stated, raw, blocked }) => ({ ...prepareEvent(tx, source, event, stated, raw), blocked })));
}

export async function ingestRaw(deps: Deps, source: SourceRow, raw: unknown[], meta: RequestMeta, batchConsent?: unknown): Promise<IngestResult[]> {
  const results: IngestResult[] = new Array<IngestResult>(raw.length);
  const todo: (ParsedIngress & { at: number })[] = [];
  let normalizedBatchConsent: ConsentBlock | undefined;
  if (batchConsent !== undefined) {
    const candidate = consentFromCategories(batchConsent);
    const parsedBatch = candidate ? ConsentBlock.safeParse(candidate) : undefined;
    if (!parsedBatch?.success || firstUnstorable(parsedBatch.data)) {
      return raw.map((item) => {
        const rec = item as { event_id?: unknown; messageId?: unknown } | null | undefined;
        const id = typeof rec?.event_id === "string" ? rec.event_id : typeof rec?.messageId === "string" ? rec.messageId : null;
        return { event_id: id, status: "rejected", issues: [{ path: "consent", message: "invalid batch consent" }] };
      });
    }
    normalizedBatchConsent = candidate;
  }
  const baseDefaults = defaultsFor(source, meta, deps);
  const parseDefaults = normalizedBatchConsent ? { ...baseDefaults, batchConsent: normalizedBatchConsent } : baseDefaults;
  for (const [at, item] of raw.entries()) {
    const parsed = parseEvent(item, parseDefaults);
    const rec = item as { event_id?: unknown; messageId?: unknown } | null | undefined;
    const id = typeof rec?.event_id === "string" ? rec.event_id : typeof rec?.messageId === "string" ? rec.messageId : null;
    if (!parsed.ok) results[at] = { event_id: id, status: "rejected", issues: parsed.issues };
    else {
      // A public pixel write key can never elevate itself to server/checkout trust.
      const event = source.kind === "pixel" && parsed.event.source !== "web" && parsed.event.source !== "ios" && parsed.event.source !== "android"
        ? { ...parsed.event, source: "web" as const }
        : parsed.event;
      todo.push({ at, event, stated: hasStatedConsent(item) || normalizedBatchConsent !== undefined, raw: item });
    }
  }
  if (todo.length === 0) return results;
  // Keep the same workspace plan and received minute if the transaction has to fall back to individual events.
  const plan = await activeTrackingPlan(deps, source.workspaceId);
  const receivedAt = nowOf(deps);
  try {
    const stored = await inTransaction(deps, (tx) => storeIngressBatch(tx, source, todo, plan, receivedAt));
    for (const [i, { at }] of todo.entries()) results[at] = stored[i]!;
    return results;
  } catch (e) {
    // A failure a retry may cure (the connection, a restart) is the producer's to retry as a whole. Anything else may belong to one event, and one event must not fail its neighbours.
    if (isTransient(e) || todo.length === 1) throw e;
    deps.log?.({ level: "warn", msg: "batch could not be stored as one; storing its events one by one", events: todo.length, ...errorFacts(e) });
  }
  const failed: number[] = [];
  let firstError: unknown;
  for (const item of todo) {
    try {
      const [saved] = await inTransaction(deps, (tx) => storeIngressBatch(tx, source, [item], plan, receivedAt));
      results[item.at] = saved!;
    } catch (e) {
      if (isTransient(e)) throw e;
      firstError ??= e;
      failed.push(item.at);
    }
  }
  // Every event failing is a fault of ours (a migration, a constraint), not of the events: answer 5xx so the producer keeps them and retries.
  if (failed.length === todo.length) throw firstError;
  for (const at of failed) results[at] = { event_id: todo.find((x) => x.at === at)!.event.event_id, status: "rejected", issues: [{ path: "", message: "the event could not be stored" }] };
  return results;
}
