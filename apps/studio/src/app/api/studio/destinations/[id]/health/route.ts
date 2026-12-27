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
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }
  const { id } = await context.params;
  const canonicalId = normalizeUuidLower(id);
  if (!canonicalId) {
    return studioErrorResponse("invalid_destination_id", 400);
  }
  return proxyAuthorizedConnectionsGet(auth, request, `/destinations/${canonicalId}/health`, [
    "hours",
    "since",
  ]);
}
