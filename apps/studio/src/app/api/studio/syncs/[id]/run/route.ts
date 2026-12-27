import { handleCdpWrite } from "../../../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { readonly params: Promise<{ readonly id: string }> },
): Promise<Response> {
  return handleCdpWrite("warehouseRun", request, { params: context.params.then(({ id }) => ({ syncId: id })) });
}
