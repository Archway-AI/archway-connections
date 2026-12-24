import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TOKEN_URL } from "../google/oauth.ts";
import { REQUEST_STATUS_URL, retrieveDataManagerRequestStatus, summarizeRequestStatus } from "./diagnostics.ts";

const CREDENTIALS = { client_id: "diag-client-id", client_secret: "diag-client-secret-1", refresh_token: "1//diag-refresh-token" };
const TOKEN = "ya29.diag-access-token";

type Answer = { status: number; body?: unknown; headers?: Record<string, string> } | Error;
/** A fetch that answers the token endpoint and requestStatus:retrieve from fixtures, and records every call. */
function vendor(status: Answer[], token: Answer = { status: 200, body: { access_token: TOKEN, expires_in: 3599 } }) {
  const calls: { url: string; authorization: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    const a = url.startsWith(TOKEN_URL) ? token : status.shift();
    if (!a) throw new Error(`unexpected call ${url}`);
    if (a instanceof Error) throw a;
    return new Response(a.body === undefined ? "" : JSON.stringify(a.body), { status: a.status, headers: a.headers });
  }) as typeof fetch;
  return { calls, fetch: fetchImpl };
}

const retrieve = (v: ReturnType<typeof vendor>, requestId = "req-0001") => retrieveDataManagerRequestStatus({ requestId, credentials: CREDENTIALS, fetch: v.fetch });

const NO_CLICKS = { EXPIRED_CLICK: 0, CLICK_NOT_FOUND: 0, CONVERSION_BEFORE_CLICK: 0, INVALID_AD_IDENTIFIER: 0, OTHER: 0 };

describe("requestStatus:retrieve", () => {
  it("calls GET requestStatus:retrieve with the request id and a bearer token from the refresh grant", async () => {
    const v = vendor([{ status: 200, body: { requestStatusPerDestination: [{ requestStatus: "PROCESSING" }] } }]);
    const r = await retrieve(v, "abc:123");
    assert.equal(r.ok, true);
    assert.equal(v.calls.length, 2);
    assert.equal(v.calls[0]!.url, TOKEN_URL);
    assert.equal(v.calls[1]!.url, `${REQUEST_STATUS_URL}?requestId=abc%3A123`);
    assert.equal(v.calls[1]!.authorization, `Bearer ${TOKEN}`);
  });

  it("PENDING: no destination status yet", async () => {
    const r = await retrieve(vendor([{ status: 200, body: {} }]));
    assert.deepEqual(r, { ok: true, summary: { requestId: "req-0001", overallStatus: "PENDING", recordsReceived: 0, recordsMatched: 0, recordsFailed: 0, warnings: [], clickDiagnostics: NO_CLICKS } });
    const unknown = await retrieve(vendor([{ status: 200, body: { requestStatusPerDestination: [{ requestStatus: "REQUEST_STATUS_UNKNOWN" }] } }]));
    assert.equal(unknown.ok && unknown.summary.overallStatus, "PENDING");
  });

  it("SUCCESS: every record received is matched", async () => {
    const r = await retrieve(vendor([{ status: 200, body: { requestStatusPerDestination: [{ requestStatus: "SUCCESS", eventsIngestionStatus: { recordCount: "12" } }] } }]));
    assert.deepEqual(r.ok && r.summary, { requestId: "req-0001", overallStatus: "SUCCESS", recordsReceived: 12, recordsMatched: 12, recordsFailed: 0, warnings: [], clickDiagnostics: NO_CLICKS });
  });

  it("PARTIAL: expired and unknown clicks are counted by kind, warnings by reason", async () => {
    const body = {
      requestStatusPerDestination: [{
        requestStatus: "PARTIAL_SUCCESS",
        eventsIngestionStatus: { recordCount: "10" },
        errorInfo: { errorCounts: [
          { recordCount: "3", reason: "PROCESSING_ERROR_REASON_EXPIRED_CLICK" },
          { recordCount: "2", reason: "PROCESSING_ERROR_REASON_CLICK_NOT_FOUND" },
          { recordCount: "1", reason: "PROCESSING_ERROR_REASON_CONVERSION_BEFORE_CLICK" },
          { recordCount: "1", reason: "PROCESSING_ERROR_REASON_INVALID_GCLID" },
          { recordCount: "1", reason: "PROCESSING_ERROR_REASON_DUPLICATE_TRANSACTION_ID" },
        ] },
        warningInfo: { warningCounts: [{ recordCount: "4", reason: "PROCESSING_WARNING_REASON_INVALID_CUSTOM_VARIABLE" }] },
      }],
    };
    const r = await retrieve(vendor([{ status: 200, body }]));
    assert.deepEqual(r.ok && r.summary, {
      requestId: "req-0001", overallStatus: "PARTIAL", recordsReceived: 10, recordsMatched: 2, recordsFailed: 8,
      warnings: [{ reason: "INVALID_CUSTOM_VARIABLE", records: 4 }],
      clickDiagnostics: { EXPIRED_CLICK: 3, CLICK_NOT_FOUND: 2, CONVERSION_BEFORE_CLICK: 1, INVALID_AD_IDENTIFIER: 1, OTHER: 1 },
    });
  });

  it("FAILED, and a mix of destinations is PARTIAL while any still processing is PROCESSING", () => {
    assert.equal(summarizeRequestStatus("r", { requestStatusPerDestination: [{ requestStatus: "FAILED" }] }).overallStatus, "FAILED");
    assert.equal(summarizeRequestStatus("r", { requestStatusPerDestination: [{ requestStatus: "SUCCESS" }, { requestStatus: "FAILED" }] }).overallStatus, "PARTIAL");
    assert.equal(summarizeRequestStatus("r", { requestStatusPerDestination: [{ requestStatus: "SUCCESS" }, { requestStatus: "PROCESSING" }] }).overallStatus, "PROCESSING");
    assert.equal(summarizeRequestStatus("r", { requestStatusPerDestination: [{ requestStatus: "PROCESSING", eventsIngestionStatus: { recordCount: "5" } }] }).recordsMatched, 0, "nothing is matched before processing ends");
  });

  it("free text in a reason never reaches the summary", () => {
    const s = summarizeRequestStatus("r", { requestStatusPerDestination: [{ requestStatus: "FAILED", errorInfo: { errorCounts: [{ recordCount: "1", reason: "gclid abc for a@b.com" }] }, warningInfo: { warningCounts: [{ recordCount: "1", reason: "a@b.com" }] } }] });
    assert.deepEqual(s.clickDiagnostics.OTHER, 1);
    assert.deepEqual(s.warnings, [{ reason: "OTHER", records: 1 }]);
    assert.ok(!JSON.stringify(s).includes("a@b.com"));
  });

  for (const status of [401, 403]) {
    it(`${status} is reauth, and no token or secret is in the error`, async () => {
      const r = await retrieve(vendor([{ status, body: { error: { code: status, status: status === 401 ? "UNAUTHENTICATED" : "PERMISSION_DENIED", message: `bad token ${TOKEN} ${CREDENTIALS.refresh_token}` } } }]));
      assert.equal(r.ok, false);
      assert.equal(!r.ok && r.error.class, "reauth");
      assert.equal(!r.ok && r.error.status, status);
      const text = JSON.stringify(r);
      for (const secret of [TOKEN, ...Object.values(CREDENTIALS)]) assert.ok(!text.includes(secret), `leaked ${secret}`);
    });
  }

  it("a cached token answered 401 is refreshed once and the call repeated", async () => {
    const ok = { status: 200, body: { requestStatusPerDestination: [{ requestStatus: "SUCCESS" }] } };
    const v = vendor([ok, { status: 401, body: { error: { status: "UNAUTHENTICATED" } } }, ok]);
    assert.equal((await retrieve(v)).ok, true);
    assert.equal((await retrieve(v)).ok, true, "second call: cached token refused, refreshed, repeated");
    assert.deepEqual(v.calls.map((c) => c.url.startsWith(TOKEN_URL)), [true, false, false, true, false]);
  });

  it("a refresh token the token endpoint refuses is reauth", async () => {
    const r = await retrieve(vendor([], { status: 400, body: { error: "invalid_grant" } }));
    assert.deepEqual(!r.ok && [r.error.class, r.error.code], ["reauth", "invalid_grant"]);
  });

  it("429 is retry with the Retry-After delay", async () => {
    const r = await retrieve(vendor([{ status: 429, headers: { "retry-after": "30" }, body: { error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED" }] } } }]));
    assert.deepEqual(!r.ok && r.error, { class: "retry", code: "RATE_LIMIT_EXCEEDED", message: "HTTP 429: RATE_LIMIT_EXCEEDED", status: 429, retryAfterMs: 30_000 });
  });

  it("a network error is retry", async () => {
    const r = await retrieve(vendor([new TypeError("fetch failed")]));
    assert.deepEqual(!r.ok && [r.error.class, r.error.code], ["retry", "NETWORK"]);
  });

  it("an unknown request id is drop; a malformed one never leaves the process", async () => {
    const r = await retrieve(vendor([{ status: 404, body: { error: { code: 404, status: "NOT_FOUND" } } }]));
    assert.deepEqual(!r.ok && [r.error.class, r.error.code], ["drop", "NOT_FOUND"]);
    const v = vendor([]);
    const bad = await retrieve(v, "a@b.com&x=1");
    assert.deepEqual(!bad.ok && [bad.error.class, bad.error.code], ["drop", "INVALID_REQUEST_ID"]);
    assert.equal(v.calls.length, 0);
  });

  it("maps published Google Data Manager error reasons accurately (account mismatch and expired call)", () => {
    const summary = summarizeRequestStatus("req-pub-1", {
      requestStatusPerDestination: [{
        requestStatus: "FAILED",
        eventsIngestionStatus: { recordCount: "2" },
        errorInfo: {
          errorCounts: [
            { reason: "PROCESSING_ERROR_OPERATING_ACCOUNT_MISMATCH_FOR_AD_IDENTIFIER", recordCount: "1" },
            { reason: "PROCESSING_ERROR_REASON_EXPIRED_CALL", recordCount: "1" },
          ],
        },
      }],
    });
    assert.equal(summary.clickDiagnostics.INVALID_AD_IDENTIFIER, 1);
    assert.equal(summary.clickDiagnostics.OTHER, 1);
    assert.equal(summary.clickDiagnostics.EXPIRED_CLICK, 0);
  });
});
