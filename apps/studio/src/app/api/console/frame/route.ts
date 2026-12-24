import { handleConsoleFrameGet } from "../../../../lib/console-frame-server.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleConsoleFrameGet(request);
}
