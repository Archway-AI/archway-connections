import { handleCdpWrite, handleObjectTypesGet } from "../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleObjectTypesGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleCdpWrite("objectTypeUpsert", request);
}
