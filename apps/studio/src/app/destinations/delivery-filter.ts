import type { StudioDestinationSummary } from "../../lib/types.ts";

type DeliverySummary = Partial<Pick<StudioDestinationSummary, "pending" | "delivered_24h">>;

// A successful overview read can still omit an individual measurement.
export function deliveryCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function deliveryFilter<T extends { id: string }>(
  destinations: readonly T[],
  summaries: ReadonlyMap<string, DeliverySummary>,
  selected: string,
) {
  const pending: T[] = [];
  const sent: T[] = [];
  let missing = 0;
  let pendingComplete = true;
  let sentComplete = true;
  for (const destination of destinations) {
    const summary = summaries.get(destination.id);
    if (!summary) {
      missing++;
      continue;
    }
    const waiting = deliveryCount(summary.pending);
    const delivered = deliveryCount(summary.delivered_24h);
    if (waiting === undefined) pendingComplete = false;
    else if (waiting > 0) pending.push(destination);
    if (delivered === undefined) sentComplete = false;
    else if (delivered > 0) sent.push(destination);
  }
  return {
    rows: selected === "pending" ? pending : selected === "sent" ? sent : destinations,
    pending: !missing && pendingComplete ? pending.length : undefined,
    sent: !missing && sentComplete ? sent.length : undefined,
    missing,
  };
}
