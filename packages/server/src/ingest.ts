// Ingest: raw producer input -> validated, consent-gated, stored once, routed. The same function serves the track API, the engine source and the pixel forward.
import { createHash } from "node:crypto";
import { applyConsentGate, ConsentBlock, consentFromCategories, effectiveScope, firstUnstorable, hasStatedConsent, legacyPersonKeyAliases, parseEvent, personKeys, sourceTrust } from "@archwayai/connections-spec";
import type { ArchwayEvent, NormalizeDefaults } from "@archwayai/connections-spec";
import { and, desc, eq, gte, lt, lte, ne, or, sql } from "drizzle-orm";
import type { Deps } from "./deps.ts";
import { inTransaction, nowOf } from "./deps.ts";
import { destinations, events } from "./db/schema.ts";
import type { sources } from "./db/schema.ts";
import { errorFacts, isTransient } from "./safe-error.ts";
import { recordWithdrawal, withdrawalFor } from "./consent-withdrawal.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, hasAnyErasureTombstone, profileLockKey } from "./lifecycle.ts";
import { aliasPreviousPersonKeys, projectEventToCdpAndJourneys, resolveBatchCdpProfileIds } from "./cdp/bridge.ts";
import { routeEvent, storedEvent } from "./router.ts";
import type { DestinationRow, EventRow, RouteDecision } from "./router.ts";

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

/** Acquires the sorted union of erasure/consent key locks and mapped CDP profile locks for an entire batch/chunk transaction before storing any event. */
export async function prelockEventsBatch(
  tx: Deps,
  source: SourceRow,
  items: readonly { event: ArchwayEvent; raw?: unknown }[],
): Promise<void> {
  const allLockKeys = new Set<string>();
  const allPersonKeys = new Set<string>();
  for (const item of items) {
    const scope = effectiveScope(item.event.consent);
    const gated = applyConsentGate({ ...item.event, tenant_id: source.workspaceId }, scope);
    const keys = canonicalStoredPersonKeys(gated, item.raw);
    const aliasPrevKeys = aliasPreviousPersonKeys(gated);
    const lockSubjectKeys = aliasPrevKeys.length > 0 ? [...new Set([...keys, ...aliasPrevKeys])] : keys;
    if (lockSubjectKeys.length === 0) continue;
    for (const k of lockSubjectKeys) allPersonKeys.add(k);
    const guards = erasureGuardsForKeys(source.workspaceId, lockSubjectKeys);
    for (const lk of guards.lockKeys) allLockKeys.add(lk);
  }
  if (tx.cdpEnabled && allPersonKeys.size > 0) {
    const profileIds = await resolveBatchCdpProfileIds(tx, source.workspaceId, [...allPersonKeys]);
    for (const pid of profileIds) allLockKeys.add(profileLockKey(source.workspaceId, pid));
  }
  if (allLockKeys.size > 0) {
    await acquireErasureLocks(tx.db, [...allLockKeys]);
  }
}

export type SourceRow = typeof sources.$inferSelect;

export type IngestResult =
  | { event_id: string | null; status: "accepted"; consent_scope: string; routed: Record<string, RouteDecision["kind"]> }
  | { event_id: string | null; status: "duplicate" }
  | { event_id: string | null; status: "rejected"; issues: { path: string; message: string }[] };

/** What the request, not the body, says: used for ip, user agent, origin, batch sentAt, and the source's own defaults. */
export type RequestMeta = { ip?: string; userAgent?: string; origin?: string; sentAt?: string };

export function defaultsFor(source: SourceRow, meta: RequestMeta, deps: Pick<Deps, "now">): NormalizeDefaults {
  const serverKind = source.kind === "engine" || source.kind === "reverse_etl";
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
  const sorted = [...new Set(keys)].sort();
  for (const key of sorted) {
    const digest = createHash("sha256").update(`${workspaceId}|${key}`, "utf8").digest();
    const k1 = digest.readInt32BE(0);
    const k2 = digest.readInt32BE(4);
    await tx.db.execute(sql`select pg_advisory_xact_lock(${k1}, ${k2})`);
  }
}

/**
 * Store and route one parsed event. Gate first: nothing the scope forbids is stored or queued.
 * The event row and one delivery row per destination are written in ONE transaction: a crash or a database restart leaves either both or neither, and a producer's
 * retry after a failure re-sends the event and gets the full fan-out. (A retry after a commit is a duplicate, and the fan-out already exists.)
 */
export const storeAndRoute = (deps: Deps, source: SourceRow, parsed: ArchwayEvent, stated = false, raw?: unknown): Promise<IngestResult> =>
  inTransaction(deps, async (tx) => {
    await acquireCorrelationLocks(tx, source.workspaceId, correlationKeysFor(parsed));
    return storeAndRouteIn(tx, source, parsed, stated, undefined, raw);
  });

/** Atomically correlates a verified engine event against browser observations and stores/routes it inside one serialized transaction. */
export const storeEngineEvent = (deps: Deps, source: SourceRow, parsed: ArchwayEvent, ownConsent: boolean): Promise<IngestResult> =>
  inTransaction(deps, async (tx) => {
    await acquireCorrelationLocks(tx, source.workspaceId, correlationKeysFor(parsed));
    const event = await inheritFromBrowser(tx, source, parsed, ownConsent);
    return storeAndRouteIn(tx, source, event, ownConsent);
  });

/** The body of `storeAndRoute`, for a caller that already holds the transaction (a batch writes all its events in one). `dests` saves one lookup per event. */
export async function storeAndRouteIn(
  tx: Deps,
  source: SourceRow,
  parsed: ArchwayEvent,
  stated: boolean,
  dests?: DestinationRow[],
  raw?: unknown,
  opts: { prelocked?: boolean } = {},
): Promise<IngestResult> {
  const scope = effectiveScope(parsed.consent);
  const gated = applyConsentGate({ ...parsed, tenant_id: source.workspaceId }, scope);
  const keys = canonicalStoredPersonKeys(gated, raw);
  const aliasPrevKeys = aliasPreviousPersonKeys(gated);
  const guardKeys = aliasPrevKeys.length > 0 ? [...new Set([...keys, ...aliasPrevKeys])] : keys;
  if (guardKeys.length > 0) {
    const guards = erasureGuardsForKeys(source.workspaceId, guardKeys);
    if (!opts.prelocked) await acquireErasureLocks(tx.db, guards.lockKeys);
    if (await hasAnyErasureTombstone(tx.db, source.workspaceId, guards.tombstoneHashes)) {
      return { event_id: gated.event_id, status: "rejected", issues: [{ path: "identity", message: "person_erased" }] };
    }
  }
  const [row] = await tx.db.insert(events).values({
    workspaceId: source.workspaceId, sourceId: source.id, eventId: gated.event_id, eventName: gated.event_name, type: gated.type, occurredAt: new Date(gated.occurred_at),
    receivedAt: nowOf(tx), trust: sourceTrust(gated.source), consentScope: scope, consentStated: stated, payload: gated as unknown as Record<string, unknown>, personKeys: keys,
  }).onConflictDoNothing({ target: [events.sourceId, events.eventId] }).returning();
  if (!row) return { event_id: gated.event_id, status: "duplicate" };
  // `stated`: the producer said what the consent is (the event's or the batch's consent block), as opposed to the source default filling it in. Only a statement can withdraw.
  const known = stated ? (dests ??= await tx.db.select().from(destinations).where(and(eq(destinations.workspaceId, source.workspaceId), eq(destinations.enabled, true)))) : [];
  if (stated) await recordWithdrawal(tx, source.workspaceId, row.personKeys, scope, row.occurredAt, known);
  const routed = await routeEvent(tx, row, dests);
  const revocationKeys =
    row.eventName === "consent_updated" && stated && (scope === "denied" || scope === "unknown")
      ? personKeys(parsed)
      : undefined;
  await projectEventToCdpAndJourneys(tx, row, revocationKeys ? { revocationKeys } : undefined);
  if (row.trust < 2 && PURCHASE_EVENTS.has(row.eventName)) {
    await enrichServerPurchaseFromLateBrowser(tx, source, row, stated, dests);
  }
  return { event_id: gated.event_id, status: "accepted", consent_scope: scope, routed };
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
        or(eq(events.eventId, `purchase_${orderId}`), sql`${events.payload} -> 'properties' ->> 'order_id' = ${orderId}`),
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
  if (orderId) matchClauses.push(sql`${events.payload} -> 'properties' ->> 'order_id' = ${orderId}`);
  if (checkoutId) matchClauses.push(sql`${events.payload} -> 'properties' ->> 'checkout_id' = ${checkoutId}`);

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
async function enrichServerPurchaseFromLateBrowser(tx: Deps, source: SourceRow, browserRow: EventRow, browserStated: boolean, dests?: DestinationRow[]): Promise<void> {
  const b = storedEvent(browserRow.payload);
  const orderId = strProp(b.properties, "order_id") ?? (browserRow.eventId.startsWith("purchase_") ? browserRow.eventId.slice("purchase_".length) : undefined);
  const checkoutId = strProp(b.properties, "checkout_id");
  if (!orderId && !checkoutId) return;

  const serverMatches = [];
  if (orderId) {
    serverMatches.push(eq(events.eventId, `purchase_${orderId}`));
    serverMatches.push(sql`${events.payload} -> 'properties' ->> 'order_id' = ${orderId}`);
  }
  if (checkoutId) serverMatches.push(sql`${events.payload} -> 'properties' ->> 'checkout_id' = ${checkoutId}`);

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
  await projectEventToCdpAndJourneys(tx, updated);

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
        sql`(${events.payload} -> 'properties' ->> 'order_id') = ${enrichedOrderId}`,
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
      await projectEventToCdpAndJourneys(tx, updatedRefund);
    }
  }
}

export async function ingestRaw(deps: Deps, source: SourceRow, raw: unknown[], meta: RequestMeta, batchConsent?: unknown): Promise<IngestResult[]> {
  const results: IngestResult[] = new Array<IngestResult>(raw.length);
  const todo: { at: number; event: ArchwayEvent; stated: boolean; raw: unknown }[] = [];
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
  // One transaction for the whole batch: all its events and their deliveries commit together or not at all (a failure answers 5xx and the producer sends the batch again;
  // events already stored come back as duplicates). One commit for a hundred events instead of a hundred.
  try {
    const batchCorrelationKeys = todo.flatMap(({ event }) => correlationKeysFor(event));
    const stored = await inTransaction(deps, async (tx) => {
      // Always acquire correlation locks before erasure locks (matching storeAndRoute / storeEngineEvent lock order) so concurrent transactions never deadlock.
      await acquireCorrelationLocks(tx, source.workspaceId, batchCorrelationKeys);
      await prelockEventsBatch(tx, source, todo);
      const dests = await tx.db.select().from(destinations).where(and(eq(destinations.workspaceId, source.workspaceId), eq(destinations.enabled, true)));
      const out: IngestResult[] = [];
      for (const { event, stated, raw: rawItem } of todo) out.push(await storeAndRouteIn(tx, source, event, stated, dests, rawItem, { prelocked: true }));
      return out;
    });
    for (const [i, { at }] of todo.entries()) results[at] = stored[i]!;
    return results;
  } catch (e) {
    // A failure a retry may cure (the connection, a restart) is the producer's to retry as a whole. Anything else may belong to one event, and one event must not fail its neighbours.
    if (isTransient(e) || todo.length === 1) throw e;
    deps.log?.({ level: "warn", msg: "batch could not be stored as one; storing its events one by one", events: todo.length, ...errorFacts(e) });
  }
  const failed: number[] = [];
  let firstError: unknown;
  for (const { at, event, stated, raw: rawItem } of todo) {
    try { results[at] = await storeAndRoute(deps, source, event, stated, rawItem); } catch (e) {
      if (isTransient(e)) throw e;
      firstError ??= e;
      failed.push(at);
    }
  }
  // Every event failing is a fault of ours (a migration, a constraint), not of the events: answer 5xx so the producer keeps them and retries.
  if (failed.length === todo.length) throw firstError;
  for (const at of failed) results[at] = { event_id: todo.find((x) => x.at === at)!.event.event_id, status: "rejected", issues: [{ path: "", message: "the event could not be stored" }] };
  return results;
}
