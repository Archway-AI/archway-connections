// Replay: send a time range of stored events to one destination again. Consent and mapping are re-evaluated against the stored event, so a replay never
// sends what the gate forbids. The vendor-side event id is unchanged, so a vendor that deduplicates on it counts each event once.
//   mode "failed": events with no delivery yet, and deliveries that ended dead, dropped, skipped or blocked. An event older than the destination's pruned-delivery horizon with no delivery row is left alone
//                  (past_retention): its delivery may have been delivered and pruned. Delivery rows are pruned after RETENTION_DELIVERIES_DAYS (30), events after 90.
//   mode "all":    the same, plus deliveries that were delivered or maybe_delivered (a deliberate re-send).
import { and, asc, eq, gt, gte, lte } from "drizzle-orm";
import type { Deps } from "./deps.ts";
import { deliveries, events } from "./db/schema.ts";
import { routeToDestination } from "./router.ts";
import type { DestinationRow } from "./router.ts";

export type ReplayResult = { examined: number; requeued: number; blocked_consent: number; skipped: number; filtered: number; left_alone: number; past_retention: number };

export async function replayRange(deps: Deps, dest: DestinationRow, range: { from: Date; to: Date; mode: "failed" | "all" }): Promise<ReplayResult> {
  const result: ReplayResult = { examined: 0, requeued: 0, blocked_consent: 0, skipped: 0, filtered: 0, left_alone: 0, past_retention: 0 };
  let after: string | null = null;
  for (;;) {
    const page = await deps.db.select().from(events)
      .where(and(eq(events.workspaceId, dest.workspaceId), gte(events.occurredAt, range.from), lte(events.occurredAt, range.to), after ? gt(events.id, after) : undefined))
      .orderBy(asc(events.id)).limit(500);
    if (page.length === 0) return result;
    after = page.at(-1)!.id;
    for (const row of page) {
      result.examined++;
      const [existing] = await deps.db.select({ status: deliveries.status }).from(deliveries).where(and(eq(deliveries.destinationId, dest.id), eq(deliveries.eventId, row.eventId)));
      // No delivery row, but finished deliveries of this destination were pruned back past this event (and the destination existed then): the event may have been delivered, so mode "failed" cannot tell.
      // Mode "all" asked for a deliberate resend and goes ahead.
      if (!existing && range.mode === "failed" && dest.deliveriesPrunedThrough && row.receivedAt < dest.deliveriesPrunedThrough && row.receivedAt >= dest.createdAt) { result.past_retention++; continue; }
      if (existing) {
        const redo = ["dead", "dropped", "skipped", "blocked_consent"].includes(existing.status) || (range.mode === "all" && (existing.status === "delivered" || existing.status === "maybe_delivered"));
        if (!redo) { result.left_alone++; continue; }
      }
      const d = await routeToDestination(deps, dest, row, { force: true });
      if (d.kind === "pending") result.requeued++;
      else if (d.kind === "blocked_consent") result.blocked_consent++;
      else if (d.kind === "skipped") result.skipped++;
      else result.filtered++;
    }
  }
}
