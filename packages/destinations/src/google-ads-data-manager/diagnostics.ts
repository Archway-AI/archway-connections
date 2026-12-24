// Google Ads Data Manager request diagnostics: what happened to an ingested request after Google processed it.
// A 2xx answer from events:ingest carries only a requestId (./index.ts). Click-level problems (expired click, click not found, conversion before click,
// a gclid that belongs to another account) appear later, per requestId, in requestStatus:retrieve [errors]. This module reads that status once and reduces it
// to counts and enum reasons. It never returns a token, a credential, a click id or a user identifier: Google's answer holds none, and nothing else is copied.
//
// Transport: GET https://datamanager.googleapis.com/v1/requestStatus:retrieve?requestId=..., OAuth scope https://www.googleapis.com/auth/datamanager, the same
// refresh-token grant as ingestion (../google/oauth.ts).
// Response (UNVERIFIED: read from memory of the v1 reference, not re-read for this change; every field is read defensively and an absent one counts as zero):
//   { requestStatusPerDestination: [ { requestStatus: REQUEST_STATUS_UNKNOWN | PROCESSING | SUCCESS | PARTIAL_SUCCESS | FAILED,
//       errorInfo: { errorCounts: [ { recordCount, reason } ] }, warningInfo: { warningCounts: [ { recordCount, reason } ] },
//       eventsIngestionStatus: { recordCount } } ] }
//   recordCount is an int64, so JSON carries it as a string. Reasons may carry the prefix PROCESSING_ERROR_REASON_ / PROCESSING_WARNING_REASON_.
import { makeScrubber, request, retryAfterMs } from "@archwayai/connections-sdk";
import type { DeliveryError, ErrorClass } from "@archwayai/connections-sdk";
import { accessToken, invalidateAccessToken, parseJson } from "../google/oauth.ts";
import { classify } from "./index.ts";

export const REQUEST_STATUS_URL = "https://datamanager.googleapis.com/v1/requestStatus:retrieve";
/** What a request id may look like. Google's ids are opaque; this keeps the query string and the echoed id free of anything else. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const CLICK_DIAGNOSTICS = ["EXPIRED_CLICK", "CLICK_NOT_FOUND", "CONVERSION_BEFORE_CLICK", "INVALID_AD_IDENTIFIER", "OTHER"] as const;
export type ClickDiagnostic = (typeof CLICK_DIAGNOSTICS)[number];
export type DataManagerOverallStatus = "PENDING" | "PROCESSING" | "SUCCESS" | "PARTIAL" | "FAILED";

export type DataManagerDiagnosticSummary = {
  requestId: string;
  overallStatus: DataManagerOverallStatus;
  recordsReceived: number;
  /** Received minus failed, once processing has finished. Zero while the request is pending or processing. */
  recordsMatched: number;
  recordsFailed: number;
  warnings: { reason: string; records: number }[];
  /** Failed records by kind. OTHER holds every failure that is not about the click. */
  clickDiagnostics: Record<ClickDiagnostic, number>;
};

export type DataManagerDiagnosticError = { class: ErrorClass; code: string; message: string; status?: number; retryAfterMs?: number };
export type DataManagerDiagnosticResult = { ok: true; summary: DataManagerDiagnosticSummary } | { ok: false; error: DataManagerDiagnosticError };

/** First match wins. Matched against the reason with its PROCESSING_ERROR_REASON_ prefix removed. UNVERIFIED: the exact reason names; the patterns cover the Google Ads API names too. */
const CLICK_REASONS: ReadonlyArray<readonly [RegExp, ClickDiagnostic]> = [
  [/EXPIRED_(?:CLICK|GCLID|GBRAID|WBRAID)|CLICK_TOO_OLD/, "EXPIRED_CLICK"],
  [/(?:CLICK|GCLID|GBRAID|WBRAID)_NOT_FOUND/, "CLICK_NOT_FOUND"],
  [/BEFORE_CLICK|PRECEDES/, "CONVERSION_BEFORE_CLICK"],
  [/(?:INVALID|UNPARSEABLE)_(?:GCLID|GBRAID|WBRAID|AD_IDENTIFIER|CLICK)|(?:CUSTOMER|ACCOUNT|OPERATING_ACCOUNT)[\w_]*(?:FOR_CLICK|AD_IDENTIFIER)/, "INVALID_AD_IDENTIFIER"],
];

const STATUS: Record<string, DataManagerOverallStatus> = {
  PROCESSING: "PROCESSING", SUCCESS: "SUCCESS", PARTIAL_SUCCESS: "PARTIAL", FAILED: "FAILED",
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const count = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
};
/** An enum name and nothing else: a reason that is not one becomes OTHER, so no free text reaches the summary. */
const reasonOf = (v: unknown): string => (typeof v === "string" && /^[A-Z0-9_]{1,100}$/.test(v) ? v.replace(/^PROCESSING_(ERROR|WARNING)_REASON_/, "") : "OTHER");

export function clickDiagnosticOf(reason: string): ClickDiagnostic {
  return CLICK_REASONS.find(([pattern]) => pattern.test(reason))?.[1] ?? "OTHER";
}

/** One status for the request: nothing known yet is PENDING, any destination still working is PROCESSING, all alike is that status, a mix is PARTIAL. */
function overall(statuses: (DataManagerOverallStatus | undefined)[]): DataManagerOverallStatus {
  const known = statuses.filter((s): s is DataManagerOverallStatus => s !== undefined);
  if (known.length === 0) return "PENDING";
  if (known.includes("PROCESSING") || known.length < statuses.length) return "PROCESSING";
  return known.every((s) => s === known[0]) ? known[0]! : "PARTIAL";
}

/** Pure: Google's answer as a summary. Exported for tests. */
export function summarizeRequestStatus(requestId: string, body: Obj): DataManagerDiagnosticSummary {
  const perDestination = list(body.requestStatusPerDestination);
  const clickDiagnostics = Object.fromEntries(CLICK_DIAGNOSTICS.map((k) => [k, 0])) as Record<ClickDiagnostic, number>;
  const warnings = new Map<string, number>();
  let received = 0;
  let failed = 0;
  for (const d of perDestination) {
    received += count(obj(d.eventsIngestionStatus).recordCount) + count(obj(d.audienceMembersIngestionStatus).recordCount);
    for (const e of list(obj(d.errorInfo).errorCounts)) {
      const n = count(e.recordCount);
      failed += n;
      clickDiagnostics[clickDiagnosticOf(reasonOf(e.reason))] += n;
    }
    for (const w of list(obj(d.warningInfo).warningCounts)) {
      const reason = reasonOf(w.reason);
      warnings.set(reason, (warnings.get(reason) ?? 0) + count(w.recordCount));
    }
  }
  const overallStatus = overall(perDestination.map((d) => (typeof d.requestStatus === "string" ? STATUS[d.requestStatus] : undefined)));
  const finished = overallStatus === "SUCCESS" || overallStatus === "PARTIAL" || overallStatus === "FAILED";
  return {
    requestId,
    overallStatus,
    recordsReceived: received,
    recordsMatched: finished ? Math.max(0, received - failed) : 0,
    recordsFailed: failed,
    warnings: [...warnings].sort(([a], [b]) => a.localeCompare(b)).map(([reason, records]) => ({ reason, records })),
    clickDiagnostics,
  };
}

/** The google.rpc.Status of a refused call: its status and its ErrorInfo reason. */
function rpcCode(body: Obj | undefined): string | undefined {
  const e = obj(body?.error ?? body);
  const info = list(e.details).find((d) => String(d["@type"] ?? "").endsWith("google.rpc.ErrorInfo"));
  const reason = info && typeof info.reason === "string" ? info.reason : undefined;
  return reason ?? (typeof e.status === "string" ? e.status : undefined);
}

export async function retrieveDataManagerRequestStatus(o: {
  requestId: string;
  credentials: Record<string, string>;
  fetch: typeof fetch;
  signal?: AbortSignal;
  now?: Date;
}): Promise<DataManagerDiagnosticResult> {
  const tokens: string[] = [];
  const fail = (e: DeliveryError, code: string, errorClass: ErrorClass = classify({ ...e, code })): DataManagerDiagnosticResult => {
    const scrub = makeScrubber([...tokens, ...Object.values(o.credentials)]);
    return {
      ok: false,
      error: {
        class: errorClass, code: scrub(code), message: scrub(e.message).slice(0, 300),
        ...(e.status === undefined ? {} : { status: e.status }), ...(e.retryAfterMs === undefined ? {} : { retryAfterMs: e.retryAfterMs }),
      },
    };
  };
  if (!REQUEST_ID_PATTERN.test(o.requestId)) return fail({ message: "invalid request id" }, "INVALID_REQUEST_ID", "drop");

  const ctx = { credentials: o.credentials, fetch: o.fetch, signal: o.signal, now: o.now };
  const auth = await accessToken(ctx);
  if (!auth.token) return fail(auth.error!, auth.error!.code ?? (auth.error!.network ? "NETWORK" : `HTTP_${auth.error!.status}`));
  tokens.push(auth.token);

  const get = (token: string) => request({
    fetch: o.fetch, method: "GET", url: `${REQUEST_STATUS_URL}?requestId=${encodeURIComponent(o.requestId)}`, signal: o.signal,
    headers: { authorization: `Bearer ${token}` }, summary: { requestId: o.requestId }, excerptChars: 0,
  });
  let r = await get(auth.token);
  if (auth.cached && r.status === 401) {
    invalidateAccessToken(ctx, auth.token);
    const refreshed = await accessToken({ ...ctx, forceRefresh: true, staleToken: auth.token });
    if (!refreshed.token) return fail(refreshed.error!, refreshed.error!.code ?? `HTTP_${refreshed.error!.status}`);
    tokens.push(refreshed.token);
    r = await get(refreshed.token);
  }
  if (r.error) return fail(r.error, "NETWORK");

  const body = parseJson(r.text);
  if (r.status! >= 200 && r.status! < 300) {
    return body ? { ok: true, summary: summarizeRequestStatus(o.requestId, body) } : fail({ message: "unreadable request status", status: r.status }, "UNREADABLE_RESPONSE", "retry");
  }
  const code = rpcCode(body) ?? `HTTP_${r.status}`;
  return fail({ message: `HTTP ${r.status}: ${code}`, status: r.status, retryAfterMs: retryAfterMs(r.headers) }, code);
}
