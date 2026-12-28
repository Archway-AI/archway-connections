import { getActiveOidcSession } from "./oidc-session.ts";

import { requestFailure } from "../../../../packages/studio/src/model/request-failure.ts";

export { requestFailure };
export type StudioMutationMethod = "POST" | "PATCH" | "PUT" | "DELETE";

export class StudioApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: readonly unknown[] | undefined;
  readonly payload: Readonly<Record<string, unknown>> | null;

  constructor(
    status: number,
    code: string,
    message?: string,
    issues?: readonly unknown[],
    payload: Readonly<Record<string, unknown>> | null = null,
  ) {
    super(requestFailure(code, message, status));
    this.name = "StudioApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
    this.payload = payload;
  }
}

async function requestStudioJson<T>(
  path: string,
  options: {
    readonly method: "GET" | StudioMutationMethod;
    readonly body?: unknown;
    readonly workspaceId?: string | null | undefined;
    readonly signal?: AbortSignal | undefined;
  },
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
  let serializedBody: string | undefined;
  if (options.method !== "GET" && options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(options.body);
  }

  const response = await fetch(path, {
    method: options.method,
    cache: "no-store",
    credentials: "same-origin",
    headers,
    ...(serializedBody !== undefined ? { body: serializedBody } : {}),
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
    const issues = payload && Array.isArray(payload["issues"]) ? payload["issues"] : undefined;
    throw new StudioApiError(response.status, code, message, issues, payload);
  }

  return payload as T;
}

export async function studioFetch<T>(
  path: string,
  options: {
    readonly workspaceId?: string | null | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<T> {
  return requestStudioJson<T>(path, {
    method: "GET",
    workspaceId: options.workspaceId,
    signal: options.signal,
  });
}

export async function studioMutate<T>(
  path: string,
  options: {
    readonly method: StudioMutationMethod;
    readonly body?: unknown;
    readonly workspaceId?: string | null | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<T> {
  return requestStudioJson<T>(path, options);
}
