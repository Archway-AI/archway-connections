import { fetchConsoleFrame } from "@archwayai/console-kit/frame-client";
import { NextResponse } from "next/server";
import { resolveServerOidcConfig } from "../../../../lib/oidc-server.ts";

export const dynamic = "force-dynamic";

const BEARER = /^Bearer ([\x21-\x7e]{1,8192})$/i;

function originOf(address: string | undefined): string | null {
  try {
    return address ? new URL(address).origin : null;
  } catch {
    return null;
  }
}

export async function GET(request: Request): Promise<Response> {
  const consoleUrl = originOf(resolveServerOidcConfig()?.issuerUrl);
  const accessToken = BEARER.exec(request.headers.get("authorization") ?? "")?.[1];
  const frame =
    consoleUrl && accessToken
      ? await fetchConsoleFrame({
          consoleUrl,
          accessToken,
          allowLoopbackHttp: process.env.NODE_ENV !== "production",
        })
      : null;
  return NextResponse.json(
    { frame, consoleUrl: frame ? consoleUrl : null },
    {
      headers: {
        "Cache-Control": "private, no-store",
        Vary: "Authorization",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
