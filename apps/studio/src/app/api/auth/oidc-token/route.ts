import { NextResponse } from "next/server";
import {
  exchangeOidcCodeServerSide,
  MAX_TOKEN_REQUEST_BYTES,
  readBoundedText,
  resolveServerOidcConfig,
  validateSameOriginPostRequest,
  validateTokenExchangeInput,
} from "../../../../lib/oidc-server.ts";
import { asOidcRecord } from "../../../../lib/oidc-session.ts";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export async function POST(request: Request): Promise<Response> {
  const config = resolveServerOidcConfig();
  if (!config) {
    return NextResponse.json(
      { error: "oidc_not_configured" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const originCheck = validateSameOriginPostRequest(request);
  if (!originCheck.ok) {
    return NextResponse.json(
      { error: "forbidden", message: originCheck.reason },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  const contentLength = request.headers.get("content-length");
  if (
    contentLength !== null &&
    (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_TOKEN_REQUEST_BYTES)
  ) {
    return NextResponse.json(
      { error: "payload_too_large" },
      { status: 413, headers: NO_STORE_HEADERS },
    );
  }

  let parsedBody: Record<string, unknown>;
  try {
    const raw = await readBoundedText(request.body, MAX_TOKEN_REQUEST_BYTES);
    parsedBody = asOidcRecord(JSON.parse(raw));
  } catch {
    return NextResponse.json(
      { error: "invalid_request", message: "Invalid JSON request body." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const validated = validateTokenExchangeInput(parsedBody, originCheck.origin, config);
  if (!validated.ok) {
    return NextResponse.json(
      { error: "invalid_request", message: validated.reason },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const result = await exchangeOidcCodeServerSide(config, validated.input);
  if (!result.ok) {
    return NextResponse.json(
      { error: "token_exchange_failed", message: result.error },
      { status: result.status, headers: NO_STORE_HEADERS },
    );
  }

  return NextResponse.json(result.token, { status: 200, headers: NO_STORE_HEADERS });
}
