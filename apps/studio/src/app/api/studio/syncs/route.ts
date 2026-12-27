import {
  authorizeStudioRequest,
  fetchConnectionsBackendJson,
  proxyConnectionsMutation,
  studioErrorResponse,
  studioJsonResponse,
} from "../../../../lib/studio-backend.ts";
import type {
  DataGraphSnapshot,
  OrderAttributionRow,
  RetlSyncRecord,
  SyncsResponse,
} from "../../../../lib/types.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }

  const cursor = new URL(request.url).searchParams.get("cursor");
  if (cursor !== null) {
    const page = await fetchConnectionsBackendJson<SyncsResponse["order_attribution"]>(
      auth, "/order-attribution", { query: { limit: "25", cursor } },
    );
    return page.ok ? studioJsonResponse(page.data, 200) : studioErrorResponse(page.error, page.status);
  }

  const [syncsRes, attributionRes, dataGraphRes] = await Promise.all([
    fetchConnectionsBackendJson<readonly RetlSyncRecord[]>(auth, "/retl/syncs"),
    fetchConnectionsBackendJson<{
      readonly rows?: readonly OrderAttributionRow[];
      readonly next_cursor?: string | null;
    }>(auth, "/order-attribution", { query: { limit: "25" } }),
    fetchConnectionsBackendJson<DataGraphSnapshot>(auth, "/cdp/data-graph"),
  ]);

  if (!syncsRes.ok) {
    return studioErrorResponse(syncsRes.error, syncsRes.status);
  }
  if (!attributionRes.ok) {
    return studioErrorResponse(attributionRes.error, attributionRes.status);
  }
  if (!dataGraphRes.ok && dataGraphRes.status !== 404) {
    return studioErrorResponse(dataGraphRes.error, dataGraphRes.status);
  }

  return studioJsonResponse(
    {
      syncs: Array.isArray(syncsRes.data) ? syncsRes.data : [],
      order_attribution: {
        rows: attributionRes.data.rows ?? [],
        next_cursor: attributionRes.data.next_cursor ?? null,
      },
      data_graph: dataGraphRes.ok ? dataGraphRes.data : null,
      cdpDisabled: !dataGraphRes.ok && dataGraphRes.status === 404,
    },
    200,
  );
}

export async function POST(request: Request): Promise<Response> {
  return proxyConnectionsMutation(request, "POST", "/retl/klaviyo", { timeoutMs: 40_000 });
}
