import { normalizeUuidLower } from "@archwayai/connections-server";
import { proxyConnectionsGet, studioErrorResponse } from "../../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { readonly params: Promise<{ readonly id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  const canonicalId = normalizeUuidLower(id);
  if (!canonicalId) {
    return studioErrorResponse("invalid_destination_id", 400);
  }
  return proxyConnectionsGet(request, `/destinations/${canonicalId}/health`, ["hours"]);
}
