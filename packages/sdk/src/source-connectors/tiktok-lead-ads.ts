// TikTok Instant Form (lead generation) webhook.
//   `Tiktok-Signature: t=<unix seconds>,s=<hex>` where s is the HMAC-SHA256 of `<t>.<raw body>` under the app secret. The signed time is `t`.
import { z } from "zod";
import { bytes, fresh, header, hmacDigest, id, isSignatureShaped, looseTime, object, props, sameSignature, text } from "./internal.ts";
import { consentProps, isKnownLeadField, readLeadForm } from "./lead-form.ts";
import type { LeadAnswer } from "./lead-form.ts";
import type { ConnectorMapInput, ConnectorMapResult, ConnectorMappedEvent, ConnectorVerifyInput, ConnectorVerifyResult, SourceConnectorSpec } from "./types.ts";
import { CONNECTOR_TOLERANCE_SEC } from "./types.ts";

/** ASSUMPTION: TikTok's business webhooks sign as `t=<unix>,s=<hex>` over `t.body` in this header. Held in this one constant. */
export const TIKTOK_SIGNATURE_HEADER = "tiktok-signature";

export const TIKTOK_LEAD_ADS_SOURCE_CONNECTOR: SourceConnectorSpec = {
  provider: "tiktok_lead_ads",
  label: "TikTok Lead Ads",
  version: 1,
  signature: { scheme: "tiktok_hmac_sha256", headers: [TIKTOK_SIGNATURE_HEADER], encoding: "hex", timestamp: "header", toleranceSec: CONNECTOR_TOLERANCE_SEC },
  events: [{ topic: "lead.created", eventName: "lead_submitted", type: "track", description: "An instant form submitted. Keyed once per lead id. Marketing consent only from an explicit opt-in field." }],
  consent: ["email_marketing", "sms_marketing"],
};

/** Verifies `t=<unix>,s=<hex>[,s=<hex>...]`. Every `s` is compared in constant time, so a rolled secret can send two. */
export function verifyTiktokLeadAdsConnectorSignature(input: ConnectorVerifyInput): ConnectorVerifyResult {
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  const supplied = header(input.headers, TIKTOK_SIGNATURE_HEADER);
  if (!supplied) return { ok: false, reason: "missing_signature" };
  const fields = supplied.split(",").map((f) => f.trim()).filter(Boolean);
  const times = fields.filter((f) => f.startsWith("t="));
  const sigs = fields.filter((f) => f.startsWith("s=")).map((f) => f.slice(2));
  if (times.length !== 1 || sigs.length === 0 || !/^\d{1,12}$/.test(times[0]!.slice(2))) return { ok: false, reason: "malformed_signature" };
  if (!sigs.every((s) => isSignatureShaped("hex", s))) return { ok: false, reason: "malformed_signature" };
  const t = times[0]!.slice(2);
  const expected = hmacDigest(input.secret, [`${t}.`, bytes(input.rawBody)], "hex");
  let matched = false;
  for (const s of sigs) matched = sameSignature("hex", expected, s) || matched;
  if (!matched) return { ok: false, reason: "signature_mismatch" };
  const signedAt = looseTime(Number(t));
  if (!signedAt) return { ok: false, reason: "missing_timestamp" };
  if (!fresh(Date.parse(signedAt), input.now, TIKTOK_LEAD_ADS_SOURCE_CONNECTOR.signature.toleranceSec)) return { ok: false, reason: "stale_timestamp" };
  return { ok: true, signedAt };
}

const scalar = z.union([z.string().max(256), z.number()]);
const opt = <T extends z.ZodType>(t: T) => t.optional().catch(undefined);
const record = z.record(z.string(), z.unknown());
const Body = z.looseObject({
  event: opt(z.string().max(128)), type: opt(z.string().max(128)), event_type: opt(z.string().max(128)),
  data: opt(record), lead: opt(record), payload: opt(record),
});
const Lead = z.looseObject({
  lead_id: scalar, form_id: opt(scalar), page_id: opt(scalar), advertiser_id: opt(scalar), campaign_id: opt(scalar), adgroup_id: opt(scalar), ad_id: opt(scalar),
});
const Item = z.looseObject({ name: opt(z.string().max(256)), question: opt(z.string().max(256)), type: opt(z.string().max(64)), field_name: opt(z.string().max(256)), key: opt(z.string().max(256)) });

const ANSWER_LISTS = ["questions", "fields", "lead_info", "leadInfo", "answers", "form_data", "formData", "user_info", "userInfo"] as const;
const stringOf = (v: unknown): string | undefined => typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined;

/** Answers as a list of `{ name | question | type, value | answer | values }` items, or as a `{ name: value }` map. */
function answersOf(lead: Record<string, unknown>): LeadAnswer[] {
  const out: LeadAnswer[] = [];
  for (const listKey of ANSWER_LISTS) {
    const list = lead[listKey];
    if (Array.isArray(list)) {
      for (const raw of list) {
        const item = Item.safeParse(raw);
        const o = object(raw);
        const names = item.success ? [item.data.type, item.data.field_name, item.data.key, item.data.name, item.data.question].filter((n): n is string => !!n) : [];
        const name = names.find(isKnownLeadField) ?? names[0];
        const value = o && (o.value ?? o.answer ?? o.values ?? o.text);
        const values = (Array.isArray(value) ? value : [value]).map(stringOf).filter((v): v is string => v !== undefined);
        if (name && values.length) out.push({ name, values });
      }
    } else if (object(list)) {
      for (const [name, value] of Object.entries(list as Record<string, unknown>)) {
        const v = stringOf(value);
        if (v !== undefined) out.push({ name, values: [v] });
      }
    }
  }
  return out;
}

/** One lead per delivery, in `data`, `lead`, `payload` or the body itself. An event name that is not a lead event is ignored. */
export function mapTiktokLeadAdsConnectorEvent(input: ConnectorMapInput): ConnectorMapResult {
  const body = Body.safeParse(input.payload);
  const raw = object(input.payload);
  if (!body.success || !raw) return { ok: false, reason: "tiktok lead ads body must be an event object" };
  const topic = (body.data.event ?? body.data.type ?? body.data.event_type)?.toLowerCase();
  if (topic && !topic.includes("lead")) return { ok: true, events: [], ignored: [{ index: 0, reason: `unsupported topic ${text(topic, 64) ?? "unknown"}` }] };
  const record = body.data.data ?? body.data.lead ?? body.data.payload ?? raw;
  const lead = Lead.safeParse(record);
  const leadId = lead.success ? id(lead.data.lead_id) : undefined;
  if (!lead.success || !leadId) return { ok: true, events: [], ignored: [{ index: 0, reason: "invalid: tiktok lead needs a lead_id" }] };
  const at = looseTime(record.create_time ?? record.created_at ?? record.createTime) ?? looseTime(raw.create_time ?? raw.timestamp ?? raw.created_at);
  if (!at) return { ok: true, events: [], ignored: [{ index: 0, reason: "invalid: tiktok lead needs a create_time" }] };
  const form = readLeadForm(answersOf(record));
  const event: ConnectorMappedEvent = {
    provider: "tiktok_lead_ads", eventKey: `lead:${leadId}`, eventName: "lead_submitted", type: "track", occurredAt: at, cursorAt: at,
    traits: form.traits, consent: form.consent, requiresOptIn: true,
    properties: props({
      lead_id: leadId, form_id: id(lead.data.form_id) ?? id(lead.data.page_id), advertiser_id: id(lead.data.advertiser_id), campaign_id: id(lead.data.campaign_id),
      adgroup_id: id(lead.data.adgroup_id), ad_id: id(lead.data.ad_id), created_time: at, answer_count: form.answered || undefined, ...consentProps(form.consent),
    }),
  };
  return { ok: true, events: [event], ignored: [] };
}
