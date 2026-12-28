// Replay: send a time range of stored events to one destination again. Consent and mapping are re-evaluated against the stored event, so a replay never
// sends what the gate forbids. The vendor-side event id is unchanged, so a vendor that deduplicates on it counts each event once.
//   mode "failed": events with no delivery yet, and deliveries that ended dead, dropped, skipped or blocked. An event older than the destination's pruned-delivery horizon with no delivery row is left alone
//                  (past_retention): its delivery may have been delivered and pruned. Delivery rows are pruned after RETENTION_DELIVERIES_DAYS (30), events after 90.
//   mode "all":    the same, plus deliveries that were delivered or maybe_delivered (a deliberate re-send).
import { SEGMENT_TARGETS, segmentConfig } from "@archwayai/connections-destinations";
import { and, asc, eq, getTableColumns, gt, gte, lte, sql } from "drizzle-orm";
import { loadWithdrawalSnapshot, normalizedWithdrawalKey } from "./consent-withdrawal.ts";
import { runWithWorkspaceScope } from "./db/client.ts";
import { inTransaction, type Deps } from "./deps.ts";
import { destinations, events } from "./db/schema.ts";
import type { DeliveryStatus } from "./db/schema.ts";
import { acquireErasureLocks, erasureGuardsForKeys } from "./lifecycle.ts";
import { hasActiveEngineSource, isCommerceObservation, OBSERVATIONAL_DESTINATIONS, routeEventsToDestination, withdrawalKeysForEvent } from "./router.ts";
import type { DestinationRow, EventRow } from "./router.ts";

export type ReplayResult = { examined: number; requeued: number; blocked_consent: number; skipped: number; filtered: number; left_alone: number; past_retention: number };

type ReplayRow = EventRow & { version: string; pastRetention: boolean; withdrawalKeys: string[] };
class ReplayPageChanged extends Error {
  readonly eventIds: Map<string, string>;
  readonly busy: Set<string>;
  readonly changed: string[];

  constructor(page: EventRow[], busy: Set<string>, changed: string[]) {
    super("Events changed during replay");
    this.eventIds = new Map(page.map(row => [row.id, row.eventId]));
    this.busy = busy;
    this.changed = changed;
  }
}

async function lockReplayPeople(tx: Deps, workspaceId: string, rows: ReplayRow[]) {
  // Withdrawal only updates live deliveries. Dead and missing deliveries need
  // the same person locks as ingest, taken before any delivery lock.
  const keys = rows.flatMap(row => row.withdrawalKeys);
  const guards = erasureGuardsForKeys(workspaceId, [...new Set([...keys, ...keys.map(normalizedWithdrawalKey)])]);
  await acquireErasureLocks(tx.db, guards.lockKeys, { shared: true });
}

async function checkReplayPage(tx: Deps, workspaceId: string, page: EventRow[], rows: ReplayRow[], lock?: "share" | "key share") {
  const query = tx.db.select({ id: events.id, version: sql<string>`xmin::text` }).from(events)
    .where(and(eq(events.workspaceId, workspaceId), sql`${events.id} = ANY(${sql.param(rows.map(row => row.id))}::uuid[])`))
    .orderBy(asc(events.id));
  const current = await (lock ? query.for(lock, { skipLocked: true }) : query);
  const versions = new Map(current.map(row => [row.id, row.version]));
  const busy = new Set<string>();
  const changed: string[] = [];
  for (const row of rows) {
    const version = versions.get(row.id);
    if (version === undefined) busy.add(row.id);
    else if (version !== row.version) changed.push(row.id);
  }
  if (busy.size || changed.length) throw new ReplayPageChanged(page, busy, changed);
}

// A paused warehouse or migration candidate must drain before it can resume.
async function requiresDrainBeforeResume(tx: Deps, dest: DestinationRow) {
  if (dest.eventFilter.rehearsal === "warehouse" || dest.type === "segment" || dest.eventFilter.handoff) return true;
  const owners = await tx.db.select().from(destinations).where(eq(destinations.workspaceId, dest.workspaceId));
  return owners.some(owner => {
    const source = owner.eventFilter.source_ids?.[0];
    if (!source || (dest.eventFilter.source_ids && !dest.eventFilter.source_ids.includes(source))) return false;
    if (owner.type === "segment" && owner.eventFilter.segment_since) return segmentConfig.parse(owner.config).targets.some(t => SEGMENT_TARGETS[t] === dest.type);
    return owner.type === dest.type && owner.eventFilter.handoff?.owner === "direct";
  });
}

export async function replayRange(deps: Deps, dest: DestinationRow, range: { from: Date; to: Date; mode: "failed" | "all" }): Promise<ReplayResult> {
  return runWithWorkspaceScope(dest.workspaceId, async () => {
    let committed: ReplayResult = { examined: 0, requeued: 0, blocked_consent: 0, skipped: 0, filtered: 0, left_alone: 0, past_retention: 0 };
    let after: string | null = null;
    // Cross-source copies can share a delivery even on different pages.
    const deferredEventIds = new Set<string>();
    let retry: { eventIds: Map<string, string>; retriedRows: Set<string> } | undefined;
    for (;;) {
      const result = { ...committed };
      const next = await inTransaction(deps, async (tx): Promise<string | null> => {
        const [current] = await tx.db.select().from(destinations).where(eq(destinations.id, dest.id)).for("share");
        const retryIds = retry && [...retry.eventIds.keys()];
        // Prune updates this destination and any exceptions atomically. Read both after taking the lock.
        // Compare timestamps in PostgreSQL so a sub-millisecond gap still allows a genuine first backfill.
        const page = await tx.db.select({
          ...getTableColumns(events),
          version: sql<string>`${events}.xmin::text`,
          pastRetention: sql<boolean>`(
            (${events.receivedAt} >= ${destinations.createdAt} and ${events.receivedAt} < ${destinations.deliveriesPrunedThrough})
            or ${destinations.id} = any(${events}.pruned_delivery_destinations)
          ) is true`,
        }).from(events)
          .leftJoin(destinations, eq(destinations.id, dest.id))
          .where(and(
            eq(events.workspaceId, dest.workspaceId), gte(events.occurredAt, range.from), lte(events.occurredAt, range.to),
            after ? gt(events.id, after) : undefined,
            retryIds ? sql`${events.id} = ANY(${sql.param(retryIds)}::uuid[])` : undefined,
          ))
          .orderBy(asc(events.id)).limit(500);
        // Keep the original cursor and count even if rows disappeared between attempts.
        const count = retryIds?.length ?? page.length;
        if (count === 0) return null;
        const last = retryIds?.at(-1) ?? page.at(-1)!.id;
        if (retry && page.length < count) {
          const present = new Set(page.map(row => row.id));
          for (const [id, eventId] of retry.eventIds) {
            if (!present.has(id)) deferredEventIds.add(eventId);
          }
        }
        if (!current || (!current.enabled && await requiresDrainBeforeResume(tx, current))) {
          result.examined += count;
          result.left_alone += count;
          return last;
        }
        // A route owns only future events. Even deliberate replay cannot send another route's history.
        const cutoff = current.eventFilter.handoff?.at ?? current.eventFilter.segment_since;
        const cutoffMs = cutoff ? new Date(cutoff).getTime() : null;
        const eligible = page
          .filter(row => !deferredEventIds.has(row.eventId) && (cutoffMs === null || row.receivedAt.getTime() > cutoffMs))
          .map(row => ({ ...row, withdrawalKeys: withdrawalKeysForEvent(row) }));
        result.examined += count - eligible.length;
        result.left_alone += count - eligible.length;
        if (eligible.length === 0) return last;
        await lockReplayPeople(tx, dest.workspaceId, eligible);
        await checkReplayPage(tx, dest.workspaceId, page, eligible);

        const isObservational = OBSERVATIONAL_DESTINATIONS.has(current.type);

        // `events` is unique per (source_id, event_id) while `deliveries` is unique per (destination_id, event_id).
        // Partition into conflict-free eventId waves so cross-source duplicate eventIds preserve exact sequential
        // existing-status checks and never collide inside one ON CONFLICT DO UPDATE statement.
        const waves: ReplayRow[][] = [];
        let wave: ReplayRow[] = [];
        let seenEventIds = new Set<string>();
        for (const row of eligible) {
          if (seenEventIds.has(row.eventId)) {
            waves.push(wave);
            wave = [];
            seenEventIds = new Set<string>();
          }
          seenEventIds.add(row.eventId);
          wave.push(row);
        }
        if (wave.length > 0) waves.push(wave);

        for (const currentWave of waves) {
          const waveEventIds = currentWave.map((row) => row.eventId);
          // Lock existing deliveries in deterministic order so a concurrent worker or transaction
          // finishes before replay decides whether the row is eligible to re-queue.
          const existingRows = await tx.db.execute<{ id: string; event_id: string; event_row_id: string; trust: number; status: DeliveryStatus }>(sql`
            SELECT id, event_id, event_row_id, trust, status
            FROM deliveries
            WHERE workspace_id = ${dest.workspaceId}::uuid
              AND destination_id = ${current.id}::uuid
              AND event_id = ANY(${sql.param(waveEventIds)}::text[])
            ORDER BY event_id
            FOR UPDATE
          `);
          const existingByEventId = new Map(existingRows.rows.map((r) => [r.event_id, r]));
          const selected: ReplayRow[] = [];
          for (const row of currentWave) {
            result.examined++;
            const existing = existingByEventId.get(row.eventId);
            if (!existing && range.mode === "failed" && row.pastRetention) {
              result.past_retention++;
              continue;
            }
            if (existing) {
              const redo = ["dead", "dropped", "skipped", "blocked_consent"].includes(existing.status)
                || (range.mode === "all" && (existing.status === "delivered" || existing.status === "maybe_delivered"));
              if (!redo) {
                result.left_alone++;
                continue;
              }
            }
            selected.push(row);
          }
          if (selected.length === 0) continue;

          // A new foreign key would wait for enrichment before the final version check.
          const references = selected.filter(row => existingByEventId.get(row.eventId)?.event_row_id !== row.id);
          if (references.length) await checkReplayPage(tx, dest.workspaceId, page, references, "key share");

          // A withdrawal can commit while FOR UPDATE waits. Read consent in a fresh
          // statement after locking, and only for events this wave will route.
          const pairedShop = !isObservational && selected.some(isCommerceObservation)
            ? await hasActiveEngineSource(tx, dest.workspaceId)
            : false;
          const keys = [...new Set(selected.flatMap((row) => row.withdrawalKeys))];
          const withdrawals = await loadWithdrawalSnapshot(tx, dest.workspaceId, keys);
          const toRoute = selected.map((row) => ({
            row,
            prior: existingByEventId.get(row.eventId),
            withdrawn: withdrawals.forEvent(row.withdrawalKeys, row.occurredAt) ?? null,
            pairedShop: pairedShop && isCommerceObservation(row),
          }));
          const decisions = await routeEventsToDestination(tx, current, toRoute, range.mode);
          for (const d of decisions) {
            if (d.kind === "pending") result.requeued++;
            else result[d.kind]++;
          }
        }
        // Late enrichment locks delivery before event. Validate in that order and
        // roll back every write in the page if an event changed or is busy.
        await checkReplayPage(tx, dest.workspaceId, page, eligible, "share");
        return last;
      }).catch((error: unknown) => {
        if (error instanceof ReplayPageChanged) return error;
        throw error;
      });
      if (next instanceof ReplayPageChanged) {
        // Each original row gets one fresh version retry. Further changes or
        // a lock defer every copy of that event for the rest of this replay.
        retry ??= { eventIds: next.eventIds, retriedRows: new Set<string>() };
        for (const id of next.busy) deferredEventIds.add(next.eventIds.get(id)!);
        for (const id of next.changed) {
          if (retry.retriedRows.has(id)) deferredEventIds.add(next.eventIds.get(id)!);
          else retry.retriedRows.add(id);
        }
        continue;
      }
      if (!next) return committed;
      committed = result;
      retry = undefined;
      after = next;
    }
  });
}
