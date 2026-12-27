// Replay: send a time range of stored events to one destination again. Consent and mapping are re-evaluated against the stored event, so a replay never
// sends what the gate forbids. The vendor-side event id is unchanged, so a vendor that deduplicates on it counts each event once.
//   mode "failed": events with no delivery yet, and deliveries that ended dead, dropped, skipped or blocked. An event older than the destination's pruned-delivery horizon with no delivery row is left alone
//                  (past_retention): its delivery may have been delivered and pruned. Delivery rows are pruned after RETENTION_DELIVERIES_DAYS (30), events after 90.
//   mode "all":    the same, plus deliveries that were delivered or maybe_delivered (a deliberate re-send).
import { SEGMENT_TARGETS, segmentConfig } from "@archwayai/connections-destinations";
import { and, asc, eq, getTableColumns, gt, gte, lte, sql } from "drizzle-orm";
import { runWithWorkspaceScope } from "./db/client.ts";
import { inTransaction, type Deps } from "./deps.ts";
import { deliveries, destinations, events } from "./db/schema.ts";
import { routeToDestination } from "./router.ts";
import type { DestinationRow } from "./router.ts";

export type ReplayResult = { examined: number; requeued: number; blocked_consent: number; skipped: number; filtered: number; left_alone: number; past_retention: number };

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
        for (const row of page) {
          result.examined++;
          if (cutoff && row.receivedAt <= new Date(cutoff)) { result.left_alone++; continue; }
          const [existing] = await tx.db.select({ status: deliveries.status }).from(deliveries).where(and(eq(deliveries.destinationId, current.id), eq(deliveries.eventId, row.eventId)));
          if (!existing && range.mode === "failed" && row.pastRetention) { result.past_retention++; continue; }
          if (existing) {
            const redo = ["dead", "dropped", "skipped", "blocked_consent"].includes(existing.status) || (range.mode === "all" && (existing.status === "delivered" || existing.status === "maybe_delivered"));
            if (!redo) { result.left_alone++; continue; }
          }
          const d = await routeToDestination(tx, current, row, { force: true });
          if (d.kind === "pending") result.requeued++;
          else if (d.kind === "blocked_consent") result.blocked_consent++;
          else if (d.kind === "skipped") result.skipped++;
          else result.filtered++;
        }
        return last;
      });
      if (!after) return result;
    }
  });
}
