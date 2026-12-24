import { proxyConnectionsGet, studioErrorResponse } from "../../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

const SAFE_ORDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}$/;

export async function GET(
  request: Request,
  context: { readonly params: Promise<{ readonly orderId: string }> },
): Promise<Response> {
  const { orderId } = await context.params;
  const trimmed = orderId?.trim() ?? "";
  if (!trimmed || !SAFE_ORDER_ID_RE.test(trimmed)) {
    return studioErrorResponse("invalid_order_id", 400);
  }
  return proxyConnectionsGet(request, `/orders/${encodeURIComponent(trimmed)}/trace`);
}
