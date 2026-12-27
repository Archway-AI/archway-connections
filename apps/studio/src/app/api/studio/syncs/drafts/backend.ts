import { normalizeUuidLower } from "@archwayai/connections-server";
import { optionalColumns, validColumn } from "../../../../../lib/profile-mapping.ts";
import {
  fetchConnectionsBackendRequest, studioErrorResponse, studioJsonResponse, type AuthorizedStudioContext,
} from "../../../../../lib/studio-backend.ts";
import type { RetlSyncDraft as Draft, RetlSyncDraftPage } from "../../../../../lib/types.ts";

export function canManageDrafts({ principal }: AuthorizedStudioContext) {
  const { actorKind, localRole, orgRole } = principal;
  return process.env["CONNECTIONS_BACKEND_AUTH_MODE"]?.trim().toLowerCase() === "oidc" &&
    actorKind === "person" && localRole === "operator" && (orgRole === "owner" || orgRole === "admin");
}

export function digest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function uuid(value: unknown) {
  return typeof value === "string" && !!normalizeUuidLower(value);
}

function date(value: unknown) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
}

function interval(value: number | null) {
  return value === null || (Number.isInteger(value) && value > 0 && value <= 10080);
}

// Keep list, detail and decision responses limited to metadata, even when the
// upstream changes. Only the dedicated operator read can return model SQL.
export function validSummary(draft: Draft, syncId?: string, draftId?: string) {
  if (!draft || typeof draft !== "object") return false;
  const {
    id, sync_id, draft_version, resource_version, status, created_at, decided_at,
    is_author, stale, can_approve, can_reject, can_withdraw, review_policy, ...fields
  } = draft;
  if (!uuid(id) || !uuid(sync_id) || (syncId && sync_id !== syncId) || (draftId && id !== draftId) ||
      !digest(draft_version) || !digest(resource_version) || !date(created_at) ||
      !["pending", "approved", "rejected", "withdrawn"].includes(status) ||
      !(status === "pending" ? decided_at === null : date(decided_at)) ||
      ![is_author, stale, can_approve, can_reject].every(v => typeof v === "boolean") ||
      (can_withdraw !== undefined && !(can_withdraw === true && status === "pending" && is_author)) ||
      (review_policy !== undefined && review_policy !== "owners")) return false;
  const variantKeys = Object.keys(fields).length;
  if ("query_change" in draft) {
    const change = draft.query_change;
    return variantKeys === 1 && !!change && Object.keys(change).length === 5 &&
      digest(change.before_sha256) && digest(change.after_sha256) && change.before_sha256 !== change.after_sha256 &&
      Number.isInteger(change.rows) && change.rows >= 1 && change.rows <= 10000 &&
      [change.changed, change.held].every(value => Number.isInteger(value) && value >= 0 && value <= change.rows);
  }
  if ("mapping_change" in draft) {
    const change = draft.mapping_change;
    return variantKeys === 1 && !!change && typeof change === "object" && Object.keys(change).length === ("current_hidden" in change ? 5 : 4) &&
      (!("current_hidden" in change) || (change.current_hidden === true && change.current === null)) &&
      optionalColumns.some(([, field]) => field === change.field) && change.before !== change.after &&
      [change.before, change.after, change.current].every(value => value === null || (typeof value === "string" && validColumn(value)));
  }
  return variantKeys === 3 && draft.before_schedule_minutes !== draft.proposed_schedule_minutes &&
    [draft.before_schedule_minutes, draft.proposed_schedule_minutes, draft.current_schedule_minutes].every(interval);
}

export async function draftPage(auth: AuthorizedStudioContext, request: Request, syncId?: string) {
  const path = syncId ? `/retl/syncs/${syncId}/drafts` : "/retl/drafts";
  const params = new URL(request.url).searchParams;
  const query = Object.fromEntries(["status", "limit", "cursor", "updated_since"].map(key => [key, params.get(key)]));
  const response = await fetchConnectionsBackendRequest<RetlSyncDraftPage>(auth, path, { query });
  if (!response.ok) return studioErrorResponse("draft_list_failed", response.status);
  const page = response.data;
  if (response.status !== 200 || !Array.isArray(page?.drafts) || !page.drafts.every(draft => validSummary(draft, syncId)) ||
      !(page.next_cursor === null || uuid(page.next_cursor))) return studioErrorResponse("invalid_draft_page", 502);
  return studioJsonResponse({ drafts: page.drafts, next_cursor: page.next_cursor });
}
