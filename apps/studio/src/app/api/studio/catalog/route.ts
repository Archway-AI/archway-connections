import { proxyConnectionsGlobalGet } from "../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return proxyConnectionsGlobalGet(request, "/destinations/catalog");
}
