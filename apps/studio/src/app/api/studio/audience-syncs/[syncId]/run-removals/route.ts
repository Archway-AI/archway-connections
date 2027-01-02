import { handleCdpWrite } from "../../../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { readonly params: Promise<{ readonly syncId: string }> },
): Promise<Response> {
  return handleCdpWrite("syncRunRemovals", request, context);
}
