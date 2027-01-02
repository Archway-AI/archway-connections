import {
  authorizeStudioRequest,
  fetchConnectionsBackendJson,
  studioErrorResponse,
  studioJsonResponse,
} from "../../../../lib/studio-backend.ts";
import type {
  AudiencesResponse,
  CohortOutboxResponse,
  JourneyRecord,
} from "../../../../lib/types.ts";

export const dynamic = "force-dynamic";

type Collection = "audiences" | "lists";
type CatalogPage = Partial<Pick<AudiencesResponse, Collection>> & { readonly next_cursor?: string };

function validCursor(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 400 && value.trim() === value;
}

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }

  const load = (collection: Collection, cursor?: string) =>
    fetchConnectionsBackendJson<CatalogPage>(auth, `/cdp/${collection}`, {
      query: { editor: collection === "audiences" ? "single_rule" : undefined, cursor },
    });

  const query = new URL(request.url).searchParams;
  const audiences = query.getAll("audiences_cursor");
  const lists = query.getAll("lists_cursor");
  if (audiences.length || lists.length) {
    const cursor = audiences[0] ?? lists[0];
    if (audiences.length + lists.length !== 1 || !validCursor(cursor)) {
      return studioErrorResponse("invalid_cursor", 400);
    }
    const collection = audiences.length ? "audiences" : "lists";
    const page = await load(collection, cursor);
    if (!page.ok) return studioErrorResponse(page.error, page.status);
    const rows = page.data?.[collection];
    const next = page.data?.next_cursor;
    if (!Array.isArray(rows) || next === cursor || (next !== undefined && !validCursor(next))) {
      return studioErrorResponse("connections_backend_invalid_response", 502);
    }
    return studioJsonResponse({ [collection]: rows, [`${collection}_next_cursor`]: next });
  }

  const [audiencesRes, listsRes, journeysRes, outboxRes] = await Promise.all([
    load("audiences"),
    load("lists"),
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
      if ((res === journeysRes || res === listsRes) && res.status >= 500 && audiencesRes.ok) continue;
      return studioErrorResponse(res.error, res.status);
    }
  }

  return studioJsonResponse(
    {
      cdpDisabled: false,
      audiences: audiencesRes.ok ? (audiencesRes.data.audiences ?? []) : [],
      audiences_next_cursor: audiencesRes.ok ? audiencesRes.data.next_cursor : undefined,
      lists: listsRes.ok ? (listsRes.data.lists ?? []) : [],
      ...(!listsRes.ok && listsRes.status >= 500 ? { listsUnavailable: true } : {}),
      lists_next_cursor: listsRes.ok ? listsRes.data.next_cursor : undefined,
      journeys: journeysRes.ok ? (journeysRes.data.journeys ?? []) : [],
      journeysUnavailable: !journeysRes.ok,
      cohort_outbox: outboxRes.ok ? outboxRes.data : null,
    },
    200,
  );
}
