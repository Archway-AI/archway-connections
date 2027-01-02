export type ScheduledSync = { workspace_id: string; id: string; priority: "urgent" | "normal" };

export async function runCohortBatch(rows: readonly ScheduledSync[], run: (sync: ScheduledSync) => Promise<unknown>) {
  let failed = 0;
  for (const priority of ["urgent", "normal"] as const) {
    const pending = rows.filter(row => row.priority === priority);
    if (!pending.length) continue;
    const busy = new Set<string>();
    async function drain() {
      while (pending.length) {
        const next = pending.findIndex(row => !busy.has(row.workspace_id));
        if (next < 0) return;
        const sync = pending.splice(next, 1)[0]!;
        busy.add(sync.workspace_id);
        try {
          await run(sync);
        } catch {
          failed++;
        } finally {
          busy.delete(sync.workspace_id);
        }
      }
    }
    await Promise.all([drain(), drain()]);
  }
  return failed;
}
