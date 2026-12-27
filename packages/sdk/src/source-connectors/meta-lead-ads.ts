// Meta Lead Ads (Graph API `leadgen` webhook).
//   GET  ?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...  the subscription handshake: the token is checked, the challenge is echoed.
//   POST signed with `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the raw body under the app secret>`.
// Meta signs no time, so a replay is absorbed by the idempotent event id (`lead:<leadgen_id>`), not by a freshness window.
import { z } from "zod";
import { bytes, header, hmacDigest, id, isSignatureShaped, looseTime, object, parseJson, props, sameSecret, sameSignature, text } from "./internal.ts";
import { consentProps, readLeadForm } from "./lead-form.ts";
import type { LeadAnswer } from "./lead-form.ts";
import type { ConnectorIgnored, ConnectorMapInput, ConnectorMapResult, ConnectorMappedEvent, ConnectorVerifyInput, ConnectorVerifyResult, SourceConnectorSpec } from "./types.ts";
import { CONNECTOR_TOLERANCE_SEC } from "./types.ts";

/** Meta names this header in its webhook docs. */
export const META_SIGNATURE_HEADER = "x-hub-signature-256";
const SIGNATURE_PREFIX = "sha256=";
/**
 * ASSUMPTION: a source holds one sealed secret. It is the app secret, or `<app secret>::<verify token>` when the handshake token is a separate value.
 * With no `::` the handshake token is the secret itself.
 */
export const META_SECRET_SEPARATOR = "::";

export const META_LEAD_ADS_SOURCE_CONNECTOR: SourceConnectorSpec = {
  provider: "meta_lead_ads",
  label: "Meta Lead Ads",
  version: 1,
  signature: { scheme: "meta_hub_sha256", headers: [META_SIGNATURE_HEADER], encoding: "hex", timestamp: "payload", toleranceSec: CONNECTOR_TOLERANCE_SEC },
  events: [{ topic: "leadgen", eventName: "lead_submitted", type: "track", description: "A lead form submitted. Keyed once per leadgen id. Marketing consent only from an explicit opt-in field." }],
  consent: ["email_marketing", "sms_marketing"],
};

export function splitMetaSecret(secret: string): { appSecret: string; verifyToken: string } {
  const at = secret.indexOf(META_SECRET_SEPARATOR);
  if (at < 0) return { appSecret: secret, verifyToken: secret };
  const appSecret = secret.slice(0, at);
  const verifyToken = secret.slice(at + META_SECRET_SEPARATOR.length);
  if (!appSecret || !verifyToken) return { appSecret: "", verifyToken: "" };
  return { appSecret, verifyToken };
}

const scalar = z.union([z.string().max(256), z.number()]);
const Entry = z.looseObject({ id: scalar.optional().catch(undefined), time: scalar.optional().catch(undefined), changes: z.array(z.unknown()).optional().catch(undefined) });
const Body = z.looseObject({ entry: z.array(z.unknown()) });
const Value = z.looseObject({
  leadgen_id: scalar, form_id: scalar.optional().catch(undefined), page_id: scalar.optional().catch(undefined), ad_id: scalar.optional().catch(undefined),
  adgroup_id: scalar.optional().catch(undefined), campaign_id: scalar.optional().catch(undefined), created_time: scalar.optional().catch(undefined),
  field_data: z.array(z.unknown()).optional().catch(undefined),
});
const Change = z.looseObject({ field: z.string(), value: z.record(z.string(), z.unknown()) });
const FieldDatum = z.looseObject({ name: z.string().max(256), values: z.array(z.union([z.string(), z.number()])).max(20) });

const firstEntryTime = (body: unknown): string | undefined => {
  const entries = Body.safeParse(body);
  if (!entries.success) return undefined;
  for (const raw of entries.data.entry) {
    const entry = Entry.safeParse(raw);
    const at = entry.success ? looseTime(entry.data.time) : undefined;
    if (at) return at;
  }
  return undefined;
};

/** `X-Hub-Signature-256` is `sha256=` and the hex HMAC-SHA256 of the exact raw body under the app secret. A body that is not a Meta page payload is `invalid_payload`. */
export function verifyMetaLeadAdsConnectorSignature(input: ConnectorVerifyInput): ConnectorVerifyResult {
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  const { appSecret } = splitMetaSecret(input.secret);
  if (!appSecret) return { ok: false, reason: "missing_secret" };
  const supplied = header(input.headers, META_SIGNATURE_HEADER)?.trim();
  if (!supplied) return { ok: false, reason: "missing_signature" };
  if (!supplied.startsWith(SIGNATURE_PREFIX) || !isSignatureShaped("hex", supplied.slice(SIGNATURE_PREFIX.length))) return { ok: false, reason: "malformed_signature" };
  const raw = bytes(input.rawBody);
  const expected = hmacDigest(appSecret, [raw], "hex");
  if (!sameSignature("hex", expected, supplied.slice(SIGNATURE_PREFIX.length))) return { ok: false, reason: "signature_mismatch" };
  const body = parseJson(raw);
  if (!object(body) || !Body.safeParse(body).success) return { ok: false, reason: "invalid_payload" };
  return { ok: true, signedAt: firstEntryTime(body) ?? input.now.toISOString() };
}

export type MetaHandshakeInput = { secret: string; mode?: string; verifyToken?: string; challenge?: string };
export type MetaHandshakeResult = { ok: true; challenge: string } | { ok: false; reason: "missing_secret" | "bad_mode" | "bad_token" | "bad_challenge" };

/** Meta sends an integer challenge. Anything but a short token is refused, so the answer can never carry markup. */
const CHALLENGE = /^[A-Za-z0-9_-]{1,256}$/;

/** The subscription handshake: `hub.mode` is `subscribe`, `hub.verify_token` matches the configured token in constant time, and the challenge is echoed. */
export function verifyMetaLeadAdsHandshake(input: MetaHandshakeInput): MetaHandshakeResult {
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  const { verifyToken } = splitMetaSecret(input.secret);
  if (!verifyToken) return { ok: false, reason: "missing_secret" };
  if (input.mode !== "subscribe") return { ok: false, reason: "bad_mode" };
  if (!input.verifyToken || !sameSecret(verifyToken, input.verifyToken)) return { ok: false, reason: "bad_token" };
  if (!input.challenge || !CHALLENGE.test(input.challenge)) return { ok: false, reason: "bad_challenge" };
  return { ok: true, challenge: input.challenge };
}

const answersOf = (fieldData: readonly unknown[] | undefined): LeadAnswer[] =>
  (fieldData ?? []).flatMap((raw) => {
    const datum = FieldDatum.safeParse(raw);
    return datum.success ? [{ name: datum.data.name, values: datum.data.values.map(String) }] : [];
  });

/** Each `entry[].changes[]` with `field: "leadgen"` is one lead. Other fields and unreadable changes are ignored by position. */
export function mapMetaLeadAdsConnectorEvent(input: ConnectorMapInput): ConnectorMapResult {
  const body = Body.safeParse(input.payload);
  if (!body.success) return { ok: false, reason: "meta lead ads body must have an entry list" };
  const events: ConnectorMappedEvent[] = [];
  const ignored: ConnectorIgnored[] = [];
  let index = 0;
  const skip = (reason: string) => ignored.push({ index: index++, reason });
  for (const rawEntry of body.data.entry) {
    const entry = Entry.safeParse(rawEntry);
    if (!entry.success) { skip("invalid: meta entry must be an object"); continue; }
    for (const rawChange of entry.data.changes ?? []) {
      const change = Change.safeParse(rawChange);
      if (!change.success) { skip("invalid: meta change needs a field and a value"); continue; }
      if (change.data.field !== "leadgen") { skip(`unsupported field ${text(change.data.field, 64) ?? "unknown"}`); continue; }
      const value = Value.safeParse(change.data.value);
      const leadgenId = value.success ? id(value.data.leadgen_id) : undefined;
      if (!value.success || !leadgenId) { skip("invalid: leadgen change needs a leadgen_id"); continue; }
      const at = looseTime(value.data.created_time) ?? looseTime(entry.data.time);
      if (!at) { skip("invalid: leadgen change needs a created_time"); continue; }
      const form = readLeadForm(answersOf(value.data.field_data));
      index++;
      events.push({
        provider: "meta_lead_ads", eventKey: `lead:${leadgenId}`, eventName: "lead_submitted", type: "track", occurredAt: at, cursorAt: at,
        traits: form.traits, consent: form.consent, requiresOptIn: true,
        properties: props({
          leadgen_id: leadgenId, form_id: id(value.data.form_id), page_id: id(value.data.page_id) ?? id(entry.data.id), ad_id: id(value.data.ad_id),
          adgroup_id: id(value.data.adgroup_id), campaign_id: id(value.data.campaign_id), created_time: at, answer_count: form.answered || undefined,
          ...consentProps(form.consent),
        }),
      });
    }
  }
  return { ok: true, events, ignored };
}
