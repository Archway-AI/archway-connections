// Replay: send a time range of stored events to one destination again. Consent and mapping are re-evaluated against the stored event, so a replay never
// sends what the gate forbids. The vendor-side event id is unchanged, so a vendor that deduplicates on it counts each event once.
//   mode "failed": events with no delivery yet, and deliveries that ended dead, dropped, skipped or blocked. An event older than the destination's pruned-delivery horizon with no delivery row is left alone
//                  (past_retention): its delivery may have been delivered and pruned. Delivery rows are pruned after RETENTION_DELIVERIES_DAYS (30), events after 90.
//   mode "all":    the same, plus deliveries that were delivered or maybe_delivered (a deliberate re-send).
import { SEGMENT_TARGETS, segmentConfig } from "@archwayai/connections-destinations";
import type { ConsentScope } from "@archwayai/connections-spec";
import { and, asc, eq, getTableColumns, gt, gte, lte, sql } from "drizzle-orm";
import { loadWithdrawalSnapshot } from "./consent-withdrawal.ts";
import { runWithWorkspaceScope } from "./db/client.ts";
import { inTransaction, type Deps } from "./deps.ts";
import { destinations, events } from "./db/schema.ts";
import type { DeliveryStatus } from "./db/schema.ts";
import { hasActiveEngineSource, isCommerceObservation, OBSERVATIONAL_DESTINATIONS, routeEventsToDestination } from "./router.ts";
import type { DestinationRow, EventRow } from "./router.ts";

export type ReplayResult = { examined: number; requeued: number; blocked_consent: number; skipped: number; filtered: number; left_alone: number; past_retention: number };

type ReplayRow = EventRow & { pastRetention: boolean };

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
    const result: ReplayResult = { examined: 0, requeued: 0, blocked_consent: 0, skipped: 0, filtered: 0, left_alone: 0, past_retention: 0 };
    let after: string | null = null;
    for (;;) {
      after = await inTransaction(deps, async (tx): Promise<string | null> => {
        const [current] = await tx.db.select().from(destinations).where(eq(destinations.id, dest.id)).for("share");
        // Prune updates this destination and any exceptions atomically. Read both after taking the lock.
        // Compare timestamps in PostgreSQL so a sub-millisecond gap still allows a genuine first backfill.
        const page = await tx.db.select({
          ...getTableColumns(events),
          pastRetention: sql<boolean>`(
            (${events.receivedAt} >= ${destinations.createdAt} and ${events.receivedAt} < ${destinations.deliveriesPrunedThrough})
            or ${destinations.id} = any(${events}.pruned_delivery_destinations)
          ) is true`,
        }).from(events)
          .leftJoin(destinations, eq(destinations.id, dest.id))
          .where(and(eq(events.workspaceId, dest.workspaceId), gte(events.occurredAt, range.from), lte(events.occurredAt, range.to), after ? gt(events.id, after) : undefined))
          .orderBy(asc(events.id)).limit(500);
        if (page.length === 0) return null;
        const last = page.at(-1)!.id;
        if (!current || (!current.enabled && await requiresDrainBeforeResume(tx, current))) {
          result.examined += page.length;
          result.left_alone += page.length;
          return last;
        }
        // A route owns only future events. Even deliberate replay cannot send another route's history.
        const cutoff = current.eventFilter.handoff?.at ?? current.eventFilter.segment_since;
        const cutoffMs = cutoff ? new Date(cutoff).getTime() : null;
        const eligible: ReplayRow[] = [];
        for (const row of page) {
          if (cutoffMs !== null && row.receivedAt.getTime() <= cutoffMs) {
            result.examined++;
            result.left_alone++;
          } else {
            eligible.push(row);
          }
        }
        if (eligible.length === 0) return last;

        // Preload consent withdrawals and paired-shop engine status once per page.
        const allPersonKeys = [...new Set(eligible.flatMap((row) => row.personKeys))];
        const withdrawals = await loadWithdrawalSnapshot(tx, dest.workspaceId, allPersonKeys);
        const isObservational = OBSERVATIONAL_DESTINATIONS.has(current.type);
        const pairedShop = !isObservational && eligible.some((row) => isCommerceObservation(row))
          ? await hasActiveEngineSource(tx, dest.workspaceId)
          : false;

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
          const existingRows = await tx.db.execute<{ event_id: string; status: DeliveryStatus }>(sql`
            SELECT event_id, status
            FROM deliveries
            WHERE workspace_id = ${dest.workspaceId}::uuid
              AND destination_id = ${current.id}::uuid
              AND event_id = ANY(${sql.param(waveEventIds)}::text[])
            ORDER BY event_id
            FOR UPDATE
          `);
          const existingByEventId = new Map<string, DeliveryStatus>(
            existingRows.rows.map((r) => [r.event_id, r.status]),
          );
          const toRoute: Array<{ row: EventRow; withdrawn: ConsentScope | null; pairedShop: boolean }> = [];
          for (const row of currentWave) {
            result.examined++;
            const existingStatus = existingByEventId.get(row.eventId);
            if (!existingStatus && range.mode === "failed" && row.pastRetention) {
              result.past_retention++;
              continue;
            }
            if (existingStatus) {
              const redo = ["dead", "dropped", "skipped", "blocked_consent"].includes(existingStatus)
                || (range.mode === "all" && (existingStatus === "delivered" || existingStatus === "maybe_delivered"));
              if (!redo) {
                result.left_alone++;
                continue;
              }
            }
            toRoute.push({
              row,
              withdrawn: withdrawals.forEvent(row.personKeys, row.occurredAt) ?? null,
              pairedShop: !isObservational && isCommerceObservation(row) ? pairedShop : false,
            });
          }
          if (toRoute.length === 0) continue;
          const decisions = await routeEventsToDestination(tx, current, toRoute, { force: true });
          for (const d of decisions) {
            if (d.kind === "pending") result.requeued++;
            else if (d.kind === "blocked_consent") result.blocked_consent++;
            else if (d.kind === "skipped") result.skipped++;
            else result.filtered++;
          }
        }
        return last;
      });
      if (!after) return result;
    }
  });
}
