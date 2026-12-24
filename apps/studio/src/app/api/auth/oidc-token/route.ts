import {
  BodyTooLargeError,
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
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

function tokenJson(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: NO_STORE_HEADERS });
}

export async function POST(request: Request): Promise<Response> {
  const config = resolveServerOidcConfig();
  if (!config) {
    return tokenJson({ error: "oidc_not_configured" }, 404);
  }

  const originCheck = validateSameOriginPostRequest(request);
  if (!originCheck.ok) {
    return tokenJson({ error: "forbidden", message: originCheck.reason }, 403);
  }

  const contentLength = request.headers.get("content-length");
  if (
    contentLength !== null &&
    (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_TOKEN_REQUEST_BYTES)
  ) {
    return tokenJson({ error: "payload_too_large" }, 413);
  }

  let rawBody: string;
  try {
    rawBody = await readBoundedText(request.body, MAX_TOKEN_REQUEST_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return tokenJson({ error: "payload_too_large" }, 413);
    }
    return tokenJson({ error: "invalid_request", message: "Invalid JSON request body." }, 400);
  }

  let parsedBody: Record<string, unknown>;
  try {
    parsedBody = asOidcRecord(JSON.parse(rawBody));
  } catch {
    return tokenJson({ error: "invalid_request", message: "Invalid JSON request body." }, 400);
  }

  const validated = validateTokenExchangeInput(parsedBody, originCheck.origin, config);
  if (!validated.ok) {
    return tokenJson({ error: "invalid_request", message: validated.reason }, 400);
  }

  const result = await exchangeOidcCodeServerSide(config, validated.input);
  if (!result.ok) {
    return tokenJson({ error: "token_exchange_failed", message: result.error }, result.status);
  }

  return tokenJson(result.token, 200);
}
