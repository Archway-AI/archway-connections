import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioRequest, fetchConnectionsBackendRequest, studioErrorResponse, studioJsonResponse,
} from "../../../../../../../lib/studio-backend.ts";
import { verifiedSql } from "../../../../../../../lib/sync-draft.ts";
import type { RetlSyncDraft } from "../../../../../../../lib/types.ts";
import { canManageDrafts, validSummary } from "../../../drafts/backend.ts";

export type DraftContext = { readonly params: Promise<{ readonly id: string; readonly draftId: string }> };

export async function draftDetail(request: Request, context: DraftContext, view: "summary" | "query") {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);
  if (view === "query" && !canManageDrafts(auth)) return studioErrorResponse("forbidden", 403);
  const params = await context.params;
  const id = normalizeUuidLower(params.id);
  const draftId = normalizeUuidLower(params.draftId);
  if (!id || !draftId) return studioErrorResponse("invalid_sync_or_draft_id", 400);
  const query = new URL(request.url).searchParams;
  if (query.size > 1 || (query.size && !query.has("workspace"))) return studioErrorResponse("unexpected_query", 400);
  const path = `/retl/syncs/${id}/drafts/${draftId}`;
  const result = await fetchConnectionsBackendRequest<RetlSyncDraft>(auth, path);
  if (!result.ok) return studioErrorResponse("draft_detail_failed", result.status);
  const draft = result.data;
  if (result.status !== 200 || !validSummary(draft, id, draftId)) return studioErrorResponse("invalid_draft", 502);
  if (view === "summary") return studioJsonResponse(draft);
  if (!("query_change" in draft)) return studioErrorResponse("not_found", 404);
  const response = await fetchConnectionsBackendRequest(auth, path + "/query");
  if (!response.ok) return studioErrorResponse("draft_query_failed", response.status);
  const sql = response.status === 200 && await verifiedSql(draft, response.data);
  return sql ? studioJsonResponse(sql) : studioErrorResponse("invalid_draft_query", 502);
}
