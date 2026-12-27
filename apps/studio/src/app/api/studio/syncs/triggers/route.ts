import {
  authorizeStudioMutationRequest,
  authorizeStudioRequest,
  proxyAuthorizedConnectionsGet,
  proxyAuthorizedConnectionsMutation,
  studioErrorResponse,
} from "../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

function validateRequest(request: Request): Response | null {
  if (process.env["CONNECTIONS_BACKEND_AUTH_MODE"]?.trim().toLowerCase() !== "oidc") {
    return studioErrorResponse("operator_token_required", 403);
  }
  // The shared proxy trims values and forwards the first per key. Reject ambiguous selectors first.
  const query = new URL(request.url).searchParams;
  const selectors = [...query.keys()].filter(key => key !== "workspace");
  if (query.getAll("workspace").length > 1) return studioErrorResponse("invalid_workspace", 400);
  if (request.method === "POST") {
    return selectors.length ? studioErrorResponse("unexpected_query", 400) : null;
  }
  const [key] = selectors;
  const value = key && query.get(key);
  if (selectors.length !== 1 || (key !== "sync_id" && key !== "sync_slug") || !value || value !== value.trim()) {
    return studioErrorResponse("invalid_sync_selector", 400);
  }
  return null;
}

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status);
  const error = validateRequest(request);
  if (error) return error;
  return proxyAuthorizedConnectionsGet(auth, request, "/retl/triggers", ["sync_id", "sync_slug"]);
}

export async function POST(request: Request): Promise<Response> {
  const auth = await authorizeStudioMutationRequest(request);
  if (!auth.ok) return studioErrorResponse(auth.error, auth.status, auth.detail);
  const error = validateRequest(request);
  if (error) return error;
  return proxyAuthorizedConnectionsMutation(auth, request, "POST", "/retl/triggers", { maxRequestBytes: 4096 });
}
