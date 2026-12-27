import { promote } from "../../promotion.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string; draftId: string }> }) {
  return promote(request, await context.params, "export");
}
