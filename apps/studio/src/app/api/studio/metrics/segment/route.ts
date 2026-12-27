import { handleCdpWrite } from "../../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleCdpWrite("metricSegment", request);
}
