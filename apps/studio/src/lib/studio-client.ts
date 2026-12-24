import { getActiveOidcSession } from "./oidc-session.ts";

export class StudioApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message || code);
    this.name = "StudioApiError";
    this.status = status;
    this.code = code;
  }
}

export async function studioFetch<T>(
  path: string,
  options: {
    readonly workspaceId?: string | null | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<T> {
  const session = getActiveOidcSession();
  if (!session) {
    throw new StudioApiError(401, "unauthorized", "Your Console session has expired.");
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${session.accessToken}`,
  };
  if (options.workspaceId) {
    headers["X-Workspace-Id"] = options.workspaceId;
  }

  const response = await fetch(path, {
    method: "GET",
    cache: "no-store",
    credentials: "same-origin",
    headers,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    const code =
      payload && typeof payload["error"] === "string"
        ? payload["error"]
        : `http_${response.status}`;
    const message =
      payload && typeof payload["detail"] === "string"
        ? payload["detail"]
        : payload && typeof payload["message"] === "string"
          ? payload["message"]
          : code;
    throw new StudioApiError(response.status, code, message);
  }

  return payload as T;
}
