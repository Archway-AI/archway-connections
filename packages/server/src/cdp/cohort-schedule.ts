export type ScheduledSync = {
  workspace_id: string;
  id: string;
  priority: "urgent" | "normal";
  has_normal?: boolean;
  sibling_id?: string | null;
  sibling_has_normal?: boolean | null;
};

export const MAX_SYNC_BATCHES = 20;

export async function runCohortBatch(
  rows: readonly ScheduledSync[],
  run: (sync: ScheduledSync, budget: number) => Promise<{ remaining: number; lockedBeforeStart?: boolean } | void>,
  onFailure?: (sync: ScheduledSync, cause: unknown) => void,
) {
  const selected = new Set(rows.map(row => row.id));
  const continuation = new Map<ScheduledSync, { sync: ScheduledSync; budget: number }>();
  let failed = 0;
  for (const priority of ["urgent", "normal"] as const) {
    const pending = rows.filter(row => row.priority === priority || continuation.has(row));
    if (!pending.length) continue;
    const busy = new Set<string>();
    async function drain() {
      while (pending.length) {
        const next = pending.findIndex(row => !busy.has(row.workspace_id));
        if (next < 0) return;
        const slot = pending.splice(next, 1)[0]!;
        const resume = continuation.get(slot);
        let sync = resume?.sync ?? slot;
        busy.add(slot.workspace_id);
        try {
          const budget = resume?.budget ?? MAX_SYNC_BATCHES;
          let result = await run({ ...sync, priority }, budget);
          // Only a lock before the first claim leaves the entire slot unused.
          // Give it to one unselected withdrawal from the same workspace.
          if (priority === "urgent" && result?.lockedBeforeStart && sync.sibling_id && !selected.has(sync.sibling_id)) {
            selected.add(sync.sibling_id);
            sync = { workspace_id: slot.workspace_id, id: sync.sibling_id, priority, has_normal: !!sync.sibling_has_normal };
            result = await run(sync, budget);
          }
          if (priority === "urgent" && sync.has_normal && result && result.remaining > 0) {
            continuation.set(slot, { sync, budget: result.remaining });
          }
        } catch (cause) {
          failed++;
          try {
            onFailure?.({ ...sync, priority }, cause);
          } catch {
            // A failed log sink must not interrupt unrelated withdrawals.
          }
        } finally {
          busy.delete(slot.workspace_id);
        }
      }
    }
    await Promise.all([drain(), drain()]);
  }
  return failed;
}
