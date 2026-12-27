import { normalizeUuidLower } from "@archwayai/connections-server";
import { handleCdpWrite } from "../../../../../../lib/cdp-write-backend.ts";
import {
  authorizeStudioRequest,
  proxyAuthorizedConnectionsGet,
  studioErrorResponse,
} from "../../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

type ProfileContext = { readonly params: Promise<{ readonly profileId: string }> };

export async function GET(request: Request, context: ProfileContext): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);
  const id = normalizeUuidLower((await context.params).profileId);
  if (!id) return studioErrorResponse("invalid_profile_id", 400);
  return proxyAuthorizedConnectionsGet(auth, request, `/cdp/profiles/${id}/klaviyo-subscriptions`);
}

export async function POST(request: Request, context: ProfileContext): Promise<Response> {
  return handleCdpWrite("klaviyoSubscriptionTest", request, context);
}
