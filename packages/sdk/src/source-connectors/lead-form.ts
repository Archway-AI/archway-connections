// Lead-form answers (Meta field_data, TikTok instant-form fields) to identity traits and marketing consent. Shared by both lead connectors.
// The consent rule: marketing consent is captured only from an explicit opt-in field. A form with no such field grants nothing.
import { email, text } from "./internal.ts";
import type { ConnectorMappedEvent, ConsentState } from "./types.ts";

export type LeadAnswer = { name: string; values: readonly string[] };

export type LeadForm = {
  traits: ConnectorMappedEvent["traits"];
  /** Only the channels the form spoke to: `subscribed` for an explicit yes, `unsubscribed` for an explicit no. */
  consent: NonNullable<ConnectorMappedEvent["consent"]>;
  answered: number;
};

const key = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

/** A checkbox or question that asks for marketing permission. Plain email/phone, terms/privacy, call-back, and negated fields are excluded. */
const CONSENT_FIELD = /(?:^|_)(?:marketing|newsletter|opt_?in|promotions?|offers?|email_consent|sms_consent|text_consent|marketing_consent|marketing_permission|marketing_updates|sms_updates|email_updates|subscribe|subscribed)(?:_|$)/;
const NEGATED_FIELD = /(?:^|_)(?:unsub\w*|opt_?out|do_not_\w*|no_marketing|exclude\w*)(?:_|$)/;
const NON_MARKETING_FIELD = /(?:^|_)(?:terms|tos|privacy|policy|conditions|cookie|gdpr|age|over_18|over_21|call|callback|call_back)(?:_|$)/;
const EXPLICIT_MARKETING_TOKEN = /(?:^|_)(?:marketing|newsletter|promotions?|offers?|sms|text_messages?|texts?)(?:_|$)/;
const SMS_FIELD = /(?:^|_)(?:sms|text_messages?|texts?|whatsapp)(?:_|$)/;
const isMarketingConsentField = (k: string): boolean =>
  CONSENT_FIELD.test(k) && !NEGATED_FIELD.test(k) && (!NON_MARKETING_FIELD.test(k) || EXPLICIT_MARKETING_TOKEN.test(k));
const YES = new Set(["yes", "y", "true", "1", "on", "checked", "agree", "agreed", "accept", "accepted", "i_agree", "opt_in", "opted_in", "subscribed", "consent", "consented"]);
const NO = new Set(["no", "n", "false", "0", "off", "unchecked", "disagree", "decline", "declined", "opt_out", "opted_out", "unsubscribed"]);

const stateOf = (values: readonly string[]): ConsentState => {
  const answer = key(values[0] ?? "");
  return YES.has(answer) ? "subscribed" : NO.has(answer) ? "unsubscribed" : "unknown";
};

const IDENTITY_FIELDS = new Set(["email", "work_email", "email_address", "phone", "phone_number", "mobile", "mobile_number", "work_phone_number", "full_name", "name", "first_name", "last_name"]);

/** Whether a form's field name is one `readLeadForm` reads. Used to pick the useful name when a vendor sends several (a type and a label). */
export const isKnownLeadField = (name: string): boolean => IDENTITY_FIELDS.has(key(name)) || isMarketingConsentField(key(name));

export function readLeadForm(answers: readonly LeadAnswer[]): LeadForm {
  const found: { email?: string; phone?: string; full?: string; first?: string; last?: string } = {};
  const states: { email_marketing: ConsentState[]; sms_marketing: ConsentState[] } = { email_marketing: [], sms_marketing: [] };
  let answered = 0;
  for (const { name, values } of answers) {
    const k = key(name);
    const first = text(values[0], 320);
    if (!k || !first) continue;
    answered++;
    if (isMarketingConsentField(k)) {
      // Text mentions a channel only for SMS. Any other opt-in is read as email: SMS needs its own explicit field.
      states[SMS_FIELD.test(k) ? "sms_marketing" : "email_marketing"].push(stateOf(values));
    } else if (k === "email" || k === "work_email" || k === "email_address") found.email ??= email(first);
    else if (k === "phone" || k === "phone_number" || k === "mobile" || k === "mobile_number" || k === "work_phone_number") found.phone ??= text(first, 40);
    else if (k === "full_name" || k === "name") found.full ??= text(first, 200);
    else if (k === "first_name") found.first ??= text(first, 100);
    else if (k === "last_name") found.last ??= text(first, 100);
  }
  const [fromFirst, ...rest] = (found.full ?? "").split(/\s+/).filter(Boolean);
  const firstName = found.first ?? (found.last ? undefined : fromFirst);
  const lastName = found.last ?? (found.first ? undefined : rest.join(" ") || undefined);
  const consent: LeadForm["consent"] = {};
  for (const channel of ["email_marketing", "sms_marketing"] as const) {
    const list = states[channel];
    // An explicit no beats a yes: two answers that disagree grant nothing.
    if (list.includes("unsubscribed")) consent[channel] = "unsubscribed";
    else if (list.includes("subscribed")) consent[channel] = "subscribed";
  }
  const traits: LeadForm["traits"] = {};
  if (found.email) traits.email = found.email;
  if (found.phone) traits.phone = found.phone;
  if (firstName) traits.first_name = firstName.slice(0, 100);
  if (lastName) traits.last_name = lastName.slice(0, 100);
  return { traits, consent, answered };
}

/** The consent states as scalar properties, for the channels the form spoke to. */
export const consentProps = (consent: LeadForm["consent"]): Record<string, ConsentState> => ({
  ...(consent.email_marketing ? { email_marketing_consent: consent.email_marketing } : {}),
  ...(consent.sms_marketing ? { sms_marketing_consent: consent.sms_marketing } : {}),
});
