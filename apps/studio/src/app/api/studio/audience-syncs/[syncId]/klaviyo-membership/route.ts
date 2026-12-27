import { handleKlaviyoMembershipGet } from "../../../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

type Context = { readonly params: Promise<{ readonly syncId: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return handleKlaviyoMembershipGet(request, context);
}
