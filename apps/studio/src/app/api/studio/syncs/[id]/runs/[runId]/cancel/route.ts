import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioMutationRequest,
  proxyAuthorizedConnectionsMutation,
  studioErrorResponse,
} from "../../../../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { readonly params: Promise<{ readonly id: string; readonly runId: string }> },
): Promise<Response> {
  const auth = await authorizeStudioMutationRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status, auth.detail);
  const params = await context.params;
  const id = normalizeUuidLower(params.id);
  const runId = normalizeUuidLower(params.runId);
  if (!id || !runId) return studioErrorResponse("invalid_sync_or_run_id", 400);
  return proxyAuthorizedConnectionsMutation(auth, request, "POST", `/retl/syncs/${id}/runs/${runId}/cancel`);
}
