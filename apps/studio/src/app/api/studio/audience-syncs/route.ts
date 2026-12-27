import { handleCdpWrite, handleSyncsGet } from "../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleSyncsGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleCdpWrite("syncCreate", request);
}
