import type { RetlRun } from "../../lib/types.ts";

export function confirmedCancellation(run: RetlRun) {
  return run.status === "cancelled" && run.can_cancel === false && run.summary === null && !!run.finished_at;
}

export function warehouseOutcome(run: RetlRun) {
  if (!confirmedCancellation(run)) return "Cancellation could not be confirmed. Refresh history before trying again.";
  if (run.warehouse_stop === "stopped") return "The warehouse confirmed the query stopped.";
  if (run.warehouse_stop === "finished") return "The warehouse finished the query. Connections discarded the results.";
  return "Warehouse stop unconfirmed. The query may still be running.";
}
