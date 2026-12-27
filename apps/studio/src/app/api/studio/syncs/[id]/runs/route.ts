import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioRequest,
  proxyAuthorizedConnectionsGet,
  studioErrorResponse,
} from "../../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { readonly params: Promise<{ readonly id: string }> },
): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);
  const id = normalizeUuidLower((await context.params).id);
  if (!id) return studioErrorResponse("invalid_sync_id", 400);
  return proxyAuthorizedConnectionsGet(auth, request, `/retl/syncs/${id}/runs`, ["limit", "cursor"]);
}
