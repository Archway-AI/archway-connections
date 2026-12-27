import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioMutationRequest, authorizeStudioRequest, fetchConnectionsBackendRequest,
  readStudioMutationJsonBody, studioErrorResponse, studioJsonResponse,
} from "../../../../../../lib/studio-backend.ts";
import { isPromotion, isPromotionRequest, matchesPreview } from "../../../../../../lib/sync-promotion.ts";

type Scope = { id: string; draftId?: string };

export async function promote(request: Request, params: Scope, operation: "export" | "preview") {
  const auth = operation === "export" ? await authorizeStudioRequest(request) : await authorizeStudioMutationRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);
  const { actorKind, localRole, orgRole } = auth.principal;
  if (process.env["CONNECTIONS_BACKEND_AUTH_MODE"]?.trim().toLowerCase() !== "oidc" ||
      actorKind !== "person" || localRole !== "operator" || (orgRole !== "owner" && orgRole !== "admin")) {
    return studioErrorResponse("forbidden", 403);
  }
  const id = normalizeUuidLower(params.id);
  if (!id) return studioErrorResponse("invalid_sync_id", 400);
  const query = new URL(request.url).searchParams;
  if (query.size > 1 || (query.size && !query.has("workspace"))) return studioErrorResponse("unexpected_query", 400);
  const path = `/retl/syncs/${id}/drafts`;
  if (operation === "export") {
    const draftId = normalizeUuidLower(params.draftId ?? "");
    if (!draftId) return studioErrorResponse("invalid_draft_id", 400);
    const result = await fetchConnectionsBackendRequest(auth, `${path}/${draftId}/export`);
    if (!result.ok) return studioErrorResponse("sync_export_failed", result.status);
    if (result.status !== 200 || !isPromotion(result.data)) return studioErrorResponse("invalid_sync_export", 502);
    return studioJsonResponse(result.data);
  }

  const parsed = await readStudioMutationJsonBody(request, { maxBytes: 4096, rejectDuplicateKeys: true });
  if (!parsed.ok) return studioErrorResponse(parsed.error, parsed.status);
  if (!isPromotionRequest(parsed.body)) return studioErrorResponse("invalid_change", 400);
  const result = await fetchConnectionsBackendRequest(auth, path + "/preview", { method: "POST", body: parsed.body });
  if (!result.ok) return studioErrorResponse("sync_preview_failed", result.status);
  if (result.status !== 200 || !matchesPreview(result.data, id, parsed.body)) {
    return studioErrorResponse("invalid_sync_preview", 502);
  }
  return studioJsonResponse(result.data);
}
