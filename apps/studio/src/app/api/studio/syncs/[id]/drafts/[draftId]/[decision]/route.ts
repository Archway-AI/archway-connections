import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioMutationRequest,
  fetchConnectionsBackendRequest,
  readStudioMutationJsonBody,
  studioErrorResponse,
  studioJsonResponse,
} from "../../../../../../../../lib/studio-backend.ts";
import type { RetlSyncDraft } from "../../../../../../../../lib/types.ts";
import { canManageDrafts, digest, validSummary } from "../../../../drafts/backend.ts";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { readonly params: Promise<{ readonly id: string; readonly draftId: string; readonly decision: string }> },
): Promise<Response> {
  const auth = await authorizeStudioMutationRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status, auth.detail);
  const params = await context.params;
  const id = normalizeUuidLower(params.id);
  const draftId = normalizeUuidLower(params.draftId);
  const decision = params.decision;
  if (!id || !draftId || !["approve", "reject", "withdraw"].includes(decision)) {
    return studioErrorResponse("invalid_draft_decision", 400);
  }
  const parsed = await readStudioMutationJsonBody(request, { rejectDuplicateKeys: true });
  if (!parsed.ok) return studioErrorResponse(parsed.error, parsed.status);
  const { body } = parsed;
  if ("query_sha256" in body) {
    if (!canManageDrafts(auth)) return studioErrorResponse("forbidden", 403);
    if (Object.keys(body).length !== 3 || !digest(body.query_sha256) || !digest(body.draft_version) ||
        !digest(body.resource_version)) return studioErrorResponse("invalid_draft_decision", 400);
  }
  if ("query_sql" in body) return studioErrorResponse("invalid_draft_decision", 400);
  const response = await fetchConnectionsBackendRequest<RetlSyncDraft>(auth, `/retl/syncs/${id}/drafts/${draftId}/${decision}`, {
    method: "POST", body,
  });
  if (!response.ok) return studioErrorResponse(response.error === "query_preview_changed"
    ? "query_preview_changed" : "draft_decision_failed", response.status);
  const draft = response.data;
  if (response.status !== 200 || !validSummary(draft, id, draftId) ||
      ("query_change" in draft ? draft.query_change.after_sha256 !== body.query_sha256 : "query_sha256" in body)) {
    return studioErrorResponse("unconfirmed_draft", 502);
  }
  return studioJsonResponse(response.data);
}
