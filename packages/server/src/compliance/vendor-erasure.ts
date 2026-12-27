// Downstream erasure: asks the vendors that already received a person's data to delete it, and tells the other Archway wedges
// (Campaigns, Subscriptions, Reviews, Helpdesk) which tombstone hashes to erase. Every outcome is recorded against a certificate
// (erasure-certificate.ts) with a scrubbed reason only: no response body, no credential, no raw identifier.
import { createHash } from "node:crypto";
import { MissingCredentials, createPinnedFetch, resolvePublicDns } from "@archwayai/connections-sdk";
import type { CredentialSource, DnsLookupFn } from "@archwayai/connections-sdk";
import { signWebhookBody } from "@archwayai/connections-spec";
import { errorLabel } from "../safe-error.ts";

export type FanoutTargetKind = "klaviyo" | "hubspot" | "webhook" | "clickhouse" | "warehouse";
export type FanoutStatus = "pending" | "accepted" | "completed" | "failed" | "skipped";
export type Wedge = "campaigns" | "subscriptions" | "reviews" | "helpdesk";

/** A configured downstream target. `ref` names the target in the ledger; `credential_ref` picks the credential set. Neither is a secret. */
export type FanoutTargetConfig =
  | { kind: "klaviyo"; ref: string; credential_ref?: string }
  | { kind: "hubspot"; ref: string; credential_ref?: string }
  | { kind: "cross_wedge_webhook"; ref: string; wedge: Wedge; url: string; credential_ref?: string };

/** The raw identifiers a vendor needs. Held in memory for the requests only, never stored or logged. */
export type ErasureSubject = { email?: string; phone?: string; user_id?: string };

export type FanoutRequest = {
  workspaceId: string;
  certificateId: string;
  subjectTombstoneHashes: readonly string[];
  occurredAt: string;
  subject?: ErasureSubject;
};

export type FanoutOutcome = {
  kind: FanoutTargetKind;
  ref: string;
  status: FanoutStatus;
  idempotencyKey: string;
  httpStatus: number | null;
  error: string | null;
};

/**
 * How requests leave the process. Every field is a dependency of the host or a test, never read from an API body.
 * `loopbackOrigin` lets a test reach a mock server on 127.0.0.1 or [::1] over HTTP; every other URL must be HTTPS and resolve to public addresses only.
 */
export type VendorTransport = {
  lookup?: DnsLookupFn;
  loopbackOrigin?: string;
  endpoints?: { klaviyo?: string; hubspot?: string };
  timeoutMs?: number;
  now?: () => Date;
};

export type ComplianceFanoutConfig = {
  targets: (workspaceId: string) => readonly FanoutTargetConfig[] | Promise<readonly FanoutTargetConfig[]>;
  transport?: VendorTransport;
};

export const KLAVIYO_DELETION_URL = "https://a.klaviyo.com/api/data-privacy-deletion-jobs";
export const KLAVIYO_REVISION = "2026-10-15";
export const HUBSPOT_GDPR_DELETE_URL = "https://api.hubapi.com/crm/v3/objects/contacts/gdpr-delete";
export const FANOUT_SCHEMA = "archway.erasure.fanout.v1";

const kindOf = (t: FanoutTargetConfig): FanoutTargetKind => (t.kind === "cross_wedge_webhook" ? "webhook" : t.kind);

/** Stable for one certificate and target, so a retried fan-out is recognised as the same request downstream. */
export const idempotencyKeyOf = (certificateId: string, kind: FanoutTargetKind, ref: string): string =>
  createHash("sha256").update(`archway.erasure.fanout:${certificateId}:${kind}:${ref}`, "utf8").digest("hex");

/**
 * Returns a function that removes the given secrets and identifiers from a line of text, then any email address or long digit run
 * left in it, and cuts it to 200 characters. Every reason stored or returned by the fan-out goes through one.
 */
export function makeScrubber(sensitive: readonly (string | null | undefined)[]): (text: string) => string {
  const values = [...new Set(sensitive.filter((v): v is string => typeof v === "string" && v.trim().length >= 3).map((v) => v.trim()))]
    .sort((a, b) => b.length - a.length);
  return (text) => {
    let out = text;
    for (const v of values) out = out.split(v).join("[redacted]");
    return out
      .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, "[email]")
      .replace(/\+?\d[\d\s().-]{5,}\d/g, "[number]")
      .replace(/\b(Bearer|Klaviyo-API-Key)\s+\S+/gi, "$1 [redacted]")
      .slice(0, 200);
  };
}

class FanoutRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "FanoutRefused";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);

/** One request with no redirects, pinned to addresses checked to be public. Only a loopback origin given by the caller skips the DNS check. */
async function guardedFetch(rawUrl: string, init: RequestInit, transport: VendorTransport): Promise<Response> {
  const url = new URL(rawUrl);
  if (url.username || url.password) throw new FanoutRefused("url_credentials_refused");
  const loopback = transport.loopbackOrigin ? new URL(transport.loopbackOrigin) : undefined;
  if (loopback && LOOPBACK_HOSTS.has(loopback.hostname) && url.origin === loopback.origin) {
    const address = url.hostname.replace(/^\[|\]$/g, "");
    return createPinnedFetch(url.hostname, [{ address, family: address.includes(":") ? 6 : 4 }])(url.toString(), init);
  }
  if (url.protocol !== "https:") throw new FanoutRefused("https_required");
  const resolved = await resolvePublicDns(url.hostname, transport.lookup);
  if (!resolved.ok) throw new FanoutRefused(resolved.kind === "blocked" ? "ssrf_blocked_private_address" : "dns_lookup_failed");
  return createPinnedFetch(url.hostname, resolved.addresses)(url.toString(), init);
}

type Sent = { status: number };

async function send(url: string, headers: Record<string, string>, body: string, transport: VendorTransport): Promise<Sent> {
  const res = await guardedFetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(transport.timeoutMs ?? 10_000) }, transport);
  // The body can echo the person back; it is drained and never read.
  await res.body?.cancel().catch(() => {});
  return { status: res.status };
}

const outcomeOf = (sent: Sent): Pick<FanoutOutcome, "status" | "httpStatus" | "error"> => {
  if (sent.status === 202) return { status: "accepted", httpStatus: sent.status, error: null };
  if (sent.status >= 200 && sent.status < 300) return { status: "completed", httpStatus: sent.status, error: null };
  if (sent.status >= 300 && sent.status < 400) return { status: "failed", httpStatus: sent.status, error: "redirect_refused" };
  return { status: "failed", httpStatus: sent.status, error: `HTTP ${sent.status}` };
};

/** Klaviyo takes one identifier per deletion job: one job for the email and one for an E.164 phone number. */
async function klaviyo(subject: ErasureSubject | undefined, credentials: Record<string, string>, transport: VendorTransport) {
  const identifiers: Record<string, string>[] = [];
  const email = subject?.email?.trim();
  if (email) identifiers.push({ email });
  const phone = subject?.phone?.trim();
  if (phone?.startsWith("+")) identifiers.push({ phone_number: `+${phone.replace(/\D/g, "")}` });
  if (identifiers.length === 0) return { status: "skipped" as const, httpStatus: null, error: "no_email_or_e164_phone" };
  let last: Sent = { status: 0 };
  for (const attributes of identifiers) {
    const body = JSON.stringify({ data: { type: "data-privacy-deletion-job", attributes: { profile: { data: { type: "profile", attributes } } } } });
    last = await send(transport.endpoints?.klaviyo ?? KLAVIYO_DELETION_URL, {
      authorization: `Klaviyo-API-Key ${credentials.private_api_key}`,
      revision: KLAVIYO_REVISION,
      accept: "application/vnd.api+json",
      "content-type": "application/vnd.api+json",
    }, body, transport);
    if (last.status < 200 || last.status >= 300) break;
  }
  return outcomeOf(last);
}

async function hubspot(subject: ErasureSubject | undefined, credentials: Record<string, string>, transport: VendorTransport) {
  const email = subject?.email?.trim();
  if (!email) return { status: "skipped" as const, httpStatus: null, error: "no_email" };
  const body = JSON.stringify({ objectId: email, idProperty: "email" });
  return outcomeOf(await send(transport.endpoints?.hubspot ?? HUBSPOT_GDPR_DELETE_URL, {
    authorization: `Bearer ${credentials.access_token}`,
    "content-type": "application/json",
  }, body, transport));
}

async function webhook(target: Extract<FanoutTargetConfig, { kind: "cross_wedge_webhook" }>, request: FanoutRequest, idempotencyKey: string, credentials: Record<string, string>, transport: VendorTransport) {
  const body = JSON.stringify({
    schema: FANOUT_SCHEMA,
    workspace_id: request.workspaceId,
    certificate_id: request.certificateId,
    subject_tombstone_hashes: [...request.subjectTombstoneHashes],
    occurred_at: request.occurredAt,
  });
  const ts = Math.floor((transport.now?.() ?? new Date()).getTime() / 1000);
  return outcomeOf(await send(target.url, {
    "content-type": "application/json",
    "x-archway-signature": signWebhookBody(body, credentials.signing_secret!, ts),
    "idempotency-key": idempotencyKey,
  }, body, transport));
}

const CREDENTIAL_KEYS: Record<FanoutTargetConfig["kind"], string[]> = {
  klaviyo: ["private_api_key"],
  hubspot: ["access_token"],
  cross_wedge_webhook: ["signing_secret"],
};

/**
 * Sends the erasure to every target at once and returns one outcome per target. Never throws for a target: a refusal, a timeout or a
 * vendor error becomes a `failed` outcome with a scrubbed reason. A target that lacks the identifier it needs is `skipped`.
 */
export async function propagateVendorErasure(
  credentialSource: CredentialSource,
  targets: readonly FanoutTargetConfig[],
  request: FanoutRequest,
  transport: VendorTransport = {},
): Promise<FanoutOutcome[]> {
  return Promise.all(targets.map(async (target): Promise<FanoutOutcome> => {
    const kind = kindOf(target);
    const idempotencyKey = idempotencyKeyOf(request.certificateId, kind, target.ref);
    let secrets: string[] = [];
    try {
      const credentials = await credentialSource.get({
        workspaceId: request.workspaceId,
        destinationId: `compliance:${target.ref}`,
        type: kind,
        ref: target.credential_ref ?? null,
        keys: CREDENTIAL_KEYS[target.kind],
      });
      secrets = Object.values(credentials);
      const done = target.kind === "klaviyo" ? await klaviyo(request.subject, credentials, transport)
        : target.kind === "hubspot" ? await hubspot(request.subject, credentials, transport)
        : await webhook(target, request, idempotencyKey, credentials, transport);
      return { kind, ref: target.ref, idempotencyKey, ...done };
    } catch (e) {
      const scrub = makeScrubber([...secrets, request.subject?.email, request.subject?.phone, request.subject?.user_id]);
      const reason = e instanceof FanoutRefused ? e.message : e instanceof MissingCredentials ? "missing_credentials" : errorLabel(e);
      return { kind, ref: target.ref, idempotencyKey, status: "failed", httpStatus: null, error: scrub(reason) };
    }
  }));
}
