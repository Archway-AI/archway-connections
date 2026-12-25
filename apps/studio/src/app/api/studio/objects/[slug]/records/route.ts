import { handleCdpWrite, handleObjectRecordsGet } from "../../../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

type Context = { readonly params: Promise<{ readonly slug: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return handleObjectRecordsGet(request, context);
}

export async function POST(request: Request, context: Context): Promise<Response> {
  return handleCdpWrite("objectRecordsUpsert", request, context);
}
