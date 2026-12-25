import { handleCdpWrite, handleSuppressionsGet } from "../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleSuppressionsGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleCdpWrite("suppressionsBulk", request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handleCdpWrite("suppressionsRemove", request);
}
