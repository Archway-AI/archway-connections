import { proxyConnectionsGet } from "../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return proxyConnectionsGet(request, "/deliveries", ["status", "destination_id", "limit"]);
}
