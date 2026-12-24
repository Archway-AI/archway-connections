import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioRequest,
  proxyAuthorizedConnectionsGet,
  studioErrorResponse,
} from "../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { readonly params: Promise<{ readonly profileId: string }> },
): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }
  const { profileId } = await context.params;
  const canonicalId = normalizeUuidLower(profileId);
  if (!canonicalId) {
    return studioErrorResponse("invalid_profile_id", 400);
  }
  return proxyAuthorizedConnectionsGet(auth, request, `/cdp/profiles/${canonicalId}`);
}
