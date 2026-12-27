import { handleCsrfGet } from "../../../../lib/cdp-write-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleCsrfGet(request);
}
