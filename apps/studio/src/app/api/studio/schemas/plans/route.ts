import { proxyConnectionsMutation } from "../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function PUT(request: Request): Promise<Response> {
  return proxyConnectionsMutation(request, "PUT", "/tracking-plans");
}
