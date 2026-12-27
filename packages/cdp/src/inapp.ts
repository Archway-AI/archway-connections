// Signed Customer Token auth, Triggered Ephemeral In-App eligibility evaluator, and Persistent Bell Notification Feed.
import { createHmac, timingSafeEqual } from "node:crypto";
import { PROTOCOL_VERSION } from "@archwayai/connections-spec";
import { z } from "zod";

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CUSTOMER_TOKEN_TTL_SEC = 86_400;
const MAX_CLOCK_SKEW_SEC = 60;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/; // eslint-disable-line no-control-regex

/** Validates a storefront navigation URL: permits only single-leading-slash relative paths (`/orders/1`) or credential-free `https:` URLs. */
export function isSafeActionUrl(raw: string): boolean {
  if (!raw || raw.length > 2048 || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (trimmed !== raw) return false;
  if (raw.startsWith("/")) {
    return !raw.startsWith("//") && !raw.startsWith("/\\") && !raw.includes("\\");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && !parsed.username && !parsed.password && parsed.origin !== "null";
}

export const SafeActionUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(isSafeActionUrl, { message: "action_url must be a relative /path or credential-free https:// URL" });

/** True when `value` is a valid optional B2B account identifier: non-empty string, `<= 128` chars, no control characters. */
export function isValidAccountId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !CONTROL_CHAR_RE.test(value);
}

export interface CustomerTokenClaims {
  readonly workspaceId: string;
  readonly profileId: string;
  /** Optional B2B account scope (Intercom/Braze-style company). Absent on legacy tokens. */
  readonly accountId?: string;
  readonly exp: number; // Unix seconds
  readonly iat: number; // Unix seconds
}

export type TokenVerifyResult =
  | { readonly ok: true; readonly claims: CustomerTokenClaims }
  | { readonly ok: false; readonly status: 401 | 403; readonly error: string };

const b64url = (input: string | Buffer): string => Buffer.from(input).toString("base64url");

/** Mints a short-lived HMAC-SHA256 customer token bound strictly to `(workspaceId, profileId)`. */
export function signCustomerToken(
  params: {
    readonly workspaceId: string;
    readonly profileId: string;
    readonly accountId?: string;
    readonly ttlSec?: number;
    readonly nowSec?: number;
  },
  secret: string,
): string {
  if (!secret || secret.length < 16) throw new Error("In-App signing secret must be at least 16 characters.");
  if (!params.workspaceId || params.workspaceId.length > 128 || CONTROL_CHAR_RE.test(params.workspaceId)) {
    throw new Error("In-App customer token workspaceId must be a non-empty string.");
  }
  if (!params.profileId || params.profileId.length > 128 || CONTROL_CHAR_RE.test(params.profileId)) {
    throw new Error("In-App customer token profileId must be a non-empty string.");
  }
  if (params.accountId !== undefined && !isValidAccountId(params.accountId)) {
    throw new Error("In-App customer token accountId must be a non-empty string of at most 128 characters without control characters.");
  }
  const ttlSec = params.ttlSec ?? 900;
  if (!Number.isInteger(ttlSec) || ttlSec < 1 || ttlSec > MAX_CUSTOMER_TOKEN_TTL_SEC) {
    throw new Error(`In-App customer token ttlSec must be an integer between 1 and ${MAX_CUSTOMER_TOKEN_TTL_SEC}.`);
  }
  const iat = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(iat)) throw new Error("In-App customer token nowSec must be finite.");
  const exp = iat + ttlSec;
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "ARCHWAY-INBOX" }));
  const payload = b64url(
    JSON.stringify({
      workspaceId: params.workspaceId,
      profileId: params.profileId,
      ...(params.accountId !== undefined ? { accountId: params.accountId } : {}),
      iat,
      exp,
    }),
  );
  const sig = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

/** Equal ids, where two UUIDs compare without case. */
function sameId(a: string, b: string): boolean {
  if (a === b) return true;
  return UUID_RE.test(a) && UUID_RE.test(b) && a.toLowerCase() === b.toLowerCase();
}

/**
 * Verifies a signed customer token in constant time (supporting an ordered secret keyring for zero-downtime key rotation)
 * and enforces strict header, TTL/clock-skew, and workspace binding (`401` invalid/expired, `403` workspace mismatch).
 */
export function verifyCustomerToken(
  token: string | undefined | null,
  secret: string | readonly string[],
  options: { readonly expectedWorkspaceId?: string; readonly expectedAccountId?: string; readonly nowSec?: number } = {},
): TokenVerifyResult {
  const candidates = (typeof secret === "string" ? [secret] : secret).filter((s) => typeof s === "string" && s.length >= 16);
  if (candidates.length === 0) return { ok: false, status: 401, error: "invalid_signing_secret" };
  if (!token) return { ok: false, status: 401, error: "missing_customer_token" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, status: 401, error: "malformed_customer_token" };
  const [header, payload, providedSig] = parts;
  if (!header || !payload || !providedSig || !BASE64URL_RE.test(header) || !BASE64URL_RE.test(payload) || !BASE64URL_RE.test(providedSig)) {
    return { ok: false, status: 401, error: "malformed_customer_token" };
  }

  let parsedHeader: { alg?: unknown; typ?: unknown };
  try {
    parsedHeader = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { alg?: unknown; typ?: unknown };
  } catch {
    return { ok: false, status: 401, error: "invalid_header" };
  }
  if (parsedHeader?.alg !== "HS256" || parsedHeader?.typ !== "ARCHWAY-INBOX") {
    return { ok: false, status: 401, error: "invalid_header" };
  }

  const a = Buffer.from(providedSig, "utf8");
  let sigMatched = false;
  for (const key of candidates) {
    const expectedSig = createHmac("sha256", key).update(`${header}.${payload}`).digest("base64url");
    const b = Buffer.from(expectedSig, "utf8");
    if (a.length === b.length && timingSafeEqual(a, b)) {
      sigMatched = true;
      break;
    }
  }
  if (!sigMatched) {
    return { ok: false, status: 401, error: "invalid_signature" };
  }

  let parsed: Partial<CustomerTokenClaims>;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<CustomerTokenClaims>;
  } catch {
    return { ok: false, status: 401, error: "invalid_payload" };
  }

  if (
    typeof parsed.workspaceId !== "string" ||
    !parsed.workspaceId ||
    parsed.workspaceId.length > 128 ||
    typeof parsed.profileId !== "string" ||
    !parsed.profileId ||
    parsed.profileId.length > 128 ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp) ||
    typeof parsed.iat !== "number" ||
    !Number.isFinite(parsed.iat)
  ) {
    return { ok: false, status: 401, error: "incomplete_claims" };
  }

  if (parsed.accountId !== undefined && !isValidAccountId(parsed.accountId)) {
    return { ok: false, status: 401, error: "invalid_claims" };
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (parsed.exp <= parsed.iat || parsed.exp - parsed.iat > MAX_CUSTOMER_TOKEN_TTL_SEC) {
    return { ok: false, status: 401, error: "invalid_token_ttl" };
  }
  if (parsed.iat > nowSec + MAX_CLOCK_SKEW_SEC) {
    return { ok: false, status: 401, error: "token_not_yet_valid" };
  }
  if (parsed.exp <= nowSec) return { ok: false, status: 401, error: "token_expired" };

  if (options.expectedWorkspaceId && !sameId(parsed.workspaceId, options.expectedWorkspaceId)) {
    return { ok: false, status: 403, error: "workspace_mismatch" };
  }
  if (options.expectedAccountId !== undefined && parsed.accountId !== options.expectedAccountId) {
    return { ok: false, status: 403, error: "account_mismatch" };
  }

  return {
    ok: true,
    claims: {
      workspaceId: parsed.workspaceId,
      profileId: parsed.profileId,
      ...(parsed.accountId !== undefined ? { accountId: parsed.accountId } : {}),
      iat: parsed.iat,
      exp: parsed.exp,
    },
  };
}

/** A click token lives as long as a message link stays clickable: up to 90 days. */
export const MAX_CLICK_TOKEN_TTL_SEC = 90 * 86_400;
/** The longest `_kx` value that is parsed at all. A real token is about 250 characters. */
export const MAX_CLICK_TOKEN_LENGTH = 512;
const CLICK_TOKEN_VERSION = "k1";

export interface ClickTokenClaims {
  readonly workspaceId: string;
  readonly profileId: string;
  /** The short link the token was minted for. A bound token is refused on any other link. */
  readonly linkId?: string;
  readonly campaignId?: string;
  readonly iat: number;
  readonly exp: number;
}

export type ClickTokenError =
  | "invalid_signing_secret"
  | "malformed"
  | "oversized"
  | "invalid_signature"
  | "invalid_claims"
  | "not_yet_valid"
  | "expired"
  | "workspace_mismatch"
  | "link_mismatch";

export type ClickTokenVerifyResult =
  | { readonly ok: true; readonly claims: ClickTokenClaims }
  | { readonly ok: false; readonly error: ClickTokenError };

const isClaimId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 128 && !CONTROL_CHAR_RE.test(v);
const clickSignature = (secret: string, body: string): string => createHmac("sha256", secret).update(body).digest("base64url");

/**
 * Mints a signed Archway click token (the `_kx` query parameter of a message link): `k1.<payload>.<HMAC-SHA256>`, all base64url.
 * The payload names the workspace and the profile the message went to, and optionally the link and campaign. It is signed, not encrypted.
 */
export function signClickToken(
  params: {
    readonly workspaceId: string;
    readonly profileId: string;
    readonly linkId?: string;
    readonly campaignId?: string;
    readonly ttlSec?: number;
    readonly nowSec?: number;
  },
  secret: string,
): string {
  if (!secret || secret.length < 16) throw new Error("Click token signing secret must be at least 16 characters.");
  if (!isClaimId(params.workspaceId)) throw new Error("Click token workspaceId must be 1-128 characters without control characters.");
  if (!isClaimId(params.profileId)) throw new Error("Click token profileId must be 1-128 characters without control characters.");
  if (params.linkId !== undefined && !isClaimId(params.linkId)) throw new Error("Click token linkId must be 1-128 characters without control characters.");
  if (params.campaignId !== undefined && !isClaimId(params.campaignId)) throw new Error("Click token campaignId must be 1-128 characters without control characters.");
  const ttlSec = params.ttlSec ?? 30 * 86_400;
  if (!Number.isInteger(ttlSec) || ttlSec < 1 || ttlSec > MAX_CLICK_TOKEN_TTL_SEC) {
    throw new Error(`Click token ttlSec must be an integer between 1 and ${MAX_CLICK_TOKEN_TTL_SEC}.`);
  }
  const iat = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(iat)) throw new Error("Click token nowSec must be an integer.");
  const payload = b64url(JSON.stringify({
    w: params.workspaceId,
    p: params.profileId,
    ...(params.linkId !== undefined ? { l: params.linkId } : {}),
    ...(params.campaignId !== undefined ? { c: params.campaignId } : {}),
    i: iat,
    e: iat + ttlSec,
  }));
  const body = `${CLICK_TOKEN_VERSION}.${payload}`;
  const token = `${body}.${clickSignature(secret, body)}`;
  if (token.length > MAX_CLICK_TOKEN_LENGTH) throw new Error(`Click token exceeds ${MAX_CLICK_TOKEN_LENGTH} characters.`);
  return token;
}

/**
 * Verifies a click token against an ordered keyring (current key first) in constant time per key, then its claims: the TTL bound, the clock skew,
 * expiry, the expected workspace, and the expected link when the token names one.
 */
export function verifyClickToken(
  token: string | undefined | null,
  secret: string | readonly string[],
  options: { readonly expectedWorkspaceId?: string; readonly expectedLinkId?: string; readonly nowSec?: number } = {},
): ClickTokenVerifyResult {
  const keys = (typeof secret === "string" ? [secret] : secret).filter((s) => typeof s === "string" && s.length >= 16);
  if (keys.length === 0) return { ok: false, error: "invalid_signing_secret" };
  if (typeof token !== "string" || token.length === 0) return { ok: false, error: "malformed" };
  if (token.length > MAX_CLICK_TOKEN_LENGTH) return { ok: false, error: "oversized" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, error: "malformed" };
  const [version, payload, providedSig] = parts as [string, string, string];
  if (version !== CLICK_TOKEN_VERSION || !BASE64URL_RE.test(payload) || !BASE64URL_RE.test(providedSig)) {
    return { ok: false, error: "malformed" };
  }

  const body = `${version}.${payload}`;
  const provided = Buffer.from(providedSig, "utf8");
  const matched = keys.some((key) => {
    const expected = Buffer.from(clickSignature(key, body), "utf8");
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  });
  if (!matched) return { ok: false, error: "invalid_signature" };

  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, error: "invalid_claims" };
    raw = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, error: "invalid_claims" };
  }
  const { w, p, l, c, i, e } = raw;
  if (
    !isClaimId(w) || !isClaimId(p) || (l !== undefined && !isClaimId(l)) || (c !== undefined && !isClaimId(c)) ||
    typeof i !== "number" || !Number.isSafeInteger(i) || typeof e !== "number" || !Number.isSafeInteger(e) ||
    e <= i || e - i > MAX_CLICK_TOKEN_TTL_SEC
  ) {
    return { ok: false, error: "invalid_claims" };
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (i > nowSec + MAX_CLOCK_SKEW_SEC) return { ok: false, error: "not_yet_valid" };
  if (e <= nowSec) return { ok: false, error: "expired" };
  if (options.expectedWorkspaceId !== undefined && !sameId(w, options.expectedWorkspaceId)) {
    return { ok: false, error: "workspace_mismatch" };
  }
  if (l !== undefined && options.expectedLinkId !== undefined && !sameId(l, options.expectedLinkId)) {
    return { ok: false, error: "link_mismatch" };
  }
  return {
    ok: true,
    claims: { workspaceId: w, profileId: p, ...(l !== undefined ? { linkId: l } : {}), ...(c !== undefined ? { campaignId: c } : {}), iat: i, exp: e },
  };
}

export interface InAppCampaignRule {
  readonly campaignId: string;
  readonly name: string;
  readonly status: "draft" | "live" | "paused" | "archived";
  readonly priority: number;
  readonly allowAnonymous: boolean;
  readonly requiredAudienceIds: readonly string[];
  readonly excludedAudienceIds: readonly string[];
  /** Optional B2B account allowlist; empty/omitted = unrestricted. */
  readonly requiredAccountIds?: readonly string[];
  readonly triggerRule: {
    readonly eventName: string;
    readonly urlGlob?: string;
    readonly scrollPct?: number;
    readonly delaySec?: number;
  };
  readonly elements: readonly Record<string, unknown>[];
  readonly minTriggerIntervalSec: number;
  readonly maxImpressions: number;
  readonly startsAt?: string | null;
  readonly endsAt?: string | null;
}

/** Evaluates eligible Triggered Ephemeral In-App campaigns for either an anonymous `_archway_cid` visitor or a known profile. */
export function evaluateInAppEligibility(params: {
  readonly campaigns: readonly InAppCampaignRule[];
  readonly isAnonymous: boolean;
  readonly accountId?: string | null;
  readonly audiencesCache?: Readonly<Record<string, boolean>>;
  readonly nowIso?: string;
}): InAppCampaignRule[] {
  const nowMs = Date.parse(params.nowIso ?? new Date().toISOString());
  const memberships = params.audiencesCache ?? {};

  return params.campaigns
    .filter((c) => {
      if (c.status !== "live") return false;
      if (c.startsAt && Date.parse(c.startsAt) > nowMs) return false;
      if (c.endsAt && Date.parse(c.endsAt) <= nowMs) return false;
      const requiredAccounts = c.requiredAccountIds ?? [];
      if (params.isAnonymous) {
        return c.allowAnonymous && c.requiredAudienceIds.length === 0 && requiredAccounts.length === 0;
      }
      if (requiredAccounts.length > 0 && (!params.accountId || !requiredAccounts.includes(params.accountId))) return false;
      for (const reqId of c.requiredAudienceIds) {
        if (!Object.hasOwn(memberships, reqId) || memberships[reqId] !== true) return false;
      }
      for (const exclId of c.excludedAudienceIds) {
        if (Object.hasOwn(memberships, exclId) && memberships[exclId] === true) return false;
      }
      return true;
    })
    .sort((a, b) => a.priority - b.priority);
}

export interface InAppFeedMessage {
  readonly workspaceId: string;
  readonly messageId: string;
  readonly profileId: string;
  readonly feedId: string;
  readonly sourceModule: string;
  readonly campaignId: string | null;
  readonly journeyRunId: string | null;
  readonly payload: Record<string, unknown>;
  readonly actionUrl: string | null;
  readonly priority: number;
  readonly deliveryStatus: "queued" | "delivered" | "retracted" | "expired";
  readonly expiresAt: string | null;
  readonly seenAt: string | null;
  readonly readAt: string | null;
  readonly interactedAt: string | null;
  readonly archivedAt: string | null;
  readonly retractedAt: string | null;
  readonly createdAt: string;
}

export type InboxAction = "seen" | "read" | "interacted" | "archive";

export interface EmittedMessagingEvent {
  readonly protocol_version: typeof PROTOCOL_VERSION;
  readonly event_id: string;
  readonly type: "track";
  readonly event_name: "message_delivered" | "message_impression" | "message_opened" | "message_clicked" | "message_dismissed" | "message_retracted";
  readonly occurred_at: string;
  readonly source: "server";
  readonly identity: { readonly instance_id: null; readonly session_id: null; readonly user_id: string };
  readonly properties: Record<string, unknown>;
}

/** Builds the canonical `archway.event.v1` event for a persistent inbox transition (feeds Connections & Reporting). */
export function buildInboxEvent(
  eventName: EmittedMessagingEvent["event_name"],
  msg: Pick<InAppFeedMessage, "messageId" | "profileId" | "campaignId" | "journeyRunId" | "actionUrl">,
  occurredAt: string,
  extra: Record<string, unknown> = {},
): EmittedMessagingEvent {
  return {
    protocol_version: PROTOCOL_VERSION,
    event_id: `inapp_${eventName}_${msg.messageId}`,
    type: "track",
    event_name: eventName,
    occurred_at: occurredAt,
    source: "server",
    identity: { instance_id: null, session_id: null, user_id: msg.profileId },
    properties: {
      channel: "feed",
      message_id: msg.messageId,
      ...(msg.campaignId ? { campaign_id: msg.campaignId } : {}),
      ...(msg.journeyRunId ? { journey_run_id: msg.journeyRunId } : {}),
      ...(msg.actionUrl ? { url: msg.actionUrl } : {}),
      ...extra,
    },
  };
}

/** Computes live Bell Notification Center badge metadata from a profile's active delivered feed messages. */
export function summarizeInboxMetadata(
  messages: readonly InAppFeedMessage[],
  nowIso: string = new Date().toISOString(),
): { readonly total_count: number; readonly unread_count: number; readonly unseen_count: number } {
  const nowMs = Date.parse(nowIso);
  let total = 0;
  let unread = 0;
  let unseen = 0;
  for (const m of messages) {
    if (m.deliveryStatus !== "delivered" || m.retractedAt || m.archivedAt) continue;
    if (m.expiresAt && Date.parse(m.expiresAt) <= nowMs) continue;
    total += 1;
    if (!m.readAt) unread += 1;
    if (!m.seenAt) unseen += 1;
  }
  return { total_count: total, unread_count: unread, unseen_count: unseen };
}

/**
 * Applies a Knock-style mutually inclusive engagement transition to a persistent inbox message.
 * Idempotent: returns `changed: false` and `event: null` when the requested transition was already recorded.
 */
export function applyInboxTransition(
  message: InAppFeedMessage,
  action: InboxAction,
  nowIso: string = new Date().toISOString(),
): { readonly message: InAppFeedMessage; readonly event: EmittedMessagingEvent | null; readonly changed: boolean } {
  switch (action) {
    case "seen": {
      if (message.seenAt) return { message, event: null, changed: false };
      const next: InAppFeedMessage = { ...message, seenAt: nowIso };
      return { message: next, event: buildInboxEvent("message_impression", next, nowIso), changed: true };
    }
    case "read": {
      if (message.readAt) return { message, event: null, changed: false };
      const next: InAppFeedMessage = { ...message, seenAt: message.seenAt ?? nowIso, readAt: nowIso };
      return { message: next, event: buildInboxEvent("message_opened", next, nowIso), changed: true };
    }
    case "interacted": {
      if (message.interactedAt) return { message, event: null, changed: false };
      const next: InAppFeedMessage = {
        ...message,
        seenAt: message.seenAt ?? nowIso,
        readAt: message.readAt ?? nowIso,
        interactedAt: nowIso,
      };
      return { message: next, event: buildInboxEvent("message_clicked", next, nowIso), changed: true };
    }
    case "archive": {
      if (message.archivedAt) return { message, event: null, changed: false };
      const next: InAppFeedMessage = { ...message, archivedAt: nowIso };
      return { message: next, event: buildInboxEvent("message_dismissed", next, nowIso, { reason: "archived" }), changed: true };
    }
  }
}
