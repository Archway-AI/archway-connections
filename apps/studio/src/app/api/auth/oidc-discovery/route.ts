import { NextResponse } from "next/server";
import { discoverServerOidcEndpoints, resolveServerOidcConfig } from "../../../../lib/oidc-server.ts";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export async function GET(): Promise<Response> {
  const config = resolveServerOidcConfig();
  if (!config) {
    return NextResponse.json(
      { error: "oidc_not_configured" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }
  try {
    const metadata = await discoverServerOidcEndpoints(config.issuerUrl);
    return NextResponse.json(metadata, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    return NextResponse.json(
      { error: "oidc_discovery_failed" },
      { status: 502, headers: NO_STORE_HEADERS },
    );
  }
}
