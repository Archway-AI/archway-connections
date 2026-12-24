// Attribution facts of a paid order: its visitor id, touches and click ids, read from the order's cart attributes (sources/cart-attributes.ts), for ad credit only.
// They never enter the order's event, its deliveries, a destination or a copy in ClickHouse or the CDP.
//
// Three sets that only grow, and one read path that decides at read time (migration 0023):
//   order_attribution    one fact for each paid order, from the first signed copy only. It holds the stated scope, the values and the hashes of every key that copy named.
//   attribution_refusals what a shopper refused or withdrew, and the closures that the system writes for one order. A refusal belongs to the message that stated it, and its first write wins.
//   attribution_links    which keys a message named together with an order or a checkout: an anchor (the hash of an order or checkout) and a key (the hash of anything else the message names),
//                        one row for each link for each day (UTC) on which a message stated it, so that a link stated again on a later day is kept as long as that message is retained.
//   order_attribution_readable   a fact minus every refusal and every erasure tombstone that matches what the fact reaches: its own keys (order, checkout, visitor, person keys), and every key that a chain
//                                of links leads to from its order or checkout, minus a closure of its own order. Nothing else reads the facts.
// Nothing rewrites a fact's meaning, a refusal or a link, and every row that the step writes depends on the message alone (the one exception is the comparison of a copy with the stored fact, which is made both ways).
// So the order in which messages arrive cannot change which rows are readable. There is no lock here: a row is added with ON CONFLICT DO NOTHING, every statement adds its rows in key order,
// and a request writes at most one statement for each table, refusals first, then links, then facts.
//
// Four things hold for the whole step.
//   Reading as received. What a message states and names is read from the message that came in, not from what ingest stores of it: not after the consent gate (which removes identity and order
//   ids below analytics), not after the inherited consent or the source's default, and not after the mapper of the engine route. The engine route reads the signed body alone. The webhook route reads
//   the body in the same way, on every topic of the shop provider that either route accepts (every order and checkout that the body names, every identity value, its consent, the consent of its cart), in
//   addition to the event that its mapper makes; for another provider it links the order or checkout of the mapper's event to every identity value of the body.
//   A shopper's refusal travels, a closure stays. A refusal or an erasure of any key of a chain of links hides every order of the chain. A closure that the system writes for one order stays with that order.
//   Prune leaves a closure. Prune removes rows and nothing else. Before it empties or removes a fact it writes a closure for that order, so an order that prune removed cannot come back.
//   An erasure of named orders (eraseOrders) deletes their facts, after it has refused the orders for good.
//   No changed answer. The step changes no answer of a route, except 503 when its own database work fails.
//   Three rules for what the step reads. (1) A statement is read loosely and a fact strictly: a message that fails the full parse is still read, from fields that attribution reads and that cannot fail
//   (the event id, the type, the times, the instance and user ids, the traits `email` and `phone`, the event's own consent, the order, checkout and previous ids), and a copy writes a fact only when the
//   mapper makes a purchase of it. (2) What the step cannot read, it refuses. A message that names an order, a checkout or a visitor, and has a part that attribution reads (its own consent, the
//   consent that the Pixel nests in `context.archway.consent`, the consent of its batch, the consent of the cart of a signed body, the cart's `note_attributes`, an Archway attribute of the cart) that is
//   present and cannot be read, refuses what it names: its order and checkout for good, its visitor from the time of receipt. A time place that is present and holds no time that the schema reads, and a message with no time of its own, are the time of receipt, exactly (every reading of such a message is made so). What states nothing: a
//   body that is no JSON or no object, a topic that is not read, a part that is absent, a body over the size cap (answered 413 before any step). (3) One function reads each thing: an id is read by
//   `idText` (attribution-id.ts) in the step and in the erasure, and the readers of the engine route (sources/engine.ts) name an order under every form that another reader may use.
//   Rows are kept by their full key. A request writes every refusal that it states: two rows of one call are merged only when they share kind, subject, scope and source (the message that stated them).
//
// One step, recordAttribution, runs for each authenticated request, after authentication and before sampling, bot checks, drop lists, plans, rate caps, tombstone rejection, duplicate checks, the consent
// gate and the validation of the body. It runs in its own transaction (a step that only adds links sends its one statement without one), which the request does not share: when the step fails the request fails with 503 (AttributionPending) and the sender sends it
// again, and when the request fails after the step, what the step wrote stays.
//   1. statements: what a message states (consentStatement) becomes refusals: its order and checkout for good, its visitor from the time it took effect (reconcileEffectiveAt). A dated refusal belongs to the
//      message: its source is a hash of the source and of everything that the statement is computed from (the event as received, the batch consent as received, the batch's sent time; for a signed body, its topic and its bytes), so two messages that share an id and the times that they state, but differ in any other content, are two refusals, and the order of arrival changes no row.
//   2. fact: the first signed copy of a paid order that carries a signed time writes the fact, always, also when its cart holds no ad data. A cart with ad data but no visitor id gives an empty fact.
//   3. a later signed copy never adds: when it differs from the stored fact in any key, cart content or time, its order is closed for good (counted in the log as "order attribution copy refused"). A copy that
//      meets a fact that prune emptied adds nothing, because prune closed that order before it emptied the fact.
//      When a copy of the same order wrote its fact between the read and the insert, the step starts again from the beginning, in a new transaction.
//   4. links: a message that names an order or a checkout links each of them to every other key it names, and to the other one of the two. The view follows the links, so a refusal or an erasure that
//      meets any key of a chain hides every fact of the chain, whatever the order in which the messages arrived.
import { createHash } from "node:crypto";
import { allowsIdentityLinking, ALIAS_PATHS, applyConsentGate, ConsentBlock, consentFromCategories, consentStatement, effectiveScope, EventEnvelope, hasStatedConsent, isUndecidedConsent, isUnreadableConsent, parseEvent, personKeysOf, PROTOCOL_VERSION, reconcileEffectiveAt, toCanonicalInput, valuesAtPaths } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { currentRlsScope, rlsScopeSql, runWithSystemScope, runWithWorkspaceScope, withScopedClient } from "./db/client.ts";
import type { Deps } from "./deps.ts";
import { inTransaction, nowOf } from "./deps.ts";
import { bodyReadings, idForms, idText, readableTime, stableHash, testReading } from "./attribution-id.ts";
import { dataPlaceNamesOf, genericDataNamesOf, mergeNames, rawNamesOf, shopifyAnchorsOf } from "./attribution-names.ts";
import type { RawNames } from "./attribution-names.ts";
import { canonicalStoredPersonKeys, defaultsFor, guardKeysOf, normalizeBatchConsent } from "./ingest.ts";
import type { RequestMeta, SourceRow } from "./ingest.ts";
import { erasureGuardsForKeys, erasureHashOf } from "./lifecycle.ts";
import { errorFacts, isTransient } from "./safe-error.ts";
import type { CartAttributes } from "./sources/cart-attributes.ts";
import { mapEnginePayload } from "./sources/engine-ingest.ts";
import { DEFAULT_REPLAY_WINDOW_MS, engineBody, ENGINE_TOPICS, identityValuesOfReadings, replayWindowProblem, SIGNED_TOPICS } from "./sources/engine.ts";
import type { IdentityValues, OldReading } from "./sources/engine.ts";

const RANK: Record<ConsentScope, number> = { denied: 0, unknown: 1, analytics: 2, marketing: 3 };
const strictest = (...scopes: ConsentScope[]): ConsentScope => scopes.reduce((a, b) => (RANK[b] < RANK[a] ? b : a), "marketing");
/** The consent a scope withdraws: below analytics the whole fact, below marketing its click ids. */
const withdrawn = (scope: ConsentScope): Refusal["scope"] | undefined => (scope === "marketing" ? undefined : RANK[scope] < RANK.analytics ? "analytics" : "marketing");

/** The text of an id in a property: one reading (attribution-id.ts), the one that the erasure uses too. The test switch "ids" reads only a text, as ingest's own correlation does. */
const strProp = (props: Record<string, unknown> | undefined, key: string, old = false): string | undefined => {
  const v = props?.[key];
  return old ? (typeof v === "string" && v.trim() ? v.trim() : undefined) : idText(v);
};
/**
 * Every order that an event names, for ingest's correlation, for the erasure and for the step: the order of `properties.order_id` (in every form of it, see `idForms`) and the order in an event id
 * `purchase_<id>`. A message that holds both names two orders, and ingest's stored event can keep only one of them, so a statement names both. The test switch `onename` reads the first only.
 */
export const orderIdsOf = (event: Pick<ArchwayEvent, "event_id" | "properties">, old = false, first = false): string[] => {
  const given = old ? [strProp(event.properties, "order_id", old)].filter((v): v is string => !!v) : idForms(event.properties?.order_id);
  const named = event.event_id.startsWith("purchase_") ? [event.event_id.slice("purchase_".length), ...idForms(event.event_id.slice("purchase_".length))] : [];
  const all = [...new Set([...given, ...named])];
  return first ? all.slice(0, 1) : all;
};
/** The order that a message gives its fact: the first of the orders that it names. */
export const orderIdOf = (event: Pick<ArchwayEvent, "event_id" | "properties">, old = false): string | undefined => orderIdsOf(event, old)[0];
const checkoutIdsOf = (event: Pick<ArchwayEvent, "properties">, old = false): string[] => (old ? [strProp(event.properties, "checkout_id", old)].filter((v): v is string => !!v) : idForms(event.properties?.checkout_id));
const checkoutIdOf = (event: Pick<ArchwayEvent, "properties">, old = false): string | undefined => checkoutIdsOf(event, old)[0];

export type Refusal = { kind: "order" | "checkout" | "visitor" | "closed"; hash: string; scope: "analytics" | "marketing"; /** null is permanent. */ until: Date | null; source: string };
const permanent = (kind: Refusal["kind"], hash: string, scope: Refusal["scope"] = "analytics"): Refusal => ({ kind, hash, scope, until: null, source: "" });
/** The closure of one order: the system's own refusal. The view matches it against the order of the fact alone, never through links. */
const closed = (orderHash: string): Refusal => permanent("closed", orderHash);
/** An anchor (the hash of an order or checkout) and a key that a message named together with it. */
export type Link = { anchor: string; key: string };

/**
 * A message of a request: an event as received, and what it states about consent. `cart` and `fact` belong to a signed paid order.
 * A signed order of the engine route is read from its body alone (`identityKeys` holds every identity value of the body): all of them are named, whatever the consent of the body, and the fact holds all of them.
 */
export type Message = {
  event: ArchwayEvent; raw?: unknown; scope: ConsentScope; cart?: CartAttributes; fact?: boolean; identityKeys?: string[];
  /**
   * What the dated refusals of this message belong to: a hash of everything that its statement is computed from (the event as received, the batch consent as received and the batch's sent time), so a
   * message sent again byte for byte is the same message and any other content is another. Absent: its event id (the test switch "untimed").
   */
  id?: string;
  /** The orders and checkouts that the message names, and the person keys of every alias that it holds, besides the ones in its event (a body names them under more fields than its mapper reads). */
  names?: { orders: string[]; checkouts: string[]; keys?: string[] };
  /** The body had more identity values of one kind than the limit, so it was not read in full: the orders and checkouts that it names are refused for good, and its fact (if it may write one) has no scope. */
  overflow?: boolean;
  /** A part of the message that attribution reads is present and cannot be read (a consent that is not one, a time that is no time): what the message names is refused, as for a denied consent. */
  unreadable?: boolean;
  /**
   * A time place of the message as received (`occurred_at`, `timestamp`, `originalTimestamp`, `sent_at`, `sentAt`, or the batch's sent time) is present and holds no time that the schema reads, or the message has no
   * time of its own: it took effect at the time of receipt, exactly, with no correction by the time that it was sent. Read from the message as received, for every reading of it (the normalizer replaces or fills in such a time and the full parse passes).
   */
  receiptOnly?: boolean;
};

/** Thrown when the step failed. Its transaction rolled back whole, and the route answers 503 so the sender sends the request again. */
export class AttributionPending extends Error {
  readonly reason: unknown;
  constructor(reason?: unknown) { super("order attribution not recorded; retry"); this.name = "AttributionPending"; this.reason = reason; }
}
/** A copy of the same order wrote its fact between the read and the insert. The transaction rolls back and the step starts again. */
class LostInsert extends Error {}
const MAX_LOST_INSERTS = 5;
const MAX_TRANSIENT_TRIES = 3;

const rowsOf = (rows: readonly Refusal[]) => sql`unnest(
  ${sql.param(rows.map((r) => r.kind))}::text[], ${sql.param(rows.map((r) => r.hash))}::text[], ${sql.param(rows.map((r) => r.scope))}::text[],
  ${sql.param(rows.map((r) => r.source))}::text[], ${sql.param(rows.map((r) => r.until?.toISOString() ?? "infinity"))}::timestamptz[]) AS t(kind, hash, scope, source, until)`;

/**
 * The one writer of refusals: one statement for any number of rows, added in key order, so two writers never wait for each other's rows in opposite order. The first write of a row wins
 * (ON CONFLICT DO NOTHING), also among the rows of one call. Rows are merged by their full key (kind, subject, scope and source) and never by less: a row of another message is another row, whatever its time.
 * Two rows of one call that share the full key keep the later time. (The test switch "reduced" merges by subject and scope, as a writer that looks only at the view would.)
 */
export async function writeRefusals(tx: Deps, workspaceId: string, rows: readonly Refusal[]): Promise<void> {
  const byKey = new Map<string, Refusal>();
  for (const r of rows) {
    const key = tx.attributionBreak === "reduced" && r.until !== null ? `${r.kind}|${r.hash}|${r.scope}|dated` : `${r.kind}|${r.hash}|${r.scope}|${r.source}`;
    const kept = byKey.get(key);
    if (!kept || (r.until !== null && kept.until !== null && r.until > kept.until)) byKey.set(key, r);
  }
  if (byKey.size === 0) return;
  const runInsert = () => tx.db.execute(sql`
    INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at)
    SELECT ${workspaceId}::uuid, kind, hash, scope, source, until, ${nowOf(tx).toISOString()}::timestamptz FROM ${rowsOf([...byKey.values()])}
    ORDER BY kind, hash, scope, source
    ON CONFLICT DO NOTHING`);
  if (currentRlsScope()) await runInsert();
  else await runWithWorkspaceScope(workspaceId, runInsert);
}

/** The one writer of links: one statement, added in key order, the first write of a row wins. */
async function writeLinks(tx: Deps, workspaceId: string, rows: readonly Link[]): Promise<void> {
  const unique = [...new Map(rows.map((l) => [`${l.anchor}|${l.key}`, l])).values()];
  if (unique.length === 0) return;
  await tx.db.execute(sql`
    INSERT INTO attribution_links (workspace_id, anchor_hash, key_hash, day)
    SELECT ${workspaceId}::uuid, anchor, key, ${tx.attributionBreak === "oneday" ? "1970-01-01" : nowOf(tx).toISOString().slice(0, 10)}::date
    FROM unnest(${sql.param(unique.map((l) => l.anchor))}::text[], ${sql.param(unique.map((l) => l.key))}::text[]) AS t(anchor, key)
    ORDER BY anchor, key
    ON CONFLICT DO NOTHING`);
}

/** The orders and checkouts of events that an erasure deletes are refused for good: a copy that arrives later, with or without the erased key, finds them refused. */
export async function refuseErasedEvents(tx: Deps, workspaceId: string, found: readonly { eventId: string; orderId?: unknown; checkoutId?: unknown }[]): Promise<void> {
  const rows = found.flatMap(({ eventId, orderId, checkoutId }) => {
    // The ids are the JSON values of the stored event, read as the step reads them.
    const orders = orderIdsOf({ event_id: eventId, properties: { order_id: orderId } });
    const checkouts = idForms(checkoutId);
    return [...orders.map((order) => permanent("order", erasureHashOf(`order:${order}`))), ...checkouts.map((checkout) => permanent("checkout", erasureHashOf(`checkout:${checkout}`)))];
  });
  await writeRefusals(tx, workspaceId, rows);
}

const hashOf = (value: unknown): string => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

type Fact = {
  orderId: string; scope: "analytics" | "marketing" | "none"; visitorId: string | null; checkoutId: string | null; touches: Record<string, unknown>[]; clickIds: Record<string, unknown>;
  orderHash: string; checkoutHash: string | null; visitorHash: string | null; personHashes: string[]; cartHash: string | null; clickHash: string | null; orderedAt: Date;
};

/**
 * The fact of a signed paid order, from the copy as received: the stated scope (the strictest of the cart, the order's own consent and Global Privacy Control), the values that scope allows, and the
 * hashes of every key the copy names (checkout, cart visitor, and every email, phone, customer id and device of the body as person hashes). A scope below analytics keeps no value, and so does a cart without a visitor id.
 */
function factOf(workspaceId: string, m: Message, orderId: string, noKeys: boolean): Fact {
  const cart = m.cart;
  const orderScope = m.overflow || m.unreadable ? "denied" : strictest(m.scope, cart?.consentScope ?? "marketing");
  const scope = orderScope === "marketing" || orderScope === "analytics" ? orderScope : "none";
  const visitor = cart?.visitorId;
  const withValues = scope !== "none" && visitor !== undefined;
  const checkoutId = checkoutIdOf(m.event);
  const keys = [...canonicalStoredPersonKeys(m.event, m.raw), ...(m.identityKeys ?? [])];
  return {
    orderId, scope, visitorId: withValues ? visitor : null, checkoutId: checkoutId ?? null, touches: withValues ? cart?.touches ?? [] : [],
    clickIds: withValues && scope === "marketing" ? cart?.clickIds ?? {} : {},
    orderHash: erasureHashOf(`order:${orderId}`), checkoutHash: checkoutId ? erasureHashOf(`checkout:${checkoutId}`) : null, visitorHash: visitor ? erasureHashOf(`iid:${visitor}`) : null,
    personHashes: noKeys ? [] : [...new Set(erasureGuardsForKeys(workspaceId, keys).tombstoneHashes)].sort(),
    // The cart's content as received: its visitor and touches, and its click ids when the cart's consent lets them be read. A copy that reads fewer values is a different copy.
    cartHash: cart ? hashOf([cart.visitorId ?? null, cart.touches ?? []]) : null,
    clickHash: cart?.clickIds ? hashOf(cart.clickIds) : null,
    orderedAt: new Date(m.event.occurred_at),
  };
}

type Stored = { order_id: string; order_hash: string | null; checkout_hash: string | null; visitor_hash: string | null; person_hashes: string[]; cart_hash: string | null; click_hash: string | null; ordered_at: string | Date };
const asStored = (f: Fact): Stored => ({ order_id: f.orderId, order_hash: f.orderHash, checkout_hash: f.checkoutHash, visitor_hash: f.visitorHash, person_hashes: f.personHashes, cart_hash: f.cartHash, click_hash: f.clickHash, ordered_at: f.orderedAt });
/**
 * Copies agree. Copies of one order agree, or the order is refused for good. Both ways: a later copy that names a key, cart content or a click id that the stored fact lacks, and one that lacks what the
 * stored fact has, both differ, and so does a copy with another time of the order. Nothing is skipped because one side has no value. (A fact that prune emptied is not compared: see the step.)
 */
const differs = (copy: Fact, stored: Stored): boolean => {
  const people = new Set(stored.person_hashes);
  return copy.visitorHash !== stored.visitor_hash || copy.checkoutHash !== stored.checkout_hash || copy.cartHash !== stored.cart_hash || copy.clickHash !== stored.click_hash
    || copy.orderedAt.getTime() !== new Date(stored.ordered_at).getTime()
    || new Set(copy.personHashes).size !== people.size || copy.personHashes.some((h) => !people.has(h));
};

/**
 * The times that a corrected time may take to be passed to SQL as `timestamptz` in its ISO text: from 0001-01-01T00:00:00.000Z up to and including 9999-12-31T23:59:59.999Z. JavaScript holds dates outside them
 * (the year 0000, a negative year, a year of five or six digits), and its ISO text for them is a text that PostgreSQL refuses (`22007`/`22008`), which would fail the whole step.
 */
const FIRST_STORABLE_MS = -62_135_596_800_000; // 0001-01-01T00:00:00.000Z
const END_STORABLE_MS = 253_402_300_800_000; // 10000-01-01T00:00:00.000Z, the first time that is not stored

/**
 * The time a message took effect. A time that cannot be computed (a time that no date holds) is replaced by the time of receipt: the message still states its withdrawal. So is a corrected time that PostgreSQL
 * cannot hold (before 0001-01-01T00:00:00Z or from 10000-01-01T00:00:00Z on, as a sent time far from the time of receipt gives): the time of receipt, with no correction. This is the only place that makes a time that
 * the step writes as a refusal's `covers_until`, so no such time reaches SQL out of range.
 */
function effectiveAtOf(event: ArchwayEvent, receivedAt: Date): Date {
  try {
    const at = new Date(reconcileEffectiveAt({ occurredAt: event.occurred_at, sentAt: event.sent_at ?? null, receivedAt: receivedAt.toISOString() }).effectiveAt);
    const ms = at.getTime();
    return Number.isNaN(ms) || ms < FIRST_STORABLE_MS || ms >= END_STORABLE_MS ? receivedAt : at;
  } catch {
    return receivedAt;
  }
}

const laterOf = (x: Date, y: Date): Date => (y.getTime() > x.getTime() ? y : x);

/**
 * The refusals a message states: every order and checkout that it names, for good, its visitors from the time it took effect. The cart's consent speaks for the orders only. A body that was not read in
 * full (`overflow`) refuses the orders and checkouts that it names, and states nothing of its visitors.
 */
function statementsOf(deps: Deps, m: Message, source: string, visitors: readonly string[], receivedAt: Date, orders: readonly string[], checkouts: readonly string[]): Refusal[] {
  // A message that has a part that cannot be read states a denied consent: what it cannot say, it refuses. It covers its visitor until the later of the time of receipt and the time that the message took
  // effect (when that time can be read), so a block that is wrongly called unreadable never ends earlier than the same block read as a decision below analytics.
  const unreadable = m.unreadable === true;
  const own = unreadable ? "analytics" : withdrawn(m.scope);
  const order = unreadable ? "analytics" : withdrawn(strictest(m.scope, m.cart?.consentScope ?? "marketing"));
  // A message that cannot say when it took effect took effect when it arrived, exactly: no correction by the time that it was sent. The test switch "doublecorrect" corrects the time of receipt again.
  const at = own && visitors.length > 0 ? (unreadable ? (m.receiptOnly ? receivedAt : laterOf(receivedAt, effectiveAtOf(m.event, receivedAt))) : m.receiptOnly && deps.attributionBreak !== "doublecorrect" ? receivedAt : effectiveAtOf(m.event, receivedAt)) : undefined;
  return [
    ...(m.overflow ? [...orders.map((id) => permanent("order", erasureHashOf(`order:${id}`))), ...checkouts.map((id) => permanent("checkout", erasureHashOf(`checkout:${id}`)))] : []),
    ...(order ? orders.map((id) => permanent("order", erasureHashOf(`order:${id}`), order)) : []),
    ...(own ? checkouts.map((id) => permanent("checkout", erasureHashOf(`checkout:${id}`), own)) : []),
    ...(own && at ? visitors.map((id): Refusal => ({ kind: "visitor", hash: erasureHashOf(`iid:${id}`), scope: own, until: at, source })) : []),
  ];
}

/** The links of a message: each anchor it names to every key it names and to the other anchor. */
function linksOf(anchors: readonly string[], keys: readonly string[]): Link[] {
  return anchors.flatMap((anchor) => [...new Set([...keys, ...anchors])].filter((key) => key !== anchor).map((key): Link => ({ anchor, key })));
}

/**
 * The step. It adds, in one transaction, the refusals every message states and the links it names, the fact of every signed paid order, and the refusal of an order whose later copy differs.
 * A step that has only links to add (no refusal, no fact) sends its one statement without a transaction: one INSERT ... ON CONFLICT DO NOTHING is atomic by itself.
 * It takes no lock. It reads once (the stored facts of the orders it may write), then writes one statement of refusals, one of links and one of facts, in that order. Whatever it writes depends on the
 * messages alone, except the refusal of a differing copy, which compares the copy with the stored fact both ways. A request that states no consent and names no order or checkout does no database work.
 */
export async function recordAttribution(deps: Deps, source: SourceRow, messages: readonly Message[]): Promise<void> {
  const ws = source.workspaceId;
  const receivedAt = nowOf(deps);
  // A message that cannot be read states nothing and never fails the request (no changed answer): only the database work below can. What a message states and names is read apart from its fact: a fact
  // that cannot be made does not lose the statement.
  const items = messages.flatMap((m) => {
    try {
      // Reading as received. The test switch "gated" reads it as ingest stores it, to show that the arrival tests notice.
      const gated = deps.attributionBreak === "gated";
      const event = gated ? applyConsentGate({ ...m.event, tenant_id: ws }, effectiveScope(m.event.consent)) : m.event;
      const own = event.type === "group" || event.event_name === "group" ? { ...event, traits: {} } : event;
      const stored = canonicalStoredPersonKeys(own, m.raw);
      const keys = [...new Set([...stored, ...(m.names?.keys ?? [])])];
      // The keys that ingest guards, read from the message as received: the keys above and the previous identity of an alias. The test switch "guardkeys" links the first only.
      const guarded = deps.attributionBreak === "guardkeys" ? stored : [...new Set([...guardKeysOf(event, m.raw), ...(m.names?.keys ?? [])])];
      const old = deps.attributionBreak === "ids";
      // The test switch "ids" reads an id the way it was read before (a text only): the names that the step takes from the message as received are not added then.
      const named = old ? undefined : m.names;
      const orderIds = orderIdsOf(event, old, deps.attributionBreak === "onename");
      // The test switch "overflow" reads a body that had too many values as one that had not: the values past the limit are simply not read.
      const read = m.overflow && deps.attributionBreak === "overflow" ? { ...m, overflow: false } : m.unreadable && deps.attributionBreak === "unreadable" ? { ...m, unreadable: false } : m;
      const orders = [...new Set([...orderIds, ...(deps.attributionBreak === "onename" ? [] : named?.orders ?? [])])];
      const checkouts = [...new Set([...checkoutIdsOf(event, old), ...(named?.checkouts ?? [])])];
      const anchors = [...orders.map((id) => erasureHashOf(`order:${id}`)), ...checkouts.map((id) => erasureHashOf(`checkout:${id}`))];
      const identity = !gated || allowsIdentityLinking(effectiveScope(m.event.consent)) ? m.identityKeys ?? [] : [];
      // A dated refusal belongs to the message: the key holds the hash of everything that the statement is computed from (Message.id).
      const identifier = deps.attributionBreak === "untimed" ? m.event.event_id : m.id ?? m.event.event_id;
      const base = {
        m: read, orders, checkouts, orderId: orderIds[0], source: erasureHashOf(`message:${source.id}:${identifier}`),
        // The visitors that a statement refuses are every instance key that the message names, the same keys that its links are made from: the stored keys, the previous identity of an alias as the event carries it,
        // the names of the raw aliases and every visitor form of a signed body. (The test switch "guardkeys" narrows the links, not this.)
        visitors: [...new Set([...keys, ...guarded, ...identity].flatMap((k) => (k.startsWith("iid:") && k.slice(4).trim() ? [k.slice(4).trim()] : [])))],
        links: anchors.length > 0 && deps.attributionBreak !== "linking" ? linksOf(anchors, erasureGuardsForKeys(ws, [...guarded, ...identity]).tombstoneHashes) : [],
      };
      let fact: Fact | undefined;
      try { fact = m.fact && orderIds[0] ? factOf(ws, read, orderIds[0], deps.attributionBreak === "keys") : undefined; } catch { /* no fact: the statement above stays */ }
      return [{ ...base, fact }];
    } catch {
      return [];
    }
  });
  const statements = items.flatMap((i) => statementsOf(deps, i.m, i.source, i.visitors, receivedAt, i.orders, i.checkouts));
  const links = items.flatMap((i) => i.links);
  const facts = items.flatMap((i) => (i.fact ? [i.fact] : []));
  if (statements.length === 0 && links.length === 0 && facts.length === 0) return;
  const onlyLinks = facts.length === 0 && statements.length === 0 && links.length > 0;

  const write = async (tx: Deps): Promise<void> => {
    const stored = new Map<string, Stored>();
    if (facts.length > 0) {
      const res = await tx.db.execute<Stored>(sql`
        SELECT order_id, order_hash, checkout_hash, visitor_hash, person_hashes, cart_hash, click_hash, ordered_at FROM order_attribution
        WHERE workspace_id = ${ws}::uuid AND order_id = ANY(${sql.param(facts.map((f) => f.orderId))}::text[])`);
      for (const row of res.rows) stored.set(row.order_id, row);
    }
    // Copies agree. A later copy that differs refuses its order for good. The first copy of an order writes its fact below, and a second copy in the same request is judged against it.
    const firstOf = new Map<string, Fact>();
    for (const f of facts) if (!stored.has(f.orderId) && !firstOf.has(f.orderId)) firstOf.set(f.orderId, f);
    const sameRequest = facts.filter((f) => firstOf.has(f.orderId) && firstOf.get(f.orderId) !== f);
    // A fact that prune emptied has no hash: prune closed its order before it emptied it, so a copy adds nothing.
    const added = [...facts.filter((f) => stored.get(f.orderId)?.order_hash != null && differs(f, stored.get(f.orderId)!)), ...sameRequest.filter((f) => differs(f, asStored(firstOf.get(f.orderId)!)))];
    if (added.length > 0) tx.log?.({ level: "info", msg: "order attribution copy refused", orders: added.length });
    const closure = (f: Fact): Refusal => (deps.attributionBreak === "closure" ? permanent("order", f.orderHash) : closed(f.orderHash));
    await writeRefusals(tx, ws, deps.attributionBreak === "copies" ? statements : [...statements, ...added.map(closure)]);
    await deps.attributionAfterRefusals?.(tx);
    await writeLinks(tx, ws, links);

    const fresh = [...firstOf.values()];
    if (fresh.length === 0) return;
    const inserted = await tx.db.execute<{ order_id: string }>(sql`
      INSERT INTO order_attribution (workspace_id, order_id, scope, visitor_id, checkout_id, touches, click_ids, order_hash, checkout_hash, visitor_hash, person_hashes, cart_hash, click_hash, ordered_at, received_at)
      SELECT ${ws}::uuid, f.order_id, f.scope, f.visitor_id, f.checkout_id, f.touches::jsonb, f.click_ids::jsonb, f.order_hash, f.checkout_hash, f.visitor_hash, f.person_hashes::text[], f.cart_hash, f.click_hash, f.ordered_at, ${receivedAt.toISOString()}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify(fresh.map((f) => ({ order_id: f.orderId, scope: f.scope, visitor_id: f.visitorId, checkout_id: f.checkoutId, touches: JSON.stringify(f.touches), click_ids: JSON.stringify(f.clickIds), order_hash: f.orderHash, checkout_hash: f.checkoutHash, visitor_hash: f.visitorHash, person_hashes: `{${f.personHashes.join(",")}}`, cart_hash: f.cartHash, click_hash: f.clickHash, ordered_at: f.orderedAt.toISOString() })))}::jsonb)
        AS f(order_id text, scope text, visitor_id text, checkout_id text, touches text, click_ids text, order_hash text, checkout_hash text, visitor_hash text, person_hashes text, cart_hash text, click_hash text, ordered_at timestamptz)
      ORDER BY f.order_id
      ON CONFLICT (workspace_id, order_id) DO NOTHING RETURNING order_id`);
    // A copy of the same order wrote its fact between the read and the insert. Everything of this transaction rolls back, and the step starts again from the beginning: the stored fact is there now.
    if (inserted.rows.length < fresh.length) throw new LostInsert();
  };
  try {
    for (let lost = 0, tries = 1; ; ) {
      try {
        // A step that only adds links sends one INSERT ... ON CONFLICT DO NOTHING, which is atomic by itself, so a transaction of its own would add BEGIN and COMMIT and nothing else.
        await runWithWorkspaceScope(ws, () => (onlyLinks ? write(deps) : inTransaction(deps, write)));
        return;
      } catch (error) {
        if (error instanceof LostInsert) {
          if (++lost >= MAX_LOST_INSERTS) throw error;
          deps.log?.({ level: "info", msg: "order attribution step started again", lost });
        } else {
          if (!isTransient(error) || tries++ >= MAX_TRANSIENT_TRIES) throw error;
          deps.log?.({ level: "warn", msg: "order attribution step retried", tries: tries - 1, ...errorFacts(error) });
        }
      }
    }
  } catch (error) {
    deps.log?.({ level: "error", msg: "order attribution not recorded", ...errorFacts(error) });
    throw new AttributionPending(error);
  }
}

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
/** The event name of a projection: it has no property schema, so a property that fails validation cannot make the projection fail. */
const PROJECTION_NAME = "attribution_projection";
const MAX_BATCH = 100;

const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
/** The listed keys of an object, when their values are strings. */
const picked = (from: Record<string, unknown> | undefined, keys: readonly string[]): Record<string, string> =>
  Object.fromEntries(keys.flatMap((k) => (text(from?.[k]) !== undefined ? [[k, from![k] as string]] : [])));

/**
 * What attribution reads of an event that fails the full parse, in the reading that the tests switch to ("projection"): an event of the output of the normalizer, validated by the full envelope with
 * only the fields that attribution reads. A field of the envelope that it still copies (the source, the environment, the protocol version) can fail it, so this reading loses a denial. Tests only.
 */
function strictProjectionOf(canonical: Record<string, unknown>): unknown {
  const group = canonical.event_name === "group" || canonical.type === "group";
  return {
    ...picked(canonical, ["protocol_version", "event_id", "type", "source", "environment", "occurred_at", "sent_at"]),
    event_name: group ? "group" : PROJECTION_NAME,
    identity: picked(obj(canonical.identity), ["instance_id", "user_id"]),
    traits: picked(obj(canonical.traits), ["email", "phone"]),
    ...(canonical.consent !== undefined ? { consent: canonical.consent } : {}),
    context: {},
    properties: picked(obj(canonical.properties), ["order_id", "checkout_id"]),
  };
}

/** The first id that any of the places of an alias list holds, read as an id (a number, a padded text and a boolean are ids). */
const firstId = (raw: unknown, paths: readonly (readonly string[])[]): string | undefined => valuesAtPaths(raw, paths).map(idText).find((v): v is string => !!v);

/**
 * What attribution reads of an event that fails the full parse, built from the canonical input (the output of the normalizer, which has one name for each field) by readers that cannot fail, and by
 * no validation of anything else: the event id, the type (a group or an alias, or any other), the times, the instance and user ids, the traits `email` and `phone`, the event's own consent, and from the
 * properties the order id, the checkout id and the previous id of an alias. The source, the environment, the protocol version and the build are fixed values. What cannot be read is not dropped:
 * an id that is no id is not named; a time that is no time is the time of receipt, with no correction (`receiptOnly`); a consent that is not one is a refusal of everything that the message names (`unreadable`).
 * The ids that a message names under an alias that the normalizer dropped are read apart, from the raw message (attribution-names.ts).
 */
function lenientEvent(raw: unknown, canonical: Record<string, unknown>, receivedAt: Date): { event: ArchwayEvent; unreadable: boolean; receiptOnly: boolean } {
  const group = canonical.event_name === "group" || canonical.type === "group";
  const identity = obj(canonical.identity);
  const traits = obj(canonical.traits);
  const properties = obj(canonical.properties);
  const consent = ConsentBlock.safeParse(canonical.consent);
  const given = idText(canonical.event_id);
  const previous = text(properties?.previous_id)?.trim();
  const occurred = readableTime(canonical.occurred_at) ? canonical.occurred_at : undefined;
  const sent = readableTime(canonical.sent_at) ? canonical.sent_at : undefined;
  // A time that is present and cannot be read: the message took effect at the time of receipt.
  const receiptOnly = occurred === undefined || (canonical.sent_at !== undefined && sent === undefined);
  const event = {
    protocol_version: PROTOCOL_VERSION, event_id: given ?? `unreadable_${stableHash(raw).slice(0, 32)}`, type: group ? "group" : canonical.type === "alias" ? "alias" : "track", event_name: group ? "group" : PROJECTION_NAME,
    occurred_at: occurred ?? receivedAt.toISOString(), ...(sent ? { sent_at: sent } : {}),
    source: "server", environment: "production", build: "unknown",
    identity: { instance_id: idText(identity?.instance_id) ?? null, session_id: null, user_id: idText(identity?.user_id) ?? null },
    traits: { ...(idText(traits?.email) ? { email: idText(traits?.email) } : {}), ...(idText(traits?.phone) ? { phone: idText(traits?.phone) } : {}) },
    context: { click_ids: {} }, consent: consent.success ? consent.data : { scope: "unknown" },
    properties: { ...(idText(properties?.order_id) ? { order_id: idText(properties?.order_id) } : {}), ...(idText(properties?.checkout_id) ? { checkout_id: idText(properties?.checkout_id) } : {}), ...(previous ? { previous_id: previous } : {}) },
  } as unknown as ArchwayEvent;
  return { event, unreadable: !consent.success, receiptOnly };
}

/**
 * The canonical input of a raw message when the normalizer itself throws: the top-level fields and the aliases of the lists of the normalizer, read as they stand. The last reading of all, so that a
 * message that no reader can finish still states what it can.
 */
function shallowCanonical(raw: unknown, defaults: Parameters<typeof parseEvent>[1], receivedAt: Date): Record<string, unknown> {
  const r = obj(raw) ?? {};
  const rawConsent = r.consent !== undefined ? r.consent : obj(r.context)?.consent;
  return {
    event_id: firstId(raw, ALIAS_PATHS.event_id), type: text(r.type)?.trim(), event_name: text(r.event_name)?.trim(),
    occurred_at: text(r.occurred_at) ?? text(r.timestamp) ?? text(r.originalTimestamp) ?? receivedAt.toISOString(), sent_at: text(r.sent_at) ?? text(r.sentAt) ?? defaults?.sentAt,
    identity: { instance_id: firstId(raw, ALIAS_PATHS.instance_id), user_id: firstId(raw, ALIAS_PATHS.user_id) },
    traits: { email: firstId(raw, ALIAS_PATHS.email), phone: firstId(raw, ALIAS_PATHS.phone) },
    consent: rawConsent !== undefined ? rawConsent : defaults?.batchConsent ?? defaults?.consent,
    properties: { order_id: firstId(raw, ALIAS_PATHS.order_id), checkout_id: firstId(raw, [["properties", "checkout_id"]]), previous_id: firstId(raw, ALIAS_PATHS.previous_id) },
  };
}

/**
 * The consent that the Pixel nests in `context.archway.consent` is present and cannot be read: it is not one that the schema reads, or it is a block with no member that a consent has, or only members that
 * no consent has, which the normalizer rebuilds as a placeholder (`isUnreadableConsent`, the test that the event's own consent and the batch's consent use too).
 */
const nestedConsentUnreadable = (raw: unknown): boolean => {
  const nested = obj(obj(obj(raw)?.context)?.archway)?.consent;
  return nested !== undefined && (!ConsentBlock.safeParse(consentFromCategories(nested)).success || isUnreadableConsent(nested));
};

/** The places of a message where a sender gives a time (the normalizer reads `occurred_at`, `timestamp` and `originalTimestamp` for the time of the event, and `sent_at` and `sentAt` for the time it was sent). */
const TIME_PLACES = ["occurred_at", "timestamp", "originalTimestamp", "sent_at", "sentAt"] as const;
const OCCURRENCE_PLACES = ["occurred_at", "timestamp", "originalTimestamp"] as const;
/**
 * A message takes effect at the time of receipt, exactly, with no correction by the time that it was sent, when a time place of the raw message is present and holds no time that the schema reads (a number,
 * null, a text that is no ISO time, an empty text), and when it holds no time of its own at all: the normalizer then gives it the time of receipt, which no clock of the sender can correct.
 */
const takesEffectAtReceipt = (raw: unknown): boolean => {
  const r = obj(raw);
  return TIME_PLACES.some((place) => r?.[place] !== undefined && !readableTime(r[place])) || !OCCURRENCE_PLACES.some((place) => readableTime(r?.[place]));
};

type OldMessage = "projection" | "unreadable" | "throws" | "aliases" | "placeholder";
/** Runs a reading and gives undefined when it throws: a reading that fails is not the end of the other readings of the message. */
function attempt<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}

/**
 * A message of a request, read as ingest reads it, or from what attribution reads of it when the full parse fails or throws. A consent that is present and cannot be read (the event's own, the Pixel's
 * nested one, the batch's) makes it `unreadable`. Every reading is made on its own: the full parse, the normalizer, the statement and the names of the aliases each can throw (a value nested deeply makes the
 * full parse throw), and none of them ends the others. Undefined only when the message is no object that can be read at all. It never throws.
 * `id` is a hash of everything that the statement is computed from: the event as received, the batch consent as received (`batchRaw`), the batch's sent time (or that it is present and is no time), and `extra` (what else decides the statement).
 */
function messageOf(raw: unknown, defaults: Parameters<typeof parseEvent>[1], batch: ConsentBlock | undefined, o: { projection: boolean; batchUnreadable?: boolean; /** The batch's sent time is present and is not a time. */ batchTimeBad?: boolean; receivedAt: Date; old?: OldMessage; batchRaw?: unknown; extra?: unknown }): Message | undefined {
  if (!obj(raw)) return undefined;
  // A batch with no consent and a batch with a consent of null state different things: an absent consent is an empty list here, a present one (null too) a list of one.
  // So do a batch with no sent time and a batch whose sent time is present and is no time: the second takes effect at the time of receipt.
  const id = attempt(() => `event:${stableHash({ event: raw, batch: o.batchRaw === undefined ? [] : [o.batchRaw], sentAt: o.batchTimeBad === true ? ["unreadable"] : defaults?.sentAt ?? null, extra: o.extra ?? null })}`);
  // A nested consent that cannot be examined is one that cannot be read.
  const nestedBad = attempt(() => nestedConsentUnreadable(raw)) !== false;
  // The event's own consent is asked the same question as the nested one and the batch's (`isUnreadableConsent`): a block that the normalizer rebuilds as a placeholder is a consent that cannot be read,
  // which takes effect at the time of receipt, not at the time that the sender wrote.
  const ownBad = attempt(() => isUnreadableConsent(obj(raw)?.consent)) !== false;
  const bad = o.batchUnreadable === true || nestedBad || ownBad;
  // A time place of the message as received that is present and is not a time that the schema reads, or a message that gives no time of its own: it took effect at the time of receipt, exactly, whichever
  // reading of it is made below (the normalizer replaces such a time, or fills it in, and the full parse then passes).
  const timeBad = o.batchTimeBad === true || attempt(() => takesEffectAtReceipt(raw)) !== false;
  const aliasEvent = text(obj(raw)?.type)?.trim() === "alias";
  // The test switches "aliases" and "gated" read no names from the message as received (the second reads the message as ingest stores it).
  const own = o.old === "aliases" || !o.projection ? undefined : attempt(() => rawNamesOf(raw, aliasEvent));
  // The normalizer reads the Shopify `data` of an event only when it has no `properties`: a message that holds both names more in the place that it does not read (its own attempt: it throws as the normalizer does).
  let dataPlaceThrew = false;
  const dataPlace = own ? ((): RawNames | undefined => { try { return dataPlaceNamesOf(raw, aliasEvent, defaults ?? {}); } catch { dataPlaceThrew = true; return undefined; } })() : undefined;
  const names = own && dataPlace ? mergeNames(own, dataPlace) : own;
  // When the reading of the Shopify `data` threw, or the normalizer threw, what the `data` names is read from the raw message by fixed paths, each reading on its own: the order and the checkout of the Shopify
  // `data` (two paths), and the generic aliases of `data` (the places of `properties`).
  const withAnchors = (read: RawNames | undefined, normalizerThrew: boolean): RawNames | undefined => {
    if (!read || !(normalizerThrew || dataPlaceThrew)) return read;
    const anchors = attempt(() => shopifyAnchorsOf(raw));
    const generic = attempt(() => genericDataNamesOf(raw, aliasEvent));
    return [anchors, generic].reduce<RawNames>((all, names) => (names ? mergeNames(all, names) : all), read);
  };
  const scopeOf = (event: ArchwayEvent): ConsentScope | undefined => attempt(() => {
    const scope = consentStatement(raw, event, batch).scope;
    // The test switch "placeholder": an own consent that is an undecided placeholder states a refusal, as it did before.
    return o.old === "placeholder" && hasStatedConsent(raw) && isUndecidedConsent(event.consent) ? strictest(scope, "unknown") : scope;
  });
  const commonWith = (named: RawNames | undefined) => ({ raw, ...(id ? { id } : {}), ...(named ? { names: named } : {}) });
  const common = commonWith(withAnchors(names, false));
  const parsed = o.old === "throws" ? parseEvent(raw, defaults) : attempt(() => parseEvent(raw, defaults));
  if (parsed?.ok) {
    const scope = scopeOf(parsed.event);
    return { event: parsed.event, scope: scope ?? "denied", ...common, ...(bad || scope === undefined ? { unreadable: true } : {}), ...(timeBad ? { receiptOnly: true } : {}) };
  }
  if (!o.projection) return undefined;
  const normalized = attempt(() => toCanonicalInput(raw, defaults));
  const canonical = normalized ?? shallowCanonical(raw, defaults, o.receivedAt);
  if (o.old === "projection") {
    const projected = EventEnvelope.safeParse(strictProjectionOf(canonical));
    return projected.success ? { event: projected.data, scope: consentStatement(raw, projected.data, batch).scope, ...commonWith(names) } : undefined;
  }
  const lenient = lenientEvent(raw, canonical, o.receivedAt);
  // The test switch "unreadable": a message whose consent cannot be read states nothing.
  if (o.old === "unreadable" && lenient.unreadable) return undefined;
  const scope = scopeOf(lenient.event);
  const unreadable = bad || lenient.unreadable || scope === undefined;
  return { event: lenient.event, scope: scope ?? "denied", ...commonWith(withAnchors(names, normalized === undefined)), ...(unreadable ? { unreadable: true } : {}), ...(lenient.receiptOnly || timeBad ? { receiptOnly: true } : {}) };
}

/**
 * The message of a raw event when every reading of it threw: what the top-level places of the aliases hold, as a message that cannot be read, which refuses what it names. Undefined when even that throws.
 */
function lastResort(raw: unknown, defaults: Parameters<typeof parseEvent>[1], receivedAt: Date): Message | undefined {
  return attempt(() => {
    const alias = text(obj(raw)?.type)?.trim() === "alias";
    // Each reading on its own: the names of the aliases, the order and the checkout of a Shopify `data` place (two fixed paths), and the generic aliases of `data`. None of them needs another.
    const names = [attempt(() => rawNamesOf(raw, alias)), attempt(() => shopifyAnchorsOf(raw)), attempt(() => genericDataNamesOf(raw, alias))]
      .reduce<RawNames | undefined>((all, read) => (read ? (all ? mergeNames(all, read) : read) : all), undefined);
    // The event itself is read last, and when even that throws (a consent nested thousands of levels deep) the message keeps its names with an event that holds nothing.
    const lenient = attempt(() => lenientEvent(raw, shallowCanonical(raw, defaults, receivedAt), receivedAt)) ?? lenientEvent(raw, {}, receivedAt);
    return { event: lenient.event, raw, scope: "denied" as ConsentScope, unreadable: true, receiptOnly: true, ...(names ? { names } : {}) };
  });
}

/**
 * Reads the messages of a request as ingest will (the same defaults and batch consent), and records them. `raws` are the events of the body as received, at most 100. An event that fails the full parse is
 * read by `lenientEvent`. A batch consent that cannot be read does not stop the step: ingest rejects the batch, and the step reads each event with its own consent and refuses what each one names.
 * Never throws but for the database.
 */
export async function attributeRequest(deps: Deps, source: SourceRow, raws: readonly unknown[], meta: RequestMeta, batchConsent?: unknown, batchTimeBad?: boolean): Promise<void> {
  const messages: Message[] = [];
  testReading.oneForm = deps.attributionBreak === "numbers";
  try {
    // A batch consent that cannot even be examined is one that cannot be read.
    let normalized: ReturnType<typeof normalizeBatchConsent>;
    try { normalized = normalizeBatchConsent(batchConsent); } catch { normalized = "invalid"; }
    const batch = normalized === "invalid" ? undefined : normalized;
    // A batch consent that ingest accepts and that cannot be read is no placeholder either (`isUnreadableConsent`): every event of the batch refuses what it names, as for a batch consent that ingest rejects.
    const batchBad = normalized === "invalid" || attempt(() => isUnreadableConsent(batchConsent)) !== false;
    const base = defaultsFor(source, meta, deps);
    const defaults = batch ? { ...base, batchConsent: batch as ConsentBlock } : base;
    const receivedAt = nowOf(deps);
    const old = (["projection", "unreadable", "throws", "aliases", "placeholder"] as const).find((name) => name === deps.attributionBreak);
    for (const raw of raws.slice(0, MAX_BATCH)) {
      // One message that cannot be read never ends the reading of the next ones.
      let message: Message | undefined;
      try { message = messageOf(raw, defaults, batch, { projection: deps.attributionBreak !== "gated", batchUnreadable: batchBad, receivedAt, ...(old ? { old } : {}), batchRaw: batchConsent, ...(batchTimeBad ? { batchTimeBad } : {}) }); } catch { message = obj(raw) && deps.attributionBreak !== "throws" ? lastResort(raw, defaults, receivedAt) : undefined; }
      if (message) messages.push(message);
    }
  } catch { /* states nothing */ }
  await recordAttribution(deps, source, messages);
}

/** The person keys of the identity values of a body (see `identityValuesOf` in sources/engine.ts). */
const identityKeysOf = (who: IdentityValues & { visitors?: string[] }): string[] => [...new Set([
  ...(who.visitors ?? []).flatMap((instance_id) => personKeysOf({ instance_id })),
  ...who.userIds.flatMap((user_id) => personKeysOf({ user_id })), ...who.emails.flatMap((email) => personKeysOf({ email })), ...who.phones.flatMap((phone) => personKeysOf({ phone })),
])];

/**
 * A post of the webhook route, after its authentication. It records the event that the mapper of the provider makes of the body (as the route always read it), and the body itself, read in the same way as
 * a post of the engine route: for a body of the shop provider on any topic that either route accepts, the orders and checkouts that it names under every field, every identity value, its own consent and the consent
 * of its cart, as a message that writes no fact. For any other provider, the event of the mapper is linked to every identity value that the same walk finds in the body. Never throws but for the database.
 * The test switch "bodies" reads a body as the route did before: the engine's four topics only, without the consent of the cart, and no body of another provider.
 */
export async function attributeWebhook(
  deps: Deps, source: SourceRow, w: { provider: string; topic: string; payload: unknown; raw: string | Uint8Array; mapped: { event: unknown; scope: ConsentScope } | undefined; now: Date; /** The time that the route gave the body when it authenticated it. */ occurredAt?: string },
): Promise<void> {
  const messages: Message[] = [];
  testReading.oneForm = deps.attributionBreak === "numbers";
  try {
    const topic = w.topic.toLowerCase();
    const old = deps.attributionBreak === "bodies";
    const shop = w.provider === "shopify" && (SIGNED_TOPICS as readonly string[]).includes(topic) && (!old || (ENGINE_TOPICS as readonly string[]).includes(topic));
    let body: Message | undefined;
    if (shop) {
      try { body = engineMessage(topic, readingsOf(w.raw, w.payload), source, w.now, false, w.raw, oldReadingOf(deps), w.occurredAt); } catch { /* states nothing */ }
      if (body && old) body = { ...body, cart: undefined };
    }
    if (w.mapped) {
      const message = messageOf(w.mapped.event, defaultsFor({ ...source, defaultConsentScope: w.mapped.scope }, {}, deps), undefined, { projection: deps.attributionBreak !== "gated", receivedAt: w.now, extra: w.mapped.scope });
      if (message) {
        const who = !shop && !old ? identityValuesOfReadings(topic, readingsOf(w.raw, w.payload)) : undefined;
        messages.push(who ? { ...message, identityKeys: identityKeysOf(who), overflow: who.overflow } : message);
      }
    }
    if (body) messages.push(body);
  } catch { /* states nothing */ }
  await recordAttribution(deps, source, messages);
}

/** The events of a body of the batch route as received, and its batch consent and sent time, without validating the envelope. Never throws. */
export function readBatch(body: unknown): { events: unknown[]; consent?: unknown; sentAt?: string; /** The batch's sent time is present (`sentAt` or `sent_at`) and is not a time that the schema reads. */ timeBad?: boolean } {
  const b = obj(body);
  if (!b) return { events: [] };
  const list = Array.isArray(b.events) ? b.events : Array.isArray(b.batch) ? b.batch : [];
  const sentAt = typeof b.sentAt === "string" ? b.sentAt : typeof b.sent_at === "string" ? b.sent_at : undefined;
  const timeBad = [b.sentAt, b.sent_at].some((v) => v !== undefined && !readableTime(v));
  return { events: list.slice(0, MAX_BATCH), consent: b.consent, ...(sentAt !== undefined ? { sentAt } : {}), ...(timeBad ? { timeBad } : {}) };
}

/**
 * A post of a signed body of the shop provider, read from the body alone. It states what the body states, and names what the body names, whatever the mapper makes of the body. `fact` says that this copy may
 * write the fact of its order: the mapper maps it, the event parses, it is inside the replay window, and it carries a signed time. Only the key and the fields that attribution read are put in the event.
 * `rawText` is the body as it came in: the id of the message is a hash of the topic and of it, so a body of any depth has one (a byte-for-byte replay under the same topic is the same message).
 */
export function engineMessage(topic: string, readings: readonly unknown[], source: SourceRow, now: Date, fact: boolean, rawText?: string | Uint8Array, old?: OldReading, eventAt?: string): Message | undefined {
  const body = engineBody(topic, readings, now, old, eventAt);
  if (!body) return undefined;
  const { identity: who } = body;
  const identityKeys = identityKeysOf(who);
  const event = {
    protocol_version: PROTOCOL_VERSION, event_id: body.orderTopic && body.orderId ? `purchase_${body.orderId}` : `engine_${topic.replace("/", "_")}`, type: "track", event_name: body.orderTopic ? "purchase" : topic.replace("/", "_"),
    occurred_at: body.occurredAt, source: "server", environment: source.environment, build: "engine-outbox", tenant_id: source.workspaceId,
    identity: { instance_id: who.visitors[0], user_id: who.userIds[0] }, traits: { email: who.emails[0], phone: who.phones[0] }, context: { click_ids: {} },
    consent: { scope: body.consent ?? source.defaultConsentScope }, properties: { ...(body.orderId ? { order_id: body.orderId } : {}), ...(body.checkoutId ? { checkout_id: body.checkoutId } : {}) },
  } as unknown as ArchwayEvent;
  // Each body is a message of its own: a byte-for-byte replay under the same topic is the same message, and another body is another one, so a later withdrawal is never dropped for sharing the id of an earlier one.
  // The hash covers the whole body, so it already names the times of the message, and the topic, which decides what the body names and the time of its event (`eventTimeOf`).
  const hash = createHash("sha256");
  hash.update(`${topic}\n`, "utf8");
  if (typeof rawText === "string") hash.update(rawText, "utf8"); else if (rawText) hash.update(rawText); else hash.update(stableHash(readings[readings.length - 1]), "utf8");
  const id = `engine:${hash.digest("hex")}`;
  return {
    event, scope: body.consent ?? "marketing", cart: body.cart, identityKeys, id, fact: fact && body.signed && body.orderId !== undefined,
    names: { orders: body.orderIds, checkouts: body.checkoutIds }, ...(who.overflow ? { overflow: true } : {}), ...(body.unreadable ? { unreadable: true } : {}),
  };
}

/** The readings of a signed body (see `bodyReadings`): from the text as it came in, else the body as the route parsed it. */
function readingsOf(raw: string | Uint8Array | undefined, parsed: unknown): unknown[] {
  try { if (raw !== undefined) return bodyReadings(typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw)); } catch { /* the body as parsed */ }
  return [parsed];
}
/** The old reading of a signed body that a test switch asks for. */
const oldReadingOf = (deps: Deps): OldReading => (deps.attributionBreak === "shapes" || deps.attributionBreak === "cartlimit" ? deps.attributionBreak : undefined);

/**
 * The message of a post of the engine route, from its signed body as received, after the slot of the shop is taken and before its 429 is answered. The body is read here and read again by the route after the limit, as it always was.
 * Only a copy that maps, parses and lies inside the replay window may write the fact of its order, and a stale body is not mapped. Whatever fails here (a body that is not JSON, a mapper that throws on a
 * hostile body) makes the copy write no fact; what the body states and names is still read. Undefined when the body states and names nothing. Never throws.
 */
function engineRequestMessage(deps: Deps, source: SourceRow, topic: string, raw: string, now: Date, replayWindowMs: number): Message | undefined {
  let readings: unknown[];
  testReading.oneForm = deps.attributionBreak === "numbers";
  try { readings = bodyReadings(raw); } catch { return undefined; }
  // The mapper reads the body as the route parsed it (the last reading, which is the plain one).
  const payload = readings[readings.length - 1];
  // A stale body is not mapped. The test switch "unguarded" maps it, and lets a throw out, as a step without these guards would.
  const unguarded = deps.attributionBreak === "unguarded";
  // A copy may write the fact of its order only when the mapper of the engine makes a purchase of it: the decision is the mapper's own.
  const factOf = (): boolean => {
    if (!unguarded && replayWindowProblem(payload, now, replayWindowMs) !== undefined) return false;
    const mapped = mapEnginePayload(source, topic, payload, now);
    return !!mapped && !("rejected" in mapped) && (mapped.event as { event_name?: unknown }).event_name === "purchase" && parseEvent(mapped.event, defaultsFor(source, {}, deps)).ok;
  };
  const fact = ((): boolean => {
    if (unguarded) return factOf();
    try { return factOf(); } catch { return false; }
  })();
  try { return engineMessage(topic, readings, source, now, fact, raw, oldReadingOf(deps)); } catch { return undefined; }
}

/**
 * Records what a signed post of a store's orders states, names and proves: the one step of the engine route and of the Shopify app bridge. `raw` is the body as the store signed it.
 * A caller that judges freshness by another signed time than the body's own passes a `replayWindowMs` of Infinity. Never throws but for the database (AttributionPending).
 */
export async function attributeEnginePost(deps: Deps, source: SourceRow, topic: string, raw: string, now: Date, replayWindowMs = deps.engineReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS): Promise<void> {
  const message = (ENGINE_TOPICS as readonly string[]).includes(topic) ? engineRequestMessage(deps, source, topic, raw, now, replayWindowMs) : undefined;
  if (message) await recordAttribution(deps, source, [message]);
}

/**
 * Prune. It removes rows and nothing else: before it empties or removes a fact it writes a closure for that order, in the same statement, so an order that prune removed cannot come back.
 * The closure is computed from the order id of the row, as the backfill of the migration does. It stays with its order (the view reads it against the order of the fact alone).
 *   emptied  a fact that the view hides is emptied, up to `batch` at a time: every value and hash goes, and the row keeps its order key and times, so a later copy of the order finds the key taken
 *            and cannot insert a fresh, readable fact. An emptied row no longer says why it was hidden, which is why the closure is written first.
 *   facts    a fact past both the retention and the replay window is removed when it is emptied or readable. A hidden fact that is not yet emptied waits for the next pass.
 *   links    a link is removed when it is past the same time, no fact that still has its keys can reach its anchor, and the chain that starts at its anchor holds no permanent refusal of an order or checkout
 *            and no erasure tombstone: such a chain keeps hiding the orders that arrive later and name a key of it. A link that nothing hides is forgotten, as main forgets an event after its retention.
 *   refusals of the dated ones it keeps the latest for each subject and scope. It never removes a permanent one.
 */
export async function pruneAttribution(deps: Deps, o: { factsBefore: Date; refusalsBefore: Date; batch: number }): Promise<{ emptied: number; facts: number; links: number; refusals: number }> {
  return runWithSystemScope(async () => {
    const run = async (query: ReturnType<typeof sql>): Promise<number> => (await deps.db.execute(query)).rowCount ?? 0;
    const closureKind = deps.attributionBreak === "closure" ? "order" : "closed";
    const emptied = await run(sql`
      WITH hidden AS (
        SELECT a.workspace_id, a.order_id FROM order_attribution a
        WHERE a.order_hash IS NOT NULL AND NOT EXISTS (SELECT 1 FROM order_attribution_readable r WHERE r.workspace_id = a.workspace_id AND r.order_id = a.order_id)
        ORDER BY a.workspace_id, a.order_id LIMIT ${o.batch}),
      closures AS (
        INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at)
        SELECT h.workspace_id, ${closureKind}, encode(sha256(convert_to('erasure:order:' || h.order_id, 'UTF8')), 'hex'), 'analytics', '', 'infinity', ${nowOf(deps).toISOString()}::timestamptz
        FROM hidden h ORDER BY 1, 3
        ON CONFLICT DO NOTHING)
      UPDATE order_attribution a SET scope = 'none', visitor_id = NULL, checkout_id = NULL, touches = NULL, click_ids = NULL, order_hash = NULL, checkout_hash = NULL, visitor_hash = NULL, person_hashes = '{}', cart_hash = NULL, click_hash = NULL
      FROM hidden WHERE a.workspace_id = hidden.workspace_id AND a.order_id = hidden.order_id`);
    const facts = await run(sql`
      WITH gone AS (
        SELECT d.workspace_id, d.order_id FROM order_attribution d
        WHERE d.received_at < ${o.factsBefore.toISOString()}::timestamptz
          AND (d.order_hash IS NULL OR EXISTS (SELECT 1 FROM order_attribution_readable r WHERE r.workspace_id = d.workspace_id AND r.order_id = d.order_id))
        ORDER BY d.workspace_id, d.order_id LIMIT ${o.batch}),
      closures AS (
        INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at)
        SELECT g.workspace_id, ${closureKind}, encode(sha256(convert_to('erasure:order:' || g.order_id, 'UTF8')), 'hex'), 'analytics', '', 'infinity', ${nowOf(deps).toISOString()}::timestamptz
        FROM gone g ORDER BY 1, 3
        ON CONFLICT DO NOTHING)
      DELETE FROM order_attribution a USING gone WHERE a.workspace_id = gone.workspace_id AND a.order_id = gone.order_id`);
    const links = await run(sql`
      WITH RECURSIVE reach(workspace_id, hash) AS (
        SELECT workspace_id, order_hash FROM order_attribution WHERE order_hash IS NOT NULL
        UNION SELECT workspace_id, checkout_hash FROM order_attribution WHERE checkout_hash IS NOT NULL
        UNION SELECT l.workspace_id, l.key_hash FROM attribution_links l JOIN reach r ON r.workspace_id = l.workspace_id AND r.hash = l.anchor_hash),
      old AS (
        SELECT l.workspace_id, l.anchor_hash, l.key_hash, l.day FROM attribution_links l
        WHERE l.day < ${o.factsBefore.toISOString().slice(0, 10)}::date AND NOT EXISTS (SELECT 1 FROM reach r WHERE r.workspace_id = l.workspace_id AND r.hash = l.anchor_hash)
          AND NOT EXISTS (
            SELECT 1 FROM attribution_reach(l.workspace_id, ARRAY[l.anchor_hash]) c
            WHERE EXISTS (SELECT 1 FROM attribution_refusals s WHERE s.workspace_id = l.workspace_id AND s.kind IN ('order', 'checkout', 'visitor') AND s.subject_hash = c.hash)
               OR EXISTS (SELECT 1 FROM privacy_erasure_tombstones t WHERE t.workspace_id = l.workspace_id AND t.person_key_hash = c.hash))
        ORDER BY l.workspace_id, l.anchor_hash, l.key_hash, l.day LIMIT ${o.batch})
      DELETE FROM attribution_links l USING old WHERE l.workspace_id = old.workspace_id AND l.anchor_hash = old.anchor_hash AND l.key_hash = old.key_hash AND l.day = old.day`);
    const refusals = await run(sql`
      DELETE FROM attribution_refusals s WHERE (s.workspace_id, s.kind, s.subject_hash, s.scope, s.source) IN (
        SELECT d.workspace_id, d.kind, d.subject_hash, d.scope, d.source FROM attribution_refusals d
        WHERE d.covers_until < 'infinity' AND d.created_at < ${o.refusalsBefore.toISOString()}::timestamptz
          AND EXISTS (SELECT 1 FROM attribution_refusals n WHERE n.workspace_id = d.workspace_id AND n.kind = d.kind AND n.subject_hash = d.subject_hash AND n.scope = d.scope
                      AND n.covers_until < 'infinity' AND (n.covers_until, n.source) > (d.covers_until, d.source))
        LIMIT ${o.batch})`);
    return { emptied, facts, links, refusals };
  });
}

export type OrderAttributionRow = {
  order_id: string; visitor_id: string | null; consent_scope: "analytics" | "marketing";
  touches: Record<string, unknown>[]; click_ids: Record<string, string>; ordered_at: Date; received_at: Date;
};
export type OrderAttributionPage = { rows: OrderAttributionRow[]; next_cursor: string | null };

const encodeCursor = (row: Pick<OrderAttributionRow, "received_at" | "order_id">): string =>
  Buffer.from(JSON.stringify([row.received_at.toISOString(), row.order_id]), "utf8").toString("base64url");
function decodeCursor(cursor: string): { at: Date; orderId: string } | undefined {
  try {
    const [at, orderId] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown[];
    const date = typeof at === "string" ? new Date(at) : undefined;
    return date && !Number.isNaN(date.getTime()) && typeof orderId === "string" ? { at: date, orderId } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Runs a read on one connection, in a transaction of its own, with PostgreSQL's just-in-time compiler off. `SET LOCAL` ends with the transaction, so the connection keeps its own setting.
 * The connection is taken and given back here, and not by `db.transaction`: Drizzle 0.45 sends BEGIN before its `try`, so a BEGIN that fails (the server dropped the connection) would keep the
 * connection out of the pool for good. A connection on which any statement of the read failed is closed and not used again: closing it ends its transaction and the setting with it.
 * A caller that is inside a transaction has no pool: the read then runs in that transaction, and the setting lasts until it ends.
 */
async function readWithoutJit<T>(deps: Deps, workspaceId: string, read: (db: Pick<Deps["db"], "execute">) => Promise<T>): Promise<T> {
  const pool = (deps.db as { $client?: Pool }).$client;
  if (typeof pool?.connect !== "function") {
    if (!currentRlsScope()) {
      await deps.db.execute(sql.raw(`SELECT ${rlsScopeSql({ kind: "workspace", workspaceId })}`));
    }
    await deps.db.execute(sql`SET LOCAL jit = off`);
    return read(deps.db);
  }
  return withScopedClient(
    deps.db,
    currentRlsScope() ?? { kind: "workspace", workspaceId },
    (client) => read(drizzle(client)),
    { setupSql: ["SET LOCAL jit = off"], destroyOnError: true },
  );
}

/**
 * The attribution app's read: the readable facts of a workspace received in [from, to), oldest first, with the order id. Pages by keyset, 500 rows at most. Returns undefined for a cursor that cannot be decoded.
 * The page is read with the just-in-time compiler off (`readWithoutJit`). The planner prices the read-time lookups of the view high. In the measured workloads (PostgreSQL 18, default settings,
 * 3,720 and 200,720 facts) the price was about 2,700 to 3,000 for a fact, which passes `jit_above_cost` at a page of some 35 facts, and the compiler then took longer than the query: a page of
 * 500 of 3,720 facts ran in 13 ms and was compiled for 137 ms. Other data and other statistics give other prices. The setting keeps the compiler out of this read, and out of the rest of a caller's transaction when the read runs inside one.
 */
export async function listOrderAttribution(deps: Deps, workspaceId: string, q: { from?: Date; to?: Date; cursor?: string; limit?: number } = {}): Promise<OrderAttributionPage | undefined> {
  const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
  const after = q.cursor === undefined ? undefined : decodeCursor(q.cursor);
  if (q.cursor !== undefined && !after) return undefined;
  const res = await readWithoutJit(deps, workspaceId, (db) => db.execute<Record<keyof OrderAttributionRow, unknown>>(sql`
    SELECT order_id, visitor_id, consent_scope, touches, click_ids, ordered_at, received_at
    FROM order_attribution_readable
    WHERE workspace_id = ${workspaceId}::uuid
      ${q.from ? sql`AND received_at >= ${q.from.toISOString()}::timestamptz` : sql``}
      ${q.to ? sql`AND received_at < ${q.to.toISOString()}::timestamptz` : sql``}
      ${after ? sql`AND (received_at, order_id) > (${after.at.toISOString()}::timestamptz, ${after.orderId})` : sql``}
    ORDER BY received_at, order_id
    LIMIT ${limit}`));
  const rows = res.rows.map((r) => ({
    order_id: String(r.order_id), visitor_id: r.visitor_id === null ? null : String(r.visitor_id), consent_scope: r.consent_scope as OrderAttributionRow["consent_scope"],
    touches: (r.touches ?? []) as OrderAttributionRow["touches"], click_ids: (r.click_ids ?? {}) as OrderAttributionRow["click_ids"],
    ordered_at: new Date(r.ordered_at as string | Date), received_at: new Date(r.received_at as string | Date),
  }));
  return { rows, next_cursor: rows.length === limit ? encodeCursor(rows[rows.length - 1]!) : null };
}
