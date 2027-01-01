import { handleCdpWrite } from "../../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

export async function PATCH(request: Request, context: { params: Promise<{ audienceId: string }> }): Promise<Response> {
  return handleCdpWrite("audienceUpdate", request, context);
}
