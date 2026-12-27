import { proxyConnectionsMutation } from "../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return proxyConnectionsMutation(request, "POST", "/website-migration", { maxRequestBytes: 8192 });
}
