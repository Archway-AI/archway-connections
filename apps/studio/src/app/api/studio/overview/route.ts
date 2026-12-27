import {
  authorizeStudioRequest,
  fetchConnectionsBackendJson,
  studioErrorResponse,
  studioJsonResponse,
} from "../../../../lib/studio-backend.ts";
import type { StudioOverviewResponse } from "../../../../lib/types.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }
  const upstream = await fetchConnectionsBackendJson<StudioOverviewResponse>(
    auth,
    "/studio/overview",
  );
  if (!upstream.ok) {
    return studioErrorResponse(upstream.error, upstream.status);
  }
  return studioJsonResponse(
    {
      ...upstream.data,
      session_context: auth.sessionContext,
    },
    200,
  );
}
