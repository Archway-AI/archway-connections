import { normalizeUuidLower } from "@archwayai/connections-server";
import { proxyConnectionsGet, studioErrorResponse } from "../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { readonly params: Promise<{ readonly profileId: string }> },
): Promise<Response> {
  const { profileId } = await context.params;
  const canonicalId = normalizeUuidLower(profileId);
  if (!canonicalId) {
    return studioErrorResponse("invalid_profile_id", 400);
  }
  return proxyConnectionsGet(request, `/cdp/profiles/${canonicalId}`);
}
