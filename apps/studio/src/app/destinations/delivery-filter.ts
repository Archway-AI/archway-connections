type DeliverySummary = { id: string; pending: number; delivered_24h: number };

export function deliveryFilter<T extends { id: string }>(
  destinations: readonly T[],
  summaries: ReadonlyMap<string, DeliverySummary>,
  selected: string,
) {
  const pending: T[] = [];
  const sent: T[] = [];
  let missing = 0;
  for (const destination of destinations) {
    const summary = summaries.get(destination.id);
    if (!summary) {
      missing++;
      continue;
    }
    if (summary.pending > 0) pending.push(destination);
    if (summary.delivered_24h > 0) sent.push(destination);
  }
  return {
    rows: selected === "pending" ? pending : selected === "sent" ? sent : destinations,
    pending: missing ? undefined : pending.length,
    sent: missing ? undefined : sent.length,
    missing,
  };
}
