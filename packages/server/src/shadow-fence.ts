// Global shadow-soak fence for Archway Connections.
//
// When CONNECTIONS_DRY_RUN_ALL=1 (or "true"), ZERO external HTTP requests leave the process for any
// third-party destination (Meta, Reddit Ads, GA4, Google Ads, Klaviyo, Slack, HubSpot, PostHog,
// Segment, X Ads, custom webhooks), Campaigns channel sends/retracts, or CDP cohort syncs.
// Local ClickHouse warehouse writes remain enabled by default (CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE=1)
// and can be fenced by setting CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE=0 / false.
//
// When CONNECTIONS_SHADOW_SINK_URL is configured, structured, credential-free and PII-free delivery
// summaries are posted to `${CONNECTIONS_SHADOW_SINK_URL}/webhook/connections/${destinationKind}`.
import type { HttpRecord } from "@archwayai/connections-sdk";

export type ShadowFenceConfig = {
  readonly dryRunAll: boolean;
  readonly keepClickHouse: boolean;
  readonly shadowSinkUrl?: string;
};

const isTruthy = (raw: string | undefined): boolean => {
  const v = raw?.trim().toLowerCase();
  return v === "1" || v === "true";
};

const isFalsy = (raw: string | undefined): boolean => {
  const v = raw?.trim().toLowerCase();
  return v === "0" || v === "false";
};

/** Validates and normalizes CONNECTIONS_SHADOW_SINK_URL (http/https base URL without credentials, query, or fragment). Fails closed on malformed values. */
export function parseShadowSinkUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("CONNECTIONS_SHADOW_SINK_URL must be a valid http:// or https:// URL");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("CONNECTIONS_SHADOW_SINK_URL must be an http:// or https:// base URL without credentials, query, or fragment");
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path}`;
}

export function shadowFenceFromEnv(env: Record<string, string | undefined> = process.env): ShadowFenceConfig {
  const dryRunAll = isTruthy(env.CONNECTIONS_DRY_RUN_ALL);
  const keepClickHouse = !isFalsy(env.CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE);
  const shadowSinkUrl = parseShadowSinkUrl(env.CONNECTIONS_SHADOW_SINK_URL);
  return shadowSinkUrl ? { dryRunAll, keepClickHouse, shadowSinkUrl } : { dryRunAll, keepClickHouse };
}

/** Uses explicit config when provided, else reads process.env dynamically. */
export function resolveShadowFence(override?: ShadowFenceConfig, env: Record<string, string | undefined> = process.env): ShadowFenceConfig {
  return override ?? shadowFenceFromEnv(env);
}

/** Whether a destination adapter type must be intercepted by the global shadow fence. */
export function isDestinationFenced(destinationType: string, fence: ShadowFenceConfig): boolean {
  if (!fence.dryRunAll) return false;
  if (destinationType === "clickhouse" && fence.keepClickHouse) return false;
  return true;
}

export function shadowSinkEndpoint(baseUrl: string, destinationKind: string): string {
  return `${baseUrl}/webhook/connections/${encodeURIComponent(destinationKind)}`;
}

export function buildDryRunHttpRecord(destinationKind: string, summary: Record<string, unknown>): HttpRecord {
  return {
    method: "DRY_RUN",
    url: `dry-run://connections/${encodeURIComponent(destinationKind)}`,
    status: 200,
    durationMs: 0,
    request: { shadow_fence: "CONNECTIONS_DRY_RUN_ALL", ...summary },
    responseExcerpt: "shadow_dry_run",
  };
}

export async function sendShadowSinkSummary(input: {
  baseUrl: string;
  destinationKind: string;
  payload: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ record: HttpRecord; error?: string }> {
  const url = shadowSinkEndpoint(input.baseUrl, input.destinationKind);
  const started = performance.now();
  const timeout = AbortSignal.timeout(input.timeoutMs ?? 5_000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const fetcher = input.fetchImpl ?? fetch;
  try {
    const res = await fetcher(url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "x-archway-shadow-mode": "1",
        "x-archway-shadow-destination": input.destinationKind,
      },
      body: JSON.stringify(input.payload),
      signal,
    });
    const text = (await res.text().catch(() => "")).slice(0, 300);
    const durationMs = Math.round(performance.now() - started);
    const record: HttpRecord = {
      method: "POST",
      url,
      status: res.status,
      durationMs,
      request: input.payload,
      responseExcerpt: text || (res.ok ? "shadow_sunk" : `HTTP ${res.status}`),
    };
    return res.ok ? { record } : { record, error: `shadow sink HTTP ${res.status}` };
  } catch (e) {
    const durationMs = Math.round(performance.now() - started);
    const message = e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 200) : "shadow sink error";
    return {
      record: {
        method: "POST",
        url,
        durationMs,
        request: input.payload,
        responseExcerpt: `shadow_sink_error: ${message}`,
      },
      error: message,
    };
  }
}
