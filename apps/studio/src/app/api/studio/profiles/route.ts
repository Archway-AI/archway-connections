import {
  authorizeStudioRequest,
  fetchConnectionsBackendJson,
  studioErrorResponse,
  studioJsonResponse,
} from "../../../../lib/studio-backend.ts";
import type { ProfilesListResponse } from "../../../../lib/types.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }

  const url = new URL(request.url);
  const query: Record<string, string | null> = {
    search: url.searchParams.get("search"),
    email: url.searchParams.get("email"),
    customer_id: url.searchParams.get("customer_id"),
    limit: url.searchParams.get("limit") ?? "25",
    offset: url.searchParams.get("offset") ?? "0",
  };

  const res = await fetchConnectionsBackendJson<ProfilesListResponse>(auth, "/cdp/profiles", {
    query,
  });
  if (!res.ok) {
    if (res.status === 404) {
      return studioJsonResponse(
        {
          cdpDisabled: true,
          count: 0,
          limit: Number(query["limit"] ?? 25) || 25,
          offset: Number(query["offset"] ?? 0) || 0,
          profiles: [],
        },
        200,
      );
    }
    return studioErrorResponse(res.error, res.status);
  }
  return studioJsonResponse({ ...res.data, cdpDisabled: false }, 200);
}
