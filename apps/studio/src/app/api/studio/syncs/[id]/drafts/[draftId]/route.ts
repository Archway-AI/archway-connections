import { draftDetail, type DraftContext } from "./detail.ts";

export const dynamic = "force-dynamic";

export function GET(request: Request, context: DraftContext) {
  return draftDetail(request, context, "summary");
}
