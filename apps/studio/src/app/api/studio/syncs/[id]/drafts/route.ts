import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioMutationRequest,
  authorizeStudioRequest,
  fetchConnectionsBackendRequest,
  readStudioMutationJsonBody,
  studioJsonResponse,
  studioErrorResponse,
} from "../../../../../../lib/studio-backend.ts";
import { isDraftSql } from "../../../../../../lib/sync-draft.ts";
import type { RetlSyncDraft } from "../../../../../../lib/types.ts";
import { canManageDrafts, digest, draftPage, validSummary } from "../../drafts/backend.ts";

export const dynamic = "force-dynamic";

type SyncContext = { readonly params: Promise<{ readonly id: string }> };

export async function GET(request: Request, context: SyncContext): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);
  const id = normalizeUuidLower((await context.params).id);
  if (!id) return studioErrorResponse("invalid_sync_id", 400);
  return draftPage(auth, request, id);
}

export async function POST(request: Request, context: SyncContext): Promise<Response> {
  const auth = await authorizeStudioMutationRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status, auth.detail);
  const id = normalizeUuidLower((await context.params).id);
  if (!id) return studioErrorResponse("invalid_sync_id", 400);
  const parsed = await readStudioMutationJsonBody(request, { rejectDuplicateKeys: true });
  if (!parsed.ok) return studioErrorResponse(parsed.error, parsed.status);
  const { body } = parsed;
  if ("query_sql" in body) {
    if (!canManageDrafts(auth)) return studioErrorResponse("forbidden", 403);
    if (Object.keys(body).length !== 2 || !digest(body.revision) || !isDraftSql(body.query_sql)) {
      return studioErrorResponse("invalid_query_draft", 400);
    }
    body.query_sql = body.query_sql.trim();
  }
  const response = await fetchConnectionsBackendRequest<RetlSyncDraft>(auth, `/retl/syncs/${id}/drafts`, {
    method: "POST", body,
  });
  if (!response.ok) return studioErrorResponse("draft_submit_failed", response.status);
  if (response.status !== 200 || !validSummary(response.data, id) ||
      ("query_change" in response.data) !== ("query_sql" in body)) return studioErrorResponse("unconfirmed_draft", 502);
  return studioJsonResponse(response.data);
}
