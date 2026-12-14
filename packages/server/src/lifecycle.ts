// Data lifecycle: retention (prune by age) and erasure (remove one person).
//
// Why prune and not partition: the idempotency of the whole service is two unique indexes, (source_id, event_id) on events and (destination_id, event_id) on deliveries.
// A partitioned table can only enforce a unique index that includes the partition key, so partitioning by time would let the same event id in twice. Pruning in small
// batches keeps both indexes whole. Each batch is one short statement, so it never holds locks the worker needs.
import { createHash } from "node:crypto";
import { personKeysOf } from "@archwayai/connections-spec";
import type { PersonSubject } from "@archwayai/connections-spec";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Deps } from "./deps.ts";
import { inTransaction, nowOf } from "./deps.ts";
import { deliveries, erasureReceipts, events } from "./db/schema.ts";

export type Retention = { eventsDays: number; deliveriesDays: number; logDays: number };
export const DEFAULT_RETENTION: Retention = { eventsDays: 90, deliveriesDays: 30, logDays: 30 };

export function retentionFromEnv(env: Record<string, string | undefined> = process.env): Retention {
  const n = (name: string, d: number) => { const v = Number(env[name]); return env[name] && Number.isFinite(v) && v > 0 ? v : d; };
  return { eventsDays: n("RETENTION_EVENTS_DAYS", DEFAULT_RETENTION.eventsDays), deliveriesDays: n("RETENTION_DELIVERIES_DAYS", DEFAULT_RETENTION.deliveriesDays), logDays: n("RETENTION_LOG_DAYS", DEFAULT_RETENTION.logDays) };
}

export type PruneResult = { log: number; deliveries: number; events: number };

/**
 * Deletes, oldest first, in batches: delivery log rows older than `logDays`; finished deliveries (delivered, dead, dropped, skipped, blocked) not touched for `deliveriesDays`;
 * events older than `eventsDays` that no longer have any delivery. A pending or in-flight delivery is never deleted, and its event stays with it.
 */
export async function pruneOnce(deps: Deps, retention: Retention = DEFAULT_RETENTION, o: { batch?: number; maxBatches?: number } = {}): Promise<PruneResult> {
  const now = nowOf(deps);
  const cutoff = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const batch = o.batch ?? 5000;
  const maxBatches = o.maxBatches ?? 1000;
  const loop = async (run: () => Promise<number>): Promise<number> => {
    let total = 0;
    for (let i = 0; i < maxBatches; i++) { const n = await run(); total += n; if (n < batch) break; }
    return total;
  };
  const del = async (query: ReturnType<typeof sql>): Promise<number> => (await deps.db.execute(query)).rowCount ?? 0;
  const log = await loop(() => del(sql`delete from delivery_log where id in (select id from delivery_log where created_at < ${cutoff(retention.logDays)} order by id limit ${batch})`));
  // The same statement records, per destination, how far back finished deliveries are gone. Replay reads it: an event older than that with no delivery row may have been delivered.
  const delCutoff = cutoff(retention.deliveriesDays);
  const dels = await loop(async () => (await deps.db.execute<{ n: number }>(sql`
    with gone as (delete from deliveries where id in (select id from deliveries where status not in ('pending', 'in_flight') and updated_at < ${delCutoff} limit ${batch}) returning destination_id),
    marked as (update destinations set deliveries_pruned_through = greatest(coalesce(deliveries_pruned_through, ${delCutoff}), ${delCutoff}) where id in (select destination_id from gone) returning id)
    select count(*)::int as n from gone`)).rows[0]!.n);
  const evs = await loop(() => del(sql`delete from events where id in (select e.id from events e where e.received_at < ${cutoff(retention.eventsDays)} and not exists (select 1 from deliveries d where d.event_row_id = e.id) limit ${batch})`));
  return { log, deliveries: dels, events: evs };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export type ErasureResult = { receipt_id: string; status: "completed" | "partial"; events_deleted: number; deliveries_cancelled: number; stopped_before_send: number; in_flight_cancelled: number; sinks: Record<string, { ok: boolean; error?: string }> };

const hashKey = (k: string): string => createHash("sha256").update(`erasure:${k}`, "utf8").digest("hex");

/**
 * Erases one person from a workspace. In ONE transaction: every unfinished delivery of the person's events is cancelled (a worker that holds a lease finds its token gone and
 * writes nothing), then the events are deleted, and their deliveries go with them. Then each sink (ClickHouse) is asked to delete. A receipt is stored with hashes only.
 * Safe to run again with the same subject: the second run finds nothing in Postgres and asks the sinks again, which is how a failed sink is retried.
 * The person is matched by any of their keys (email hash, user id, instance id, phone hash). Delivery log rows stay: they hold event ids, never personal data.
 * Not covered: copies a vendor already received. Those need the vendor's own deletion request.
 */
export async function erasePerson(deps: Deps, workspaceId: string, subject: PersonSubject, reference?: string): Promise<ErasureResult> {
  const keys = personKeysOf(subject);
  if (keys.length === 0) throw new Error("erasure needs at least one of email, phone, user_id, instance_id");
  const now = nowOf(deps);
  const done = await inTransaction(deps, async (tx) => {
    const pgTextArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}`), sql`, `)}]::text[]`;
    const trimmedIids = [...new Set(keys.filter((k) => k.startsWith("iid:")).map((k) => k.slice(4).trim()).filter(Boolean))];
    const trimmedUids = [...new Set(keys.filter((k) => k.startsWith("uid:")).map((k) => k.slice(4).trim()).filter(Boolean))];
    const eventPaddedIid = trimmedIids.length > 0 ? sql` OR EXISTS (SELECT 1 FROM unnest(person_keys) pk WHERE pk LIKE 'iid:%' AND btrim(substring(pk from 5)) = ANY(${pgTextArray(trimmedIids)}))` : sql``;
    const eventPaddedUid = trimmedUids.length > 0 ? sql` OR EXISTS (SELECT 1 FROM unnest(person_keys) pk WHERE pk LIKE 'uid:%' AND btrim(substring(pk from 5)) = ANY(${pgTextArray(trimmedUids)}))` : sql``;
    const foundRes = await tx.db.execute<{ id: string; event_id: string; person_keys: string[] }>(
      sql`SELECT id, event_id, person_keys FROM events WHERE workspace_id = ${workspaceId}::uuid AND (person_keys && ${pgTextArray(keys)}${eventPaddedIid}${eventPaddedUid})`,
    );
    const found = foundRes.rows.map((r) => ({ id: String(r.id), eventId: String(r.event_id), personKeys: Array.isArray(r.person_keys) ? r.person_keys.map(String) : [] }));
    const ids = found.map((r) => r.id);
    // Collect ONLY whitespace-padded aliases of the requested subject's own iid:/uid: keys (never unrelated co-occurring browser/account keys).
    const trimmedIidSet = new Set(trimmedIids);
    const trimmedUidSet = new Set(trimmedUids);
    const scopedKeys = new Set<string>(keys);
    for (const r of found) {
      for (const pk of r.personKeys) {
        if (pk.startsWith("iid:") && trimmedIidSet.has(pk.slice(4).trim())) scopedKeys.add(pk);
        else if (pk.startsWith("uid:") && trimmedUidSet.has(pk.slice(4).trim())) scopedKeys.add(pk);
      }
    }
    const finalKeys = [...scopedKeys];

    let eventsDeleted = 0;
    let cancelledCount = 0;
    let sending = 0;
    if (ids.length > 0) {
      // One statement marks every unfinished delivery dropped and clears its lease. A worker's last check before a send (markSending) is also one statement on the same rows, so for each row
      // either this runs first (the worker's check no longer finds the row, nothing is sent) or the worker's marker is already there (the send began: it is counted as one we could not stop).
      const cancelled = await tx.db.update(deliveries).set({ status: "dropped", leaseToken: null, lockedUntil: null, lastError: "erased", lastErrorClass: "drop", updatedAt: now })
        .where(and(inArray(deliveries.eventRowId, ids), inArray(deliveries.status, ["pending", "in_flight"]))).returning({ id: deliveries.id, sendStartedAt: deliveries.sendStartedAt });
      sending = cancelled.filter((r) => r.sendStartedAt !== null).length;
      cancelledCount = cancelled.length;
      const gone = await tx.db.delete(events).where(inArray(events.id, ids)).returning({ id: events.id });
      eventsDeleted = gone.length;
    }
    // The person's consent history goes with the person (including any legacy whitespace-padded iid:/uid: aliases of the requested subject).
    const paddedIidMatch = trimmedIids.length > 0 ? sql` OR (person_key LIKE 'iid:%' AND btrim(substring(person_key from 5)) = ANY(${pgTextArray(trimmedIids)}))` : sql``;
    const paddedUidMatch = trimmedUids.length > 0 ? sql` OR (person_key LIKE 'uid:%' AND btrim(substring(person_key from 5)) = ANY(${pgTextArray(trimmedUids)}))` : sql``;
    await tx.db.execute(
      sql`DELETE FROM consent_withdrawals WHERE workspace_id = ${workspaceId}::uuid AND (person_key = ANY(${pgTextArray(finalKeys)})${paddedIidMatch}${paddedUidMatch})`,
    );
    return { events: eventsDeleted, eventIds: found.map((r) => r.eventId), keys: finalKeys, cancelled: cancelledCount, stopped: cancelledCount - sending, sending };
  });
  const sinks: ErasureResult["sinks"] = {};
  for (const sink of deps.erasureSinks ?? []) {
    try { await sink.erase({ workspaceId, personKeys: done.keys, eventIds: done.eventIds }); sinks[sink.name] = { ok: true }; } catch (e) { sinks[sink.name] = { ok: false, error: (e as Error).message.slice(0, 200) }; }
  }
  const status = Object.values(sinks).every((s) => s.ok) ? "completed" : "partial";
  const [receipt] = await deps.db.insert(erasureReceipts).values({
    workspaceId, reference: reference?.slice(0, 200) ?? null, keyHashes: keys.map(hashKey), status, eventsDeleted: done.events, deliveriesCancelled: done.cancelled, stoppedBeforeSend: done.stopped, inFlightCancelled: done.sending, sinks,
    requestedAt: now, completedAt: nowOf(deps),
  }).returning();
  return { receipt_id: receipt!.id, status, events_deleted: done.events, deliveries_cancelled: done.cancelled, stopped_before_send: done.stopped, in_flight_cancelled: done.sending, sinks };
}

export const listErasures = (deps: Deps, workspaceId: string, limit = 100) =>
  deps.db.select().from(erasureReceipts).where(eq(erasureReceipts.workspaceId, workspaceId)).orderBy(desc(erasureReceipts.requestedAt)).limit(Math.min(limit, 500));
