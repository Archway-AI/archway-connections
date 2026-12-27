import { normalizeUuidLower } from "@archwayai/connections-server";
import {
  authorizeStudioMutationRequest,
  authorizeStudioRequest,
  fetchConnectionsBackendRequest,
  readStudioMutationJsonBody,
  studioErrorResponse,
  studioJsonResponse,
} from "../../../../../../lib/studio-backend.ts";
import {
  blockerMessages, impactFields, type DeletionReceipt, type DeletionReview,
} from "../../../../../../lib/sync-retirement.ts";

export const dynamic = "force-dynamic";

type SyncContext = { readonly params: Promise<{ readonly id: string }> };

function validRevision(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

async function retirement(request: Request, context: SyncContext, method: "GET" | "DELETE") {
  const auth = method === "GET" ? await authorizeStudioRequest(request) : await authorizeStudioMutationRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);
  const { actorKind, localRole, orgRole } = auth.principal;
  if (process.env["CONNECTIONS_BACKEND_AUTH_MODE"]?.trim().toLowerCase() !== "oidc" ||
      actorKind !== "person" || localRole !== "operator" || (orgRole !== "owner" && orgRole !== "admin")) {
    return studioErrorResponse("forbidden", 403);
  }
  const id = normalizeUuidLower((await context.params).id);
  if (!id) return studioErrorResponse("invalid_sync_id", 400);
  const query = new URL(request.url).searchParams;
  if (query.size > 1 || (query.size && !query.has("workspace"))) return studioErrorResponse("unexpected_query", 400);

  let body;
  if (method === "DELETE") {
    const parsed = await readStudioMutationJsonBody(request, { maxBytes: 1024 });
    if (!parsed.ok) return studioErrorResponse(parsed.error, parsed.status);
    const { revision, confirm } = parsed.body;
    if (Object.keys(parsed.body).length !== 2 || !validRevision(revision) || confirm !== true) {
      return studioErrorResponse("invalid_body", 400);
    }
    body = { revision, confirm };
  }
  const response = await fetchConnectionsBackendRequest<DeletionReview | DeletionReceipt>(
    auth, `/retl/syncs/${id}/retirement`, { method, body },
  );
  if (!response.ok) return studioErrorResponse("sync_retirement_failed", response.status);
  const result = response.data;
  if (response.status !== 200 || result?.sync_id !== id || !validRevision(result.revision) ||
      !impactFields.every(field => Number.isSafeInteger(result.impact?.[field]) && result.impact[field] >= 0)) {
    return studioErrorResponse("invalid_retirement_response", 502);
  }
  const target = {
    sync_id: id,
    revision: result.revision,
    impact: Object.fromEntries(impactFields.map(field => [field, result.impact[field]])),
  };
  if (body) {
    if (!("deleted" in result) || result.deleted !== true || result.revision !== body.revision) {
      return studioErrorResponse("invalid_retirement_response", 502);
    }
    return studioJsonResponse({ ...target, deleted: true });
  }
  if (!("sync_revision" in result) || !validRevision(result.sync_revision) || !Array.isArray(result.blockers) ||
      !result.blockers.every(reason => typeof reason === "string" && Object.hasOwn(blockerMessages, reason)) ||
      result.can_delete !== (result.blockers.length === 0)) {
    return studioErrorResponse("invalid_retirement_response", 502);
  }
  const { sync_revision, can_delete, blockers } = result;
  return studioJsonResponse({ ...target, sync_revision, can_delete, blockers });
}

export function GET(request: Request, context: SyncContext) {
  return retirement(request, context, "GET");
}

export function DELETE(request: Request, context: SyncContext) {
  return retirement(request, context, "DELETE");
}
