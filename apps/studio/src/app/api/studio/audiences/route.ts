import {
  authorizeStudioRequest,
  fetchConnectionsBackendJson,
  studioErrorResponse,
  studioJsonResponse,
} from "../../../../lib/studio-backend.ts";
import type {
  AudienceRecord,
  CohortOutboxResponse,
  JourneyRecord,
  StaticListRecord,
} from "../../../../lib/types.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }

  const [audiencesRes, listsRes, journeysRes, outboxRes] = await Promise.all([
    fetchConnectionsBackendJson<{ readonly audiences?: readonly AudienceRecord[] }>(
      auth,
      "/cdp/audiences",
      { query: { editor: "single_rule" } },
    ),
    fetchConnectionsBackendJson<{ readonly lists?: readonly StaticListRecord[] }>(
      auth,
      "/cdp/lists",
    ),
    fetchConnectionsBackendJson<{ readonly journeys?: readonly JourneyRecord[] }>(
      auth,
      "/cdp/journeys",
    ),
    fetchConnectionsBackendJson<CohortOutboxResponse>(auth, "/cdp/cohort-outbox"),
  ]);

  const all404 = [audiencesRes, listsRes, journeysRes, outboxRes].every(
    (res) => !res.ok && res.status === 404,
  );
  if (all404) {
    return studioJsonResponse(
      {
        cdpDisabled: true,
        audiences: [],
        lists: [],
        journeys: [],
        cohort_outbox: null,
      },
      200,
    );
  }

  for (const res of [audiencesRes, listsRes, journeysRes, outboxRes]) {
    if (!res.ok && res.status !== 404) {
      if (res === journeysRes && res.status >= 500 && audiencesRes.ok) continue;
      return studioErrorResponse(res.error, res.status);
    }
  }

  return studioJsonResponse(
    {
      cdpDisabled: false,
      audiences: audiencesRes.ok ? (audiencesRes.data.audiences ?? []) : [],
      lists: listsRes.ok ? (listsRes.data.lists ?? []) : [],
      journeys: journeysRes.ok ? (journeysRes.data.journeys ?? []) : [],
      journeysUnavailable: !journeysRes.ok,
      cohort_outbox: outboxRes.ok ? outboxRes.data : null,
    },
    200,
  );
}
