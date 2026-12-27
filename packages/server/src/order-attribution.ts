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
// Nothing changes what a fact says, only a refusal takes values away from it, and every row that the step writes depends on the message alone (the one exception is the comparison of a copy with the stored fact, which is made both ways).
// So the order in which messages arrive cannot change which rows are readable. There is no lock here: a row is added with ON CONFLICT DO NOTHING, every statement adds its rows in key order,
// and a request writes one statement for refusals, one for links and one for facts, in that order. More statements follow only when a refusal has met something stored.
//
// Four things hold for the whole step.
//   Reading as received. What a message states and names is read from the message that came in, not from what ingest stores of it: not after the consent gate (which removes identity and order
//   ids below analytics), not after the inherited consent or the source's default, and not after the mapper of the engine route. The engine route reads the signed body alone. The webhook route reads
//   the body in the same way, on every topic of the shop provider that either route accepts (every order and checkout that the body names, every identity value, its consent, the consent of its cart), in
//   addition to the event that its mapper makes; for another provider it links the order or checkout of the mapper's event to every identity value of the body.
//   A shopper's refusal travels, a closure stays. A refusal or an erasure of any key of a chain of links hides every order of the chain. A closure that the system writes for one order stays with that order.
//   Prune leaves a closure. Prune removes rows and nothing else. Before it empties or removes a fact it writes a closure for that order, so an order that prune removed cannot come back.
//   The rows follow the refusal. The transaction that writes a refusal updates the rows that it covers, and a message whose orders are refused already stores no fact and no link (forgetRefused, writeLinks and the
//   insert of the facts). The view hides the rows of a request that overlapped it at once, and the next prune, or the second pass of a Shopify redaction, updates them. A refusal for good (an order, a checkout, an erased person) is written on every order and checkout of its chain, and their facts and links are deleted. A dated withdrawal closes the
//   orders that it covers and empties their facts, and a withdrawal of marketing removes the click ids. What stays is hashes: of the refused orders, checkouts and visitors, and of the erased keys (tombstones).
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
//   2. fact: the first signed copy of a paid order that carries a signed time writes the fact, also when its cart holds no ad data, unless it is refused already. An order that states no consent has the scope none: it is not readable, and it refuses nothing. A cart with ad data but no visitor id gives an empty fact.
//   3. a later signed copy never adds: when it differs from the stored fact in any key, cart content or time, its order is closed for good (counted in the log as "order attribution copy refused"). A copy that
//      meets a fact that prune emptied adds nothing, because prune closed that order before it emptied the fact.
//      When a copy of the same order wrote its fact between the read and the insert, the step starts again from the beginning, in a new transaction.
//   4. links: a message that names an order or a checkout links each of them to every other key it names, and to the other one of the two. The view follows the links, so a refusal or an erasure that
//      meets any key of a chain hides every fact of the chain, whatever the order in which the messages arrived.
import { createHash } from "node:crypto";
import { allowsIdentityLinking, ALIAS_PATHS, applyConsentGate, ConsentBlock, consentFromCategories, consentStatement, effectiveScope, EventEnvelope, hasStatedConsent, isUndecidedConsent, isUnreadableConsent, legacyPhonePersonKeys, parseEvent, personKeysOf, PROTOCOL_VERSION, reconcileEffectiveAt, toCanonicalInput, valuesAtPaths } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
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
import { errorFacts, isTransient, retryDeadlock } from "./safe-error.ts";
import type { CartAttributes } from "./sources/cart-attributes.ts";
import { mapEnginePayload } from "./sources/engine-ingest.ts";
import { DEFAULT_REPLAY_WINDOW_MS, engineBody, ENGINE_TOPICS, identityValuesOfReadings, replayWindowProblem, SIGNED_TOPICS } from "./sources/engine.ts";
import type { IdentityValues, OldReading } from "./sources/engine.ts";
import { SHOPIFY_SHELL_SOURCE_NAME } from "./sources/shopify-source-names.ts";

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
/** The hash of an order or a checkout that a message names. Links lead away from it. `id` is the order as its fact names it, for an erasure: a fact that was emptied has no hash left. */
export type Anchor = { kind: "order" | "checkout"; hash: string; id?: string };
/** An anchor and a key that a message named together with it. `message` numbers the messages of a request. */
export type Link = { message: number; kind: Anchor["kind"]; anchor: string; key: string };

/**
 * A message of a request: an event as received, and what it states about consent. `cart` and `fact` belong to a signed paid order.
 * A signed order of the engine route is read from its body alone (`identityKeys` holds every identity value of the body): all of them are named, whatever the consent of the body, and the fact holds all of them.
 */
export type Message = {
  event: ArchwayEvent; raw?: unknown; scope: ConsentScope; cart?: CartAttributes; fact?: boolean; identityKeys?: string[];
  /** Every phone of the body. `identityKeys` holds their present keys. An earlier release stored some of them under another key (`legacyPhonePersonKeys`), which is linked and compared and never stored in a fact. */
  phones?: string[];
  /**
   * What the dated refusals of this message belong to: a hash of everything that its statement is computed from (the event as received, the batch consent as received and the batch's sent time), so a
   * message sent again byte for byte is the same message and any other content is another. Absent: its event id (the test switch "untimed").
   */
  id?: string;
  /** The orders and checkouts that the message names, and the person keys of every alias that it holds, besides the ones in its event (a body names them under more fields than its mapper reads). */
  names?: { orders: string[]; checkouts: string[]; keys?: string[] };
  /** The signed body states a consent for itself. When neither it nor the cart does, the fact has no scope, and nothing is refused. */
  stated?: boolean;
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
  constructor(reason: unknown) { super("order attribution not recorded; retry"); this.name = "AttributionPending"; this.reason = reason; }
}
/** A copy of the same order wrote its fact between the read and the insert. The transaction rolls back and the step starts again. */
class LostInsert extends Error {}
const MAX_LOST_INSERTS = 5;
const MAX_TRANSIENT_TRIES = 3;

const rowsOf = (rows: readonly Refusal[]) => sql`unnest(
  ${sql.param(rows.map((r) => r.kind))}::text[], ${sql.param(rows.map((r) => r.hash))}::text[], ${sql.param(rows.map((r) => r.scope))}::text[],
  ${sql.param(rows.map((r) => r.source))}::text[], ${sql.param(rows.map((r) => r.until?.toISOString() ?? "infinity"))}::timestamptz[]) AS t(kind, hash, scope, source, until)`;

// A note on `OFFSET 0` in the statements below. PostgreSQL then runs that subquery once for each row, with an index, and does not turn it into a join. Its estimates for these tables are far off (it takes the
// condition of the row level security for one that keeps very few rows), and a join of 500 orders with the facts of a large shop then compares every pair.
// The rows that a statement locks and then changes are in a materialized WITH for a like reason: a subquery with LIMIT and FOR UPDATE can run again for each row of a join, and each time it takes other rows.
/** The same estimates make a statement of a few milliseconds look long enough to compile, which takes some hundred milliseconds. `tx` is in a transaction. (The reader has the same setting, see `listOrderAttribution`.) */
const withoutJit = (tx: Deps) => tx.db.execute(sql`SET LOCAL jit = off`);

/** `hashes`, and every order and checkout whose links lead to one of them: the other direction of `attribution_reach`. */
const leadingTo = (ws: SQL, hashes: SQL): SQL => sql`(
  WITH RECURSIVE back(hash) AS (
    SELECT unnest(${hashes})
    UNION SELECT found.anchor_hash FROM back CROSS JOIN LATERAL (SELECT named.anchor_hash FROM attribution_links named WHERE named.workspace_id = ${ws} AND named.key_hash = back.hash OFFSET 0) found)
  SELECT hash FROM back)`;

/**
 * The one writer of refusals: one statement for any number of rows, added in key order, so two writers never wait for each other's rows in opposite order. The first write of a row wins
 * (ON CONFLICT DO NOTHING), also among the rows of one call. Rows are merged by their full key (kind, subject, scope and source) and never by less: a row of another message is another row, whatever its time.
 * Two rows of one call that share the full key keep the later time. (The test switch "reduced" merges by subject and scope, as a writer that looks only at the view would.)
 * The same statement answers whether a stored fact or link has something that these refusals take away, so that a refusal that meets nothing costs no other statement. It looks for the facts from the hash that
 * is refused: the links lead back from it to its orders and checkouts (`leadingTo`), and every read has an index, so the cost does not grow with the number of facts.
 *
 * An order or a checkout that is refused for good refuses every order and checkout that leads to it, in this statement too. Two requests that refuse the two ends of one chain then add the same rows in the same order.
 */
async function writeRefusals(tx: Deps, workspaceId: string, rows: readonly Refusal[]): Promise<boolean> {
  const byKey = new Map<string, Refusal>();
  for (const r of rows) {
    const key = tx.attributionVariant === "reduced" && r.until !== null ? `${r.kind}|${r.hash}|${r.scope}|dated` : `${r.kind}|${r.hash}|${r.scope}|${r.source}`;
    const kept = byKey.get(key);
    if (!kept || (r.until !== null && kept.until !== null && r.until > kept.until)) byKey.set(key, r);
  }
  if (byKey.size === 0) return false;
  const ws = sql`${workspaceId}::uuid`;
  const runInsert = () => tx.db.execute<{ met: boolean }>(sql`
    WITH stated AS MATERIALIZED (SELECT * FROM ${rowsOf([...byKey.values()])}),
    good AS MATERIALIZED (SELECT hash FROM stated WHERE ${tx.attributionVariant !== "later"}::boolean AND kind IN ('order', 'checkout') AND scope = 'analytics' AND until = 'infinity'),
    chained AS MATERIALIZED (
      SELECT DISTINCT b.hash, EXISTS (SELECT 1 FROM order_attribution a WHERE a.workspace_id = ${ws} AND a.checkout_hash = b.hash OFFSET 0) AS checkout
      FROM good g CROSS JOIN LATERAL ${leadingTo(ws, sql`ARRAY[g.hash]`)} b WHERE b.hash NOT IN (SELECT hash FROM good)),
    added AS (
      INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at)
      SELECT ${ws}, kind, hash, scope, source, until, ${nowOf(tx).toISOString()}::timestamptz FROM (
        SELECT * FROM stated UNION ALL SELECT CASE WHEN checkout THEN 'checkout' ELSE 'order' END, hash, 'analytics', '', 'infinity' FROM chained) AS one
      ORDER BY kind, hash, scope, source
      ON CONFLICT DO NOTHING)
    SELECT EXISTS (
        SELECT 1 FROM stated s
        CROSS JOIN LATERAL (SELECT ARRAY(SELECT x.hash FROM attribution_reach(${ws}, ARRAY${leadingTo(ws, sql`ARRAY[s.hash]`)}) x) AS hashes OFFSET 0) c
        JOIN order_attribution a ON a.workspace_id = ${ws} AND (a.order_hash = ANY (c.hashes) OR a.checkout_hash = ANY (c.hashes) OR a.visitor_hash = s.hash)
        WHERE s.kind <> 'closed' AND a.ordered_at <= s.until AND (s.scope = 'analytics' OR a.click_ids <> '{}'::jsonb))
      OR EXISTS (SELECT 1 FROM stated s JOIN attribution_links l ON l.workspace_id = ${ws} AND l.anchor_hash = s.hash WHERE s.kind <> 'closed' AND s.scope = 'analytics' AND s.until = 'infinity') AS met`);
  const res = await (currentRlsScope() ? runInsert() : runWithWorkspaceScope(workspaceId, runInsert));
  return res.rows[0]!.met;
}

/** True when an order or checkout in `hashes` is refused for good, or a person in it is erased. Whatever reaches such a hash is hidden for ever. A closure, a dated withdrawal and a refusal of click ids are not this. */
const refusedForGood = (ws: SQL, hashes: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM unnest(${hashes}) AS one(hash)
  WHERE EXISTS (SELECT 1 FROM attribution_refusals s WHERE s.workspace_id = ${ws} AND s.kind IN ('order', 'checkout') AND s.subject_hash = one.hash AND s.scope = 'analytics' AND s.covers_until = 'infinity' OFFSET 0)
     OR EXISTS (SELECT 1 FROM privacy_erasure_tombstones t WHERE t.workspace_id = ${ws} AND t.person_key_hash = one.hash OFFSET 0))`;

/**
 * The one writer of links: one statement, added in key order, the first write of a row wins. A message whose chain is refused for good adds no link: its orders and checkouts are refused for good themselves,
 * which hides whatever reaches them, and a hash of the shopper is not stored. A message whose orders are all closed adds none either, unless its chain still has a fact: no fact is left that a link could hide. Returns whether `forgetRefused` has something to do: a message was refused so, or a stored fact of its chain is covered now.
 */
async function writeLinks(tx: Deps, workspaceId: string, links: readonly Link[]): Promise<boolean> {
  if (links.length === 0) return false;
  const ws = sql`${workspaceId}::uuid`;
  const keep = tx.attributionVariant === "later";
  const res = await tx.db.execute<{ met: boolean }>(sql`
    WITH named AS MATERIALIZED (
      SELECT * FROM unnest(${sql.param(links.map((l) => l.message))}::int[], ${sql.param(links.map((l) => l.kind))}::text[], ${sql.param(links.map((l) => l.anchor))}::text[], ${sql.param(links.map((l) => l.key))}::text[]) AS n(message, kind, anchor, key)),
    chains AS MATERIALIZED (
      SELECT m.message, ${keep ? sql`false` : refusedForGood(ws, sql`c.hashes`)} AS refused, EXISTS (
          SELECT 1 FROM order_attribution a JOIN attribution_refusals s ON s.workspace_id = ${ws} AND s.kind IN ('order', 'checkout', 'visitor') AND s.subject_hash = ANY (c.hashes) AND a.ordered_at <= s.covers_until
          WHERE a.workspace_id = ${ws} AND (a.order_hash = ANY (c.hashes) OR a.checkout_hash = ANY (c.hashes)) AND (s.scope = 'analytics' OR a.click_ids <> '{}'::jsonb)) AS covered,
        ${keep ? sql`false` : sql`m.orders > 0 AND m.orders = (SELECT count(DISTINCT s.subject_hash) FROM attribution_refusals s WHERE s.workspace_id = ${ws} AND s.kind = 'closed' AND s.subject_hash = ANY (m.order_hashes))
          AND NOT EXISTS (SELECT 1 FROM order_attribution a WHERE a.workspace_id = ${ws} AND a.order_hash = ANY (c.hashes))
          AND NOT EXISTS (SELECT 1 FROM order_attribution a WHERE a.workspace_id = ${ws} AND a.checkout_hash = ANY (c.hashes))`} AS closed
      FROM (SELECT message, count(DISTINCT anchor) FILTER (WHERE kind = 'order') AS orders, array_agg(DISTINCT anchor) FILTER (WHERE kind = 'order') AS order_hashes FROM named GROUP BY message) m
      CROSS JOIN LATERAL (SELECT ARRAY(
        SELECT x.hash FROM attribution_reach(${ws}, ARRAY(SELECT DISTINCT n.anchor FROM named n WHERE n.message = m.message)) x UNION SELECT n.key FROM named n WHERE n.message = m.message) AS hashes OFFSET 0) c),
    refused AS (
      INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at)
      SELECT DISTINCT ${ws}, n.kind, n.anchor, 'analytics', '', 'infinity'::timestamptz, ${nowOf(tx).toISOString()}::timestamptz FROM named n JOIN chains c USING (message) WHERE c.refused
      ORDER BY 2, 3 ON CONFLICT DO NOTHING),
    added AS (
      INSERT INTO attribution_links (workspace_id, anchor_hash, key_hash, day)
      SELECT DISTINCT ${ws}, n.anchor, n.key, ${tx.attributionVariant === "oneday" ? "1970-01-01" : nowOf(tx).toISOString().slice(0, 10)}::date FROM named n JOIN chains c USING (message) WHERE NOT c.refused AND NOT c.closed
      ORDER BY 2, 3 ON CONFLICT DO NOTHING)
    SELECT bool_or(refused OR covered) AS met FROM chains`);
  return res.rows[0]!.met;
}

/** The orders and checkouts of stored events: an erasure that deletes the events refuses them for good. */
export const anchorsOfEvents = (found: readonly { eventId: string; orderId?: unknown; checkoutId?: unknown }[]): Anchor[] => found.flatMap(({ eventId, orderId, checkoutId }) => [
  // The ids are the JSON values of the stored event, read as the step reads them.
  ...orderIdsOf({ event_id: eventId, properties: { order_id: orderId } }).map((id): Anchor => ({ kind: "order", hash: erasureHashOf(`order:${id}`), id })),
  ...idForms(checkoutId).map((id): Anchor => ({ kind: "checkout", hash: erasureHashOf(`checkout:${id}`) })),
]);

/**
 * Deletes what is refused for good, and empties what a dated refusal hides. A chain of links that holds a refusal of an order or checkout for good, or an erased person, hides every order that reaches it. So each
 * order and checkout of the chain is refused for good itself, and then its links and its facts are not needed to hide anything: they go. A chain never runs through a person or a visitor, so another shopper of
 * the same browser keeps her orders. What stays is the hash of each order and checkout, which refuses a copy that arrives later.
 *   refuse   orders and checkouts to refuse for good now
 *   anchors  orders and checkouts to look at
 *   keys     hashes of persons and visitors to look at, with every order and checkout that a link joins to one. A fact is written together with a link from its order to every person key that it holds. The visitor
 *            of its cart has no link, and is found by the column of the fact.
 *
 * One order of writes, here and in every other writer of these tables: refusals, then facts, then links, and the rows of one statement in the order of their key. So two of them do not wait for each other in
 * opposite order. A step adds its links before its fact, and it can meet a chain that another request is closing: such a pair can still wait for each other, so every caller runs again on a deadlock (`retryDeadlock`).
 */
export async function forgetRefused(tx: Deps, workspaceId: string, o: { refuse?: readonly Anchor[]; anchors?: readonly string[]; keys?: readonly string[] }): Promise<void> {
  const refuse = o.refuse ?? [];
  if (tx.attributionVariant === "later") { await writeRefusals(tx, workspaceId, refuse.map((a) => permanent(a.kind, a.hash))); return; }
  await withoutJit(tx);
  const ws = sql`${workspaceId}::uuid`;
  const keys = sql`${sql.param([...new Set(o.keys ?? [])])}::text[]`;
  const given = sql`${sql.param([...new Set(refuse.map((a) => a.hash))])}::text[]`;
  const found = await tx.db.execute<{ hash: string; kind: Anchor["kind"]; refused: boolean; known: boolean }>(sql`
    WITH facts AS MATERIALIZED (
      SELECT order_hash, checkout_hash FROM order_attribution WHERE workspace_id = ${ws} AND order_hash IS NOT NULL AND visitor_hash = ANY (${keys})),
    roots AS MATERIALIZED (
      SELECT order_hash AS hash FROM facts UNION SELECT checkout_hash FROM facts WHERE checkout_hash IS NOT NULL
      UNION SELECT b.hash FROM ${leadingTo(ws, sql`${given} || ${sql.param([...new Set(o.anchors ?? [])])}::text[] || ${keys}`)} b WHERE b.hash <> ALL (${keys})),
    chain AS MATERIALIZED (SELECT r.hash AS root, x.hash FROM roots r CROSS JOIN LATERAL attribution_reach(${ws}, ARRAY[r.hash]) x),
    hit AS MATERIALIZED (
      SELECT DISTINCT c.root FROM chain c LEFT JOIN order_attribution a ON a.workspace_id = ${ws} AND (a.order_hash = c.hash OR a.checkout_hash = c.hash)
      WHERE c.hash IN (SELECT unnest(${given})) OR ${refusedForGood(ws, sql`ARRAY[c.hash, a.visitor_hash] || a.person_hashes`)})
    SELECT c.hash, bool_or(h.root IS NOT NULL) AS refused,
           CASE WHEN EXISTS (SELECT 1 FROM order_attribution a WHERE a.workspace_id = ${ws} AND a.checkout_hash = c.hash OFFSET 0) THEN 'checkout' ELSE 'order' END AS kind,
           EXISTS (SELECT 1 FROM attribution_refusals s WHERE s.workspace_id = ${ws} AND s.kind IN ('order', 'checkout') AND s.subject_hash = c.hash AND s.scope = 'analytics' AND s.covers_until = 'infinity' OFFSET 0) AS known
    FROM chain c LEFT JOIN hit h ON h.root = c.root
    WHERE c.hash IN (SELECT hash FROM roots) OR EXISTS (SELECT 1 FROM attribution_links l WHERE l.workspace_id = ${ws} AND l.anchor_hash = c.hash OFFSET 0)
    GROUP BY c.hash`);
  const gone = found.rows.filter((r) => r.refused).map((r) => r.hash);
  const kindOf = new Map(refuse.map((a) => [a.hash, a.kind]));
  // The links do not say whether a hash is of an order or of a checkout, and the view does not ask: a hash that neither the caller nor a fact calls a checkout is written as an order.
  await writeRefusals(tx, workspaceId, found.rows.filter((r) => r.refused && !r.known).map((r) => permanent(kindOf.get(r.hash) ?? r.kind, r.hash)));
  const others = found.rows.filter((r) => !r.refused).map((r) => r.hash);
  if (others.length > 0) {
    const only = sql`a.workspace_id = ${ws} AND (a.order_hash = ANY (${sql.param(others)}::text[]) OR a.checkout_hash = ANY (${sql.param(others)}::text[]))`;
    await emptyHidden(tx, only);
    await dropClickIds(tx, only);
  }
  if (gone.length > 0) {
    const hashes = sql`${sql.param(gone)}::text[]`;
    await tx.db.execute(sql`
      WITH k AS MATERIALIZED (
        SELECT workspace_id, order_id FROM order_attribution
        WHERE workspace_id = ${ws} AND (order_hash = ANY (${hashes}) OR checkout_hash = ANY (${hashes}) OR order_id = ANY (${sql.param(refuse.flatMap((a) => a.id ?? []))}::text[]))
        ORDER BY 1, 2 FOR UPDATE)
      DELETE FROM order_attribution a USING k
      WHERE a.workspace_id = k.workspace_id AND a.order_id = k.order_id`);
    await deleteLinks(tx, sql`SELECT workspace_id, anchor_hash, key_hash, day FROM attribution_links WHERE workspace_id = ${ws} AND anchor_hash = ANY (${hashes})`);
  }
  if (others.length > 0) await dropClosedLinks(tx, sql`SELECT workspace_id, subject_hash AS hash FROM attribution_refusals WHERE workspace_id = ${ws} AND kind = 'closed' AND subject_hash = ANY (${sql.param(others)}::text[])`);
}

/** Deletes the links that `rows` selects (the four columns of their key), in the order of their key. */
async function deleteLinks(deps: Deps, rows: SQL): Promise<number> {
  const res = await deps.db.execute(sql`
    WITH chosen AS MATERIALIZED (${rows}),
    held AS (
      SELECT l.workspace_id, l.anchor_hash, l.key_hash, l.day FROM (SELECT * FROM chosen ORDER BY workspace_id, anchor_hash, key_hash, day) c CROSS JOIN LATERAL (
        SELECT * FROM attribution_links k WHERE k.workspace_id = c.workspace_id AND k.anchor_hash = c.anchor_hash AND k.key_hash = c.key_hash AND k.day = c.day FOR UPDATE) l)
    DELETE FROM attribution_links l USING held h WHERE l.workspace_id = h.workspace_id AND l.anchor_hash = h.anchor_hash AND l.key_hash = h.key_hash AND l.day = h.day`);
  return res.rowCount ?? 0;
}

/**
 * Removes the links of `orders` (closed orders, by hash) when their chain has no fact left: nothing is left that such a link could hide. A link that leads to a refusal stays, because another order of the checkout may need it. The hash of an email, a
 * phone or a customer leads to none. The links of a chain go in one statement: a chain is found from the links of its order, so one that lost only those would not be found again.
 */
const dropClosedLinks = (deps: Deps, orders: SQL): Promise<number> => deleteLinks(deps, sql`
      SELECT l.workspace_id, l.anchor_hash, l.key_hash, l.day FROM (
        SELECT DISTINCT o.workspace_id, x.hash FROM (${orders}) o
        CROSS JOIN LATERAL (SELECT ARRAY(SELECT r.hash FROM attribution_reach(o.workspace_id, ARRAY[o.hash]) r) AS hashes OFFSET 0) c
        CROSS JOIN LATERAL unnest(c.hashes) AS x(hash)
        WHERE NOT EXISTS (SELECT 1 FROM order_attribution a WHERE a.workspace_id = o.workspace_id AND a.order_hash = ANY (c.hashes) OFFSET 0)
          AND NOT EXISTS (SELECT 1 FROM order_attribution a WHERE a.workspace_id = o.workspace_id AND a.checkout_hash = ANY (c.hashes) OFFSET 0)) c
      CROSS JOIN LATERAL (SELECT * FROM attribution_links k WHERE k.workspace_id = c.workspace_id AND k.anchor_hash = c.hash OFFSET 0) l
      WHERE NOT ${leadsToRefusal(sql`l.workspace_id`, sql`l.key_hash`)}`);

/** True when `hash`, or a hash that its links lead to, is refused or erased, in any way but a closure. */
const leadsToRefusal = (ws: SQL, hash: SQL): SQL => sql`EXISTS (
            SELECT 1 FROM attribution_reach(${ws}, ARRAY[${hash}]) c
            WHERE EXISTS (SELECT 1 FROM attribution_refusals s WHERE s.workspace_id = ${ws} AND s.kind IN ('order', 'checkout', 'visitor') AND s.subject_hash = c.hash OFFSET 0)
               OR EXISTS (SELECT 1 FROM privacy_erasure_tombstones t WHERE t.workspace_id = ${ws} AND t.person_key_hash = c.hash OFFSET 0) OFFSET 0)`;

/** Removes the click ids of the facts that the view reads at analytics: what the shopper withdrew. The hash of the click ids stays, because a copy of the order that is sent again must still agree with the fact. */
async function dropClickIds(deps: Deps, only: SQL): Promise<number> {
  const res = await deps.db.execute(sql`
    WITH t AS MATERIALIZED (
      SELECT a.workspace_id, a.order_id FROM order_attribution a
      WHERE ${only} AND a.scope = 'marketing' AND EXISTS (SELECT 1 FROM order_attribution_readable r WHERE r.workspace_id = a.workspace_id AND r.order_id = a.order_id AND r.consent_scope = 'analytics' OFFSET 0)
      ORDER BY 1, 2 FOR UPDATE OF a)
    UPDATE order_attribution u SET scope = 'analytics', click_ids = '{}'::jsonb FROM t
    WHERE u.workspace_id = t.workspace_id AND u.order_id = t.order_id`);
  return res.rowCount ?? 0;
}

/**
 * Empties the facts among `only` that the view hides: every value and hash goes, and the row keeps its order key and times. The closure is written in the same statement, because an emptied row no longer says why it
 * was hidden, and before the facts are locked (`held` reads how many were written). The step, the erasures and the prune use this one statement.
 */
async function emptyHidden(deps: Deps, only: SQL): Promise<number> {
  const closureKind = deps.attributionVariant === "closure" ? "order" : "closed";
  const res = await deps.db.execute(sql`
      WITH hidden AS MATERIALIZED (
        SELECT a.workspace_id, a.order_id FROM order_attribution a
        WHERE ${only} AND a.order_hash IS NOT NULL AND NOT EXISTS (SELECT 1 FROM order_attribution_readable r WHERE r.workspace_id = a.workspace_id AND r.order_id = a.order_id OFFSET 0)),
      closures AS (
        INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at)
        SELECT h.workspace_id, ${closureKind}, encode(sha256(convert_to('erasure:order:' || h.order_id, 'UTF8')), 'hex'), 'analytics', '', 'infinity', ${nowOf(deps).toISOString()}::timestamptz
        FROM hidden h ORDER BY 1, 3
        ON CONFLICT DO NOTHING RETURNING 1),
      held AS (
        SELECT a.workspace_id, a.order_id FROM order_attribution a JOIN hidden h ON h.workspace_id = a.workspace_id AND h.order_id = a.order_id
        WHERE (SELECT count(*) FROM closures) >= 0 ORDER BY 1, 2 FOR UPDATE OF a)
      UPDATE order_attribution a SET scope = 'none', visitor_id = NULL, checkout_id = NULL, touches = NULL, click_ids = NULL, order_hash = NULL, checkout_hash = NULL, visitor_hash = NULL, person_hashes = '{}', cart_hash = NULL, click_hash = NULL
      FROM held WHERE a.workspace_id = held.workspace_id AND a.order_id = held.order_id`);
  return res.rowCount ?? 0;
}

const hashOf = (value: unknown): string => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

type Fact = {
  orderId: string; scope: "analytics" | "marketing" | "none"; visitorId: string | null; touches: Record<string, unknown>[]; clickIds: Record<string, unknown>;
  orderHash: string; checkoutHash: string | null; visitorHash: string | null; personHashes: string[]; cartHash: string | null; clickHash: string | null; orderedAt: Date;
  /** Every hash under which a release stores a phone of this copy, and the one hash that stands for the phone, or NO_PHONE (`phonesOf`). */
  phones: Map<string, string>;
};

/**
 * The fact of a signed paid order, from the copy as received: the stated scope (the strictest of the cart, the order's own consent and Global Privacy Control), the values that scope allows, and the
 * hashes of every key the copy names (checkout, cart visitor, and every email, phone, customer id and device of the body as person hashes). A scope below analytics keeps no value, and so does a cart without a visitor id.
 */
function factOf(workspaceId: string, m: Message, orderId: string, noKeys: boolean): Fact {
  const cart = m.cart;
  const orderScope = m.overflow || m.unreadable ? "denied" : strictest(m.scope, cart?.consentScope ?? (m.stated ? "marketing" : "unknown"));
  const scope = orderScope === "marketing" || orderScope === "analytics" ? orderScope : "none";
  const visitor = cart?.visitorId;
  const withValues = scope !== "none" && visitor !== undefined;
  const checkoutId = checkoutIdOf(m.event);
  const keys = [...canonicalStoredPersonKeys(m.event, m.raw), ...(m.identityKeys ?? [])];
  return {
    orderId, scope, visitorId: withValues ? visitor : null, touches: withValues ? cart?.touches ?? [] : [],
    clickIds: withValues && scope === "marketing" ? cart?.clickIds ?? {} : {},
    orderHash: erasureHashOf(`order:${orderId}`), checkoutHash: checkoutId ? erasureHashOf(`checkout:${checkoutId}`) : null, visitorHash: visitor ? erasureHashOf(`iid:${visitor}`) : null,
    personHashes: noKeys ? [] : [...new Set(erasureGuardsForKeys(workspaceId, keys).tombstoneHashes)].sort(),
    // The cart's content as received: its visitor and touches, and its click ids when the cart's consent lets them be read. A copy that reads fewer values is a different copy.
    cartHash: cart ? hashOf([cart.visitorId ?? null, cart.touches ?? []]) : null,
    clickHash: cart?.clickIds ? hashOf(cart.clickIds) : null,
    orderedAt: new Date(m.event.occurred_at),
    phones: phonesOf([m.event.traits?.phone, ...(m.phones ?? [])]),
  };
}

type Stored = { order_id: string; order_hash: string | null; checkout_hash: string | null; visitor_hash: string | null; person_hashes: string[]; cart_hash: string | null; click_hash: string | null; ordered_at: string | Date };
const asStored = (f: Fact): Stored => ({ order_id: f.orderId, order_hash: f.orderHash, checkout_hash: f.checkoutHash, visitor_hash: f.visitorHash, person_hashes: f.personHashes, cart_hash: f.cartHash, click_hash: f.clickHash, ordered_at: f.orderedAt });
/**
 * Copies agree. Copies of one order agree, or the order is refused for good. Both ways: a later copy that names a key, cart content or a click id that the stored fact lacks, and one that lacks what the
 * stored fact has, both differ, and so does a copy with another time of the order. A phone is the same phone under each of its hashes, on both sides. Nothing is skipped because one side has no value. (A fact that prune emptied is not compared: see the step.)
 */
const differs = (copy: Fact, stored: Stored): boolean => {
  const peopleOf = (hashes: readonly string[]): Set<string> => new Set(hashes.map((h) => copy.phones.get(h) ?? h).filter((h) => h !== NO_PHONE));
  const named = peopleOf(copy.personHashes);
  const people = peopleOf(stored.person_hashes);
  return copy.visitorHash !== stored.visitor_hash || copy.checkoutHash !== stored.checkout_hash || copy.cartHash !== stored.cart_hash || copy.clickHash !== stored.click_hash
    || copy.orderedAt.getTime() !== new Date(stored.ordered_at).getTime()
    || named.size !== people.size || [...named].some((h) => !people.has(h));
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
  const at = own && visitors.length > 0 ? (unreadable ? (m.receiptOnly ? receivedAt : laterOf(receivedAt, effectiveAtOf(m.event, receivedAt))) : m.receiptOnly && deps.attributionVariant !== "doublecorrect" ? receivedAt : effectiveAtOf(m.event, receivedAt)) : undefined;
  return [
    ...(m.overflow ? [...orders.map((id) => permanent("order", erasureHashOf(`order:${id}`))), ...checkouts.map((id) => permanent("checkout", erasureHashOf(`checkout:${id}`)))] : []),
    ...(order ? orders.map((id) => permanent("order", erasureHashOf(`order:${id}`), order)) : []),
    // The cart's consent speaks for the orders. When it refuses them, a checkout that the same message names leads to a refused order, so it is refused too, and no link has to say so.
    ...(own ?? (orders.length > 0 && order === "analytics") ? checkouts.map((id) => permanent("checkout", erasureHashOf(`checkout:${id}`), order === "analytics" ? order : own)) : []),
    ...(own && at ? visitors.map((id): Refusal => ({ kind: "visitor", hash: erasureHashOf(`iid:${id}`), scope: own, until: at, source })) : []),
  ];
}

/** The links of a message: each anchor it names to every key it names and to the other anchor. */
function linksOf(message: number, anchors: readonly Anchor[], keys: readonly string[]): Link[] {
  return anchors.flatMap(({ kind, hash }) => [...new Set([...keys, ...anchors.map((a) => a.hash)])].filter((key) => key !== hash).map((key): Link => ({ message, kind, anchor: hash, key })));
}

/**
 * The step. It adds, in one transaction, the refusals every message states and the links it names, the fact of every signed paid order, and the refusal of an order whose later copy differs.
 * A step that has only links to add (no refusal, no fact) sends its one statement without a transaction: one INSERT ... ON CONFLICT DO NOTHING is atomic by itself.
 * It takes no lock. It reads once (the stored facts of the orders it may write), then writes one statement of refusals, one of links and one of facts, in that order. Whatever it writes depends on the
 * messages alone, except the refusal of a differing copy, which compares the copy with the stored fact both ways. A request that states no consent and names no order or checkout does no database work.
 */
/** Wraps a caller-supplied pre-write rejection (e.g. disabled/erasing shop) so it bypasses AttributionPending retry wrapping. */
class BeforeWriteRejected extends Error {
  readonly causeError: unknown;
  constructor(causeError: unknown) { super("beforeWrite rejected"); this.causeError = causeError; }
}

export async function recordAttribution(deps: Deps, source: SourceRow, messages: readonly Message[]): Promise<void> {
  await recordAttributionInternal(deps, source, messages, {});
}

async function recordAttributionInternal(
  deps: Deps,
  source: SourceRow,
  messages: readonly Message[],
  opts: { keepOrderOnFactFailure?: boolean; beforeWrite?: (tx: Deps) => Promise<void> },
): Promise<{ pending?: AttributionPending; insertedOrderIds: string[]; anchorHashes: string[] }> {
  const ws = source.workspaceId;
  const receivedAt = nowOf(deps);
  const keepOrderOnFactFailure = opts.keepOrderOnFactFailure === true;
  // A message that cannot be read states nothing and never fails the request (no changed answer): only the database work below can. What a message states and names is read apart from its fact: a fact
  // that cannot be made does not lose the statement.
  const items = messages.flatMap((m, message) => {
    try {
      // Reading as received. The test switch "gated" reads it as ingest stores it, to show that the arrival tests notice.
      const gated = deps.attributionVariant === "gated";
      const event = gated ? applyConsentGate({ ...m.event, tenant_id: ws }, effectiveScope(m.event.consent)) : m.event;
      const own = event.type === "group" || event.event_name === "group" ? { ...event, traits: {} } : event;
      const stored = canonicalStoredPersonKeys(own, m.raw);
      const keys = [...new Set([...stored, ...(m.names?.keys ?? [])])];
      // The keys that ingest guards, read from the message as received: the keys above and the previous identity of an alias. The test switch "guardkeys" links the first only.
      const guarded = deps.attributionVariant === "guardkeys" ? stored : [...new Set([...guardKeysOf(event, m.raw), ...(m.names?.keys ?? [])])];
      const old = deps.attributionVariant === "ids";
      // The test switch "ids" reads an id the way it was read before (a text only): the names that the step takes from the message as received are not added then.
      const named = old ? undefined : m.names;
      const orderIds = orderIdsOf(event, old, deps.attributionVariant === "onename");
      // The test switch "overflow" reads a body that had too many values as one that had not: the values past the limit are simply not read.
      const read = m.overflow && deps.attributionVariant === "overflow" ? { ...m, overflow: false } : m.unreadable && deps.attributionVariant === "unreadable" ? { ...m, unreadable: false } : m;
      const orders = [...new Set([...orderIds, ...(deps.attributionVariant === "onename" ? [] : named?.orders ?? [])])];
      const checkouts = [...new Set([...checkoutIdsOf(event, old), ...(named?.checkouts ?? [])])];
      const anchors = [...orders.map((id): Anchor => ({ kind: "order", hash: erasureHashOf(`order:${id}`) })), ...checkouts.map((id): Anchor => ({ kind: "checkout", hash: erasureHashOf(`checkout:${id}`) }))];
      const identity = !gated || allowsIdentityLinking(effectiveScope(m.event.consent)) ? [...(m.identityKeys ?? []), ...(m.phones ?? []).flatMap(legacyPhonePersonKeys)] : [];
      // A dated refusal belongs to the message: the key holds the hash of everything that the statement is computed from (Message.id).
      const identifier = deps.attributionVariant === "untimed" ? m.event.event_id : m.id ?? m.event.event_id;
      const base = {
        m: read, orders, checkouts, anchors, orderId: orderIds[0], source: erasureHashOf(`message:${source.id}:${identifier}`),
        // The visitors that a statement refuses are every instance key that the message names, the same keys that its links are made from: the stored keys, the previous identity of an alias as the event carries it,
        // the names of the raw aliases and every visitor form of a signed body. (The test switch "guardkeys" narrows the links, not this.)
        visitors: [...new Set([...keys, ...guarded, ...identity].flatMap((k) => (k.startsWith("iid:") && k.slice(4).trim() ? [k.slice(4).trim()] : [])))],
        links: anchors.length > 0 && deps.attributionVariant !== "linking" ? linksOf(message, anchors, erasureGuardsForKeys(ws, [...guarded, ...identity]).tombstoneHashes) : [],
      };
      let fact: Fact | undefined;
      try { fact = m.fact && orderIds[0] ? factOf(ws, read, orderIds[0], deps.attributionVariant === "keys") : undefined; } catch { /* no fact: the statement above stays */ }
      const stated = statementsOf(deps, read, base.source, base.visitors, receivedAt, orders, checkouts);
      // A message that refuses its own orders and checkouts for good needs no link and no fact to hide them, so none is written.
      const refuses = deps.attributionVariant !== "later" && stated.some((r) => r.kind !== "visitor" && r.scope === "analytics");
      return [{ ...base, stated, ...(refuses ? { links: [], fact: undefined } : { fact }) }];
    } catch {
      return [];
    }
  });
  const statements = items.flatMap((i) => i.stated);
  const links = items.flatMap((i) => i.links);
  const facts = items.flatMap((i) => (i.fact ? [i.fact] : []));
  if (statements.length === 0 && links.length === 0 && facts.length === 0) {
    if (opts.beforeWrite) await runWithWorkspaceScope(ws, () => inTransaction(deps, opts.beforeWrite!));
    return { insertedOrderIds: [], anchorHashes: [] };
  }
  const onlyLinks = !opts.beforeWrite && facts.length === 0 && statements.length === 0 && links.length > 0;

  const write = async (tx: Deps): Promise<{ pending?: AttributionPending; insertedOrderIds: string[]; anchorHashes: string[] }> => {
    if (opts.beforeWrite) {
      try {
        await opts.beforeWrite(tx);
      } catch (err) {
        throw new BeforeWriteRejected(err);
      }
    }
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
    const closure = (f: Fact): Refusal => (deps.attributionVariant === "closure" ? permanent("order", f.orderHash) : closed(f.orderHash));
    const refusalMet = await writeRefusals(tx, ws, deps.attributionVariant === "copies" ? statements : [...statements, ...added.map(closure)]);
    await deps.attributionAfterRefusals?.(tx);
    const linkMet = await writeLinks(tx, ws, links);
    const freshFacts = [...firstOf.values()];
    let factMet = false;
    let insertedOrderIds: string[] = [];
    const writtenAnchors = new Set<string>(links.map((l) => l.anchor));
    let factPending: AttributionPending | undefined;
    if (keepOrderOnFactFailure && freshFacts.length > 0) {
      // Savepoint ONLY the `order_attribution` insert so a fact-table failure still commits refusals and links
      // (plus fallback cart-visitor links) before the bridge stores the order and replies 503 for Shopify retry.
      await tx.db.execute(sql`SAVEPOINT attribution_fact_insert`);
      try {
        const res = await insertFacts(tx, freshFacts);
        factMet = res.refused;
        insertedOrderIds = res.insertedOrderIds;
        await tx.db.execute(sql`RELEASE SAVEPOINT attribution_fact_insert`);
      } catch (error) {
        await tx.db.execute(sql`ROLLBACK TO SAVEPOINT attribution_fact_insert`);
        await tx.db.execute(sql`RELEASE SAVEPOINT attribution_fact_insert`);
        if (error instanceof LostInsert || isTransient(error)) throw error;
        const fallbackCartLinks = items.flatMap((item, idx) => {
          const visitor = item.m.cart?.visitorId;
          if (!visitor || item.anchors.length === 0) return [];
          return linksOf(idx, item.anchors, erasureGuardsForKeys(ws, [`iid:${visitor}`]).tombstoneHashes);
        });
        if (fallbackCartLinks.length > 0) {
          for (const l of fallbackCartLinks) writtenAnchors.add(l.anchor);
          await writeLinks(tx, ws, fallbackCartLinks);
        }
        tx.log?.({ level: "error", msg: "order attribution not recorded", ...errorFacts(error) });
        factPending = new AttributionPending(error);
      }
    } else {
      const res = await insertFacts(tx, freshFacts);
      factMet = res.refused;
      insertedOrderIds = res.insertedOrderIds;
    }
    // Only when a refusal and something stored have met: a paid order that nothing refuses costs no statement here.
    if (refusalMet || linkMet || factMet) {
      const forget = (inner: Deps) => forgetRefused(inner, ws, { anchors: items.flatMap((i) => i.anchors.map((a) => a.hash)), keys: statements.flatMap((r) => (r.kind === "visitor" ? [r.hash] : [])) });
      await (onlyLinks ? inTransaction(tx, forget) : forget(tx));
    }
    return { pending: factPending, insertedOrderIds, anchorHashes: [...writtenAnchors] };
  };
  /** Returns whether a refusal or an erasure kept a fact from being written, plus the order IDs newly inserted. */
  const insertFacts = async (tx: Deps, fresh: readonly Fact[]): Promise<{ refused: boolean; insertedOrderIds: string[] }> => {
    if (fresh.length === 0) return { refused: false, insertedOrderIds: [] };
    // A fact is read as the view would read it before it is written. One that a refusal, an erasure or a closure hides is not written. The closure of an order that a dated refusal hides stays in its place, so
    // that a copy with another time cannot write it either. One that is lowered to analytics is written without its click ids.
    const later = tx.attributionVariant === "later";
    // Arrays, and not one JSON value: the planner counts the entries of an array, and it takes a JSON value for 100 rows. At that price PostgreSQL compiles the statement, which takes longer than running it.
    const column = (of: (f: Fact) => string | null) => sql`${sql.param(fresh.map(of))}::text[]`;
    const written = await tx.db.execute<{ refused: boolean; inserted_order_id: string | null }>(sql`
      WITH fresh AS MATERIALIZED (
        SELECT f.*, NOT ${later}::boolean AND x.refused AS refused, NOT ${later}::boolean AND x.closed AS closed, NOT ${later}::boolean AND x.lowered AND f.scope = 'marketing' AS lowered
        FROM unnest(${column((f) => f.orderId)}, ${column((f) => f.scope)}, ${column((f) => f.visitorId)}, ${column((f) => JSON.stringify(f.touches))}, ${column((f) => JSON.stringify(f.clickIds))},
                    ${column((f) => f.orderHash)}, ${column((f) => f.checkoutHash)}, ${column((f) => f.visitorHash)}, ${column((f) => `{${f.personHashes.join(",")}}`)}, ${column((f) => f.cartHash)}, ${column((f) => f.clickHash)},
                    ${column((f) => f.orderedAt.toISOString())}::timestamptz[])
          AS f(order_id, scope, visitor_id, touches, click_ids, order_hash, checkout_hash, visitor_hash, person_hashes, cart_hash, click_hash, ordered_at)
        CROSS JOIN LATERAL (SELECT ARRAY(SELECT r.hash FROM attribution_reach(${ws}::uuid, ARRAY[f.order_hash, f.checkout_hash]) r) || f.person_hashes::text[] || ARRAY[f.visitor_hash] AS hashes OFFSET 0) h
        CROSS JOIN LATERAL (
          SELECT COALESCE(bool_or(s.scope = 'analytics' AND s.kind <> 'closed'), false) OR EXISTS (SELECT 1 FROM privacy_erasure_tombstones t WHERE t.workspace_id = ${ws}::uuid AND t.person_key_hash = ANY (h.hashes)) AS refused,
                 COALESCE(bool_or(s.kind = 'closed'), false) AS closed, COALESCE(bool_or(s.scope = 'marketing'), false) AS lowered
          FROM attribution_refusals s
          WHERE s.workspace_id = ${ws}::uuid AND f.ordered_at <= s.covers_until AND ((s.kind IN ('order', 'checkout', 'visitor') AND s.subject_hash = ANY (h.hashes)) OR (s.kind = 'closed' AND s.subject_hash = f.order_hash))) x),
      closures AS (
        INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at)
        SELECT ${ws}::uuid, 'closed', order_hash, 'analytics', '', 'infinity'::timestamptz, ${receivedAt.toISOString()}::timestamptz FROM fresh WHERE refused ORDER BY order_hash
        ON CONFLICT DO NOTHING),
      added AS (
        INSERT INTO order_attribution (workspace_id, order_id, scope, visitor_id, touches, click_ids, order_hash, checkout_hash, visitor_hash, person_hashes, cart_hash, click_hash, ordered_at, received_at)
        SELECT ${ws}::uuid, order_id, CASE WHEN lowered THEN 'analytics' ELSE scope END, visitor_id, touches::jsonb, CASE WHEN lowered THEN '{}' ELSE click_ids::jsonb END, order_hash, checkout_hash, visitor_hash, person_hashes::text[], cart_hash, click_hash, ordered_at, ${receivedAt.toISOString()}::timestamptz
        FROM fresh WHERE NOT refused AND NOT closed ORDER BY order_id
        ON CONFLICT (workspace_id, order_id) DO NOTHING RETURNING order_id)
      SELECT refused, NULL::text AS inserted_order_id FROM fresh WHERE refused OR closed
      UNION ALL
      SELECT false, order_id FROM added`);
    // A copy of the same order wrote its fact between the read and the insert. Everything of this transaction rolls back, and the step starts again from the beginning: the stored fact is there now.
    if (written.rows.length < fresh.length) throw new LostInsert();
    return {
      refused: written.rows.some((r) => r.refused),
      insertedOrderIds: written.rows.flatMap((r) => (r.inserted_order_id ? [String(r.inserted_order_id)] : [])),
    };
  };
  try {
    for (let lost = 0, tries = 1; ; ) {
      try {
        // A step that only adds links sends one INSERT ... ON CONFLICT DO NOTHING, which is atomic by itself, so a transaction of its own would add BEGIN and COMMIT and nothing else.
        return await runWithWorkspaceScope(ws, () => (onlyLinks ? write(deps) : inTransaction(deps, write)));
      } catch (error) {
        if (error instanceof BeforeWriteRejected) throw error;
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
    if (error instanceof BeforeWriteRejected) throw error.causeError;
    deps.log?.({ level: "error", msg: "order attribution not recorded", ...errorFacts(error) });
    throw new AttributionPending(error);
  }
}

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
/** The event name of a projection: it has no property schema, so a property that fails validation cannot make the projection fail. */
const PROJECTION_NAME = "attribution_projection";
/** The most events that one call of `attributeRequest` reads. */
export const MAX_BATCH = 100;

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
  testReading.oneForm = deps.attributionVariant === "numbers";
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
    const old = (["projection", "unreadable", "throws", "aliases", "placeholder"] as const).find((name) => name === deps.attributionVariant);
    for (const raw of raws.slice(0, MAX_BATCH)) {
      // One message that cannot be read never ends the reading of the next ones.
      let message: Message | undefined;
      try { message = messageOf(raw, defaults, batch, { projection: deps.attributionVariant !== "gated", batchUnreadable: batchBad, receivedAt, ...(old ? { old } : {}), batchRaw: batchConsent, ...(batchTimeBad ? { batchTimeBad } : {}) }); } catch { message = obj(raw) && deps.attributionVariant !== "throws" ? lastResort(raw, defaults, receivedAt) : undefined; }
      if (message) messages.push(message);
    }
  } catch { /* states nothing */ }
  await recordAttribution(deps, source, messages);
}

/** Stands for a phone that has no present hash (fewer than seven digits behind "00"). An earlier release stored one, and a copy cannot name it any more, so it is not compared. */
const NO_PHONE = "";
/**
 * Every hash of these phones, present and earlier, with the hash that stands for its phone. Two phones that share a hash count as one: ten digits are the number of one country with the country code 1, and
 * can be the number of another country as they stand (`legacyPhonePersonKeys`).
 */
function phonesOf(phones: readonly (string | null | undefined)[]): Map<string, string> {
  const one = new Map<string, string>();
  for (const phone of phones) {
    const present = personKeysOf({ phone }).map(erasureHashOf);
    const hashes = [...present, ...legacyPhonePersonKeys(phone).map(erasureHashOf)];
    const stands = present[0] ?? NO_PHONE;
    const met = new Set(hashes.flatMap((h) => one.get(h) ?? []));
    for (const [h, other] of one) if (met.has(other)) one.set(h, stands);
    for (const h of hashes) one.set(h, stands);
  }
  return one;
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
  testReading.oneForm = deps.attributionVariant === "numbers";
  try {
    const topic = w.topic.toLowerCase();
    const old = deps.attributionVariant === "bodies";
    const shop = w.provider === "shopify" && (SIGNED_TOPICS as readonly string[]).includes(topic) && (!old || (ENGINE_TOPICS as readonly string[]).includes(topic));
    let body: Message | undefined;
    if (shop) {
      try { body = engineMessage(topic, readingsOf(w.raw, w.payload), source, w.now, false, w.raw, oldReadingOf(deps), w.occurredAt); } catch { /* states nothing */ }
      if (body && old) body = { ...body, cart: undefined };
    }
    if (w.mapped) {
      const message = messageOf(w.mapped.event, defaultsFor({ ...source, defaultConsentScope: w.mapped.scope }, {}, deps), undefined, { projection: deps.attributionVariant !== "gated", receivedAt: w.now, extra: w.mapped.scope });
      if (message) {
        const who = !shop && !old ? identityValuesOfReadings(topic, readingsOf(w.raw, w.payload)) : undefined;
        messages.push(who ? { ...message, identityKeys: identityKeysOf(who), phones: who.phones, overflow: who.overflow } : message);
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
    event, scope: body.consent ?? "marketing", stated: body.consent !== undefined, cart: body.cart, identityKeys, phones: who.phones, id, fact: fact && body.signed && body.orderId !== undefined,
    names: { orders: body.orderIds, checkouts: body.checkoutIds }, ...(who.overflow ? { overflow: true } : {}), ...(body.unreadable ? { unreadable: true } : {}),
  };
}

/** The readings of a signed body (see `bodyReadings`): from the text as it came in, else the body as the route parsed it. */
function readingsOf(raw: string | Uint8Array | undefined, parsed: unknown): unknown[] {
  try { if (raw !== undefined) return bodyReadings(typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw)); } catch { /* the body as parsed */ }
  return [parsed];
}
/** The old reading of a signed body that a test switch asks for. */
const oldReadingOf = (deps: Deps): OldReading => (deps.attributionVariant === "shapes" || deps.attributionVariant === "cartlimit" ? deps.attributionVariant : undefined);

/**
 * The message of a post of the engine route, from its signed body as received, after the slot of the shop is taken and before its 429 is answered. The body is read here and read again by the route after the limit, as it always was.
 * Only a copy that maps, parses and lies inside the replay window may write the fact of its order, and a stale body is not mapped. Whatever fails here (a body that is not JSON, a mapper that throws on a
 * hostile body) makes the copy write no fact; what the body states and names is still read. Undefined when the body states and names nothing. Never throws.
 */
function engineRequestMessage(deps: Deps, source: SourceRow, topic: string, raw: string, now: Date, replayWindowMs: number): Message | undefined {
  let readings: unknown[];
  testReading.oneForm = deps.attributionVariant === "numbers";
  try { readings = bodyReadings(raw); } catch { return undefined; }
  // The mapper reads the body as the route parsed it (the last reading, which is the plain one).
  const payload = readings[readings.length - 1];
  // A stale body is not mapped. The test switch "unguarded" maps it, and lets a throw out, as a step without these guards would.
  const unguarded = deps.attributionVariant === "unguarded";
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
 * Records what a signed post of a store's orders states, names, and proves BEFORE the Shopify app bridge stores
 * the order event. Refusals, closures, links, and facts commit in their own lock-disjoint transaction before the
 * purchase becomes visible in `events` (eliminating any pre-refusal creator-credit window while holding zero
 * order/person locks that a concurrent redaction could wait on). When only `order_attribution` fails, a savepoint
 * still commits refusals and links (plus fallback cart-visitor links) and returns `AttributionPending` so the bridge
 * stores the order event and replies 503 for Shopify retry.
 */
export async function attributeBridgeOrderBeforeIngest(
  deps: Deps,
  source: SourceRow,
  topic: string,
  raw: string,
  now: Date,
  replayWindowMs = deps.engineReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS,
  beforeWrite?: (tx: Deps) => Promise<void>,
): Promise<{ pending?: AttributionPending; insertedOrderIds: string[]; anchorHashes: string[] }> {
  const message = (ENGINE_TOPICS as readonly string[]).includes(topic) ? engineRequestMessage(deps, source, topic, raw, now, replayWindowMs) : undefined;
  if (!message) {
    if (beforeWrite) await runWithWorkspaceScope(source.workspaceId, () => inTransaction(deps, beforeWrite));
    return { insertedOrderIds: [], anchorHashes: [] };
  }
  return recordAttributionInternal(deps, source, [message], { keepOrderOnFactFailure: true, beforeWrite });
}

/**
 * Read-only extraction of order IDs and anchor hashes referenced by a Shopify bridge paid-order body, used to
 * reconcile any orphaned attribution row/links if an earlier deactivation cleanup was interrupted and the request retries.
 */
export function bridgeAttributionTargets(
  deps: Deps,
  source: SourceRow,
  topic: string,
  raw: string,
  now: Date,
): { orderIds: string[]; anchorHashes: string[] } {
  const message = (ENGINE_TOPICS as readonly string[]).includes(topic) ? engineRequestMessage(deps, source, topic, raw, now, Infinity) : undefined;
  if (!message) return { orderIds: [], anchorHashes: [] };
  const orderIds = [...new Set([...orderIdsOf(message.event, false, false), ...(message.names?.orders ?? [])])];
  const checkouts = [...new Set([...checkoutIdsOf(message.event, false), ...(message.names?.checkouts ?? [])])];
  const anchorHashes = [
    ...orderIds.map((id) => erasureHashOf(`order:${id}`)),
    ...checkouts.map((id) => erasureHashOf(`checkout:${id}`)),
  ];
  return { orderIds, anchorHashes };
}

/**
 * Reconciles any `order_attribution` row or fallback `attribution_links` written by `attributeBridgeOrderBeforeIngest`
 * when the shop becomes disabled or erasing before the subsequent purchase transaction acquires its shop/source lock.
 * Requires an accepted SERVER purchase (`trust >= 2 AND event_name = 'purchase'`, never a trust-1 pixel observation)
 * to retain a fact or its fallback links, while preserving any previously accepted orders and any refusal rows.
 */
export async function cleanupOrphanedBridgeAttribution(
  deps: Deps,
  workspaceId: string,
  orderIds: readonly string[],
  extraAnchorHashes: readonly string[] = [],
): Promise<void> {
  if (orderIds.length === 0 && extraAnchorHashes.length === 0) return;
  const ws = sql`${workspaceId}::uuid`;
  await retryDeadlock(deps, () => runWithWorkspaceScope(workspaceId, () => inTransaction(deps, async (tx) => {
    let acceptedOrderSet = new Set<string>();
    if (orderIds.length > 0) {
      const acceptedRes = await tx.db.execute<{ order_id: string }>(sql`
        SELECT DISTINCT substring(e.event_id from 10) AS order_id
        FROM events e
        WHERE e.workspace_id = ${ws}
          AND e.event_id = ANY (${sql.param(orderIds.map((id) => `purchase_${id}`))}::text[])
          AND e.trust >= 2
          AND e.event_name = 'purchase'`);
      acceptedOrderSet = new Set(acceptedRes.rows.map((r) => String(r.order_id)));
    }
    const unacceptedOrderIds = orderIds.filter((id) => !acceptedOrderSet.has(id));
    let deletedAnchors: string[] = [];
    if (unacceptedOrderIds.length > 0) {
      const deleted = await tx.db.execute<{ order_hash: string | null; checkout_hash: string | null }>(sql`
        WITH k AS MATERIALIZED (
          SELECT a.workspace_id, a.order_id
          FROM order_attribution a
          WHERE a.workspace_id = ${ws}
            AND a.order_id = ANY (${sql.param(unacceptedOrderIds)}::text[])
            AND NOT EXISTS (
              SELECT 1 FROM events e
              WHERE e.workspace_id = a.workspace_id
                AND e.event_id = 'purchase_' || a.order_id
                AND e.trust >= 2
                AND e.event_name = 'purchase'
            )
          ORDER BY 1, 2
          FOR UPDATE
        )
        DELETE FROM order_attribution a
        USING k
        WHERE a.workspace_id = k.workspace_id
          AND a.order_id = k.order_id
        RETURNING a.order_hash, a.checkout_hash`);
      deletedAnchors = deleted.rows.flatMap((r) => [
        ...(r.order_hash ? [String(r.order_hash)] : []),
        ...(r.checkout_hash ? [String(r.checkout_hash)] : []),
      ]);
    }
    // Only include fallback anchor hashes when the order was not accepted as a server purchase.
    const eligibleExtra = orderIds.length === 0 || unacceptedOrderIds.length > 0 ? extraAnchorHashes : [];
    const anchorHashes = [...new Set([...deletedAnchors, ...eligibleExtra])];
    if (anchorHashes.length === 0) return;
    await deleteLinks(tx, sql`
      SELECT l.workspace_id, l.anchor_hash, l.key_hash, l.day
      FROM attribution_links l
      WHERE l.workspace_id = ${ws}
        AND l.anchor_hash = ANY (${sql.param(anchorHashes)}::text[])
        AND NOT EXISTS (
          SELECT 1 FROM order_attribution a
          WHERE a.workspace_id = l.workspace_id
            AND (a.order_hash = l.anchor_hash OR a.checkout_hash = l.anchor_hash)
        )
        AND NOT EXISTS (
          SELECT 1 FROM attribution_refusals s
          WHERE s.workspace_id = l.workspace_id
            AND s.subject_hash = l.anchor_hash
        )
        AND NOT EXISTS (
          SELECT 1 FROM events e
          WHERE e.workspace_id = l.workspace_id
            AND e.trust >= 2
            AND e.event_name = 'purchase'
            AND e.event_id LIKE 'purchase!_%' ESCAPE '!'
            AND encode(sha256(convert_to('erasure:order:' || substring(e.event_id from 10), 'UTF8')), 'hex') = l.anchor_hash
        )`);
  })));
}

/**
 * Reconciles any unaccepted orphaned `order_attribution` facts AND recent fallback-only `attribution_links` for a
 * disabled or erasing Shopify app workspace (used both by `pruneAttribution` and by `provision` before re-enabling a
 * previously disabled shop). Scoped to rows near/after `deactivatedAt` and guarded against accepted server purchases
 * (`trust >= 2 AND event_name = 'purchase'`), refusals/erasure chains, and surviving checkout events.
 */
export async function reconcileDeactivatedShopAttribution(
  tx: Deps,
  workspaceId: string,
  deactivatedAt: Date,
  limit = PRUNE_PAGE,
): Promise<{ facts: number; links: number }> {
  const ws = sql`${workspaceId}::uuid`;
  const sinceFact = new Date(deactivatedAt.getTime() - 3_600_000).toISOString();
  const sinceDay = new Date(deactivatedAt.getTime() - 86_400_000).toISOString().slice(0, 10);
  const deleted = await tx.db.execute<{ order_hash: string | null; checkout_hash: string | null }>(sql`
    WITH k AS MATERIALIZED (
      SELECT a.workspace_id, a.order_id
      FROM order_attribution a
      WHERE a.workspace_id = ${ws}
        AND a.received_at >= ${sinceFact}::timestamptz
        AND NOT EXISTS (
          SELECT 1 FROM events e
          WHERE e.workspace_id = a.workspace_id
            AND e.event_id = 'purchase_' || a.order_id
            AND e.trust >= 2
            AND e.event_name = 'purchase'
        )
      ORDER BY a.workspace_id, a.order_id
      LIMIT ${limit}
      FOR UPDATE OF a
    )
    DELETE FROM order_attribution a
    USING k
    WHERE a.workspace_id = k.workspace_id AND a.order_id = k.order_id
    RETURNING a.order_hash, a.checkout_hash`);
  let links = 0;
  const deletedAnchors = [...new Set(deleted.rows.flatMap((r) => [
    ...(r.order_hash ? [String(r.order_hash)] : []),
    ...(r.checkout_hash ? [String(r.checkout_hash)] : []),
  ]))];
  if (deletedAnchors.length > 0) {
    links += await deleteLinks(tx, sql`
      SELECT l.workspace_id, l.anchor_hash, l.key_hash, l.day
      FROM attribution_links l
      WHERE l.workspace_id = ${ws}
        AND l.anchor_hash = ANY (${sql.param(deletedAnchors)}::text[])
        AND NOT EXISTS (
          SELECT 1 FROM order_attribution a
          WHERE a.workspace_id = l.workspace_id
            AND (a.order_hash = l.anchor_hash OR a.checkout_hash = l.anchor_hash)
        )
        AND NOT EXISTS (
          SELECT 1 FROM attribution_refusals s
          WHERE s.workspace_id = l.workspace_id
            AND s.subject_hash = l.anchor_hash
        )`);
  }
  links += await deleteLinks(tx, sql`
    SELECT l.workspace_id, l.anchor_hash, l.key_hash, l.day
    FROM attribution_links l
    WHERE l.workspace_id = ${ws}
      AND l.day >= ${sinceDay}::date
      AND NOT EXISTS (
        SELECT 1 FROM order_attribution a
        WHERE a.workspace_id = l.workspace_id
          AND (a.order_hash = l.anchor_hash OR a.checkout_hash = l.anchor_hash)
      )
      AND NOT EXISTS (
        SELECT 1 FROM attribution_refusals s
        WHERE s.workspace_id = l.workspace_id
          AND s.subject_hash = l.anchor_hash
      )
      AND NOT ${leadsToRefusal(sql`l.workspace_id`, sql`l.key_hash`)}
      AND NOT EXISTS (
        SELECT 1 FROM events e
        WHERE e.workspace_id = l.workspace_id
          AND (
            (e.trust >= 2 AND e.event_name = 'purchase' AND e.event_id LIKE 'purchase!_%' ESCAPE '!'
              AND encode(sha256(convert_to('erasure:order:' || substring(e.event_id from 10), 'UTF8')), 'hex') = l.anchor_hash)
            OR ((e.payload -> 'properties' ->> 'checkout_id') IS NOT NULL
              AND octet_length(e.payload -> 'properties' ->> 'checkout_id') <= 1024
              AND encode(sha256(convert_to('erasure:checkout:' || (e.payload -> 'properties' ->> 'checkout_id'), 'UTF8')), 'hex') = l.anchor_hash)
          )
      )
    ORDER BY l.workspace_id, l.anchor_hash, l.key_hash, l.day
    LIMIT ${limit}`);
  return { facts: deleted.rows.length, links };
}

/**
 * Records what a signed post of a store's orders states, names and proves: the one step of the engine route and of the Shopify app bridge. `raw` is the body as the store signed it.
 * A caller that judges freshness by another signed time than the body's own passes a `replayWindowMs` of Infinity. Never throws but for the database (AttributionPending).
 */
export async function attributeEnginePost(deps: Deps, source: SourceRow, topic: string, raw: string, now: Date, replayWindowMs = deps.engineReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS): Promise<void> {
  const message = (ENGINE_TOPICS as readonly string[]).includes(topic) ? engineRequestMessage(deps, source, topic, raw, now, replayWindowMs) : undefined;
  if (message) await recordAttribution(deps, source, [message]);
}

/** The most rows that one statement of the prune takes, so that no statement is long. */
const PRUNE_PAGE = 500;

/**
 * Prune. It removes rows and nothing else: before it empties or removes a fact it writes a closure for that order, in the same statement, so an order that prune removed cannot come back.
 * The closure is computed from the order id of the row, as the backfill of the migration does. It stays with its order (the view reads it against the order of the fact alone).
 *   forgotten  orders and checkouts whose links lead to a refusal for good or an erased person: they are refused for good, and their links and facts go (forgetRefused). The rows of a request that overlapped
 *            the refusal are such rows.
 *   tokens   a checkout is named by its hash alone.
 *   emptied  a fact that the view hides is emptied: every value and hash goes, and the row keeps its order key and times, so a later copy of the order finds the key taken
 *            and cannot insert a fresh, readable fact. An emptied row no longer says why it was hidden, which is why the closure is written first.
 *   lowered  the click ids of a fact that is read at analytics are removed.
 *   closedLinks  the links of an order whose fact was emptied go, except the ones that lead to a refusal (dropClosedLinks).
 *   facts    a fact past both the retention and the replay window is removed when it is emptied or readable. A hidden fact that is not yet emptied waits for the next pass.
 *   links    a link is removed when it is past the same time, no fact that still has its keys can reach its anchor, and the link does not lead to a refusal of an order, a checkout or a visitor
 *            or to an erasure tombstone: such a link keeps hiding the orders that arrive later and name its anchor. A link that nothing hides is forgotten, as main forgets an event after its retention.
 *   refusals of the dated ones it keeps the latest for each subject and scope. It never removes a permanent one.
 *
 * `emptied`, `lowered`, `closedLinks` and `links` read their rows once from first to last, in pages, so one pass leaves nothing of what it found. The others repeat until nothing is left, up to `maxRows` rows each:
 * `unfinished` says that one of them stopped there. Every statement is a transaction of its own and is short, and a pass that ends early changes nothing that the next pass needs.
 */
export async function pruneAttribution(deps: Deps, o: { factsBefore: Date; refusalsBefore: Date; batch: number; maxRows?: number }): Promise<{ forgotten: number; tokens: number; lowered: number; emptied: number; closedLinks: number; facts: number; links: number; refusals: number; unfinished: boolean }> {
  return runWithSystemScope(async () => {
    const page = Math.min(o.batch, PRUNE_PAGE);
    let unfinished = false;
    /** One transaction for each statement which runs again after a deadlock. */
    const inOne = <T>(once: (tx: Deps) => Promise<T>): Promise<T> => retryDeadlock(deps, () => inTransaction(deps, async (tx) => { await withoutJit(tx); return once(tx); }));
    const run = (query: SQL): Promise<number> => inOne(async (tx) => (await tx.db.execute(query)).rowCount ?? 0);
    const repeat = async (once: () => Promise<number>, size = page): Promise<number> => {
      for (let total = 0; ;) {
        const n = await once();
        total += n;
        if (n < size) return total;
        if (total >= (o.maxRows ?? Infinity)) { unfinished = true; return total; }
      }
    };
    /** Calls `each` with the facts that `where` selects, a page at a time in the order of their key. */
    const facts = async (where: SQL, each: (rows: SQL) => Promise<void>): Promise<void> => {
      for (let after = sql``; ;) {
        const { rows } = await deps.db.execute<{ workspace_id: string; order_id: string }>(sql`
          SELECT workspace_id, order_id FROM order_attribution WHERE ${where} ${after} ORDER BY workspace_id, order_id LIMIT ${page}`);
        if (rows.length > 0) await each(sql`SELECT * FROM unnest(${sql.param(rows.map((r) => r.workspace_id))}::uuid[], ${sql.param(rows.map((r) => r.order_id))}::text[]) AS p(workspace_id, order_id)`);
        if (rows.length < page) return;
        const last = rows[rows.length - 1]!;
        after = sql`AND (workspace_id, order_id) > (${last.workspace_id}::uuid, ${last.order_id})`;
      }
    };

    const forgotten = deps.attributionVariant === "later" ? 0 : await repeat(async () => {
      const left = (await deps.db.execute<{ workspace_id: string; hash: string }>(sql`
        WITH refused AS (SELECT workspace_id, subject_hash AS hash FROM attribution_refusals WHERE kind IN ('order', 'checkout') AND scope = 'analytics' AND covers_until = 'infinity')
        SELECT l.workspace_id, l.anchor_hash AS hash FROM refused r JOIN attribution_links l ON l.workspace_id = r.workspace_id AND l.anchor_hash = r.hash
        UNION SELECT l.workspace_id, l.anchor_hash FROM refused r JOIN attribution_links l ON l.workspace_id = r.workspace_id AND l.key_hash = r.hash
        UNION SELECT l.workspace_id, l.anchor_hash FROM privacy_erasure_tombstones t JOIN attribution_links l ON l.workspace_id = t.workspace_id AND l.key_hash = t.person_key_hash
        ORDER BY 1, 2 LIMIT ${o.batch}`)).rows;
      for (const [workspaceId, group] of Map.groupBy(left, (r) => r.workspace_id)) {
        for (let i = 0; i < group.length; i += page) await inOne((tx) => forgetRefused(tx, workspaceId, { anchors: group.slice(i, i + page).map((r) => r.hash) }));
      }
      return left.length;
    }, o.batch);
    const tokens = await repeat(() => run(sql`
      WITH t AS MATERIALIZED (SELECT workspace_id, order_id FROM order_attribution WHERE checkout_id IS NOT NULL ORDER BY 1, 2 LIMIT ${page} FOR UPDATE)
      UPDATE order_attribution a SET checkout_id = NULL FROM t
      WHERE a.workspace_id = t.workspace_id AND a.order_id = t.order_id`));
    let emptied = 0; let lowered = 0; let closedLinks = 0;
    await facts(sql`order_hash IS NOT NULL`, async (rows) => {
      const only = sql`(a.workspace_id, a.order_id) IN (${rows})`;
      emptied += await inOne((tx) => emptyHidden(tx, only));
      lowered += await inOne((tx) => dropClickIds(tx, only));
    });
    // After the last fact is emptied: the links of a chain go only when no order of it has a fact.
    await facts(sql`order_hash IS NULL`, async (rows) => {
      closedLinks += await inOne((tx) => dropClosedLinks(tx, sql`SELECT p.workspace_id, encode(sha256(convert_to('erasure:order:' || p.order_id, 'UTF8')), 'hex') AS hash FROM (${rows}) p`));
    });
    const closureKind = deps.attributionVariant === "closure" ? "order" : "closed";
    const removed = await repeat(() => run(sql`
      WITH gone AS MATERIALIZED (
        SELECT d.workspace_id, d.order_id FROM order_attribution d
        WHERE d.received_at < ${o.factsBefore.toISOString()}::timestamptz
          AND (d.order_hash IS NULL OR EXISTS (SELECT 1 FROM order_attribution_readable r WHERE r.workspace_id = d.workspace_id AND r.order_id = d.order_id OFFSET 0))
        ORDER BY d.workspace_id, d.order_id LIMIT ${page}),
      closures AS (
        INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until, created_at)
        SELECT g.workspace_id, ${closureKind}, encode(sha256(convert_to('erasure:order:' || g.order_id, 'UTF8')), 'hex'), 'analytics', '', 'infinity', ${nowOf(deps).toISOString()}::timestamptz
        FROM gone g ORDER BY 1, 3
        ON CONFLICT DO NOTHING RETURNING 1),
      held AS (
        SELECT a.workspace_id, a.order_id FROM order_attribution a JOIN gone g ON g.workspace_id = a.workspace_id AND g.order_id = a.order_id
        WHERE (SELECT count(*) FROM closures) >= 0 ORDER BY 1, 2 FOR UPDATE OF a)
      DELETE FROM order_attribution a USING held WHERE a.workspace_id = held.workspace_id AND a.order_id = held.order_id`));
    let links = 0;
    // Durable reconciliation for any orphaned bridge attribution facts AND recent fallback-only links left behind
    // if inline cleanup was interrupted during shop deactivation or erasure.
    let orphanFacts = 0;
    const deactivatedShops = await deps.db.execute<{ workspace_id: string; deactivated_at: string | Date }>(sql`
      SELECT sh.workspace_id,
             LEAST(COALESCE(sh.erasing_at, s.disabled_at), COALESCE(s.disabled_at, sh.erasing_at)) AS deactivated_at
      FROM shopify_shops sh
      JOIN sources s ON s.workspace_id = sh.workspace_id AND s.name = ${SHOPIFY_SHELL_SOURCE_NAME}
      WHERE sh.erasing_at IS NOT NULL OR s.disabled_at IS NOT NULL
      ORDER BY sh.workspace_id`);
    for (const shop of deactivatedShops.rows) {
      const deactivatedAt = new Date(shop.deactivated_at);
      await repeat(async () => {
        const res = await inOne((tx) => reconcileDeactivatedShopAttribution(tx, String(shop.workspace_id), deactivatedAt, page));
        orphanFacts += res.facts;
        links += res.links;
        return Math.max(res.facts, res.links);
      });
    }
    for (let after = sql``; ;) {
      const { rows } = await deps.db.execute<{ workspace_id: string; anchor_hash: string; key_hash: string; on_day: string }>(sql`
        SELECT workspace_id, anchor_hash, key_hash, day::text AS on_day FROM attribution_links WHERE day < ${o.factsBefore.toISOString().slice(0, 10)}::date ${after}
        ORDER BY workspace_id, anchor_hash, key_hash, day LIMIT ${page}`);
      const column = (of: (r: (typeof rows)[number]) => string) => sql.param(rows.map(of));
      // An anchor that a fact reaches is found from the anchor: the links lead back to the orders and checkouts that lead to it.
      if (rows.length > 0) links += await inOne((tx) => deleteLinks(tx, sql`
        SELECT l.* FROM unnest(${column((r) => r.workspace_id)}::uuid[], ${column((r) => r.anchor_hash)}::text[], ${column((r) => r.key_hash)}::text[], ${column((r) => r.on_day)}::date[]) AS l(workspace_id, anchor_hash, key_hash, day)
        WHERE NOT EXISTS (SELECT 1 FROM ${leadingTo(sql`l.workspace_id`, sql`ARRAY[l.anchor_hash]`)} b JOIN order_attribution a ON a.workspace_id = l.workspace_id AND (a.order_hash = b.hash OR a.checkout_hash = b.hash) OFFSET 0)
          AND NOT ${leadsToRefusal(sql`l.workspace_id`, sql`l.key_hash`)}`));
      if (rows.length < page) break;
      const last = rows[rows.length - 1]!;
      after = sql`AND (workspace_id, anchor_hash, key_hash, day) > (${last.workspace_id}::uuid, ${last.anchor_hash}, ${last.key_hash}, ${last.on_day}::date)`;
    }
    const refusals = await repeat(() => run(sql`
      WITH k AS MATERIALIZED (
        SELECT d.workspace_id, d.kind, d.subject_hash, d.scope, d.source FROM attribution_refusals d
        WHERE d.covers_until < 'infinity' AND d.created_at < ${o.refusalsBefore.toISOString()}::timestamptz
          AND EXISTS (SELECT 1 FROM attribution_refusals n WHERE n.workspace_id = d.workspace_id AND n.kind = d.kind AND n.subject_hash = d.subject_hash AND n.scope = d.scope
                      AND n.covers_until < 'infinity' AND (n.covers_until, n.source) > (d.covers_until, d.source))
        ORDER BY 1, 2, 3, 4, 5 LIMIT ${page} FOR UPDATE OF d)
      DELETE FROM attribution_refusals s USING k
      WHERE s.workspace_id = k.workspace_id AND s.kind = k.kind AND s.subject_hash = k.subject_hash AND s.scope = k.scope AND s.source = k.source`));
    return { forgotten, tokens, lowered, emptied, closedLinks, facts: removed + orphanFacts, links, refusals, unfinished };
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
