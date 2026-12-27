import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioMutationRequest,
  authorizeStudioRequest,
  proxyAuthorizedConnectionsGet,
  proxyAuthorizedConnectionsMutation,
  studioErrorResponse,
} from "../../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

type SyncContext = { readonly params: Promise<{ readonly id: string }> };

export async function GET(request: Request, context: SyncContext): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);
  const id = normalizeUuidLower((await context.params).id);
  if (!id) return studioErrorResponse("invalid_sync_id", 400);
  return proxyAuthorizedConnectionsGet(auth, request, `/retl/syncs/${id}/drafts`, ["status", "limit", "cursor", "updated_since"]);
}

export async function POST(request: Request, context: SyncContext): Promise<Response> {
  const auth = await authorizeStudioMutationRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status, auth.detail);
  const id = normalizeUuidLower((await context.params).id);
  if (!id) return studioErrorResponse("invalid_sync_id", 400);
  const response = await proxyAuthorizedConnectionsMutation(auth, request, "POST", `/retl/syncs/${id}/drafts`, {
    rejectDuplicateKeys: true,
  });
  return response.ok && response.status !== 200 ? studioErrorResponse("unconfirmed_draft", 502) : response;
}
