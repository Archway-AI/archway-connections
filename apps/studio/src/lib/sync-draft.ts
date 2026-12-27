import type { RetlSyncDraft as Draft } from "./types.ts";

export const decisions = {
  approve: { confirm: "Confirm approval", status: "approved" },
  reject: { confirm: "Confirm rejection", status: "rejected" },
  withdraw: { confirm: "Confirm withdrawal", status: "withdrawn" },
} as const;

export type DraftDecision = keyof typeof decisions;

export function draftActions(draft: Draft, canWrite: boolean) {
  const pending = canWrite && draft.status === "pending";
  const reviewer = pending && draft.is_author === false;
  return {
    approve: reviewer && !draft.stale && draft.can_approve === true,
    reject: reviewer && draft.can_reject === true,
    withdraw: pending && draft.is_author === true && draft.can_withdraw === true,
  };
}

export function matchesDecision(saved: Draft, draft: Draft, decision: DraftDecision) {
  if (saved.id !== draft.id || saved.sync_id !== draft.sync_id || saved.draft_version !== draft.draft_version ||
      saved.status !== decisions[decision].status || saved.is_author !== (decision === "withdraw") ||
      saved.stale !== false || saved.can_approve !== false || saved.can_reject !== false || "can_withdraw" in saved ||
      typeof saved.decided_at !== "string" || !Number.isFinite(Date.parse(saved.decided_at))) return false;
  if ("mapping_change" in draft) {
    return "mapping_change" in saved &&
      !("before_schedule_minutes" in saved || "proposed_schedule_minutes" in saved || "current_schedule_minutes" in saved) &&
      saved.mapping_change.field === draft.mapping_change.field &&
      saved.mapping_change.before === draft.mapping_change.before && saved.mapping_change.after === draft.mapping_change.after;
  }
  return !("mapping_change" in saved) && saved.before_schedule_minutes === draft.before_schedule_minutes &&
    saved.proposed_schedule_minutes === draft.proposed_schedule_minutes;
}
