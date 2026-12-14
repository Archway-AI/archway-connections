// Google OAuth for the Google Ads family of adapters: the refresh-token grant against the token endpoint.
// https://developers.google.com/google-ads/api/rest/auth (token URL, form-encoded refresh-token grant)
import { request, retryAfterMs } from "@archwayai/connections-sdk";
import type { DeliveryError, HttpRecord } from "@archwayai/connections-sdk";

export const TOKEN_URL = "https://www.googleapis.com/oauth2/v3/token";

export const parseJson = (text: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/** One refresh-token grant. Never logs the token or the secrets: the request summary names only the grant type and the excerpt is the OAuth error code. */
export async function accessToken(ctx: { credentials: Record<string, string>; fetch: typeof fetch; signal?: AbortSignal }): Promise<{ record: HttpRecord; token?: string; error?: DeliveryError }> {
  const { client_id = "", client_secret = "", refresh_token = "" } = ctx.credentials;
  const r = await request({
    fetch: ctx.fetch, method: "POST", url: TOKEN_URL, signal: ctx.signal,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    rawBody: new URLSearchParams({ grant_type: "refresh_token", client_id, client_secret, refresh_token }).toString(),
    summary: { grant_type: "refresh_token" },
    excerptChars: 0,
  });
  if (r.error) return { record: r.record, error: r.error };
  const body = parseJson(r.text);
  const token = typeof body?.access_token === "string" ? body.access_token : undefined;
  if (r.status === 200 && token) return { record: r.record, token };
  const code = typeof body?.error === "string" ? body.error : undefined;
  r.record.responseExcerpt = code ?? "";
  return { record: r.record, error: { message: `token endpoint HTTP ${r.status}${code ? `: ${code}` : ""}`, status: r.status, code, retryAfterMs: retryAfterMs(r.headers) } };
}
