import {
  authorizeStudioRequest,
  fetchConnectionsBackendJson,
  studioErrorResponse,
  studioJsonResponse,
} from "../../../../lib/studio-backend.ts";
import type {
  EngineRejectionRecord,
  ErasureRecord,
  QuarantineReview,
  TrackingPlanRecord,
  TrackingViolationRecord,
} from "../../../../lib/types.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }

  const [plansRes, violationsRes, rejectionsRes, erasuresRes, reviewRes] = await Promise.all([
    fetchConnectionsBackendJson<{ readonly tracking_plans?: readonly TrackingPlanRecord[] }>(
      auth,
      "/tracking-plans",
    ),
    fetchConnectionsBackendJson<{ readonly violations?: readonly TrackingViolationRecord[] }>(
      auth,
      "/tracking-plans/violations",
      { query: { limit: "100" } },
    ),
    fetchConnectionsBackendJson<readonly EngineRejectionRecord[]>(auth, "/engine-rejections", {
      query: { limit: "100" },
    }),
    fetchConnectionsBackendJson<readonly ErasureRecord[]>(auth, "/erasures"),
    fetchConnectionsBackendJson<QuarantineReview>(auth, "/tracking-plans/violations", {
      query: { limit: "100", review: "open" },
    }),
  ]);

  for (const res of [plansRes, violationsRes, rejectionsRes, erasuresRes]) {
    if (!res.ok) {
      return studioErrorResponse(res.error, res.status);
    }
  }

  return studioJsonResponse(
    {
      quarantine: reviewRes.ok && typeof reviewRes.data.open_events === "number" ? reviewRes.data : null,
      tracking_plans: plansRes.ok ? (plansRes.data.tracking_plans ?? []) : [],
      violations: violationsRes.ok ? (violationsRes.data.violations ?? []) : [],
      engine_rejections: rejectionsRes.ok && Array.isArray(rejectionsRes.data) ? rejectionsRes.data : [],
      erasures: erasuresRes.ok && Array.isArray(erasuresRes.data) ? erasuresRes.data : [],
    },
    200,
  );
}
