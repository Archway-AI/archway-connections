import { promote } from "../promotion.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return promote(request, await context.params, "preview");
}
