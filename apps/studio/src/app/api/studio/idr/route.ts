import {
  authorizeStudioRequest,
  fetchConnectionsBackendJson,
  studioErrorResponse,
  studioJsonResponse,
} from "../../../../lib/studio-backend.ts";
import type { IdrConflict, IdrPolicy } from "../../../../lib/types.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }

  const [policyRes, conflictsRes] = await Promise.all([
    fetchConnectionsBackendJson<IdrPolicy>(auth, "/cdp/idr-policy"),
    fetchConnectionsBackendJson<{ readonly conflicts?: readonly IdrConflict[] }>(
      auth,
      "/cdp/idr-conflicts",
      { query: { limit: "100" } },
    ),
  ]);

  if (!policyRes.ok && policyRes.status === 404 && !conflictsRes.ok && conflictsRes.status === 404) {
    return studioJsonResponse({ cdpDisabled: true, policy: null, conflicts: [] }, 200);
  }
  if (!policyRes.ok) {
    return studioErrorResponse(policyRes.error, policyRes.status);
  }
  if (!conflictsRes.ok) {
    return studioErrorResponse(conflictsRes.error, conflictsRes.status);
  }

  return studioJsonResponse(
    {
      cdpDisabled: false,
      policy: policyRes.data,
      conflicts: conflictsRes.data.conflicts ?? [],
    },
    200,
  );
}
