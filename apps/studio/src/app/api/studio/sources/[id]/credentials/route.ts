import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioMutationRequest,
  proxyAuthorizedConnectionsMutation,
  studioErrorResponse,
} from "../../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { readonly params: Promise<{ readonly id: string }> },
): Promise<Response> {
  const auth = await authorizeStudioMutationRequest(request);
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status, auth.detail);
  }
  const { id } = await context.params;
  const canonicalId = normalizeUuidLower(id);
  if (!canonicalId) {
    return studioErrorResponse("invalid_source_id", 400);
  }
  return proxyAuthorizedConnectionsMutation(
    auth,
    request,
    "POST",
    `/sources/${canonicalId}/credentials`,
    { allowEmptyBody: true },
  );
}
