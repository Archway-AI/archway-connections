import { createHash } from "node:crypto";
import { MONEY_EVENT_NAMES } from "@archwayai/connections-sdk";
import { applyConsentGate, ConsentBlock, consentFromCategories, effectiveScope, firstUnstorable, hasStatedConsent, legacyPersonKeyAliases, legacyPhonePersonKeys, parseEvent, personKeys, personKeysOf, sourceTrust } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope, NormalizeDefaults, PersonSubject } from "@archwayai/connections-spec";
import { and, desc, eq, gte, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { currentRlsScope, runWithWorkspaceScope, withScopedClient, type Db } from "./db/client.ts";
import { invalidateProfileDecisionCache } from "./cdp/decision-api.ts";
import { matchesCommerceId } from "./db/commerce.ts";
import type { Deps } from "./deps.ts";
import { inTransaction, nowOf } from "./deps.ts";
import { destinations, events, sources } from "./db/schema.ts";
import { errorFacts, isTransient } from "./safe-error.ts";
import { WithdrawalSnapshot, normalizedWithdrawalKey, recordWithdrawal, recordWithdrawalsBatch, withdrawalFor } from "./consent-withdrawal.ts";
import type { WithdrawalEntry, WithdrawalRow } from "./consent-withdrawal.ts";
import { revokeCohorts } from "./cdp/cohort-sync.ts";
import { acquireCorrelationLocks, acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, findErasureTombstones, hasAnyErasureTombstone, profileLockKey } from "./lifecycle.ts";
import type { BatchCdpProjection } from "./cdp/bridge.ts";
import { aliasPreviousPersonKeys, prepareBatchCdpProjection, projectEventsToCdpAndJourneys, projectEventToCdpAndJourneys, recordCdpConsentWithdrawal, resolveBatchCdpProfileIds, shopifyCustomerPersonKeys } from "./cdp/bridge.ts";
import { SHOPIFY_PIXEL_SOURCE_NAME, SHOPIFY_SHELL_SOURCE_NAME } from "./sources/shopify-source-names.ts";
import { orderRef, orderRefs, SHOPIFY_ORDER_PIXEL_MAX_GAP_MS } from "./sources/shopify-order-refs.ts";
import { isShopifyAppSource, pixelRefusal, restrictShopifyAppEvent } from "./sources/shopify-source-privacy.ts";
import { hasActiveEngineSource, isCommerceObservation, legacyPhoneKeysForEvent, planBatchDeliveries, PURCHASE_EVENTS, routeEvent, routeReceipt, storedEvent } from "./router.ts";
import type { DestinationRow, EventRow, EventToPlan, Routed } from "./router.ts";
import { enforceTrackingPlan } from "./contracts/enforce.ts";
import { resolveCorrections } from "./contracts/review.ts";
import type { BlockedContract, CorrectionKey, TrackingPlan } from "./contracts/enforce.ts";
import { activeTrackingPlan, parseActiveTrackingPlanRow } from "./contracts/plans.ts";
import type { StoredTrackingPlanRow } from "./contracts/plans.ts";
import { groupLockKeys, poisonIdentityFromRaw } from "./cdp/idr.ts";
import type { PoisonIdentity } from "./cdp/idr.ts";
import { METRIC_EVENT_ID, metricAdmission, type MetricCapture } from "./metric-ingest.ts";
import { triggerRealtimeAfterIngest } from "./cdp/realtime-evaluator.ts";
import { isIsolatedTestWorkspace } from "./test-workspace.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMELY_BROWSER_BEFORE_MS = 24 * 3600_000;
const TIMELY_BROWSER_AFTER_MS = 5 * 60_000;

/** The public Shopify app's sources are stored and routed as on an install without the CDP, unless `shopifyAppProfiles` is set. */
const withProfileScope = (tx: Deps, source: SourceRow): Deps =>
  tx.cdpEnabled && !tx.shopifyAppProfiles && isShopifyAppSource(source.name) ? { ...tx, cdpEnabled: false } : tx;

export function canonicalStoredPersonKeys(gated: ArchwayEvent, raw?: unknown): string[] {
  return withCanonicalUids([...personKeys(gated), ...legacyPersonKeyAliases(raw, gated)]);
}

function withCanonicalUids(base: string[]): string[] {
  const out = new Set<string>(base);
  for (const k of base) {
    if (k.startsWith("uid:")) {
      const val = k.slice(4);
      if (UUID_RE.test(val)) out.add(`uid:${canonicalUuid(val)}`);
    }
  }
  return [...out];
}

/**
 * Every person key that `prepareEvent` guards for an event (its `guardKeys`), computed from the event as it was received, before the consent gate: the keys of its identity and traits (a group's traits
 * are not its own), the legacy spellings of its ids in the raw message, and the previous identity of an alias. The consent gate only removes keys, and the revocation keys of a denied or unknown consent
 * are keys of the event as received, so this set holds every key that ingest guards, whatever the consent. Order attribution links an order to these keys.
 */
export function guardKeysOf(event: ArchwayEvent, raw?: unknown): string[] {
  const group = event.type === "group" || event.event_name === "group";
  // Ingest also guards a phone's legacy bare 10-digit hash, so an erasure under that hash hides the order too.
  const legacyPhoneKeys = legacyPhoneKeysForEvent(event);
  return [...new Set([...canonicalStoredPersonKeys(group ? { ...event, traits: {} } : event, raw), ...aliasPreviousPersonKeys(event), ...legacyPhoneKeys])];
}

export function prepareEvent(tx: Deps, source: SourceRow, received: ArchwayEvent, stated: boolean, raw?: unknown) {
  const scope = effectiveScope(received.consent);
  const event = restrictShopifyAppEvent(source.name, received, scope);
  const gated = applyConsentGate({ ...event, tenant_id: source.workspaceId }, scope);
  const group = gated.type === "group" || gated.event_name === "group";
  const keys = canonicalStoredPersonKeys(group ? { ...gated, traits: {} } : gated, raw);
  const revocationSubject = group || gated.event_name !== "consent_updated" ? { ...event, traits: {} } : event;
  // Data written before phones were canonical sits under the bare 10-digit hash: guard and look it up too, but never store it.
  const legacyPhoneKeys = legacyPhoneKeysForEvent(gated);
  const revocationKeys = stated && (scope === "denied" || scope === "unknown")
    ? [...canonicalStoredPersonKeys(revocationSubject), ...legacyPhoneKeysForEvent(revocationSubject)]
    : undefined;
  // A denied user identifier is confined to suppression and erasure checks, never the stored event.
  // Lock it without letting its tombstone suppress a live device's withdrawal.
  const storedKeys = [...keys, ...aliasPreviousPersonKeys(gated), ...legacyPhoneKeys];
  const guardKeys = [...new Set([...storedKeys, ...(revocationKeys ?? [])])];
  const guards = erasureGuardsForKeys(source.workspaceId, guardKeys);
  if (tx.cdpEnabled && group) guards.lockKeys.push(...groupLockKeys(source.workspaceId, gated));
  if (revocationKeys?.length) guards.tombstoneHashes = erasureGuardsForKeys(source.workspaceId, storedKeys).tombstoneHashes;
  const revocationUids = revocationKeys?.filter((key) => key.startsWith("uid:"));
  const revocationUidTombstoneHashes = revocationUids?.length
    ? erasureGuardsForKeys(source.workspaceId, revocationUids).tombstoneHashes
    : undefined;
  return {
    values: {
      ...shopifyOrderRefs(tx, source, received, gated, scope),
      workspaceId: source.workspaceId, sourceId: source.id, eventId: gated.event_id, eventName: gated.event_name, type: gated.type,
      occurredAt: new Date(gated.occurred_at), trust: sourceTrust(gated.source), consentScope: scope, consentStated: stated,
      payload: gated as unknown as Record<string, unknown>, personKeys: keys,
    },
    guardKeys,
    legacyPhoneKeys,
    poison: poisonIdentityFromRaw(raw),
    guards,
    revocationKeys,
    revocationUids,
    revocationUidTombstoneHashes,
  };
}

/** Only what the consent gate removed from a Shopify app order, and only as keyed hashes. */
function shopifyOrderRefs(tx: Deps, source: SourceRow, received: ArchwayEvent, gated: ArchwayEvent, scope: ConsentScope): { checkoutRef: string | null; customerRef: string | null } {
  const order = source.name === SHOPIFY_SHELL_SOURCE_NAME && received.event_name === "purchase";
  const checkout = order && scope !== "analytics" && scope !== "marketing" ? strProp(received.properties, "checkout_id") : undefined;
  const customer = order && !gated.identity.user_id ? received.identity.user_id?.trim() : undefined;
  return {
    checkoutRef: checkout ? orderRef(tx.secretKey, source.workspaceId, "checkout", checkout) : null,
    customerRef: customer ? orderRef(tx.secretKey, source.workspaceId, "customer", customer) : null,
  };
}

type PreparedEvent = ReturnType<typeof prepareEvent>;

async function prelockPreparedEvents(
  tx: Deps,
  workspaceId: string,
  items: readonly PreparedEvent[],
): Promise<{ lockedProfileIds: Set<string>; mappedProfileCount: number }> {
  const allPersonKeys = [...new Set(items.flatMap((item) => item.guardKeys))];
  const mappedProfileIds = await resolveBatchCdpProfileIds(tx, workspaceId, allPersonKeys);
  const lockKeys = [...items.flatMap((item) => item.guards.lockKeys), ...mappedProfileIds.map((id) => profileLockKey(workspaceId, id))];
  await acquireErasureLocks(tx.db, lockKeys);
  const profilePrefix = `${workspaceId.toLowerCase()}:profile:`;
  return {
    lockedProfileIds: new Set(lockKeys.filter((key) => key.startsWith(profilePrefix)).map((key) => key.slice(profilePrefix.length))),
    mappedProfileCount: mappedProfileIds.length,
  };
}

export async function prelockEventsBatch(
  tx: Deps,
  source: SourceRow,
  items: readonly { event: ArchwayEvent; stated?: boolean; raw?: unknown }[],
): Promise<void> {
  const scoped = withProfileScope(tx, source);
  await prelockPreparedEvents(scoped, source.workspaceId, items.map(({ event, stated, raw }) => prepareEvent(scoped, source, event, stated ?? false, raw)));
}

export type SourceRow = typeof sources.$inferSelect & { readonly userIdKind?: "profile"; readonly metricCapture?: MetricCapture };

export type IngestResult =
  | { event_id: string | null; status: "accepted"; consent_scope: string; routed: Routed }
  | BlockedContract
  | { event_id: string | null; status: "duplicate" }
  | { event_id: string | null; status: "rejected"; issues: { path: string; message: string }[] };

// HTTP reports this source's routing plan. Only internal callers receive exact
// queue receipts because delivery state is shared across sources.
export function collectionReceipt(result: IngestResult): IngestResult {
  if (result.status !== "accepted") return result;
  let plan: Routed | undefined;
  for (const id of Object.keys(result.routed)) {
    if (result.routed[id] !== "left_alone") continue;
    plan ??= { ...result.routed };
    plan[id] = "pending";
  }
  return plan ? { ...result, routed: plan } : result;
}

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

function correlationKeysFor(event: ArchwayEvent, deps?: Pick<Deps, "secretKey" | "previousSecretKeys">, workspaceId?: string): string[] {
  const keys = new Set<string>();
  const orderId = strProp(event.properties, "order_id") ?? (event.event_id.startsWith("purchase_") ? event.event_id.slice("purchase_".length) : undefined);
  const checkoutId = strProp(event.properties, "checkout_id");
  if (orderId) keys.add(`order:${orderId}`);
  if (checkoutId) {
    keys.add(`checkout:${checkoutId}`);
    if (deps && workspaceId) {
      for (const ref of orderRefs(deps, workspaceId, "checkout", checkoutId)) {
        keys.add(`checkout_ref:${ref}`);
      }
    }
  }
  return [...keys].sort();
}

function splitProfileLocks(workspaceId: string, lockKeys: readonly string[]): { nonProfileLocks: string[]; profileIds: string[] } {
  const profilePrefix = `${workspaceId.toLowerCase()}:profile:`;
  const nonProfileLocks: string[] = [];
  const profileIds: string[] = [];
  for (const key of lockKeys) {
    if (key.startsWith(profilePrefix)) profileIds.push(key.slice(profilePrefix.length));
    else nonProfileLocks.push(key);
  }
  return { nonProfileLocks, profileIds };
}

function identityPairsForPostLock(keys: readonly string[]): { idTypes: string[]; idValues: string[]; directProfileIds: string[] } {
  const idTypes: string[] = [];
  const idValues: string[] = [];
  const directProfileIds: string[] = [];
  const seen = new Set<string>();
  const addPair = (t: string, v: string) => {
    const k = `${t}\0${v}`;
    if (!seen.has(k)) {
      seen.add(k);
      idTypes.push(t);
      idValues.push(v);
    }
  };
  for (const key of keys) {
    if (key.startsWith("em:")) addPair("email_hash", key.slice(3));
    else if (key.startsWith("ph:")) addPair("phone_hash", key.slice(3));
    else if (key.startsWith("iid:")) addPair("instance_id", key.slice(4));
    else if (key.startsWith("uid:")) {
      const val = key.slice(4);
      addPair("customer_id", val);
      addPair("external_id", val);
      if (UUID_RE.test(val)) {
        const lower = canonicalUuid(val);
        addPair("customer_id", lower);
        addPair("external_id", lower);
        if (!directProfileIds.includes(lower)) directProfileIds.push(lower);
      }
    }
  }
  return { idTypes, idValues, directProfileIds };
}

class IngestLockScopeChangedError extends Error {
  readonly extraPersonKeys: string[];
  readonly extraProfileIds: string[];
  constructor(extraPersonKeys: string[], extraProfileIds: string[]) {
    super("ingest lock scope changed before DML");
    this.extraPersonKeys = extraPersonKeys;
    this.extraProfileIds = extraProfileIds;
  }
}

export const storeAndRoute = (deps: Deps, source: SourceRow, parsed: ArchwayEvent, stated = false, raw?: unknown): Promise<IngestResult> =>
  runWithWorkspaceScope(source.workspaceId, async () => {
    const plan = await activeTrackingPlan(deps, source.workspaceId);
    const [result] = await runIngressBatchTx(deps, source, [{ event: parsed, stated, raw }], plan, nowOf(deps));
    return result!;
  });

export const storeEngineEvent = async (deps: Deps, source: SourceRow, parsed: ArchwayEvent, ownConsent: boolean): Promise<IngestResult> => {
  const result = await storeEngineEventIn(deps, source, parsed, ownConsent);
  await triggerRealtimeAfterIngest(withProfileScope(deps, source), source, [result]);
  return result;
};

const storeEngineEventIn = (deps: Deps, source: SourceRow, parsed: ArchwayEvent, ownConsent: boolean): Promise<IngestResult> =>
  runWithWorkspaceScope(source.workspaceId, () =>
    inTransaction(deps, async (tx) => {
      const plan = await activeTrackingPlan(tx, source.workspaceId);
      const item: { event: ArchwayEvent; stated: boolean; blocked?: BlockedContract } = { event: parsed, stated: ownConsent };
      const result: typeof item & { correction?: CorrectionKey } = plan ? (await enforceTrackingPlan(tx, source, plan, [item], nowOf(tx)))[0]! : item;
      const { event } = result;
      const order = source.name === SHOPIFY_SHELL_SOURCE_NAME && (event.event_name === "purchase" || event.event_name === "refund");
      const txScope = withProfileScope(tx, source);
      const storeLocked = async (candidate: ArchwayEvent) => {
        const preItem = prepareEvent(txScope, source, candidate, ownConsent);
        const rawOrderLocks = order
          ? erasureGuardsForKeys(source.workspaceId, personKeysOf({ user_id: candidate.identity.user_id, instance_id: candidate.identity.instance_id, email: candidate.traits?.email })).lockKeys
          : [];
        const allGuardLocks = [...new Set([...preItem.guards.lockKeys, ...rawOrderLocks])];
        const isWithdrawal = preItem.values.consentStated && preItem.values.consentScope !== "marketing";
        const { nonProfileLocks, profileIds: preProfileIds } = splitProfileLocks(source.workspaceId, allGuardLocks);
        // Level 3a: acquire all key:* / group:* locks in ONE sorted pass before checking tombstones or reading cdp_identities.
        await acquireErasureLocks(tx.db, txScope.cdpEnabled ? nonProfileLocks : allGuardLocks, {
          shared: !txScope.cdpEnabled && !isWithdrawal && !order,
        });
        const clean = order ? await withoutErasedIdentity(tx, source.workspaceId, candidate, { prelocked: true }) : candidate;
        const cleanItem = clean === candidate ? preItem : prepareEvent(txScope, source, clean, ownConsent);
        let lockedProfileIds = new Set<string>();
        if (txScope.cdpEnabled) {
          // Level 3b: resolve & acquire ALL profile:* locks in ONE sorted pass strictly before INSERT INTO events.
          const { profileIds: cleanProfileIds } = splitProfileLocks(source.workspaceId, cleanItem.guards.lockKeys);
          const mapped = await resolveBatchCdpProfileIds(txScope, source.workspaceId, cleanItem.guardKeys);
          const allProfileIds = [...new Set([...preProfileIds, ...cleanProfileIds, ...mapped])];
          if (allProfileIds.length > 0) {
            await acquireErasureLocks(tx.db, allProfileIds.map((pid) => profileLockKey(source.workspaceId, pid)));
          }
          lockedProfileIds = new Set(allProfileIds);
        }
        const stored = await storeAndRouteIn(tx, source, clean, ownConsent, undefined, undefined, {
          prelocked: true,
          lockedProfileIds,
          blocked: result.blocked,
        });
        await resolveCorrections(tx, source, plan, [result], [stored], nowOf(tx));
        return stored;
      };
      if (result.blocked && (!ownConsent || effectiveScope(event.consent) === "marketing")) {
        return storeLocked(event);
      }
      await acquireCorrelationLocks(tx.db, source.workspaceId, correlationKeysFor(event, tx, source.workspaceId));
      const inherited = await inheritFromBrowser(tx, source, event, ownConsent);
      return storeLocked(inherited);
    }),
  );

/**
 * A shop's order or refund is money that happened, so it is never refused for an erased identity: the identifiers an erasure
 * blocked are dropped instead. The erased buyer's own order keeps only what the money needs: no identity, no consent and
 * nothing that links it to a browser. Looked at before the consent gate, which would keep a hash of a removed customer ID.
 */
async function withoutErasedIdentity(
  tx: Deps,
  workspaceId: string,
  event: ArchwayEvent,
  opts: { prelocked?: boolean } = {},
): Promise<ArchwayEvent> {
  const { user_id, instance_id } = event.identity;
  const { email, ...traits } = event.traits ?? {};
  // Locked first, so an erasure cannot block one of these between this look and the store.
  if (!opts.prelocked) {
    await acquireErasureLocks(tx.db, erasureGuardsForKeys(workspaceId, personKeysOf({ user_id, instance_id, email })).lockKeys);
  }
  const erased = (subject: PersonSubject) => hasAnyErasureTombstone(tx.db, workspaceId, erasureGuardsForKeys(workspaceId, personKeysOf(subject)).tombstoneHashes);
  const userGone = await erased({ user_id });
  const emailGone = await erased({ email });
  // A guest order under an erased email is the erased buyer's too.
  if (userGone || (!user_id && emailGone)) {
    const { checkout_id: _checkout, coupon: _coupon, discount_codes: _codes, ...properties } = event.properties;
    return { ...event, identity: { instance_id: null, session_id: null, user_id: null }, traits: {}, context: { click_ids: {} }, consent: { scope: "unknown" }, properties };
  }
  const browserGone = await erased({ instance_id });
  if (!emailGone && !browserGone) return event;
  return {
    ...event,
    identity: browserGone ? { instance_id: null, session_id: null, user_id } : event.identity,
    traits: emailGone ? traits : event.traits,
    context: browserGone ? { click_ids: {} } : event.context,
  };
}

export type PreloadedTrackingPlan = {
  readonly loaded: true;
  readonly raw?: StoredTrackingPlanRow;
};

export async function storeAndRouteIn(
  deps: Deps,
  source: SourceRow,
  parsed: ArchwayEvent,
  stated: boolean,
  dests?: DestinationRow[],
  raw?: unknown,
  opts: { prelocked?: boolean; lockedProfileIds?: ReadonlySet<string>; blocked?: BlockedContract } = {},
): Promise<IngestResult> {
  const run = async (): Promise<IngestResult> => {
    const tx = withProfileScope(deps, source);
    const item = prepareEvent(tx, source, parsed, stated, raw);
    const lockedProfileIds = new Set<string>(opts.lockedProfileIds ?? []);
    if (!opts.prelocked) {
      const isWithdrawal = item.values.consentStated && item.values.consentScope !== "marketing";
      if (tx.cdpEnabled) {
        const { nonProfileLocks, profileIds: guardProfileIds } = splitProfileLocks(source.workspaceId, item.guards.lockKeys);
        await acquireErasureLocks(tx.db, nonProfileLocks, { shared: false });
        const mapped = await resolveBatchCdpProfileIds(tx, source.workspaceId, item.guardKeys);
        const allProfileIds = [...new Set([...guardProfileIds, ...mapped])].filter((pid) => !lockedProfileIds.has(pid));
        if (allProfileIds.length > 0) {
          await acquireErasureLocks(tx.db, allProfileIds.map((pid) => profileLockKey(source.workspaceId, pid)));
          for (const pid of allProfileIds) lockedProfileIds.add(pid);
        }
      } else {
        await acquireErasureLocks(tx.db, item.guards.lockKeys, { shared: !isWithdrawal });
      }
    }
    if (await hasAnyErasureTombstone(tx.db, source.workspaceId, item.guards.tombstoneHashes)) return erasedEvent(opts.blocked?.event_id ?? item.values.eventId);
    if (opts.blocked) {
      await applyBlockedWithdrawal(tx, item, opts.blocked, dests);
      return opts.blocked;
    }
    const [row] = await insertEvents(tx, [item]);
    if (!row) return { event_id: item.values.eventId, status: "duplicate" };
    const batch = tx.cdpEnabled ? prepareBatchCdpProjection(tx, source.workspaceId, lockedProfileIds) : undefined;
    return finishEvent(tx, source, item, row, dests, undefined, batch);
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(source.workspaceId, run);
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

function withdrawalKeysFor(item: PreparedEvent, tombstones: ReadonlySet<string>): string[] {
  const uids = item.revocationUids;
  const personKeys = [...item.values.personKeys, ...item.legacyPhoneKeys];
  if (!uids?.length) return personKeys;
  const uidErased = item.revocationUidTombstoneHashes?.some((hash) => tombstones.has(hash)) ?? false;
  return uidErased ? personKeys : [...new Set([...personKeys, ...uids])];
}

// Match the stored warehouse key as well as the mapped external ID. Never
// expand the scope of a withdrawal to a shared address or another row key.
export function reviewedProfileKeys(row: {
  rowKey: string; identity: { user_id?: string }; traits: Record<string, unknown>; effectiveConsentScope: ConsentScope;
}) {
  const traits = row.effectiveConsentScope === "marketing" ? row.traits : {};
  const email = typeof traits.email === "string" ? traits.email : undefined;
  const phone = typeof traits.phone === "string" ? traits.phone : undefined;
  return withCanonicalUids([
    ...personKeysOf({ user_id: row.rowKey }),
    ...personKeysOf({ user_id: row.identity.user_id, email, phone }),
    ...legacyPhonePersonKeys(phone),
  ]);
}

// Silent checkpoints need the same erasure guards and withdrawals as event-backed
// updates. Only the returned profiles can be checkpointed under these locks.
export async function applyReviewedProfileConsent<T extends { userId: string; scope: ConsentScope; checkpointKeys?: string[] }>(
  tx: Deps, workspaceId: string, dests: DestinationRow[], at: Date, changes: readonly T[],
): Promise<T[]> {
  if (!changes.length) return [];
  const entries = changes.map(change => {
    const keys = withCanonicalUids(personKeysOf({ user_id: change.userId }));
    const guardKeys = change.checkpointKeys ?? keys;
    const guards = erasureGuardsForKeys(workspaceId, guardKeys);
    const withdrawal = change.scope !== "marketing" ? erasureGuardsForKeys(workspaceId, keys) : undefined;
    return { keys, guardKeys, scope: change.scope, at, guards, withdrawal, change };
  });
  const locks = splitProfileLocks(workspaceId, entries.flatMap(entry => entry.guards.lockKeys));
  await acquireErasureLocks(tx.db, locks.nonProfileLocks);
  const mapped = await resolveBatchCdpProfileIds(tx, workspaceId, entries.flatMap(entry => entry.guardKeys));
  await acquireErasureLocks(tx.db, [...locks.profileIds, ...mapped].map(id => profileLockKey(workspaceId, id)));
  const erased = await findErasureTombstones(tx.db, workspaceId, entries.flatMap(entry => entry.guards.tombstoneHashes));
  const live = entries.filter(entry => !entry.guards.tombstoneHashes.some(hash => erased.has(hash)));
  // An erased warehouse key can block its checkpoint without blocking
  // a withdrawal for a distinct, still-live external ID.
  const withdrawals = entries.filter(entry => entry.withdrawal &&
    !entry.withdrawal.tombstoneHashes.some(hash => erased.has(hash)));
  await recordWithdrawalsBatch(tx, workspaceId, withdrawals, dests);
  if (tx.cdpEnabled && withdrawals.length) {
    const keys = withdrawals.flatMap(entry => entry.keys);
    await revokeCohorts(tx, workspaceId, await resolveBatchCdpProfileIds(tx, workspaceId, keys));
  }
  return live.map(entry => entry.change);
}

async function applyEventWithdrawal(
  tx: Deps, item: PreparedEvent, dests?: DestinationRow[], snapshot?: WithdrawalSnapshot, tombstones?: ReadonlySet<string>,
) {
  const { workspaceId, consentStated, consentScope, personKeys, occurredAt } = item.values;
  if (!consentStated || consentScope === "marketing") return dests;
  let keys: string[];
  if (tombstones) {
    keys = withdrawalKeysFor(item, tombstones);
  } else {
    const uids = item.revocationUids;
    const withLegacy = [...personKeys, ...item.legacyPhoneKeys];
    keys = uids?.length && !await hasAnyErasureTombstone(tx.db, workspaceId, item.revocationUidTombstoneHashes!)
      ? [...new Set([...withLegacy, ...uids])]
      : withLegacy;
  }
  if (!keys.length) return dests;
  dests ??= await tx.db.select().from(destinations).where(eq(destinations.workspaceId, workspaceId));
  await recordWithdrawal(tx, workspaceId, keys, consentScope, occurredAt, dests, snapshot);
  if (tx.cdpEnabled && occurredAt <= nowOf(tx)) {
    await revokeCohorts(tx, workspaceId, await resolveBatchCdpProfileIds(tx, workspaceId, keys));
  }
  return dests;
}

async function applyBlockedWithdrawal(
  tx: Deps, item: PreparedEvent, blocked: BlockedContract, dests?: DestinationRow[], snapshot?: WithdrawalSnapshot, tombstones?: ReadonlySet<string>,
): Promise<void> {
  const { workspaceId, consentStated, consentScope, eventName, personKeys, occurredAt, payload } = item.values;
  if (!consentStated || consentScope === "marketing") return;
  await applyEventWithdrawal(tx, item, dests, snapshot, tombstones);
  if (eventName !== "consent_updated") return;
  await recordCdpConsentWithdrawal(tx, {
    workspaceId,
    eventId: blocked.event_id,
    scope: consentScope,
    personKeys: [...new Set([...personKeys, ...item.legacyPhoneKeys, ...(item.revocationKeys ?? [])])],
    occurredAt,
    receivedAt: nowOf(tx),
    sentAt: storedEvent(payload).sent_at,
  });
}

async function finishEvent(
  tx: Deps, source: SourceRow, item: PreparedEvent, row: EventRow, dests?: DestinationRow[],
  withdrawals?: WithdrawalSnapshot, batch?: BatchCdpProjection, skipCdpProjection?: boolean,
  tombstones?: ReadonlySet<string>, preloadedPairedShop?: boolean, skipLateEnrichment?: boolean,
): Promise<IngestResult> {
  dests = await applyEventWithdrawal(tx, item, dests, withdrawals, tombstones);
  // Without a batch snapshot, look the withdrawal up once here under the canonical and legacy phone keys, and hand it to routing
  // and CDP projection so neither falls back to the canonical-only `row.personKeys`. `events.person_keys` stays canonical.
  const withdrawn = withdrawals
    ? withdrawals.forEvent([...row.personKeys, ...item.legacyPhoneKeys], row.occurredAt) ?? null
    : item.legacyPhoneKeys.length
      ? await withdrawalFor(tx, row.workspaceId, [...row.personKeys, ...item.legacyPhoneKeys], row.occurredAt) ?? null
      : undefined;
  const pairedShop = isCommerceObservation(row) ? (preloadedPairedShop ?? await hasActiveEngineSource(tx, row.workspaceId)) : undefined;
  const routed = await routeEvent(tx, row, dests, { withdrawn, pairedShop });
  if (!skipCdpProjection) {
    await projectEventToCdpAndJourneys(tx, row, { revocationKeys: item.revocationKeys, withdrawn, batch, pairedShop, poison: item.poison, userIdKind: source.userIdKind, sourceKind: source.kind });
  }
  if (isBrowserPurchase(row) && !skipLateEnrichment) await enrichServerPurchaseFromLateBrowser(tx, source, row, row.consentStated, dests, batch);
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
  readonly lockedProfileIds?: ReadonlySet<string>;
  readonly dests?: DestinationRow[];
  readonly skipCdpProjection?: boolean;
  readonly lockSource?: boolean;
  readonly correlationKeys?: readonly string[];
  readonly extraPersonKeys?: readonly string[];
  readonly extraProfileIds?: readonly string[];
};

type RawDestinationJson = {
  id: string;
  workspace_id: string;
  type: string;
  name: string;
  enabled: boolean;
  config: Record<string, unknown>;
  event_filter: DestinationRow["eventFilter"];
  consent_category: DestinationRow["consentCategory"];
  test_mode: boolean;
  credential_ref: string | null;
  needs_reauth_at: string | null;
  retry_window_hours: number;
  paused_reason: string | null;
  paused_at: string | null;
  deliveries_pruned_through: string | null;
  max_concurrency: number | null;
  requests_per_second: number | null;
  created_at: string;
  updated_at: string;
};

type MatchedServerPurchaseJson = {
  event_id: string;
  order_id: string | null;
  checkout_id: string | null;
};

function mapDestinationJson(r: RawDestinationJson): DestinationRow {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    type: r.type,
    name: r.name,
    enabled: r.enabled,
    config: r.config ?? {},
    eventFilter: r.event_filter ?? {},
    consentCategory: r.consent_category ?? null,
    testMode: r.test_mode,
    credentialRef: r.credential_ref ?? null,
    needsReauthAt: r.needs_reauth_at ? new Date(r.needs_reauth_at) : null,
    retryWindowHours: Number(r.retry_window_hours),
    pausedReason: r.paused_reason ?? null,
    pausedAt: r.paused_at ? new Date(r.paused_at) : null,
    deliveriesPrunedThrough: r.deliveries_pruned_through ? new Date(r.deliveries_pruned_through) : null,
    maxConcurrency: r.max_concurrency === null || r.max_concurrency === undefined ? null : Number(r.max_concurrency),
    requestsPerSecond: r.requests_per_second === null || r.requests_per_second === undefined ? null : Number(r.requests_per_second),
    createdAt: new Date(r.created_at),
    updatedAt: new Date(r.updated_at),
  };
}

const trimmedPrefixedKeys = (keys: readonly string[], prefix: "iid:" | "uid:"): string[] =>
  [...new Set(keys.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).trim()).filter(Boolean))];

function browserPurchaseCorrelation(item: PreparedEvent): { orderId?: string; checkoutId?: string } | null {
  if (!isBrowserPurchase(item.values)) return null;
  const b = storedEvent(item.values.payload);
  if (restrictedReceipt(b)) return null;
  const orderId = strProp(b.properties, "order_id") ?? (item.values.eventId.startsWith("purchase_") ? item.values.eventId.slice("purchase_".length) : undefined);
  const checkoutId = strProp(b.properties, "checkout_id");
  if (!orderId && !checkoutId) return null;
  return { orderId, checkoutId };
}

/** Acquires all ingest locks in ONE SQL statement in deterministic order: source FOR KEY SHARE -> correlation locks -> erasure locks -> workspace FOR KEY SHARE. */
async function acquireIngestLocks(
  tx: Deps,
  opts: {
    readonly sourceId?: string;
    readonly workspaceId: string;
    readonly lockWorkspace: boolean;
    readonly correlationKeys: readonly string[];
    readonly erasureLockKeys: readonly string[];
    readonly sharedErasureLocks: boolean;
  },
): Promise<void> {
  const ctes: ReturnType<typeof sql>[] = [];
  let prev: string | undefined;

  if (opts.sourceId) {
    ctes.push(sql`src_lock AS MATERIALIZED (SELECT id FROM sources WHERE id = ${opts.sourceId}::uuid FOR KEY SHARE)`);
    prev = "src_lock";
  }

  const sortedCorr = [...new Set(opts.correlationKeys)].sort();
  if (sortedCorr.length > 0) {
    const first: number[] = [];
    const second: number[] = [];
    for (const key of sortedCorr) {
      const digest = createHash("sha256").update(`${opts.workspaceId}|${key}`, "utf8").digest();
      first.push(digest.readInt32BE(0));
      second.push(digest.readInt32BE(4));
    }
    const guard = prev ? sql` WHERE (SELECT count(*) FROM ${sql.raw(prev)}) >= 0` : sql``;
    ctes.push(sql`corr_locks AS MATERIALIZED (
      SELECT pg_advisory_xact_lock(key_a, key_b)
      FROM (
        SELECT key_a, key_b
        FROM unnest(${sql.param(first)}::int[], ${sql.param(second)}::int[]) WITH ORDINALITY AS c(key_a, key_b, ord)${guard}
        ORDER BY ord
      ) ordered_c
    )`);
    prev = "corr_locks";
  }

  const sortedErasure = [...new Set(opts.erasureLockKeys)].sort();
  if (sortedErasure.length > 0) {
    const lockFn = opts.sharedErasureLocks ? sql.raw("pg_advisory_xact_lock_shared") : sql.raw("pg_advisory_xact_lock");
    const guard = prev ? sql` WHERE (SELECT count(*) FROM ${sql.raw(prev)}) >= 0` : sql``;
    ctes.push(sql`erasure_locks AS MATERIALIZED (
      SELECT ${lockFn}(hashtextextended(k, 0))
      FROM (
        SELECT k
        FROM unnest(${sql.param(sortedErasure)}::text[]) WITH ORDINALITY AS e(k, ord)${guard}
        ORDER BY ord
      ) ordered_e
    )`);
    prev = "erasure_locks";
  }

  if (opts.lockWorkspace) {
    const guard = prev ? sql` AND (SELECT count(*) FROM ${sql.raw(prev)}) >= 0` : sql``;
    ctes.push(sql`ws_lock AS MATERIALIZED (SELECT id FROM workspaces WHERE id = ${opts.workspaceId}::uuid${guard} FOR KEY SHARE)`);
    prev = "ws_lock";
  }

  if (ctes.length === 0) return;
  await tx.db.execute(sql`WITH ${sql.join(ctes, sql`, `)} SELECT (SELECT count(*) FROM ${sql.raw(prev!)}) AS done`);
}

/** Post-lock MVCC-fresh read bundle: tombstones, consent withdrawals, destinations, active engine flag, matching server purchases/refunds, and (when CDP is on) mapped profile IDs in ONE SQL round-trip. */
async function loadPostLockReadBundle(
  tx: Deps,
  workspaceId: string,
  items: readonly (PreparedEvent & { blocked?: BlockedContract })[],
  knownDests?: DestinationRow[],
  resolveCdpProfiles = false,
  extraPersonKeys: readonly string[] = [],
): Promise<{
  tombstones: Set<string>;
  withdrawals: WithdrawalSnapshot;
  dests: DestinationRow[];
  hasActiveEngine: boolean;
  serverEventIds: Set<string>;
  serverOrderIds: Set<string>;
  serverCheckoutIds: Set<string>;
  resolvedProfileIds: string[];
  enrichmentPersonKeys: string[];
}> {
  const tombstoneHashSet = new Set<string>();
  for (const item of items) {
    for (const h of item.guards.tombstoneHashes) tombstoneHashSet.add(h);
    if (item.revocationUidTombstoneHashes) {
      for (const h of item.revocationUidTombstoneHashes) tombstoneHashSet.add(h);
    }
  }
  const allTombstoneHashes = [...tombstoneHashSet];
  // A withdrawal recorded under a phone's legacy bare 10-digit hash still covers a late event of that phone.
  const allPersonKeys = [...new Set(items.flatMap((item) => [...item.values.personKeys, ...item.legacyPhoneKeys]))];
  const hasObservation = items.some((item) => !item.blocked && isCommerceObservation(item.values));

  const purchaseEventIds = new Set<string>();
  const shortOrderIds = new Set<string>();
  const longOrderIds = new Set<string>();
  const shortCheckoutIds = new Set<string>();
  const longCheckoutIds = new Set<string>();
  if (hasObservation) {
    for (const item of items) {
      if (item.blocked) continue;
      const corr = browserPurchaseCorrelation(item);
      if (!corr) continue;
      if (corr.orderId) {
        purchaseEventIds.add(`purchase_${corr.orderId}`);
        if (Buffer.byteLength(corr.orderId) <= 1024) shortOrderIds.add(corr.orderId);
        else longOrderIds.add(corr.orderId);
      }
      if (corr.checkoutId) {
        if (Buffer.byteLength(corr.checkoutId) <= 1024) shortCheckoutIds.add(corr.checkoutId);
        else longCheckoutIds.add(corr.checkoutId);
      }
    }
  }

  const tombstonesExpr = allTombstoneHashes.length > 0
    ? sql`COALESCE((SELECT array_agg(person_key_hash) FROM privacy_erasure_tombstones WHERE workspace_id = ${workspaceId}::uuid AND person_key_hash = ANY(${sql.param(allTombstoneHashes)}::text[])), ARRAY[]::text[])`
    : sql`ARRAY[]::text[]`;

  let withdrawalsExpr = sql`'[]'::jsonb`;
  if (allPersonKeys.length > 0) {
    const trimmedIids = trimmedPrefixedKeys(allPersonKeys, "iid:");
    const trimmedUids = trimmedPrefixedKeys(allPersonKeys, "uid:");
    const paddedIid = trimmedIids.length > 0 ? sql` OR (person_key LIKE 'iid:%' AND btrim(substring(person_key from 5)) = ANY(${sql.param(trimmedIids)}::text[]))` : sql``;
    const paddedUid = trimmedUids.length > 0 ? sql` OR (person_key LIKE 'uid:%' AND btrim(substring(person_key from 5)) = ANY(${sql.param(trimmedUids)}::text[]))` : sql``;
    withdrawalsExpr = sql`COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'person_key', person_key,
        'scope', scope,
        'effective_at', effective_at,
        'trimmed_value', btrim(substring(person_key from 5))
      ))
      FROM consent_withdrawals
      WHERE workspace_id = ${workspaceId}::uuid
        AND (person_key = ANY(${sql.param(allPersonKeys)}::text[])${paddedIid}${paddedUid})
    ), '[]'::jsonb)`;
  }

  const destsExpr = knownDests === undefined
    ? sql`COALESCE((SELECT jsonb_agg(to_jsonb(d)) FROM destinations d WHERE d.workspace_id = ${workspaceId}::uuid), '[]'::jsonb)`
    : sql`NULL::jsonb`;

  const engineExpr = hasObservation
    ? sql`EXISTS (SELECT 1 FROM sources WHERE workspace_id = ${workspaceId}::uuid AND kind = 'engine' AND disabled_at IS NULL AND hmac_secret_sealed IS NOT NULL)`
    : sql`false`;

  const serverMatchClauses: ReturnType<typeof sql>[] = [];
  if (purchaseEventIds.size > 0) {
    serverMatchClauses.push(sql`e.event_id = ANY(${sql.param([...purchaseEventIds])}::text[])`);
  }
  if (shortOrderIds.size > 0) {
    serverMatchClauses.push(sql`(octet_length(e.payload -> 'properties' ->> 'order_id') <= 1024 AND (e.payload -> 'properties' ->> 'order_id') = ANY(${sql.param([...shortOrderIds])}::text[]))`);
  }
  if (longOrderIds.size > 0) {
    serverMatchClauses.push(sql`(e.payload -> 'properties' ->> 'order_id') = ANY(${sql.param([...longOrderIds])}::text[])`);
  }
  if (shortCheckoutIds.size > 0) {
    serverMatchClauses.push(sql`(octet_length(e.payload -> 'properties' ->> 'checkout_id') <= 1024 AND (e.payload -> 'properties' ->> 'checkout_id') = ANY(${sql.param([...shortCheckoutIds])}::text[]))`);
  }
  if (longCheckoutIds.size > 0) {
    serverMatchClauses.push(sql`(e.payload -> 'properties' ->> 'checkout_id') = ANY(${sql.param([...longCheckoutIds])}::text[])`);
  }

  const hasServerPurchaseCte = serverMatchClauses.length > 0;
  const serverPurchasesCte = hasServerPurchaseCte
    ? sql`WITH matched_server_purchases AS (
        SELECT
          e.event_id,
          e.occurred_at,
          e.payload -> 'properties' ->> 'order_id' AS order_id,
          COALESCE(NULLIF(e.payload -> 'properties' ->> 'order_id', ''), CASE WHEN e.event_id LIKE 'purchase!_%' ESCAPE '!' THEN substr(e.event_id, 10) END) AS effective_order_id,
          e.payload -> 'properties' ->> 'checkout_id' AS checkout_id,
          e.person_keys,
          e.payload -> 'traits' ->> 'phone' AS phone,
          e.payload -> 'identity' ->> 'user_id' AS user_id
        FROM events e
        WHERE e.workspace_id = ${workspaceId}::uuid
          AND e.event_name = 'purchase'
          AND e.trust >= 2
          AND (${sql.join(serverMatchClauses, sql` OR `)})
      ),
      matched_server_refunds AS (
        SELECT
          r.person_keys,
          r.payload -> 'traits' ->> 'phone' AS phone,
          r.payload -> 'identity' ->> 'user_id' AS user_id
        FROM events r
        WHERE r.workspace_id = ${workspaceId}::uuid
          AND r.event_name = 'refund'
          AND r.trust >= 2
          AND EXISTS (
            SELECT 1 FROM matched_server_purchases sp
            WHERE r.occurred_at >= sp.occurred_at
              AND sp.effective_order_id IS NOT NULL
              AND (
                (octet_length(r.payload -> 'properties' ->> 'order_id') <= 1024 AND (r.payload -> 'properties' ->> 'order_id') = sp.effective_order_id)
                OR (
                  (r.payload -> 'properties' ->> 'order_id') IS NULL
                  AND (r.payload -> 'properties' ->> 'refund_id') IS NOT NULL
                  AND r.event_id = 'refund_' || sp.effective_order_id || '_' || (r.payload -> 'properties' ->> 'refund_id')
                )
              )
          )
      ),
      enrichment_keys AS (
        SELECT DISTINCT spk.pk
        FROM (
          SELECT unnest(sp.person_keys) AS pk FROM matched_server_purchases sp
          UNION
          SELECT unnest(sr.person_keys) AS pk FROM matched_server_refunds sr
        ) spk
      ) `
    : sql``;

  const serverPurchasesExpr = hasServerPurchaseCte
    ? sql`COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'event_id', sp.event_id,
          'order_id', sp.order_id,
          'checkout_id', sp.checkout_id
        ))
        FROM matched_server_purchases sp
      ), '[]'::jsonb)`
    : sql`'[]'::jsonb`;

  const enrichmentPersonKeysExpr = hasServerPurchaseCte && resolveCdpProfiles
    ? sql`COALESCE((SELECT array_agg(pk) FROM enrichment_keys), ARRAY[]::text[])`
    : sql`ARRAY[]::text[]`;

  const enrichmentAliasesExpr = hasServerPurchaseCte && resolveCdpProfiles
    ? sql`COALESCE((
        SELECT jsonb_agg(jsonb_build_object('phone', ea.phone, 'user_id', ea.user_id))
        FROM (
          SELECT phone, user_id FROM matched_server_purchases WHERE phone IS NOT NULL OR user_id IS NOT NULL
          UNION ALL
          SELECT phone, user_id FROM matched_server_refunds WHERE phone IS NOT NULL OR user_id IS NOT NULL
        ) ea
      ), '[]'::jsonb)`
    : sql`'[]'::jsonb`;

  let resolvedProfilesExpr = sql`ARRAY[]::uuid[]`;
  if (resolveCdpProfiles) {
    const allGuardKeys = [...new Set([...items.flatMap((item) => item.guardKeys), ...extraPersonKeys])];
    const lookup = identityPairsForPostLock(allGuardKeys);
    const profUnions: ReturnType<typeof sql>[] = [];
    if (lookup.idTypes.length > 0) {
      profUnions.push(sql`
        SELECT i.profile_id
        FROM cdp_identities i
        JOIN unnest(${sql.param(lookup.idTypes)}::text[], ${sql.param(lookup.idValues)}::text[]) AS q(id_type, id_value_norm)
          ON i.id_type = q.id_type
         AND (
           i.id_value_norm = q.id_value_norm
           OR (
             i.id_type IN ('customer_id', 'external_id')
             AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             AND lower(i.id_value_norm) = lower(q.id_value_norm)
           )
         )
        WHERE i.workspace_id = ${workspaceId}::uuid
      `);
    }
    if (lookup.directProfileIds.length > 0) {
      profUnions.push(sql`
        SELECT p.profile_id
        FROM cdp_profiles p
        WHERE p.workspace_id = ${workspaceId}::uuid
          AND p.profile_id = ANY(${sql.param(lookup.directProfileIds)}::uuid[])
      `);
    }
    if (hasServerPurchaseCte) {
      profUnions.push(sql`
        SELECT i.profile_id
        FROM enrichment_keys ek
        JOIN cdp_identities i
          ON i.workspace_id = ${workspaceId}::uuid
         AND (
           (ek.pk LIKE 'em:%' AND i.id_type = 'email_hash' AND i.id_value_norm = substring(ek.pk from 4))
           OR (ek.pk LIKE 'ph:%' AND i.id_type = 'phone_hash' AND i.id_value_norm = substring(ek.pk from 4))
           OR (ek.pk LIKE 'iid:%' AND i.id_type = 'instance_id' AND i.id_value_norm = substring(ek.pk from 5))
           OR (ek.pk LIKE 'uid:%' AND i.id_type IN ('customer_id', 'external_id') AND (
             i.id_value_norm = substring(ek.pk from 5)
             OR (
               i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               AND lower(i.id_value_norm) = lower(substring(ek.pk from 5))
             )
           ))
         )
      `);
      profUnions.push(sql`
        SELECT p.profile_id
        FROM enrichment_keys ek
        JOIN cdp_profiles p
          ON p.workspace_id = ${workspaceId}::uuid
         AND ek.pk LIKE 'uid:%'
         AND substring(ek.pk from 5) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         AND p.profile_id = lower(substring(ek.pk from 5))::uuid
      `);
    }
    if (profUnions.length > 0) {
      resolvedProfilesExpr = sql`COALESCE((SELECT array_agg(DISTINCT profile_id) FROM (${sql.join(profUnions, sql` UNION `)}) rp), ARRAY[]::uuid[])`;
    }
  }

  const res = await tx.db.execute<{
    tombstones: string[] | null;
    withdrawals: WithdrawalRow[] | null;
    dests: RawDestinationJson[] | null;
    has_active_engine: boolean;
    server_purchases: MatchedServerPurchaseJson[] | null;
    resolved_profiles: string[] | null;
    enrichment_person_keys: string[] | null;
    enrichment_aliases: Array<{ phone: string | null; user_id: string | null }> | null;
  }>(sql`
    ${serverPurchasesCte}SELECT
      ${tombstonesExpr} AS tombstones,
      ${withdrawalsExpr} AS withdrawals,
      ${destsExpr} AS dests,
      ${engineExpr} AS has_active_engine,
      ${serverPurchasesExpr} AS server_purchases,
      ${resolvedProfilesExpr} AS resolved_profiles,
      ${enrichmentPersonKeysExpr} AS enrichment_person_keys,
      ${enrichmentAliasesExpr} AS enrichment_aliases
  `);
  const row = res.rows[0]!;
  const withdrawals = new WithdrawalSnapshot();
  for (const w of row.withdrawals ?? []) withdrawals.set(w);
  const serverEventIds = new Set<string>();
  const serverOrderIds = new Set<string>();
  const serverCheckoutIds = new Set<string>();
  for (const sp of row.server_purchases ?? []) {
    serverEventIds.add(sp.event_id);
    if (sp.order_id) serverOrderIds.add(sp.order_id);
    if (sp.checkout_id) serverCheckoutIds.add(sp.checkout_id);
  }
  // Expand matched server purchase/refund phone traits and Shopify customer IDs using the EXACT same
  // legacyPhonePersonKeys + shopifyCustomerPersonKeys helpers that `cdp/bridge.ts` uses during projection,
  // so every profile reachable via legacy phone or Shopify aliases is pre-locked strictly before DML.
  const baseEnrichmentKeys = (row.enrichment_person_keys ?? []).map(String);
  const derivedAliasKeys = new Set<string>();
  for (const alias of row.enrichment_aliases ?? []) {
    if (alias.phone) {
      for (const pk of legacyPhonePersonKeys(alias.phone)) derivedAliasKeys.add(pk);
    }
    if (alias.user_id) {
      for (const pk of shopifyCustomerPersonKeys({ identity: { user_id: alias.user_id, instance_id: null, session_id: null } })) {
        derivedAliasKeys.add(pk);
      }
    }
  }
  const enrichmentPersonKeys = [...new Set([...baseEnrichmentKeys, ...derivedAliasKeys])];
  const resolvedProfileIdSet = new Set<string>((row.resolved_profiles ?? []).map((id) => canonicalUuid(String(id))));
  if (resolveCdpProfiles && derivedAliasKeys.size > 0) {
    for (const pid of await resolveBatchCdpProfileIds(tx, workspaceId, [...derivedAliasKeys])) {
      resolvedProfileIdSet.add(canonicalUuid(pid));
    }
  }
  return {
    tombstones: new Set(row.tombstones ?? []),
    withdrawals,
    dests: knownDests ?? (row.dests ?? []).map(mapDestinationJson),
    hasActiveEngine: Boolean(row.has_active_engine),
    serverEventIds,
    serverOrderIds,
    serverCheckoutIds,
    resolvedProfileIds: [...resolvedProfileIdSet],
    enrichmentPersonKeys,
  };
}

async function storePreparedBatch(
  tx: Deps,
  source: SourceRow,
  items: readonly (PreparedEvent & { blocked?: BlockedContract })[],
  opts: BatchIngestOptions = {},
): Promise<IngestResult[]> {
  const hasWithdrawal = items.some(({ values }) => values.consentStated && values.consentScope !== "marketing");
  const lockWorkspace = items.some(({ values }) => MONEY_EVENT_NAMES.includes(values.eventName));
  const cdpTwoPhase = !opts.prelocked && !opts.skipCdpProjection && tx.cdpEnabled;
  const extraPersonKeys = opts.extraPersonKeys ?? [];
  const extraProfileIds = opts.extraProfileIds ?? [];
  let lockedProfileIds = new Set<string>(opts.lockedProfileIds ?? []);
  let guardProfileIds: string[] = [];
  let stage1Locks: string[] = [];
  if (!opts.prelocked) {
    const extraKeyLocks = extraPersonKeys.length > 0 ? erasureGuardsForKeys(source.workspaceId, extraPersonKeys).lockKeys : [];
    const rawLocks = [...items.flatMap((item) => item.guards.lockKeys), ...extraKeyLocks];
    if (cdpTwoPhase) {
      const split = splitProfileLocks(source.workspaceId, rawLocks);
      stage1Locks = split.nonProfileLocks;
      guardProfileIds = split.profileIds;
    } else {
      stage1Locks = rawLocks;
    }
  }
  const stage1LockSet = new Set(stage1Locks);
  // Level 1 (source) -> Level 2 (correlation) -> Level 3a (group:* + key:*) [-> Level 4 workspace if non-CDP].
  await acquireIngestLocks(tx, {
    sourceId: opts.lockSource ? source.id : undefined,
    workspaceId: source.workspaceId,
    lockWorkspace: cdpTwoPhase ? false : lockWorkspace,
    correlationKeys: opts.correlationKeys ?? [],
    erasureLockKeys: stage1Locks,
    sharedErasureLocks: !tx.cdpEnabled && !hasWithdrawal,
  });

  const { tombstones, withdrawals, dests, hasActiveEngine, serverEventIds, serverOrderIds, serverCheckoutIds, resolvedProfileIds, enrichmentPersonKeys } =
    await loadPostLockReadBundle(tx, source.workspaceId, items, opts.dests, cdpTwoPhase, extraPersonKeys);

  if (source.kind === "pixel" && dests.some(d =>
    d.eventFilter.rehearsal === "website" && d.eventFilter.source_ids?.includes(source.id)) &&
    (source.environment !== "test" || !await isIsolatedTestWorkspace(tx, source.workspaceId, dests))) {
    return items.map(({ values }) => ({
      event_id: values.eventId, status: "rejected", issues: [{ path: "source", message: "Use an isolated test workspace." }],
    }));
  }

  if (cdpTwoPhase) {
    // If late browser-purchase enrichment matched an existing server purchase or refund carrying person keys not yet
    // locked at Level 3a, abort before taking Level 3b or row locks and retry from Level 1 with the full sorted key set.
    const missingEnrichmentKeys = enrichmentPersonKeys.filter((pk) => {
      const { nonProfileLocks } = splitProfileLocks(source.workspaceId, erasureGuardsForKeys(source.workspaceId, [pk]).lockKeys);
      return nonProfileLocks.some((lk) => !stage1LockSet.has(lk));
    });
    if (missingEnrichmentKeys.length > 0) {
      throw new IngestLockScopeChangedError(missingEnrichmentKeys, resolvedProfileIds);
    }

    // Level 3b (ALL profile:* in ONE sorted pass) -> Level 4 (workspace FOR KEY SHARE), strictly before INSERT INTO events.
    const allProfileIds = [...new Set([...guardProfileIds, ...extraProfileIds, ...resolvedProfileIds])];
    if (allProfileIds.length > 0 || lockWorkspace) {
      await acquireIngestLocks(tx, {
        workspaceId: source.workspaceId,
        lockWorkspace,
        correlationKeys: [],
        erasureLockKeys: allProfileIds.map((id) => profileLockKey(source.workspaceId, id)),
        sharedErasureLocks: false,
      });
    }
    lockedProfileIds = new Set(allProfileIds);

    // Revalidate existing profile closure after acquiring Level 3b locks when late enrichment is active so no newly
    // resolved existing purchase/refund profile can ever be locked after `events` row locks.
    if (serverEventIds.size > 0 || serverOrderIds.size > 0 || serverCheckoutIds.size > 0) {
      const allKeys = [...new Set([...items.flatMap((item) => item.guardKeys), ...extraPersonKeys, ...enrichmentPersonKeys])];
      const rechecked = await resolveBatchCdpProfileIds(tx, source.workspaceId, allKeys);
      const newlyAppeared = rechecked.filter((pid) => !lockedProfileIds.has(pid));
      if (newlyAppeared.length > 0) {
        throw new IngestLockScopeChangedError(enrichmentPersonKeys, [...allProfileIds, ...newlyAppeared]);
      }
    }
  }
  const batch = prepareBatchCdpProjection(tx, source.workspaceId, lockedProfileIds);

  const admitMetric = source.metricCapture
    ? await metricAdmission(tx, source.workspaceId, source.metricCapture, items.map(item => item.values.eventId))
    : undefined;
  const out: IngestResult[] = new Array<IngestResult>(items.length);
  const nowMs = nowOf(tx).getTime();

  type PendingSliceItem = {
    index: number;
    item: PreparedEvent;
    isWithdrawal: boolean;
    wKeys: string[];
  };
  const pending: PendingSliceItem[] = [];
  const pendingByKey = new Map<string, { isWithdrawal: boolean; scope: ConsentScope; maxAtMs: number }>();

  const flush = async () => {
    if (pending.length === 0) return;
    const now = nowOf(tx);
    const nowIso = now.toISOString();

    const seenEventIds = new Set<string>();
    const uniquePending: PendingSliceItem[] = [];
    for (const entry of pending) {
      const eid = entry.item.values.eventId;
      if (seenEventIds.has(eid)) {
        out[entry.index] = { event_id: eid, status: "duplicate" };
      } else {
        seenEventIds.add(eid);
        uniquePending.push(entry);
      }
    }

    const toPlan: EventToPlan[] = new Array(uniquePending.length);
    const withdrawnPerEntry: (ConsentScope | null)[] = new Array(uniquePending.length);
    const pairedShopPerEntry: (boolean | undefined)[] = new Array(uniquePending.length);
    for (let i = 0; i < uniquePending.length; i++) {
      const { item } = uniquePending[i]!;
      // Capture pre-existing withdrawal coverage BEFORE applying this slice's withdrawals
      // so monotonic same-person events preserve exact sequential routing error reasons.
      const withdrawn = withdrawals.forEvent([...item.values.personKeys, ...item.legacyPhoneKeys], item.values.occurredAt) ?? null;
      const pairedShop = isCommerceObservation(item.values) ? hasActiveEngine : undefined;
      withdrawnPerEntry[i] = withdrawn;
      pairedShopPerEntry[i] = pairedShop;
      toPlan[i] = {
        sourceId: item.values.sourceId,
        eventId: item.values.eventId,
        trust: item.values.trust,
        personKeys: item.values.personKeys,
        payload: item.values.payload,
        withdrawn,
        pairedShop,
        preGated: { scope: item.values.consentScope, event: storedEvent(item.values.payload) },
      };
    }

    const planned = planBatchDeliveries(tx, toPlan, dests, now);

    const eventsInput = uniquePending
      .map(({ item }) => ({
        event_id: item.values.eventId,
        event_name: item.values.eventName,
        type: item.values.type,
        occurred_at: item.values.occurredAt.toISOString(),
        trust: item.values.trust,
        consent_scope: item.values.consentScope,
        consent_stated: item.values.consentStated,
        payload: item.values.payload,
        person_keys: item.values.personKeys,
      }))
      .sort((a, b) => (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0));
    const eventsJson = JSON.stringify(eventsInput);

    type InsertedEvent = { id: string; event_id: string; queued?: string[] | null };
    let insertedRows: InsertedEvent[];
    if (planned.deliveries.length > 0) {
      const deliveriesInput = planned.deliveries
        .map((d) => ({
          destination_id: d.destinationId,
          event_id: d.eventId,
          status: d.status,
          trust: d.trust,
          match_inputs: d.matchInputs,
          ordering_key: d.orderingKey,
          last_error: d.lastError,
        }))
        .sort((a, b) =>
          a.destination_id < b.destination_id
            ? -1
            : a.destination_id > b.destination_id
              ? 1
              : a.event_id < b.event_id
                ? -1
                : a.event_id > b.event_id
                  ? 1
                  : 0,
        );
      const deliveriesJson = JSON.stringify(deliveriesInput);
      const res = await tx.db.execute<InsertedEvent>(sql`
        WITH inserted_events AS (
          INSERT INTO events (
            workspace_id, source_id, event_id, event_name, type,
            occurred_at, received_at, trust, consent_scope, consent_stated, payload, person_keys
          )
          SELECT
            ${source.workspaceId}::uuid,
            ${source.id}::uuid,
            e.event_id,
            e.event_name,
            e.type,
            e.occurred_at,
            ${nowIso}::timestamptz,
            e.trust,
            e.consent_scope,
            e.consent_stated,
            e.payload,
            e.person_keys
          FROM jsonb_to_recordset(${eventsJson}::jsonb) AS e(
            event_id text,
            event_name text,
            type text,
            occurred_at timestamptz,
            trust smallint,
            consent_scope text,
            consent_stated boolean,
            payload jsonb,
            person_keys text[]
          )
          ORDER BY e.event_id
          ON CONFLICT (source_id, event_id) DO NOTHING
          RETURNING id, event_id
        ),
        upserted_deliveries AS (
          INSERT INTO deliveries (
            workspace_id, destination_id, event_row_id, event_id, status, trust,
            match_inputs, ordering_key, last_error, next_attempt_at, created_at, updated_at
          )
          SELECT
            ${source.workspaceId}::uuid,
            d.destination_id,
            ie.id,
            d.event_id,
            d.status,
            d.trust,
            d.match_inputs,
            d.ordering_key,
            d.last_error,
            ${nowIso}::timestamptz,
            ${nowIso}::timestamptz,
            ${nowIso}::timestamptz
          FROM jsonb_to_recordset(${deliveriesJson}::jsonb) AS d(
            destination_id uuid,
            event_id text,
            status text,
            trust smallint,
            match_inputs text[],
            ordering_key text,
            last_error text
          )
          JOIN inserted_events ie ON ie.event_id = d.event_id
          ORDER BY d.destination_id, d.event_id
          ON CONFLICT (destination_id, event_id) DO UPDATE SET
            event_row_id = excluded.event_row_id,
            status = excluded.status,
            trust = excluded.trust,
            match_inputs = excluded.match_inputs,
            ordering_key = excluded.ordering_key,
            last_error = excluded.last_error,
            attempts = 0,
            isolate = false,
            lease_token = null,
            locked_until = null,
            send_started_at = null,
            next_attempt_at = excluded.next_attempt_at,
            updated_at = excluded.updated_at,
            delivered_at = null,
            last_error_class = null
          WHERE (deliveries.status <> 'blocked_consent' OR deliveries.send_started_at IS NULL)
            AND ((
              deliveries.trust < excluded.trust
              AND (
                deliveries.status IN ('skipped', 'blocked_consent')
                OR (deliveries.status = 'pending' AND excluded.status IN ('pending', 'blocked_consent'))
              )
            ) OR (
              deliveries.trust <= excluded.trust
              AND deliveries.status = 'blocked_consent'
              AND excluded.status = 'pending'
            ))
          RETURNING id, workspace_id, destination_id, event_id, status, last_error, updated_at
        ),
        logged AS (
          INSERT INTO delivery_log (
            workspace_id, destination_id, delivery_id, event_id, attempt, outcome, error, created_at
          )
          SELECT workspace_id, destination_id, id, event_id, 0, status, last_error, updated_at
          FROM upserted_deliveries
          WHERE status = 'blocked_consent' OR (status = 'skipped' AND ${tx.logSkippedDeliveries !== false}::boolean)
        )
        SELECT ie.id, ie.event_id, q.queued FROM inserted_events ie
        LEFT JOIN (
          SELECT event_id, array_agg(destination_id) AS queued
          FROM upserted_deliveries WHERE status = 'pending' GROUP BY event_id
        ) q USING (event_id)
      `);
      insertedRows = res.rows;
    } else {
      const res = await tx.db.execute<{ id: string; event_id: string }>(sql`
        INSERT INTO events (
          workspace_id, source_id, event_id, event_name, type,
          occurred_at, received_at, trust, consent_scope, consent_stated, payload, person_keys
        )
        SELECT
          ${source.workspaceId}::uuid,
          ${source.id}::uuid,
          e.event_id,
          e.event_name,
          e.type,
          e.occurred_at,
          ${nowIso}::timestamptz,
          e.trust,
          e.consent_scope,
          e.consent_stated,
          e.payload,
          e.person_keys
        FROM jsonb_to_recordset(${eventsJson}::jsonb) AS e(
          event_id text,
          event_name text,
          type text,
          occurred_at timestamptz,
          trust smallint,
          consent_scope text,
          consent_stated boolean,
          payload jsonb,
          person_keys text[]
        )
        ORDER BY e.event_id
        ON CONFLICT (source_id, event_id) DO NOTHING
        RETURNING id, event_id
      `);
      insertedRows = res.rows;
    }

    const insertedByEventId = new Map<string, InsertedEvent>();
    for (const r of insertedRows) insertedByEventId.set(r.event_id, r);

    const needCdp = tx.cdpEnabled && !opts.skipCdpProjection;
    const withdrawalsToRecord: WithdrawalEntry[] = [];
    const cohortRevokeKeys = new Set<string>();
    const acceptedForCdp: {
      row: EventRow;
      withdrawn: ConsentScope | null;
      poison?: PoisonIdentity;
      pairedShop?: boolean;
      revocationKeys?: readonly string[];
    }[] = [];

    for (let i = 0; i < uniquePending.length; i++) {
      const { index, item, isWithdrawal, wKeys } = uniquePending[i]!;
      const id = item.values.eventId;
      const inserted = insertedByEventId.get(id);
      if (!inserted) {
        out[index] = { event_id: id, status: "duplicate" };
        continue;
      }
      const routed = routeReceipt(planned.routed[i]!, inserted.queued ? new Set(inserted.queued) : undefined);
      out[index] = { event_id: id, status: "accepted", consent_scope: item.values.consentScope, routed };
      if (isWithdrawal && wKeys.length > 0) {
        withdrawalsToRecord.push({ keys: wKeys, scope: item.values.consentScope, at: item.values.occurredAt });
        if (tx.cdpEnabled && item.values.occurredAt.getTime() <= nowMs) {
          for (const k of wKeys) cohortRevokeKeys.add(k);
        }
      }
      if (needCdp) {
        const row: EventRow = { id: inserted.id, ...item.values, receivedAt: now };
        acceptedForCdp.push({
          row,
          withdrawn: withdrawnPerEntry[i]!,
          poison: item.poison,
          pairedShop: pairedShopPerEntry[i],
          revocationKeys: item.revocationKeys,
        });
      }
    }

    if (withdrawalsToRecord.length > 0) {
      await recordWithdrawalsBatch(tx, source.workspaceId, withdrawalsToRecord, dests, withdrawals);
      if (cohortRevokeKeys.size > 0) {
        await revokeCohorts(tx, source.workspaceId, await resolveBatchCdpProfileIds(tx, source.workspaceId, [...cohortRevokeKeys]));
      }
    }
    if (needCdp && acceptedForCdp.length > 0) {
      await projectEventsToCdpAndJourneys(tx, source.workspaceId, acceptedForCdp, batch, source.userIdKind, source.kind, source.metricCapture?.backfill);
    }
    pending.length = 0;
    pendingByKey.clear();
  };

  for (const [index, item] of items.entries()) {
    const { eventId, consentStated, consentScope, eventName, type, occurredAt } = item.values;
    if (item.guards.tombstoneHashes.some((hash) => tombstones.has(hash))) {
      out[index] = erasedEvent(item.blocked?.event_id ?? eventId);
      continue;
    }
    const isWithdrawal = consentStated && consentScope !== "marketing";
    if (item.blocked) {
      if (isWithdrawal) {
        await flush();
        await applyBlockedWithdrawal(tx, item, item.blocked, dests, withdrawals, tombstones);
      }
      out[index] = item.blocked;
      continue;
    }
    const metric = admitMetric?.(eventId);
    if (metric === "conflict") {
      out[index] = { event_id: eventId, status: "rejected", issues: [{ path: "customer_id", message: "customer identity cannot be resolved safely" }] };
      continue;
    }
    if (metric === "duplicate") {
      out[index] = { event_id: eventId, status: "duplicate" };
      continue;
    }
    if (item.values.trust >= 2 && item.values.eventName === "purchase") {
      serverEventIds.add(item.values.eventId);
      const p = storedEvent(item.values.payload);
      const oid = strProp(p.properties, "order_id");
      const cid = strProp(p.properties, "checkout_id");
      if (oid) serverOrderIds.add(oid);
      if (cid) serverCheckoutIds.add(cid);
    }
    const corr = browserPurchaseCorrelation(item);
    const needsLateEnrichment = corr !== null && (
      (corr.orderId !== undefined && (serverEventIds.has(`purchase_${corr.orderId}`) || serverOrderIds.has(corr.orderId)))
      || (corr.checkoutId !== undefined && serverCheckoutIds.has(corr.checkoutId))
    );
    const occurredAtMs = occurredAt.getTime();
    if (needsLateEnrichment || (isWithdrawal && (eventName === "consent_updated" || type === "alias"))) {
      await flush();
      const [row] = await insertEvents(tx, [item]);
      out[index] = row
        ? await finishEvent(tx, source, item, row, dests, withdrawals, batch, opts.skipCdpProjection, tombstones, hasActiveEngine, !needsLateEnrichment)
        : { event_id: eventId, status: "duplicate" };
      continue;
    }
    const wKeys = isWithdrawal ? withdrawalKeysFor(item, tombstones) : [];
    const trackedKeys = isWithdrawal && wKeys.length > item.values.personKeys.length ? wKeys : item.values.personKeys;
    let needsBarrier = false;
    for (const rawKey of trackedKeys) {
      const prev = pendingByKey.get(normalizedWithdrawalKey(rawKey));
      if (!prev) continue;
      if (
        prev.isWithdrawal !== isWithdrawal ||
        (isWithdrawal && (prev.scope !== consentScope || occurredAtMs < prev.maxAtMs || occurredAtMs > nowMs || prev.maxAtMs > nowMs))
      ) {
        needsBarrier = true;
        break;
      }
    }
    if (needsBarrier) await flush();
    for (const rawKey of trackedKeys) {
      const nk = normalizedWithdrawalKey(rawKey);
      const prev = pendingByKey.get(nk);
      if (!prev) {
        pendingByKey.set(nk, { isWithdrawal, scope: consentScope, maxAtMs: occurredAtMs });
      } else if (occurredAtMs > prev.maxAtMs) {
        prev.maxAtMs = occurredAtMs;
      }
    }
    pending.push({ index, item, isWithdrawal, wKeys });
  }
  await flush();
  return out;
}

export async function storeAndRouteBatchIn(
  deps: Deps,
  source: SourceRow,
  items: readonly BatchIngestItem[],
  opts: BatchIngestOptions = {},
): Promise<IngestResult[]> {
  if (items.length === 0) return [];
  const run = async (): Promise<IngestResult[]> => {
    const tx = withProfileScope(deps, source);
    const prepared = items.map(({ event, stated, raw, blocked }) => ({
      ...prepareEvent(tx, source, event, stated ?? false, raw),
      blocked,
    }));
    return storePreparedBatch(tx, source, prepared, opts);
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(source.workspaceId, run);
}

function restrictedReceipt(event: ArchwayEvent): boolean {
  return Object.entries(event.integrations ?? {}).some(([key, value]) => key !== "salesforce" && !value);
}

/**
 * A server event that carries no consent or browser context borrows timely evidence from the same workspace:
 *  - `purchase`: matches browser events by event_id, order_id, or checkout_id inside [-24h, +5m] of the verified order timestamp (never future grants, and honoring consent withdrawals).
 *  - `refund`: inherits order consent, identity, traits, and browser context from the stored verified `purchase` of the same order_id (re-checked against withdrawals).
 */
export async function inheritFromBrowser(deps: Deps, source: SourceRow, event: ArchwayEvent, ownConsent: boolean): Promise<ArchwayEvent> {
  const run = async (): Promise<ArchwayEvent> => {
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
    if (restrictedReceipt(p)) return event;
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
  // A Shopify store's pixel key is public and order IDs can be guessed. A pixel event counts for an order only if it
  // carries the order's own checkout token, which only that checkout knows, and arrived near it by the server's clock.
  let fromPixel: SQL | undefined;
  let sameOrder: SQL | undefined;
  if (source.name === SHOPIFY_SHELL_SOURCE_NAME && event.event_name === "purchase") {
    const [pixel] = await deps.db.select({ id: sources.id }).from(sources)
      .where(and(eq(sources.workspaceId, source.workspaceId), eq(sources.name, SHOPIFY_PIXEL_SOURCE_NAME)));
    const proven = pixel && checkoutId ? and(
      eq(events.sourceId, pixel.id),
      matchesCommerceId("checkout_id", checkoutId),
      gte(events.receivedAt, new Date(nowOf(deps).getTime() - SHOPIFY_ORDER_PIXEL_MAX_GAP_MS)),
    ) : undefined;
    fromPixel = pixel ? or(ne(events.sourceId, pixel.id), proven) : undefined;
    // A proven event is this order's own whenever it happened: a late payment must not lose the shopper's choice.
    sameOrder = proven ? and(proven, eq(events.eventId, event.event_id)) : undefined;
  }
  const matchClauses = [eq(events.eventId, event.event_id)];
  if (orderId) matchClauses.push(matchesCommerceId("order_id", orderId));
  if (checkoutId) matchClauses.push(matchesCommerceId("checkout_id", checkoutId));

  const compatibleBrowserForServer = (candPayload: ArchwayEvent): boolean => {
    if (restrictedReceipt(candPayload) || METRIC_EVENT_ID.test(candPayload.event_id)) return false;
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
      // Custom metric properties may mention the order. Exclude them before LIMIT so they cannot
      // supply checkout identity or consent, or displace legitimate browser receipts.
      sql`${events.eventId} !~ ${METRIC_EVENT_ID.source}`,
      fromPixel,
      or(and(gte(events.occurredAt, windowFrom), lte(events.occurredAt, windowTo), or(...matchClauses)), sameOrder),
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
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(source.workspaceId, run);
}

async function enrichServerPurchaseFromLateBrowser(
  tx: Deps, source: SourceRow, browserRow: EventRow, browserStated: boolean, dests?: DestinationRow[], batch?: BatchCdpProjection,
): Promise<void> {
  const b = storedEvent(browserRow.payload);
  if (restrictedReceipt(b)) return;
  const orderId = strProp(b.properties, "order_id") ?? (browserRow.eventId.startsWith("purchase_") ? browserRow.eventId.slice("purchase_".length) : undefined);
  const checkoutId = strProp(b.properties, "checkout_id");
  if (!orderId && !checkoutId) return;

  const serverMatches = [];
  if (orderId) {
    serverMatches.push(eq(events.eventId, `purchase_${orderId}`));
    serverMatches.push(matchesCommerceId("order_id", orderId));
  }
  if (checkoutId) serverMatches.push(matchesCommerceId("checkout_id", checkoutId));

  // Enrichment never changes event keys. Replay can hold KEY SHARE while
  // waiting for this transaction's first delivery of the same purchase.
  const [serverRow] = await tx.db.select().from(events)
    .where(and(eq(events.workspaceId, source.workspaceId), eq(events.eventName, "purchase"), gte(events.trust, 2), or(...serverMatches)))
    .orderBy(desc(events.occurredAt))
    .limit(1)
    .for("no key update");
  if (!serverRow) return;

  const fromPixel = source.name === SHOPIFY_PIXEL_SOURCE_NAME;
  // The same rule as `inheritFromBrowser`: without the order's own checkout token, a pixel event adds nothing to it.
  if (fromPixel) {
    const proven = checkoutId && serverRow.checkoutRef && orderRefs(tx, source.workspaceId, "checkout", checkoutId).includes(serverRow.checkoutRef);
    if (!proven || browserRow.receivedAt.getTime() - serverRow.receivedAt.getTime() > SHOPIFY_ORDER_PIXEL_MAX_GAP_MS) return;
  }
  const diffMs = browserRow.occurredAt.getTime() - serverRow.occurredAt.getTime();
  const sameOrder = fromPixel && serverRow.eventId === browserRow.eventId;
  if (!sameOrder && (diffMs < -TIMELY_BROWSER_BEFORE_MS || diffMs > TIMELY_BROWSER_AFTER_MS)) return;

  const s = storedEvent(serverRow.payload);
  if (restrictedReceipt(s)) return;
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
  // The order's source decides what the merged order may hold, whichever browser source completed it.
  const [owner] = await tx.db.select({ name: sources.name }).from(sources).where(eq(sources.id, serverRow.sourceId));
  const gatedMerged = restrictShopifyAppEvent(owner?.name ?? "", applyConsentGate(merged, nextScope), nextScope);
  const mergedKeys = [...new Set([...serverRow.personKeys, ...personKeys(gatedMerged)])];
  const [updated] = await tx.db.update(events)
    .set({ consentScope: nextScope, payload: gatedMerged as unknown as Record<string, unknown>, personKeys: mergedKeys, checkoutRef: null })
    .where(eq(events.id, serverRow.id))
    .returning();
  if (!updated) return;
  await routeEvent(tx, updated, dests, { allowSkippedUpgrade: true });
  await projectEventToCdpAndJourneys(tx, updated, { batch });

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
    .orderBy(events.id)
    .for("no key update");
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
    const gatedRefund = restrictShopifyAppEvent(owner?.name ?? "", applyConsentGate(mergedRefund, refScope), refScope);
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
  deps: Deps,
  source: SourceRow,
  incoming: readonly ParsedIngress[],
  plan: TrackingPlan | undefined,
  receivedAt: Date,
  seedLocks: { extraPersonKeys?: readonly string[]; extraProfileIds?: readonly string[] } = {},
): Promise<IngestResult[]> {
  const tx = withProfileScope(deps, source);
  const lockSource = source.kind === "pixel" || source.kind === "http";
  let items: readonly (ParsedIngress & { blocked?: BlockedContract; correction?: CorrectionKey })[];
  let sourceLocked = false;
  if (plan) {
    // A handoff locks only its affected source. Concurrent captures share this lock through outbox insertion.
    if (lockSource) {
      await tx.db.select({ id: sources.id }).from(sources).where(eq(sources.id, source.id)).for("key share");
      sourceLocked = true;
    }
    items = await enforceTrackingPlan(tx, source, plan, incoming, receivedAt);
  } else {
    items = incoming;
  }
  const correlationKeys = items.flatMap(({ event, blocked }) => blocked ? [] : correlationKeysFor(event, tx, source.workspaceId));
  if (source.metricCapture) correlationKeys.push(...items.map(({ event }) => event.event_id));
  const prepared = items.map(({ event, stated, raw, blocked }) => {
    // This is server routing metadata. A tracking plan may strip unlisted producer properties.
    const scoped = source.metricCapture?.backfill ? { ...event, properties: { ...event.properties, backfill: true } } : event;
    return { ...prepareEvent(tx, source, scoped, stated, raw), blocked };
  });
  const results = await storePreparedBatch(tx, source, prepared, {
    lockSource: lockSource && !sourceLocked,
    correlationKeys,
    extraPersonKeys: seedLocks.extraPersonKeys,
    extraProfileIds: seedLocks.extraProfileIds,
  });
  await resolveCorrections(tx, source, plan, items, results, receivedAt);
  return results;
}

async function runIngressBatchTx(
  deps: Deps,
  source: SourceRow,
  incoming: readonly ParsedIngress[],
  plan: TrackingPlan | undefined,
  receivedAt: Date,
): Promise<IngestResult[]> {
  const extraPersonKeys = new Set<string>();
  const extraProfileIds = new Set<string>();
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const store = (tx: Deps) => storeIngressBatch(tx, source, incoming, plan, receivedAt, {
        extraPersonKeys: [...extraPersonKeys],
        extraProfileIds: [...extraProfileIds],
      });
      if (source.metricCapture?.backfill && deps.cdpEnabled) {
        // Compiled audience SQL and Drizzle writes must share one scoped transaction and commit together.
        const result = await withScopedClient(deps.db, { kind: "workspace", workspaceId: source.workspaceId },
          client => store({ ...deps, db: drizzle(client) as unknown as Db }));
        invalidateProfileDecisionCache(source.workspaceId, { settle: false });
        return result;
      }
      return await inTransaction(deps, store);
    } catch (err) {
      if (err instanceof IngestLockScopeChangedError && attempt < 4) {
        for (const k of err.extraPersonKeys) extraPersonKeys.add(k);
        for (const p of err.extraProfileIds) extraProfileIds.add(p);
        continue;
      }
      throw err;
    }
  }
  throw new Error("ingest lock scope did not stabilize");
}

/** The consent a batch states, as events are parsed with it. `invalid` when it cannot be read or stored. */
export function normalizeBatchConsent(batchConsent: unknown): ConsentBlock | undefined | "invalid" {
  if (batchConsent === undefined) return undefined;
  const candidate = consentFromCategories(batchConsent);
  const parsedBatch = candidate ? ConsentBlock.safeParse(candidate) : undefined;
  return !parsedBatch?.success || firstUnstorable(parsedBatch.data) ? "invalid" : candidate;
}

export async function ingestRaw(
  deps: Deps,
  source: SourceRow,
  raw: unknown[],
  meta: RequestMeta,
  batchConsent?: unknown,
  preloadedPlan?: PreloadedTrackingPlan,
): Promise<IngestResult[]> {
  return runWithWorkspaceScope(source.workspaceId, async () => {
  const results: IngestResult[] = new Array<IngestResult>(raw.length);
  const todo: (ParsedIngress & { at: number })[] = [];
  const normalizedBatchConsent = normalizeBatchConsent(batchConsent);
  if (normalizedBatchConsent === "invalid") {
    return raw.map((item) => {
      const rec = item as { event_id?: unknown; messageId?: unknown } | null | undefined;
      const id = typeof rec?.event_id === "string" ? rec.event_id : typeof rec?.messageId === "string" ? rec.messageId : null;
      return { event_id: id, status: "rejected", issues: [{ path: "consent", message: "invalid batch consent" }] };
    });
  }
  const baseDefaults = defaultsFor(source, meta, deps);
  const parseDefaults = normalizedBatchConsent ? { ...baseDefaults, batchConsent: normalizedBatchConsent } : baseDefaults;
  for (const [at, item] of raw.entries()) {
    const parsed = parseEvent(item, parseDefaults);
    const rec = item as { event_id?: unknown; messageId?: unknown } | null | undefined;
    const id = typeof rec?.event_id === "string" ? rec.event_id : typeof rec?.messageId === "string" ? rec.messageId : null;
    const refused = parsed.ok && source.name === SHOPIFY_PIXEL_SOURCE_NAME ? pixelRefusal(item, parsed.event) : null;
    if (!parsed.ok) results[at] = { event_id: id, status: "rejected", issues: parsed.issues };
    else if (refused) results[at] = { event_id: id, status: "rejected", issues: [refused] };
    else {
      const event = source.kind === "pixel" && parsed.event.source !== "web" && parsed.event.source !== "ios" && parsed.event.source !== "android"
        ? { ...parsed.event, source: "web" as const }
        : parsed.event;
      todo.push({ at, event, stated: !source.metricCapture?.backfill && (hasStatedConsent(item) || normalizedBatchConsent !== undefined), raw: item });
    }
  }
  if (todo.length === 0) return results;
  const plan = preloadedPlan?.loaded
    ? (preloadedPlan.raw ? parseActiveTrackingPlanRow(preloadedPlan.raw) : undefined)
    : await activeTrackingPlan(deps, source.workspaceId);
  const receivedAt = nowOf(deps);
  let stored: IngestResult[] | undefined;
  try {
    stored = await runIngressBatchTx(deps, source, todo, plan, receivedAt);
  } catch (e) {
    if (isTransient(e) || todo.length === 1 || source.metricCapture?.backfill) throw e;
    deps.log?.({ level: "warn", msg: "batch could not be stored as one; storing its events one by one", events: todo.length, ...errorFacts(e) });
  }
  if (stored) {
    for (const [i, { at }] of todo.entries()) results[at] = stored[i]!;
    if (!source.metricCapture?.backfill) await triggerRealtimeAfterIngest(withProfileScope(deps, source), source, results);
    return results;
  }
  const failed: number[] = [];
  let firstError: unknown;
  for (const item of todo) {
    try {
      const [saved] = await runIngressBatchTx(deps, source, [item], plan, receivedAt);
      results[item.at] = saved!;
    } catch (e) {
      if (isTransient(e)) throw e;
      firstError ??= e;
      failed.push(item.at);
    }
  }
  if (failed.length === todo.length) throw firstError;
  for (const at of failed) results[at] = { event_id: todo.find((x) => x.at === at)!.event.event_id, status: "rejected", issues: [{ path: "", message: "the event could not be stored" }] };
  if (!source.metricCapture?.backfill) await triggerRealtimeAfterIngest(withProfileScope(deps, source), source, results);
  return results;
  });
}
