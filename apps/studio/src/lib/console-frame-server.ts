import { fetchConsoleFrame } from "@archwayai/console-kit/frame-client";
import type { ConsoleOidcVerifier, EnvRecord } from "@archwayai/connections-server";
import {
  createPinnedOidcFetch,
  isLoopbackHttpAllowed,
  resolveServerOidcConfig,
} from "./oidc-server.ts";
import {
  studioErrorResponse,
  studioJsonResponse,
  verifyStudioBearerRequest,
} from "./studio-backend.ts";

function originOf(address: string | undefined): string | null {
  try {
    return address ? new URL(address).origin : null;
  } catch {
    return null;
  }
}

export interface HandleConsoleFrameOptions {
  readonly env?: EnvRecord | undefined;
  readonly verifier?: ConsoleOidcVerifier | undefined;
  readonly fetchFrame?: typeof fetchConsoleFrame | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

/**
 * Authenticates the caller via Studio's cached Console OIDC verifier (rejecting missing, invalid,
 * or dual credentials with `401`) before requesting the shared Console shell frame.
 */
export async function handleConsoleFrameGet(
  request: Request,
  options: HandleConsoleFrameOptions = {},
): Promise<Response> {
  const env = options.env ?? process.env;
  const auth = await verifyStudioBearerRequest(request, {
    env,
    verifier: options.verifier,
  });
  if (!auth.ok) {
    return studioErrorResponse(auth.error, auth.status);
  }

  const consoleUrl = originOf(resolveServerOidcConfig(env)?.issuerUrl);
  if (!consoleUrl) {
    return studioJsonResponse({ frame: null, consoleUrl: null }, 200);
  }

  const allowLoopbackHttp = isLoopbackHttpAllowed(env);
  const fetchFrameImpl = options.fetchFrame ?? fetchConsoleFrame;
  const pinnedFetch =
    options.fetchImpl ?? createPinnedOidcFetch({ allowLoopbackHttp });

  const frame = await fetchFrameImpl({
    consoleUrl,
    accessToken: auth.token,
    allowLoopbackHttp,
    fetch: pinnedFetch,
  });

  return studioJsonResponse({ frame, consoleUrl: frame ? consoleUrl : null }, 200);
}
