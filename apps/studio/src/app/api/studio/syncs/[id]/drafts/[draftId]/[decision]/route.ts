import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioMutationRequest,
  proxyAuthorizedConnectionsMutation,
  studioErrorResponse,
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
  if (!id || !draftId || (decision !== "approve" && decision !== "reject")) {
    return studioErrorResponse("invalid_draft_decision", 400);
  }
  return proxyAuthorizedConnectionsMutation(auth, request, "POST", `/retl/syncs/${id}/drafts/${draftId}/${decision}`);
}
