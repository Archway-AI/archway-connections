import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioMutationRequest,
  fetchConnectionsBackendRequest,
  readStudioMutationJsonBody,
  studioErrorResponse,
  studioJsonResponse,
} from "../../../../../../../../lib/studio-backend.ts";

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
  const response = await fetchConnectionsBackendRequest(auth, `/retl/syncs/${id}/drafts/${draftId}/${decision}`, {
    method: "POST", body: parsed.body,
  });
  if (!response.ok) return studioErrorResponse("draft_decision_failed", response.status);
  if (response.status !== 200) return studioErrorResponse("unconfirmed_draft", 502);
  return studioJsonResponse(response.data);
}
