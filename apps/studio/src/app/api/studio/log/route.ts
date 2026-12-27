import { proxyConnectionsGet } from "../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return proxyConnectionsGet(request, "/log", [
    "destination_id",
    "status",
    "event_id",
    "event_row_id",
    "before_id",
    "limit",
  ]);
}
