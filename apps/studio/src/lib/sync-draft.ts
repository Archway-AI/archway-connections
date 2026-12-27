import type { QueryChange, RetlSyncDraft as Draft } from "./types.ts";

export const decisions = {
  approve: { confirm: "Confirm approval", status: "approved" },
  reject: { confirm: "Confirm rejection", status: "rejected" },
  withdraw: { confirm: "Confirm withdrawal", status: "withdrawn" },
} as const;

export type DraftDecision = keyof typeof decisions;

export type QueryDraft = Draft & { readonly query_change: QueryChange };
export type DraftSql = Pick<Draft, "id" | "sync_id" | "draft_version"> & {
  readonly before_sql: string;
  readonly after_sql: string;
};

export function isDraftSql(value: unknown): value is string {
  return typeof value === "string" && value.length <= 16_384 && value.trim() !== "" &&
    !value.includes("\u0000") && value.isWellFormed();
}

async function sha256(sql: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sql));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function matchesQueryChange(change: QueryChange, before: string, after: string) {
  return change.before_sha256 !== change.after_sha256 &&
    change.before_sha256 === await sha256(before) && change.after_sha256 === await sha256(after);
}

export async function verifiedSql(draft: QueryDraft, result: unknown): Promise<DraftSql | null> {
  if (!result || typeof result !== "object" || Array.isArray(result) || Object.keys(result).length !== 5) return null;
  const detail = result as Partial<DraftSql>;
  if (detail.id !== draft.id || detail.sync_id !== draft.sync_id || detail.draft_version !== draft.draft_version ||
      !isDraftSql(detail.before_sql) || !isDraftSql(detail.after_sql) ||
      !await matchesQueryChange(draft.query_change, detail.before_sql, detail.after_sql)) return null;
  return detail as DraftSql;
}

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
  if ("query_change" in draft || "query_change" in saved) {
    if (!("query_change" in draft && "query_change" in saved) ||
        "mapping_change" in saved || "before_schedule_minutes" in saved || "proposed_schedule_minutes" in saved ||
        "current_schedule_minutes" in saved) return false;
    const before = draft.query_change;
    const after = saved.query_change;
    return after.before_sha256 === before.before_sha256 && after.after_sha256 === before.after_sha256 &&
      after.rows === before.rows && after.changed === before.changed && after.held === before.held;
  }
  if ("mapping_change" in draft) {
    return "mapping_change" in saved &&
      !("before_schedule_minutes" in saved || "proposed_schedule_minutes" in saved || "current_schedule_minutes" in saved) &&
      saved.mapping_change.field === draft.mapping_change.field &&
      saved.mapping_change.before === draft.mapping_change.before && saved.mapping_change.after === draft.mapping_change.after;
  }
  return !("mapping_change" in saved) && saved.before_schedule_minutes === draft.before_schedule_minutes &&
    saved.proposed_schedule_minutes === draft.proposed_schedule_minutes;
}
