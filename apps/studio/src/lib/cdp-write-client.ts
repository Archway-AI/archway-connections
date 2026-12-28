"use client";

import { useEffect, useState } from "react";
import { useStudio } from "../components/StudioProvider.tsx";
import {
  MAX_AUDIT_REASON_CHARS,
  STUDIO_AUDIT_REASON_HEADER,
  STUDIO_CSRF_HEADER,
  STUDIO_IDEMPOTENCY_HEADER,
  type StudioCsrfResponse,
} from "./cdp-types.ts";
import { requestFailure } from "./studio-client.ts";
import { getActiveOidcSession } from "./oidc-session.ts";

export const READ_ONLY_NOTE = "Your role is read-only (owner or admin required).";

/** A failed Studio call. `body` is the parsed JSON error body, so dialogs can show row `errors` or `changes`. */
export class StudioWriteError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: Readonly<Record<string, unknown>> | null;

  constructor(status: number, code: string, message: string, body: Readonly<Record<string, unknown>> | null) {
    super(requestFailure(code, message, status));
    this.name = "StudioWriteError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export function errorText(err: unknown, fallback = "The request failed."): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function failureFrom(response: Response): Promise<StudioWriteError> {
  const raw: unknown = await response.json().catch(() => null);
  const body = isRecord(raw) ? raw : null;
  const code = body && typeof body["error"] === "string" ? body["error"] : `http_${response.status}`;
  const message =
    body && typeof body["detail"] === "string"
      ? body["detail"]
      : body && typeof body["message"] === "string"
        ? body["message"]
        : code;
  return new StudioWriteError(response.status, code, message, body);
}

function requireToken(): string {
  const session = getActiveOidcSession();
  if (!session) throw new StudioWriteError(401, "unauthorized", "Your Console session has expired.", null);
  return session.accessToken;
}

function workspaceHeaders(token: string, workspaceId: string | null): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...(workspaceId ? { "X-Workspace-Id": workspaceId } : {}),
  };
}

// ---- CSRF -----------------------------------------------------------------------------------------------------------

let csrfCache: { readonly key: string; readonly value: StudioCsrfResponse } | null = null;
let csrfInflight: { readonly key: string; readonly promise: Promise<StudioCsrfResponse> } | null = null;

export async function fetchStudioCsrf(workspaceId: string | null, force = false): Promise<StudioCsrfResponse> {
  const token = requireToken();
  const key = `${token}\n${workspaceId ?? ""}`;
  if (!force && csrfCache?.key === key) return csrfCache.value;
  if (csrfInflight?.key === key) return csrfInflight.promise;
  const promise = (async () => {
    const response = await fetch("/api/studio/csrf", {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json", ...workspaceHeaders(token, workspaceId) },
    });
    if (!response.ok) throw await failureFrom(response);
    const value = (await response.json()) as StudioCsrfResponse;
    csrfCache = { key, value };
    return value;
  })();
  csrfInflight = { key, promise };
  try {
    return await promise;
  } finally {
    if (csrfInflight?.promise === promise) csrfInflight = null;
  }
}

export interface StudioWriteAccess {
  readonly canWrite: boolean;
  readonly csrfToken: string | null;
  readonly role: StudioCsrfResponse["role"] | null;
  readonly loading: boolean;
  readonly error: string | null;
}

/** Loads the CSRF token once per access token and workspace. Until it answers, `canWrite` is false. */
export function useStudioWriteAccess(): StudioWriteAccess {
  const { activeWorkspaceId, consoleSession } = useStudio();
  const sessionKey = consoleSession?.expiresAt ?? null;
  const [state, setState] = useState<StudioWriteAccess>({
    canWrite: false,
    csrfToken: null,
    role: null,
    loading: true,
    error: null,
  });

  useEffect(() => {
    if (!getActiveOidcSession()) {
      setState({ canWrite: false, csrfToken: null, role: null, loading: false, error: null });
      return;
    }
    let cancelled = false;
    setState((prev) => ({ ...prev, loading: true, error: null }));
    fetchStudioCsrf(activeWorkspaceId)
      .then((res) => {
        if (cancelled) return;
        setState({ canWrite: res.canWrite, csrfToken: res.csrfToken, role: res.role, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState({ canWrite: false, csrfToken: null, role: null, loading: false, error: errorText(err, "Could not check your write access.") });
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspaceId, sessionKey]);

  return state;
}

// ---- Writes ---------------------------------------------------------------------------------------------------------

export interface CdpWriteOptions {
  readonly method: "POST" | "PATCH" | "DELETE";
  readonly workspaceId: string | null;
  readonly json?: unknown;
  readonly csv?: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly reason?: string;
  readonly idempotencyKey?: string;
}

export function newIdempotencyKey(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function validateAuditReason(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length < 1) return "A reason is required.";
  if (trimmed.length > MAX_AUDIT_REASON_CHARS) return `The reason is at most ${MAX_AUDIT_REASON_CHARS} characters.`;
  return null;
}

export function withQuery(path: string, query: Readonly<Record<string, string | number | undefined>> | undefined): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${path}${path.includes("?") ? "&" : "?"}${qs}` : path;
}

async function sendWrite(path: string, options: CdpWriteOptions, csrfToken: string, token: string): Promise<Response> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...workspaceHeaders(token, options.workspaceId),
    [STUDIO_CSRF_HEADER]: csrfToken,
  };
  if (options.reason !== undefined) headers[STUDIO_AUDIT_REASON_HEADER] = encodeURIComponent(options.reason.trim());
  if (options.idempotencyKey) headers[STUDIO_IDEMPOTENCY_HEADER] = options.idempotencyKey;
  let body: string | undefined;
  if (options.csv !== undefined) {
    headers["Content-Type"] = "text/csv";
    body = options.csv;
  } else if (options.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  }
  return fetch(withQuery(path, options.query), {
    method: options.method,
    cache: "no-store",
    credentials: "same-origin",
    headers,
    ...(body !== undefined ? { body } : {}),
  });
}

/** Sends one write. Refetches the CSRF token once and retries when the server says it is stale. */
export async function cdpWrite<T>(path: string, options: CdpWriteOptions): Promise<T> {
  if (options.reason !== undefined) {
    const problem = validateAuditReason(options.reason);
    if (problem) throw new StudioWriteError(400, "audit_reason_required", problem, null);
  }
  const token = requireToken();
  let csrf = await fetchStudioCsrf(options.workspaceId);
  if (!csrf.canWrite) throw new StudioWriteError(403, "insufficient_role", READ_ONLY_NOTE, null);
  let response = await sendWrite(path, options, csrf.csrfToken, token);
  if (response.status === 403) {
    const failure = await failureFrom(response.clone());
    if (failure.code === "csrf_invalid") {
      csrf = await fetchStudioCsrf(options.workspaceId, true);
      response = await sendWrite(path, options, csrf.csrfToken, token);
    }
  }
  if (!response.ok) throw await failureFrom(response);
  const payload: unknown = await response.json().catch(() => ({}));
  return payload as T;
}

// ---- Reads that are not JSON ----------------------------------------------------------------------------------------

function filenameFrom(disposition: string | null, fallback: string): string {
  const match = disposition ? /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition) : null;
  const raw = match?.[1];
  if (!raw) return fallback;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const safe = decoded.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return safe || fallback;
}

export async function downloadStudioCsv(path: string, workspaceId: string | null): Promise<string> {
  const token = requireToken();
  const response = await fetch(path, {
    method: "GET",
    cache: "no-store",
    credentials: "same-origin",
    headers: { Accept: "text/csv", ...workspaceHeaders(token, workspaceId) },
  });
  if (!response.ok) throw await failureFrom(response);
  const blob = await response.blob();
  const filename = filenameFrom(response.headers.get("content-disposition"), "studio-export.csv");
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
  return filename;
}
