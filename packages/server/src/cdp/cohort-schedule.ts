export type ScheduledSync = { workspace_id: string; id: string; priority: "urgent" | "normal"; has_normal?: boolean };

export const MAX_SYNC_BATCHES = 20;

export async function runCohortBatch(
  rows: readonly ScheduledSync[],
  run: (sync: ScheduledSync, budget: number) => Promise<{ remaining: number } | void>,
  onFailure?: (sync: ScheduledSync, cause: unknown) => void,
) {
  const remaining = new Map<ScheduledSync, number>();
  let failed = 0;
  for (const priority of ["urgent", "normal"] as const) {
    const pending = rows.filter(row => row.priority === priority || remaining.has(row));
    if (!pending.length) continue;
    const busy = new Set<string>();
    async function drain() {
      while (pending.length) {
        const next = pending.findIndex(row => !busy.has(row.workspace_id));
        if (next < 0) return;
        const sync = pending.splice(next, 1)[0]!;
        busy.add(sync.workspace_id);
        try {
          const budget = remaining.get(sync) ?? MAX_SYNC_BATCHES;
          const result = await run({ ...sync, priority }, budget);
          if (priority === "urgent" && sync.has_normal && result && result.remaining > 0) {
            remaining.set(sync, result.remaining);
          }
        } catch (cause) {
          failed++;
          try {
            onFailure?.({ ...sync, priority }, cause);
          } catch {
            // A failed log sink must not interrupt unrelated withdrawals.
          }
        } finally {
          busy.delete(sync.workspace_id);
        }
      }
    }
    await Promise.all([drain(), drain()]);
  }
  return failed;
}
