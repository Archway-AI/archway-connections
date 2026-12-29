// Pure models behind the Decision API inspector, the holdout lift lab and the frequency cap editor. No DOM.

import type {
  DecisionHoldout, FrequencyCapPolicyDto, FrequencyCapRuleDto, FrequencyCapScope, JourneyHoldoutLiftResponse, JourneyLiftQuery, Json, ProfileDecisionInput, ProfileDecisionResponse,
} from "../api-client.ts";
import { formatMinor } from "./order-trace.ts";

export type Tone = "ok" | "warn" | "danger" | "neutral";

const pct = (value: number | null | undefined, digits = 1): string => (value === null || value === undefined || !Number.isFinite(value) ? "—" : `${value.toFixed(digits)}%`);
const signedPct = (value: number | null | undefined): string => (value === null || value === undefined || !Number.isFinite(value) ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(1)}%`);
const pValue = (value: number | null | undefined): string => (value === null || value === undefined || !Number.isFinite(value) ? "—" : value < 0.0001 ? "< 0.0001" : value.toFixed(4));

/** A signed money delta in major units, such as `+1.25 USD`. */
export function signedMinor(value: number | null | undefined, currency: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const magnitude = Math.round(Math.abs(value));
  const text = formatMinor(magnitude, currency);
  if (text === null) return "—";
  return magnitude === 0 ? text : value < 0 ? `-${text}` : `+${text}`;
}

const rangeMinor = (pair: readonly [number, number] | null | undefined, currency: string): string =>
  (pair ? `${signedMinor(pair[0], currency)} to ${signedMinor(pair[1], currency)}` : "—");

// ---- Holdout lift ---------------------------------------------------------------------------------------------------

/** Built-in webhook preview samples for every declarative source connector (tested against the real SDK mappers). */
export const STUDIO_CONNECTOR_SAMPLES: Readonly<Record<string, { readonly payload: Json; readonly topic?: string }>> = {
  stripe: { payload: { id: "evt_sample_1", object: "event", type: "invoice.paid", created: 1767225600, data: { object: { id: "in_sample_1", object: "invoice", currency: "usd", amount_paid: 1200, subscription: "sub_1", customer: "cus_1" } } } },
  hubspot: { payload: [{ eventId: 1, portalId: 9, occurredAt: 1767225600000, objectId: 42, subscriptionType: "contact.creation" }] },
  recharge: { topic: "subscription/created", payload: { subscription: { id: 31, customer_id: 8, status: "ACTIVE", price: "19.99", quantity: 2, currency: "usd", order_interval_unit: "month", order_interval_frequency: "1", updated_at: "2026-01-01T00:00:00Z" } } },
  klaviyo: { payload: { id: "kl_sample_1", topic: "email.unsubscribed", occurred_at: "2026-01-01T00:00:00Z", profile: { id: "kl_p_1", email: "buyer@example.com" } } },
  attentive: { payload: { id: "att_sample_1", type: "sms.opt_out", timestamp: 1767225600000, subscriber: { external_id: "att_s_1", phone: "+14155550100" } } },
  gorgias: { payload: { event: "ticket-created", ticket: { id: 4201, status: "open", channel: "email", created_datetime: "2026-01-01T00:00:00Z", customer: { id: 9, email: "buyer@example.com" }, meta: { order_id: "ORD-1" } } } },
};

export interface LiftArmRow {
  readonly arm: "Treatment" | "Holdout";
  readonly profiles: number; readonly converters: number; readonly conversion: string;
  readonly gross: string; readonly refunds: string; readonly net: string; readonly perUser: string;
}
export interface LiftEstimate {
  readonly label: string; readonly lift: string; readonly relative: string; readonly ci95: string;
  readonly pValue: string; readonly significant: boolean; readonly incremental: string; readonly incrementalCi95: string;
}
export interface HoldoutLiftSummary {
  readonly arms: readonly LiftArmRow[];
  readonly raw: LiftEstimate;
  /** Null when the query asked for no CUPED lookback. */
  readonly cuped: (LiftEstimate & { readonly lookbackDays: number | null; readonly varianceReduction: string; readonly theta: string }) | null;
  readonly sequential: { readonly tone: Tone; readonly badge: string; readonly alwaysValidP: string; readonly eValue: string; readonly confidenceSequence: string; readonly basis: string };
  readonly srm: { readonly tone: Tone; readonly text: string };
  readonly verdict: { readonly tone: Tone; readonly text: string };
  readonly notes: readonly string[];
}

export function summarizeHoldoutLift(report: JourneyHoldoutLiftResponse): HoldoutLiftSummary {
  const c = report.currency;
  const arm = (name: LiftArmRow["arm"], a: JourneyHoldoutLiftResponse["arms"]["treatment"]): LiftArmRow => ({
    arm: name, profiles: a.profiles, converters: a.converters,
    conversion: a.conversion_rate === null ? "—" : pct(a.conversion_rate * 100, 2),
    gross: formatMinor(a.gross_revenue_minor, c) ?? "—", refunds: formatMinor(a.refunds_minor, c) ?? "—",
    net: formatMinor(a.net_revenue_minor, c) ?? "—", perUser: typeof a.net_revenue_per_user_minor === "number"
      ? formatMinor(Math.round(a.net_revenue_per_user_minor), c) ?? "—" : "—",
  });
  const r = report.net_revenue_per_user;
  const raw: LiftEstimate = {
    label: "Raw", lift: signedMinor(r.absolute_lift_minor, c), relative: signedPct(r.relative_lift_pct), ci95: rangeMinor(r.ci95_minor, c),
    pValue: pValue(r.p_value), significant: r.statistically_significant,
    incremental: signedMinor(report.incremental_net_revenue_minor, c), incrementalCi95: rangeMinor(report.incremental_net_revenue_ci95_minor, c),
  };
  const cu = report.cuped;
  const cuped = cu ? {
    label: "CUPED", lift: signedMinor(cu.adjusted_lift_minor, c), relative: signedPct(cu.adjusted_relative_lift_pct), ci95: rangeMinor(cu.adjusted_ci95_minor, c),
    pValue: pValue(cu.p_value), significant: cu.statistically_significant,
    incremental: signedMinor(cu.incremental_net_revenue_minor, c), incrementalCi95: rangeMinor(cu.incremental_net_revenue_ci95_minor, c),
    lookbackDays: cu.lookback_days ?? null, varianceReduction: pct(cu.variance_reduction_pct), theta: Number.isFinite(cu.theta) ? cu.theta.toFixed(4) : "—",
  } : null;

  const srmDetected = report.srm?.detected === true;
  const totalProfiles = report.arms.treatment.profiles + report.arms.holdout.profiles;
  const srm = !report.srm
    ? { tone: "neutral" as const, text: "Sample ratio not checked: the split has no expected holdout share." }
    : report.srm.detected
      ? { tone: "danger" as const, text: `Sample ratio mismatch: holdout is ${pct(report.srm.observed_holdout_share * 100)} of profiles, expected ${pct(report.srm.expected_holdout_share * 100)} (χ² ${report.srm.chi_squared.toFixed(2)}, p ${pValue(report.srm.p_value)}). Assignment is broken, so no lift here can be trusted.` }
      : totalProfiles < 20
        ? { tone: "neutral" as const, text: `Sample ratio not tested yet: needs at least 20 profiles across arms (currently ${totalProfiles}).` }
        : { tone: "ok" as const, text: `Sample ratio healthy: holdout is ${pct(report.srm.observed_holdout_share * 100)} of profiles, expected ${pct(report.srm.expected_holdout_share * 100)} (p ${pValue(report.srm.p_value)}).` };

  const seq = report.sequential;
  const rev = seq?.net_revenue_per_user ?? null;
  const sequential = !seq || !rev
    ? { tone: "neutral" as const, badge: "mSPRT not available", alwaysValidP: "—", eValue: "—", confidenceSequence: "—", basis: "—" }
    : {
      tone: (rev.statistically_significant && !srmDetected ? "ok" : rev.statistically_significant ? "warn" : "neutral") as Tone,
      badge: rev.statistically_significant
        ? (srmDetected ? `mSPRT significant at α=${seq.alpha}, but SRM voids it` : `mSPRT significant at α=${seq.alpha}: safe to stop`)
        : `mSPRT not significant at α=${seq.alpha}: keep collecting`,
      alwaysValidP: pValue(rev.always_valid_p_value),
      // The always-valid p-value is 1 over the largest likelihood ratio seen so far, so its inverse is that e-value.
      eValue: rev.always_valid_p_value > 0 ? (1 / rev.always_valid_p_value).toFixed(2) : "∞",
      confidenceSequence: rangeMinor(rev.confidence_sequence_minor, c),
      basis: seq.revenue_basis === "cuped" ? "CUPED-adjusted revenue" : "raw revenue",
    };

  const primarySignificant = cuped ? cuped.significant : raw.significant;
  const verdict = srmDetected ? { tone: "danger" as const, text: "Not trustworthy: sample ratio mismatch." }
    : report.insufficient_sample ? { tone: "warn" as const, text: `Too few profiles: each arm needs ${report.min_profiles_per_arm}.` }
    : primarySignificant ? { tone: "ok" as const, text: `Significant ${cuped ? "CUPED " : ""}lift in net revenue per user (${cuped ? cuped.lift : raw.lift}).` }
    : { tone: "neutral" as const, text: "No significant lift in net revenue per user yet." };

  const notes: string[] = [];
  const ex = report.excluded_profiles;
  if (ex.suppressed || ex.erased) notes.push(`Left out ${ex.suppressed} suppressed and ${ex.erased} erased profiles.`);
  if (report.split_node_id) notes.push(`Split node ${report.split_node_id}.`);
  notes.push(`Verified purchases less refunds in ${c}, ${report.window_days} days from enrollment, as of ${report.as_of}. Engine: ${report.engine}.`);
  return { arms: [arm("Treatment", report.arms.treatment), arm("Holdout", report.arms.holdout)], raw, cuped, sequential, srm, verdict, notes };
}

export interface LiftForm { readonly currency: string; readonly windowDays: string; readonly cupedLookbackDays: string; readonly expectedHoldoutShare: string; readonly sequentialAlpha: string; readonly splitNodeId: string }
export type LiftQueryResult =
  | { readonly ok: true; readonly query: JourneyLiftQuery }
  | { readonly ok: false; readonly message: string };

/** Checks the lift form against the bounds the server enforces, so a bad value never costs a round trip. Empty optional fields are left out. */
export function liftQueryFromForm(form: LiftForm): LiftQueryResult {
  const currency = form.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { ok: false, message: "Currency is a three-letter ISO code, such as USD." };
  const int = (text: string, min: number, max: number) => {
    const n = Number(text.trim());
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  };
  const windowDays = int(form.windowDays, 1, 365);
  if (windowDays === null) return { ok: false, message: "Window is 1 to 365 days." };
  let cupedLookbackDays: number | undefined;
  if (form.cupedLookbackDays.trim()) {
    const n = int(form.cupedLookbackDays, 1, 365);
    if (n === null) return { ok: false, message: "CUPED lookback is 1 to 365 days, or empty to skip CUPED." };
    cupedLookbackDays = n;
  }
  let expectedHoldoutShare: number | undefined;
  if (form.expectedHoldoutShare.trim()) {
    const n = Number(form.expectedHoldoutShare.trim());
    if (!(n > 0 && n < 1)) return { ok: false, message: "Expected holdout share is between 0 and 1, such as 0.1, or empty to read it from the split." };
    expectedHoldoutShare = n;
  }
  const sequentialAlpha = Number(form.sequentialAlpha.trim());
  if (!(sequentialAlpha >= 0.001 && sequentialAlpha <= 0.25)) return { ok: false, message: "Sequential alpha is 0.001 to 0.25." };
  const splitNodeId = form.splitNodeId.trim();
  if (splitNodeId.length > 128) return { ok: false, message: "Split node id is at most 128 characters." };
  return {
    ok: true,
    query: {
      currency, windowDays, sequentialAlpha,
      ...(cupedLookbackDays !== undefined ? { cupedLookbackDays } : {}),
      ...(expectedHoldoutShare !== undefined ? { expectedHoldoutShare } : {}),
      ...(splitNodeId ? { splitNodeId } : {}),
    },
  };
}

// ---- Frequency caps -------------------------------------------------------------------------------------------------

export const FREQUENCY_CAP_SCOPES: readonly FrequencyCapScope[] = ["all_channels", "email", "sms", "push", "in_app"];
const MAX_WINDOW_SEC = 366 * 86_400;
const RULE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const TIMEZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

export const STARTER_FREQUENCY_CAPS: FrequencyCapPolicyDto = {
  rules: [
    { id: "all-daily", scope: "all_channels", maxSends: 3, windowSec: 86_400 },
    { id: "sms-weekly", scope: "sms", maxSends: 2, windowSec: 604_800 },
  ],
  cooldownSec: { all_channels: 3_600 },
  quietHours: { startHour: 21, endHour: 8, timezone: "America/New_York" },
};

export function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export type FrequencyCapDraftResult =
  | { readonly ok: true; readonly policy: FrequencyCapPolicyDto }
  | { readonly ok: false; readonly errors: readonly string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const unknownKeys = (rec: Record<string, unknown>, allowed: readonly string[]) => Object.keys(rec).filter((k) => !allowed.includes(k));

/**
 * The same structural rules the server's FrequencyCapPolicySchema enforces, with every problem listed instead of the first.
 * `workspaceId` may be present (a loaded policy carries it); the server sets it on save either way.
 */
export function validateFrequencyCapDraft(rawJson: string): FrequencyCapDraftResult {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch (err) {
    return { ok: false, errors: [`Not valid JSON: ${err instanceof Error ? err.message : "syntax error"}`] };
  }
  if (!isRecord(raw)) return { ok: false, errors: ["A policy is a JSON object with a rules array."] };
  const errors: string[] = [];
  for (const k of unknownKeys(raw, ["workspaceId", "rules", "cooldownSec", "quietHours"])) errors.push(`Unknown policy key ${k}.`);
  if (raw.workspaceId !== undefined && typeof raw.workspaceId !== "string") errors.push("workspaceId is a string.");

  if (!Array.isArray(raw.rules)) errors.push("rules is an array (it may be empty).");
  else {
    if (raw.rules.length > 50) errors.push("At most 50 rules.");
    const seen = new Set<string>();
    raw.rules.forEach((rule: unknown, i: number) => {
      const at = `Rule ${i + 1}`;
      if (!isRecord(rule)) return errors.push(`${at} is an object.`);
      for (const k of unknownKeys(rule, ["id", "scope", "maxSends", "windowSec", "allowTransactionalOverride"])) errors.push(`${at}: unknown key ${k}.`);
      if (typeof rule.id !== "string" || !RULE_ID_RE.test(rule.id)) errors.push(`${at}: id is 1 to 64 letters, digits, _ . : or -, starting with a letter or digit.`);
      else if (seen.has(rule.id)) errors.push(`${at}: id ${rule.id} is used twice. Rule ids must be unique.`);
      else seen.add(rule.id);
      if (!FREQUENCY_CAP_SCOPES.includes(rule.scope as FrequencyCapScope)) errors.push(`${at}: scope is one of ${FREQUENCY_CAP_SCOPES.join(", ")}.`);
      if (!isInt(rule.maxSends, 1, 10_000)) errors.push(`${at}: maxSends is a whole number from 1 to 10000.`);
      if (!isInt(rule.windowSec, 1, MAX_WINDOW_SEC)) errors.push(`${at}: windowSec is a whole number of seconds from 1 to ${MAX_WINDOW_SEC}.`);
      if (rule.allowTransactionalOverride !== undefined && typeof rule.allowTransactionalOverride !== "boolean") errors.push(`${at}: allowTransactionalOverride is true or false.`);
      return undefined;
    });
  }

  if (raw.cooldownSec !== undefined) {
    if (!isRecord(raw.cooldownSec)) errors.push("cooldownSec is an object keyed by scope.");
    else {
      for (const [scope, value] of Object.entries(raw.cooldownSec)) {
        if (!FREQUENCY_CAP_SCOPES.includes(scope as FrequencyCapScope)) errors.push(`cooldownSec: unknown scope ${scope}.`);
        else if (value !== undefined && !isInt(value, 1, MAX_WINDOW_SEC)) errors.push(`cooldownSec.${scope} is a whole number of seconds from 1 to ${MAX_WINDOW_SEC}.`);
      }
    }
  }

  if (raw.quietHours !== undefined) {
    const q = raw.quietHours;
    if (!isRecord(q)) errors.push("quietHours is an object with startHour, endHour and timezone.");
    else {
      for (const k of unknownKeys(q, ["startHour", "endHour", "timezone"])) errors.push(`quietHours: unknown key ${k}.`);
      const startOk = isInt(q.startHour, 0, 23);
      const endOk = isInt(q.endHour, 0, 23);
      if (!startOk) errors.push("quietHours.startHour is a whole hour from 0 to 23.");
      if (!endOk) errors.push("quietHours.endHour is a whole hour from 0 to 23.");
      if (startOk && endOk && q.startHour === q.endHour) errors.push("quietHours needs distinct start and end hours.");
      if (typeof q.timezone !== "string" || q.timezone.length > 64 || !TIMEZONE_RE.test(q.timezone) || !isTimeZone(q.timezone)) {
        errors.push(`quietHours.timezone is an IANA timezone, such as Europe/Berlin${typeof q.timezone === "string" ? ` (got ${q.timezone})` : ""}.`);
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, policy: raw as unknown as FrequencyCapPolicyDto };
}

/** One line per rule, cooldown and quiet window, for the editor's read-back. */
export function describeFrequencyCaps(policy: FrequencyCapPolicyDto): string[] {
  const span = (sec: number) => (sec % 86_400 === 0 ? `${sec / 86_400}d` : sec % 3_600 === 0 ? `${sec / 3_600}h` : sec % 60 === 0 ? `${sec / 60}m` : `${sec}s`);
  const scope = (s: FrequencyCapScope) => (s === "all_channels" ? "all channels" : s);
  const lines = policy.rules.map((r: FrequencyCapRuleDto) =>
    `${r.id}: at most ${r.maxSends} ${scope(r.scope)} send${r.maxSends === 1 ? "" : "s"} per ${span(r.windowSec)}${r.allowTransactionalOverride ? " (transactional sends exempt)" : ""}`);
  for (const [s, sec] of Object.entries(policy.cooldownSec ?? {})) if (typeof sec === "number") lines.push(`cooldown: ${span(sec)} after the last ${scope(s as FrequencyCapScope)} send`);
  const q = policy.quietHours;
  if (q) lines.push(`quiet hours: ${String(q.startHour).padStart(2, "0")}:00 to ${String(q.endHour).padStart(2, "0")}:00 ${q.timezone}`);
  return lines;
}

// ---- Profile Decision API -------------------------------------------------------------------------------------------

/** What the operator types into. `user_id` is the customer id the SDK sends as `userId`. */
export const DECISION_LOOKUPS = ["profile_id", "user_id", "email", "phone"] as const;
export type DecisionLookup = typeof DECISION_LOOKUPS[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DecisionRequestResult = { readonly ok: true; readonly input: ProfileDecisionInput } | { readonly ok: false; readonly message: string };

/** Builds the request body the strict decision route accepts. The value goes only into this body, never into a URL or storage. */
export function decisionRequest(lookup: DecisionLookup, rawValue: string, opts: { readonly bypassCache: boolean }): DecisionRequestResult {
  const value = rawValue.trim();
  if (!value) return { ok: false, message: "Enter an identifier to look up." };
  const bypass = opts.bypassCache ? { bypass_cache: true } : {};
  switch (lookup) {
    case "profile_id":
      return UUID_RE.test(value) ? { ok: true, input: { profile_id: value, ...bypass } } : { ok: false, message: "A profile id is a UUID." };
    case "user_id":
      return value.length <= 128 ? { ok: true, input: { customer_id: value, ...bypass } } : { ok: false, message: "A user id is at most 128 characters." };
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 320 ? { ok: true, input: { email: value, ...bypass } } : { ok: false, message: "That is not an email address." };
    case "phone":
      return value.length >= 7 && value.length <= 40 ? { ok: true, input: { phone: value, ...bypass } } : { ok: false, message: "A phone number is 7 to 40 characters." };
  }
}

export type DecisionStatus = "resolved" | "not_found" | "erased" | "suppressed";

export interface DecisionSummary {
  readonly status: DecisionStatus; readonly statusTone: Tone; readonly statusText: string;
  readonly cache: "HIT" | "MISS"; readonly cacheTone: Tone;
  readonly profileId: string | null;
  /** The identity type that matched. The value is left out: for email and phone it is a hash, and it adds nothing for an operator. */
  readonly matchedBy: string | null;
  readonly asOf: string;
  readonly audienceCount: number;
  readonly audiences: readonly { readonly id: string; readonly name: string }[];
  readonly holdouts: readonly (DecisionHoldout & { readonly label: string })[];
  readonly consent: readonly { readonly channel: string; readonly status: string; readonly tone: Tone }[];
  readonly traits: Readonly<Record<string, unknown>>;
  readonly scores: Readonly<Record<string, unknown>>;
}

const consentTone = (status: string): Tone => (status === "subscribed" ? "ok" : status === "suppressed" ? "danger" : status === "unsubscribed" ? "warn" : "neutral");

/**
 * A resolved profile with any suppressed channel reads as `suppressed`: the decision is real, but sends to that channel stop.
 * Missing and erased answers are never cached, so they always read MISS.
 */
export function formatDecisionSummary(decision: ProfileDecisionResponse): DecisionSummary {
  const cache = decision.status === "resolved" && decision.cache.hit ? "HIT" : "MISS";
  const base = { cache, cacheTone: (cache === "HIT" ? "ok" : "neutral") as Tone, asOf: decision.as_of, audienceCount: 0, audiences: [], holdouts: [], consent: [], traits: {}, scores: {} } as const;
  if (decision.status === "not_found") {
    return { ...base, status: "not_found", statusTone: "neutral", statusText: "No profile matches this identifier.", profileId: null, matchedBy: null };
  }
  if (decision.status === "erased") {
    return { ...base, status: "erased", statusTone: "danger", statusText: "This person was erased. Nothing about them is returned.", profileId: decision.profile_id, matchedBy: null };
  }
  const consent = Object.entries(decision.consent ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([channel, status]) => ({ channel, status, tone: consentTone(status) }));
  const suppressed = consent.filter((c) => c.status === "suppressed").map((c) => c.channel);
  const audiences = (decision.audiences ?? []).map((a) => ({ id: a.audience_id, name: a.name ?? a.audience_id }));
  return {
    ...base,
    status: suppressed.length ? "suppressed" : "resolved",
    statusTone: suppressed.length ? "warn" : "ok",
    statusText: suppressed.length ? `Resolved, but suppressed on ${suppressed.join(", ")}.` : "Resolved.",
    profileId: decision.profile_id,
    matchedBy: decision.matched_by.id_type,
    audienceCount: audiences.length,
    audiences,
    holdouts: (decision.holdouts ?? []).map((h) => ({ ...h, label: `${h.is_holdout ? "holdout" : "treatment"} · ${h.arm}` })),
    consent,
    traits: decision.traits ?? {},
    scores: decision.scores ?? {},
  };
}
