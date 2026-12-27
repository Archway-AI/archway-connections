import {
  proxyConnectionsGet,
  proxyConnectionsMutation,
} from "../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return proxyConnectionsGet(request, "/sources");
}

export async function POST(request: Request): Promise<Response> {
  return proxyConnectionsMutation(request, "POST", "/sources");
}
