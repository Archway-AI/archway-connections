import { handleCdpWrite } from "../../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

type Context = { readonly params: Promise<{ readonly syncId: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return handleCdpWrite("syncUpdate", request, context);
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return handleCdpWrite("syncDelete", request, context);
}
