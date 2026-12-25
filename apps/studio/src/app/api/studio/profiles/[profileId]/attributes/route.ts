import { handleCdpWrite } from "../../../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { readonly params: Promise<{ readonly profileId: string }> },
): Promise<Response> {
  return handleCdpWrite("profilePatch", request, context);
}
