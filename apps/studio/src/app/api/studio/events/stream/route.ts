import { proxyConnectionsSse } from "../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  return proxyConnectionsSse(request, "/events/stream", [
    "source_id",
    "destination_id",
    "event_name",
    "after",
    "replay",
    "poll_ms",
    "max_seconds",
  ]);
}
