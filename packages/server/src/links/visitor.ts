// What the public short link reads from one visitor request: the ad click IDs to pass on, and whether the request counts as a click.
import { CLICK_ID_QUERY_PARAMS } from "@archwayai/connections-spec";
import { isBotUserAgent } from "../ingress-guard.ts";

/** The longest URL that `validateSafeLinkUrl` accepts. The iOS fallback page fails on a longer one. */
const MAX_LINK_URL_LENGTH = 2048;

// Fetchers that `isBotUserAgent` does not name. It stays as it is, because it also decides what the ingest guard drops.
const LINK_FETCHER_UA_RE =
  /(?:bot|crawler|spider)\/\d|slackbot|slack-imgproxy|^whatsapp\/|skypeuripreview|meta-externalagent|meta-externalfetcher|adsbot-google|google-inspectiontool|mediapartners-google|googleother|bingpreview|chatgpt-user|snap url preview|bluesky cardyb|embedly|googleimageproxy|^(?:pinterest|curl|wget|python-requests|go-http-client|axios)\//i;
const SPECULATIVE_PURPOSE_RE = /prefetch|prerender|preview/i;
const PURPOSE_HEADERS = ["sec-purpose", "purpose", "x-purpose", "x-moz"];

function queryPartName(part: string): string {
  const name = part.split("=", 1)[0]!;
  try {
    return decodeURIComponent(name.replaceAll("+", " ")).toLowerCase();
  } catch {
    return name.toLowerCase();
  }
}

/**
 * Adds the ad click IDs of this request to the stored URL. A click ID that the stored URL already has belongs to an older click, so the new value replaces it.
 * The query is edited as text, because re-serialising it would break a signed destination.
 */
export function withIncomingClickIds(storedUrl: string, incoming: URLSearchParams): string {
  const forwarded = new Map<string, string>();
  for (const [name, value] of incoming) {
    const key = name.toLowerCase();
    if (value && CLICK_ID_QUERY_PARAMS.has(key) && !forwarded.has(key)) {
      forwarded.set(key, `${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
    }
  }
  if (forwarded.size === 0) return storedUrl;

  const hashStart = storedUrl.indexOf("#");
  const beforeHash = hashStart < 0 ? storedUrl : storedUrl.slice(0, hashStart);
  const hash = storedUrl.slice(beforeHash.length);
  const queryStart = beforeHash.indexOf("?");
  const path = queryStart < 0 ? beforeHash : beforeHash.slice(0, queryStart);
  const stored = queryStart < 0 ? [] : beforeHash.slice(queryStart + 1).split("&");
  const kept = stored.filter((part) => !forwarded.has(queryPartName(part))).join("&");
  const query = [kept, ...forwarded.values()].filter(Boolean).join("&");
  const url = `${path}?${query}${hash}`;
  return url.length > MAX_LINK_URL_LENGTH ? storedUrl : url;
}

/** False for a HEAD request, a browser's speculative load, a crawler and a link preview. A request with no user agent counts. */
export function isCountedClick(method: string, header: (name: string) => string | undefined): boolean {
  if (method === "HEAD") return false;
  if (PURPOSE_HEADERS.some((name) => SPECULATIVE_PURPOSE_RE.test(header(name) ?? ""))) return false;
  const userAgent = header("user-agent");
  return !isBotUserAgent(userAgent) && !LINK_FETCHER_UA_RE.test(userAgent ?? "");
}
