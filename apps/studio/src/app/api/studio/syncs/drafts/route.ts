import { proxyConnectionsGet } from "../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return proxyConnectionsGet(request, "/retl/drafts", ["status", "limit", "cursor", "updated_since"]);
}
