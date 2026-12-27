import { authorizeStudioRequest, studioErrorResponse } from "../../../../../lib/studio-backend.ts";
import { draftPage } from "./backend.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeStudioRequest(request);
  return auth.ok ? draftPage(auth, request) : studioErrorResponse(auth.error, auth.status);
}
