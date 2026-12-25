import { proxyConnectionsMutation } from "../../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return proxyConnectionsMutation(request, "POST", "/config/diff", {
    requireWriteRole: false,
  });
}
