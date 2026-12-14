// Typed HTTP client for the Archway Connections Admin API (zero secret leakage, strict path encoding, manual redirect refusal).
import { makeScrubber, readBoundedText, scrubDeep } from "@archwayai/connections-sdk";

export type ConnectionsAdminClientOptions = {
  baseUrl: string;
  adminKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export class AdminApiError extends Error {
  readonly status: number;
  readonly body?: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "AdminApiError";
    this.status = status;
    this.body = body;
  }
}

function normalizeBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("CONNECTIONS_URL must be a valid http(s) URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("CONNECTIONS_URL must use http: or https:");
  }
  if (u.username || u.password) {
    throw new Error("CONNECTIONS_URL must not embed credentials");
  }
  return u.toString().replace(/\/+$/, "");
}

const seg = (value: string): string => {
  if (!value || value === "." || value === ".." || /[\r\n\0]/.test(value)) {
    throw new Error("Invalid URL path segment");
  }
  return encodeURIComponent(value);
};

export class ConnectionsAdminClient {
  private readonly baseUrl: string;
  private readonly adminKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly scrub: (text: string) => string;

  constructor(opts: ConnectionsAdminClientOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.adminKey = opts.adminKey.trim();
    if (!this.adminKey) throw new Error("CONNECTIONS_ADMIN_KEY must not be empty");
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = Math.max(Math.trunc(opts.timeoutMs ?? 15_000), 100);
    this.scrub = makeScrubber([this.adminKey]);
  }

  private scrubBody(val: unknown): unknown {
    if (val === undefined || val === null) return val;
    if (typeof val === "string") return this.scrub(val).slice(0, 300);
    return scrubDeep(val, this.scrub);
  }

  private async call<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown, query?: Record<string, string | number | undefined>): Promise<T> {
    const qs = new URLSearchParams();
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== "") qs.set(k, String(v));
      }
    }
    const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
    const url = `${this.baseUrl}${path}${suffix}`;

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${this.adminKey}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new AdminApiError(0, this.scrub(`Admin API request failed: ${(e as Error).message}`).slice(0, 300));
    }

    if (res.status >= 300 && res.status < 400) {
      throw new AdminApiError(res.status, `Admin API refused HTTP ${res.status} redirect`);
    }

    const { text } = await readBoundedText(res, 10 * 1024 * 1024).catch(() => ({ text: "" }));
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text ? this.scrub(text).slice(0, 300) : undefined;
    }

    if (!res.ok) {
      const detail =
        parsed && typeof parsed === "object" && "detail" in parsed && typeof (parsed as { detail?: unknown }).detail === "string"
          ? `: ${(parsed as { detail: string }).detail}`
          : parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
            ? `: ${(parsed as { error: string }).error}`
            : "";
      throw new AdminApiError(res.status, this.scrub(`Admin API HTTP ${res.status}${detail}`).slice(0, 300), this.scrubBody(parsed));
    }
    return parsed as T;
  }

  healthz(): Promise<{ ok: boolean }> {
    return this.call("GET", "/healthz");
  }

  getCatalog(): Promise<{ destinations: unknown[] }> {
    return this.call("GET", "/admin/v1/destinations/catalog");
  }

  listWorkspaces(): Promise<unknown[]> {
    return this.call("GET", "/admin/v1/workspaces");
  }

  listSources(workspace: string): Promise<unknown[]> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/sources`);
  }

  listDestinations(workspace: string): Promise<unknown[]> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/destinations`);
  }

  patchDestination(workspace: string, destinationId: string, patch: Record<string, unknown>): Promise<unknown> {
    return this.call("PATCH", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}`, patch);
  }

  getDestinationHealth(workspace: string, destinationId: string, hours?: number): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}/health`, undefined, { hours });
  }

  testSend(workspace: string, destinationId: string, body: { event?: unknown; live?: boolean } = {}): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}/test-send`, { ...body, live: body.live ?? false });
  }

  resolveDynamicField(workspace: string, destinationId: string, action: string, field: string): Promise<{ choices: { label: string; value: string; description?: string }[] }> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}/dynamic-fields/${seg(action)}/${seg(field)}`);
  }

  listEvents(workspace: string, query: { source_id?: string; destination_id?: string; event_name?: string; limit?: number } = {}): Promise<unknown[]> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/events`, undefined, query);
  }

  listLog(workspace: string, query: { destination_id?: string; status?: string; event_id?: string; before_id?: number; limit?: number } = {}): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/log`, undefined, query);
  }

  replayDestination(workspace: string, destinationId: string, body: { from: string; to: string; mode?: "failed" | "all" }): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}/replay`, body);
  }

  listRetlSyncs(workspace: string): Promise<unknown[]> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/retl/syncs`);
  }

  createRetlSync(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/retl/syncs`, body);
  }

  runRetlSync(workspace: string, syncId: string, body: { dry_run?: boolean; max_rows?: number } = {}): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/retl/syncs/${seg(syncId)}/run`, body);
  }

  listErasures(workspace: string): Promise<unknown[]> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/erasures`);
  }
}
