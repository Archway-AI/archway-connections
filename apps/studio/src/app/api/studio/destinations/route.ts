import {
  proxyConnectionsGet,
  proxyConnectionsMutation,
} from "../../../../lib/studio-backend.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return proxyConnectionsGet(request, "/destinations");
}

export async function POST(request: Request): Promise<Response> {
  return proxyConnectionsMutation(request, "POST", "/destinations");
}
