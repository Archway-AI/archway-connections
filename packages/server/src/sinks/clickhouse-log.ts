// ClickHouse sinks that read Postgres: the delivery-log export and erasure. (The event backfill is in backfill.ts.) Postgres stays the system of record.
//
// exportDeliveryLog: a watermark copy of the append-only delivery_log by its bigint identity id.
//   The watermark is max(id) read back from ClickHouse delivery_log, so it needs no Postgres table, a crashed export resumes where the last insert landed,
//   and a re-run is idempotent (ReplacingMergeTree by id).
//   A caveat of any copy by identity id: ids are handed out at insert time but become visible at commit time, so a slow transaction can commit id 7 after id 8 was copied,
//   and the watermark would pass it for good. Two guards: only rows older than `settleMs` are copied, and the copy stops at the first row that is not settled (never skipping over it);
//   `fromId` re-copies a range (a periodic `--from-id 0` run costs one pass and changes nothing that is already right).
import { createHash } from "node:crypto";
import { chQuery, chRows, chString, chTime, dbOf, insertSettings } from "@archwayai/connections-destinations";
import type { ClickHouseTarget } from "@archwayai/connections-destinations";
import { asc, gt } from "drizzle-orm";
import { runWithSystemScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { deliveryLog } from "../db/schema.ts";

export type ExportResult = { exported: number; batches: number; fromId: number; lastId: number };

/** The highest delivery_log id already in ClickHouse; 0 when the table is empty. */
export async function clickHouseWatermark(ch: ClickHouseTarget): Promise<number> {
  return Number((await chRows({ ...ch, database: dbOf(ch) }, "SELECT max(id) FROM delivery_log"))[0]?.[0] ?? 0);
}

/** First id to last id is not enough as a key (a late commit can fill a gap inside the range), so the token covers every id in the batch. */
const logToken = (ids: number[]): string => createHash("sha256").update(ids.join(",")).digest("hex");

export async function exportDeliveryLog(db: Db, ch: ClickHouseTarget, o: { batchSize?: number; settleMs?: number; fromId?: number; maxBatches?: number; now?: () => Date } = {}): Promise<ExportResult> {
  return runWithSystemScope(async () => {
    const target = { ...ch, database: dbOf(ch) };
    const batchSize = o.batchSize ?? 5000;
    const settleMs = o.settleMs ?? 30_000;
    const start = o.fromId ?? (await clickHouseWatermark(target));
    let watermark = start;
    const result: ExportResult = { exported: 0, batches: 0, fromId: start, lastId: start };
    while (o.maxBatches === undefined || result.batches < o.maxBatches) {
      const rows = await db.select().from(deliveryLog).where(gt(deliveryLog.id, watermark)).orderBy(asc(deliveryLog.id)).limit(batchSize);
      const cutoff = (o.now?.() ?? new Date()).getTime() - settleMs;
      const unsettled = rows.findIndex((r) => r.createdAt.getTime() > cutoff);
      const settled = unsettled === -1 ? rows : rows.slice(0, unsettled);
      if (settled.length === 0) break;
      const body = settled.map((r) => JSON.stringify({
        id: r.id, workspace_id: r.workspaceId, destination_id: r.destinationId, delivery_id: r.deliveryId, event_id: r.eventId, attempt: r.attempt, outcome: r.outcome,
        response_status: r.responseStatus, error: r.error, duration_ms: r.durationMs, http: r.http === null ? null : JSON.stringify(r.http), created_at: chTime(r.createdAt),
      })).join("\n");
      await chQuery(target, "INSERT INTO delivery_log FORMAT JSONEachRow", { data: body, settings: insertSettings(logToken(settled.map((r) => r.id))) });
      watermark = settled.at(-1)!.id;
      result.exported += settled.length;
      result.batches++;
      result.lastId = watermark;
      if (settled.length < batchSize) break;
    }
    return result;
  });
}

// Erasure design:
//   * clauses are built per column and ORed, a clause with no values is dropped (an empty `IN ()` is a syntax error), and a long list is split into batches of MAX_IDS_PER_DELETE;
//   * values are escaped with `chString` before they enter SQL;
//   * order is leaves first, root row last: delivery_log (keyed only by event_id) is deleted before events (which hold person_keys), so a retry after a crash still finds everything;
//   * retries repeat every delete safely, because deleting rows that are already gone changes nothing;
//   * `lightweight_deletes_sync=2` and `mutations_sync=2` wait until each delete completes, and `ALTER TABLE ... APPLY DELETED MASK` removes erased rows from disk parts too.
const MAX_IDS_PER_DELETE = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const batches = <T>(values: readonly T[], size = MAX_IDS_PER_DELETE): T[][] => Array.from({ length: Math.ceil(values.length / size) }, (_, i) => values.slice(i * size, (i + 1) * size));
const list = (values: readonly string[]): string => values.map(chString).join(", ");
const SYNC = { lightweight_deletes_sync: 2, mutations_sync: 2 };

export type ErasureReceipt = {
  workspaceId: string;
  /** Distinct events found for the person keys and the event ids given. */
  events: number;
  /** delivery_log rows of those events. */
  deliveryLogRows: number;
  /** Statements run, in order. */
  deletes: number;
  purged: boolean;
};

/** Removes every row of one workspace, for an erasure of the whole tenant. Repeating it changes nothing. */
export async function eraseWorkspaceFromClickHouse(ch: ClickHouseTarget, workspaceId: string): Promise<void> {
  if (!UUID.test(workspaceId)) throw new Error("eraseWorkspaceFromClickHouse needs the workspace id (a UUID)");
  const target = { ...ch, database: dbOf(ch) };
  for (const table of ["delivery_log", "events"]) {
    await chQuery(target, `DELETE FROM ${table} WHERE workspace_id = ${chString(workspaceId)}`, { settings: SYNC });
    await chQuery(target, `ALTER TABLE ${table} APPLY DELETED MASK`, { settings: { mutations_sync: 2 } });
  }
}

/**
 * Removes one person from the ClickHouse copy: every `events` row whose person_keys hold any of `personKeys`, and the `delivery_log` rows of those events
 * (the log has no person key, only event ids, so they are found through the events). `eventIds` adds events the caller knows by id (for example from Postgres,
 * where the person's events may carry no key). Complete when it returns: the rows are gone from queries and, with `purge` (the default), from the disk.
 */
export async function eraseFromClickHouse(ch: ClickHouseTarget, o: { personKeys: readonly string[]; workspaceId: string; eventIds?: readonly string[]; /** Every purchase and refund of these orders, whether or not Postgres still holds it. */ orderIds?: readonly string[]; /** Limits broad person-key matching to received_at and occurred_at <= cutoff, and explicit event/order id matching to occurred_at <= cutoff. */ receivedBefore?: Date; purge?: boolean;
  /**
   * Rows that name someone else stay, unless they also hold one of the other person keys: an `iid:` key or an event id takes only rows with no key but `iid:`, and never a server's order or refund.
   * Order ids still take every row of the order. Several rows can share one event id (two sources name an order `purchase_<order>`), so this is decided row by row.
   */
  keepOtherPeople?: boolean }): Promise<ErasureReceipt> {
  if (!UUID.test(o.workspaceId)) throw new Error("eraseFromClickHouse needs the workspace id (a UUID)");
  const target = { ...ch, database: dbOf(ch) };
  const workspace = `workspace_id = ${chString(o.workspaceId)}`;
  const uniqueKeys = [...new Set(o.personKeys)];
  const trimmedIids = [...new Set(uniqueKeys.filter((k) => k.startsWith("iid:")).map((k) => k.slice(4).trim()).filter(Boolean))];
  const trimmedUids = [...new Set(uniqueKeys.filter((k) => k.startsWith("uid:")).map((k) => k.slice(4).trim()).filter(Boolean))];
  const lowerUuidUids = [...new Set(trimmedUids.filter((u) => UUID.test(u)).map((u) => u.toLowerCase()))];
  // Resolve legacy whitespace-padded iid:/uid: keys and case-insensitive UUID uid: spellings directly in ClickHouse
  // so retrying a failed sink erasure after Postgres deletion still finds legacy and mixed-case rows.
  const exactly = (keys: readonly string[]) => batches(keys).map((b) => `hasAny(person_keys, [${list(b)}])`);
  // What names a person, and what only names a browser.
  const personClauses = [
    ...exactly(uniqueKeys.filter((k) => !k.startsWith("iid:"))),
    ...batches(trimmedUids).map((b) => `arrayExists(pk -> startsWith(pk, 'uid:') AND trimBoth(substring(pk, 5)) IN [${list(b)}], person_keys)`),
    ...batches(lowerUuidUids).map((b) => `arrayExists(pk -> startsWith(pk, 'uid:') AND lower(trimBoth(substring(pk, 5))) IN [${list(b)}], person_keys)`),
  ];
  const browserClauses = [
    ...exactly(uniqueKeys.filter((k) => k.startsWith("iid:"))),
    ...batches(trimmedIids).map((b) => `arrayExists(pk -> startsWith(pk, 'iid:') AND trimBoth(substring(pk, 5)) IN [${list(b)}], person_keys)`),
  ];
  // A server's order or refund is never an anonymous visit, also when the only key it holds is a browser's: the order can reach the server before the browser does.
  const namesNobody = "(NOT arrayExists(pk -> NOT startsWith(pk, 'iid:'), person_keys) AND NOT (trust >= 2 AND (startsWith(event_id, 'purchase_') OR startsWith(event_id, 'refund_'))))";
  const theirs = o.keepOtherPeople ? ` AND (${[namesNobody, ...personClauses].join(" OR ")})` : "";
  const keyClauses = [...personClauses, ...browserClauses.map((clause) => (o.keepOtherPeople ? `(${clause}) AND ${namesNobody}` : clause))];
  if (o.receivedBefore) {
    const cutoff = chString(chTime(o.receivedBefore));
    const bound = ` AND received_at <= ${cutoff} AND occurred_at <= ${cutoff}`;
    keyClauses.splice(0, keyClauses.length, ...keyClauses.map((clause) => `(${clause})${bound}`));
  }
  // Constrain order-number erasure strictly to authenticated server commerce rows (`trust >= 2` and `purchase`/`refund`)
  // so a colliding trust-1 pixel `purchase_observed` row sharing `purchase_<order>` for another buyer is never deleted.
  // Match complete mapped `order_id` when present (never splitting on underscores), and for legacy/consent-stripped rows
  // where `order_id` is empty/null, match exact `purchase_<oid>` or exact `refund_<oid>_<refund_id>` (without truncating
  // underscores in `<oid>`). Bound by `occurred_at <= receivedBefore` (not `received_at`) because ClickHouse worker delivery
  // stamps `received_at` at worker mapping time, which can legitimately land after the redaction cutoff for an in-flight
  // pre-cutoff order.
  const orderCutoff = o.receivedBefore ? ` AND occurred_at <= ${chString(chTime(o.receivedBefore))}` : "";
  keyClauses.push(...batches([...new Set(o.orderIds ?? [])]).map((b) => {
    const orderList = list(b);
    const purchaseIds = list(b.map((id) => `purchase_${id}`));
    const orderIdExpr = "trimBoth(coalesce(order_id, ''))";
    const refundIdExpr = "trimBoth(JSONExtractString(properties_json, 'refund_id'))";
    const refundMatch = `(startsWith(event_id, 'refund_') AND ((notEmpty(${refundIdExpr}) AND endsWith(event_id, concat('_', ${refundIdExpr})) AND length(event_id) > 8 + length(${refundIdExpr}) AND substring(event_id, 8, greatest(toInt64(length(event_id)) - 8 - toInt64(length(${refundIdExpr})), 0)) IN (${orderList})) OR (empty(${refundIdExpr}) AND arrayStringConcat(arrayPopBack(arrayPopFront(splitByChar('_', event_id))), '_') IN (${orderList}))))`;
    return `(trust >= 2 AND event_name IN ('purchase', 'refund') AND ((${orderIdExpr} != '' AND ${orderIdExpr} IN (${orderList})) OR (${orderIdExpr} = '' AND (event_id IN (${purchaseIds}) OR ${refundMatch})))${orderCutoff})`;
  }));
  const idCutoff = o.receivedBefore ? ` AND occurred_at <= ${chString(chTime(o.receivedBefore))}` : "";
  const idClauses = batches([...(o.eventIds ?? [])]).map((b) => `event_id IN (${list(b)})${theirs}${idCutoff}`);
  const found = new Set(o.eventIds);
  for (const clause of keyClauses) for (const [id] of await chRows(target, `SELECT DISTINCT event_id FROM events WHERE ${workspace} AND ${clause}`)) found.add(id!);
  const ids = [...found];
  let deletes = 0;
  let deliveryLogRows = 0;
  const run = async (table: string, condition: string) => { await chQuery(target, `DELETE FROM ${table} WHERE ${workspace} AND ${condition}`, { settings: SYNC }); deletes++; };
  // The log has no person key, so an event id that keeps a row keeps its log rows. Those rows are never deleted, so a retry gets the same answer.
  const kept = new Set<string>();
  if (o.keepOtherPeople) {
    const erased = [...keyClauses, ...idClauses].map((clause) => `(${clause})`).join(" OR ");
    for (const b of batches(ids)) for (const [id] of await chRows(target, `SELECT DISTINCT event_id FROM events WHERE ${workspace} AND event_id IN (${list(b)})${erased ? ` AND NOT (${erased})` : ""}`)) kept.add(id!);
  }
  // Leaves first: the log is found only through event ids, which the events (deleted last) still hold if this run dies half way.
  for (const b of batches(ids.filter((id) => !kept.has(id)))) {
    deliveryLogRows += Number((await chRows(target, `SELECT count() FROM delivery_log WHERE ${workspace} AND event_id IN (${list(b)})`))[0]![0]);
    await run("delivery_log", `event_id IN (${list(b)})`);
  }
  for (const clause of keyClauses) await run("events", clause);
  for (const clause of idClauses) await run("events", clause);
  const purge = o.purge ?? true;
  if (purge) for (const table of ["delivery_log", "events"]) await chQuery(target, `ALTER TABLE ${table} APPLY DELETED MASK`, { settings: { mutations_sync: 2 } });
  return { workspaceId: o.workspaceId, events: ids.length, deliveryLogRows, deletes, purged: purge };
}
