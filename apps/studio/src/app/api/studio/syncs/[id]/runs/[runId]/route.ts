import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioRequest,
  proxyAuthorizedConnectionsGet,
  studioErrorResponse,
} from "../../../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { readonly params: Promise<{ readonly id: string; readonly runId: string }> },
): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);
  const params = await context.params;
  const id = normalizeUuidLower(params.id);
  const runId = normalizeUuidLower(params.runId);
  if (!id || !runId) return studioErrorResponse("invalid_sync_or_run_id", 400);
  return proxyAuthorizedConnectionsGet(auth, request, `/retl/syncs/${id}/runs/${runId}`);
}
