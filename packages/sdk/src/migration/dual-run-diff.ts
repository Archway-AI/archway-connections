// Live dual-run diff: join the incumbent and Archway copies of each event and measure every gap between them.
// Pure and deterministic. The diff holds counts, ppm, event names, property key paths and codes only:
// never an identifier, a hash, an order ID or a property value.
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJsonV1 } from "../config-v1.ts";
import { ParitySampleEventSchema } from "./parity-report.ts";
import type { IdentifierCause, ParityFinding, ParityVerdict } from "./parity-report.ts";
import { canonicalEventName, compareCodePoints } from "./types.ts";
import type { MigrationIncumbent } from "./types.ts";

export type DualRunPropertyValue =
  | string | number | boolean | null | readonly DualRunPropertyValue[] | { readonly [key: string]: DualRunPropertyValue };

const PropertyKey = z.string().min(1).max(128);
const PropertyScalar = z.union([z.string().max(4_096), z.number(), z.boolean(), z.null()]);
const MAX_PROPERTY_DEPTH = 4;
const MAX_PROPERTY_KEYS = 200;

function propertyRecord(value: z.ZodType<DualRunPropertyValue>) {
  return z.record(PropertyKey, value).refine((r) => Object.keys(r).length <= MAX_PROPERTY_KEYS, `at most ${MAX_PROPERTY_KEYS} keys per object`);
}

function propertyValue(depth: number): z.ZodType<DualRunPropertyValue> {
  if (depth === 0) return PropertyScalar;
  const inner = propertyValue(depth - 1);
  return z.union([PropertyScalar, z.array(inner).max(100), propertyRecord(inner)]);
}

/** Event properties: string keys, JSON values, at most four levels deep and 200 keys per object. */
export const DualRunPropertiesSchema = propertyRecord(propertyValue(MAX_PROPERTY_DEPTH - 1));

const IsoDateTime = z.iso.datetime({ offset: true });

export const DualRunEventSchema = ParitySampleEventSchema.extend({
  occurred_at: IsoDateTime.optional(),
  /** When this pipeline received the event. Latency skew compares the two copies' `received_at`. */
  received_at: IsoDateTime.optional(),
  destination: z.string().min(1).max(256).optional(),
  properties: DualRunPropertiesSchema.optional(),
});

const EventList = z.array(DualRunEventSchema).max(100_000);
/** A list of events, or `{ events: [...] }` like the shadow parity sample. */
export const DualRunStreamSchema = z.union([EventList, z.strictObject({ events: EventList })]);

const Ppm = z.number().int().min(0).max(1_000_000);

export const DualRunDiffOptionsSchema = z.strictObject({
  incumbent: z.enum(["segment", "rudderstack", "elevar"]).optional(),
  /** Per event name: (Archway delivered + intentional privacy blocks - incumbent) / incumbent. */
  maxCountDriftPpm: Ppm.default(5_000),
  /** Per kind and currency: |Archway minor - incumbent minor| / incumbent minor. */
  maxRevenueDriftPpm: Ppm.default(1_000),
  /** Unexplained missing events, extra events and failed deliveries, each over its stream size. */
  maxMissingRatePpm: Ppm.default(2_000),
  /** p95 of |Archway received_at - incumbent received_at| on joined events. */
  maxLatencySkewMs: z.number().int().min(0).max(86_400_000).default(60_000),
  /** Per (event name, property key): drifting joined events / joined events carrying the key. */
  maxPropertyDriftRatePpm: Ppm.default(10_000),
  maxSampleDiffs: z.number().int().min(0).max(100).default(25),
});

export type DualRunEvent = z.input<typeof DualRunEventSchema>;
export type DualRunStream = z.input<typeof DualRunStreamSchema>;
export type DualRunDiffOptions = z.input<typeof DualRunDiffOptionsSchema>;
type Options = z.output<typeof DualRunDiffOptionsSchema>;
type Parsed = z.output<typeof DualRunEventSchema>;

export type DualRunSummary = {
  readonly incumbent_events: number;
  readonly archway_events: number;
  readonly joined_by_event_id: number;
  readonly joined_by_order_id: number;
  readonly missing_in_archway: number;
  readonly extra_in_archway: number;
  readonly intentional_privacy_blocks: number;
  readonly unexplained_missing_ppm: number;
};

export type DualRunDelivery = {
  readonly delivered: number;
  readonly failed: number;
  readonly skipped: number;
  readonly blocked_consent: number;
  readonly status_missing: number;
  readonly error_rate_ppm: number;
};

export type DualRunEventDelta = {
  readonly event_name: string;
  readonly incumbent: number;
  readonly archway_delivered: number;
  readonly joined: number;
  readonly missing_in_archway: number;
  readonly extra_in_archway: number;
  readonly intentional_privacy_blocks: number;
  readonly unexplained_delta: number;
  readonly count_drift_ppm: number;
};

export type DualRunRevenueCause = "tax" | "shipping" | "tax_and_shipping" | "refund_amount" | "missing_in_archway" | "missing_in_incumbent" | "unexplained";

type MinorTotals = { readonly incumbent_minor: number; readonly archway_minor: number; readonly delta_minor: number };

export type DualRunRevenueDelta = MinorTotals & {
  readonly kind: "purchase" | "refund";
  readonly currency: string;
  readonly orders_compared: number;
  readonly drift_ppm: number;
  readonly tax: MinorTotals;
  readonly shipping: MinorTotals;
  readonly discrepancies: readonly { readonly cause: DualRunRevenueCause; readonly orders: number; readonly delta_minor: number }[];
};

export type DualRunIdentifierParity = {
  readonly input: string;
  readonly incumbent_present: number;
  readonly archway_present: number;
  readonly dropped_by_archway: number;
  readonly compared: number;
  readonly matched: number;
  readonly match_rate_ppm: number | null;
  readonly mismatch_causes: readonly { readonly cause: IdentifierCause; readonly count: number }[];
};

export type DualRunConsentDivergence = {
  readonly archway_blocked: number;
  readonly intentional_privacy_blocks: number;
  readonly blocked_despite_grant: number;
  readonly consent_signal_lost: number;
  readonly delivered_despite_incumbent_denial: number;
  readonly scope_mismatch: number;
  /** blocked_despite_grant + consent_signal_lost + delivered_despite_incumbent_denial. */
  readonly violations: number;
};

export type PropertyDriftCategory = "missing_in_archway" | "extra_in_archway" | "type_mismatch" | "value_mismatch";

export type DualRunPropertyDrift = {
  readonly event_name: string;
  readonly property_key: string;
  readonly compared: number;
  readonly missing_in_archway: number;
  readonly extra_in_archway: number;
  readonly type_mismatch: number;
  readonly value_mismatch: number;
  readonly drift_rate_ppm: number;
};

export type DualRunLatencySkew = {
  readonly compared: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly max: number | null;
  readonly breaches: number;
};

export type SampleDiffKind =
  | "consent_violation" | "missing_in_archway" | "revenue_drift" | "identifier_mismatch" | "extra_in_archway" | "property_drift" | "latency_breach";

export type DualRunSampleDiff = {
  readonly event_name: string;
  readonly kind: SampleDiffKind;
  readonly cause: string;
  readonly numeric_delta: number | null;
  readonly count: number;
};

export type AutoRollbackMetric = "delivery_error_rate_ppm" | "revenue_drift_ppm" | "missing_event_ppm" | "consent_gate_violations";

export type AutoRollbackTrigger = {
  readonly metric: AutoRollbackMetric;
  readonly comparator: "gt";
  readonly threshold: number;
  /** What the dual run measured. A live value above `threshold` rolls the cutover back. */
  readonly observed: number;
  readonly unit: "ppm" | "count";
};

export type DualRunThresholds = Omit<Options, "incumbent" | "maxSampleDiffs">;

export type DualRunParityDiff = {
  /** SHA-256 of the canonical diff body. The cutover synthesizer re-checks it. */
  readonly diff_sha256: string;
  readonly verdict: ParityVerdict;
  readonly readiness_score_0_100: number;
  readonly incumbent: MigrationIncumbent | null;
  readonly thresholds: DualRunThresholds;
  readonly summary: DualRunSummary;
  readonly delivery: DualRunDelivery;
  readonly event_deltas: readonly DualRunEventDelta[];
  readonly revenue_deltas: readonly DualRunRevenueDelta[];
  readonly identifier_parity: readonly DualRunIdentifierParity[];
  readonly consent_divergence: DualRunConsentDivergence;
  readonly property_drifts: readonly DualRunPropertyDrift[];
  /** Drifting (event name, key) rows left out past the first MAX_PROPERTY_DRIFT_ROWS. */
  readonly property_drifts_truncated: number;
  readonly latency_skew_ms: DualRunLatencySkew;
  readonly sample_diffs: readonly DualRunSampleDiff[];
  readonly blockers: readonly ParityFinding[];
  readonly reviews: readonly ParityFinding[];
  readonly auto_rollback_triggers: readonly AutoRollbackTrigger[];
};

export const MAX_PROPERTY_DRIFT_ROWS = 500;

const PURCHASE_NAMES = new Set(["purchase", "purchase_observed", "order_completed"]);
const REFUND_NAMES = new Set(["refund", "order_refunded"]);
const SAMPLE_KIND_ORDER: readonly SampleDiffKind[] = [
  "consent_violation", "missing_in_archway", "revenue_drift", "identifier_mismatch", "extra_in_archway", "property_drift", "latency_breach",
];

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const ppm = (delta: number, base: number): number => (base === 0 ? (delta === 0 ? 0 : 1_000_000) : Math.round((Math.abs(delta) * 1_000_000) / base));

/** One event with its canonical name and the bucket it is counted under (all purchase names count as "purchase"). */
type Ev = { readonly e: Parsed; readonly name: string };

function bucketOf(e: Parsed): string {
  const name = canonicalEventName(e.event_name, { server: e.source === "server" }) ?? e.event_name.trim();
  return PURCHASE_NAMES.has(name) ? "purchase" : REFUND_NAMES.has(name) ? "refund" : name;
}

// Identifier hashing and mismatch causes follow parity-report.ts so both reports classify a pair the same way.
function gmailCanonical(email: string): string {
  const lower = email.trim().toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at < 1) return lower;
  const domain = lower.slice(at + 1);
  if (domain !== "gmail.com" && domain !== "googlemail.com") return lower;
  return `${lower.slice(0, at).split("+")[0]!.replaceAll(".", "")}@${domain}`;
}

type IdentifierValue = { hash: string; raw?: string };

function emailValue(e: Parsed): IdentifierValue | undefined {
  const ids = e.identifiers;
  if (ids?.email_sha256) return { hash: ids.email_sha256.toLowerCase(), ...(ids.email ? { raw: ids.email } : {}) };
  if (ids?.email) return { hash: sha256(ids.email.trim().toLowerCase()), raw: ids.email };
  return undefined;
}

function phoneValue(e: Parsed): IdentifierValue | undefined {
  const ids = e.identifiers;
  if (ids?.phone_sha256) return { hash: ids.phone_sha256.toLowerCase(), ...(ids.phone ? { raw: ids.phone } : {}) };
  if (ids?.phone) return { hash: sha256(ids.phone.replace(/[^\d+]/g, "")), raw: ids.phone };
  return undefined;
}

function emailCause(a: IdentifierValue, b: IdentifierValue): IdentifierCause {
  const raw = a.raw ?? b.raw;
  if (!raw) return "unexplained";
  const pair = new Set([a.hash, b.hash]);
  const basic = sha256(raw.trim().toLowerCase());
  if (pair.has(basic) && pair.has(sha256(gmailCanonical(raw)))) return "gmail_dot_plus_normalization";
  if (pair.has(basic) && (pair.has(sha256(raw)) || pair.has(sha256(raw.trim())))) return "case_or_whitespace";
  return "unexplained";
}

function phoneCause(a: IdentifierValue, b: IdentifierValue): IdentifierCause {
  const raw = a.raw ?? b.raw;
  if (!raw) return "unexplained";
  const digits = raw.replace(/\D/g, "");
  const pair = new Set([a.hash, b.hash]);
  return pair.has(sha256(digits)) && pair.has(sha256(`+${digits}`)) ? "phone_e164_format" : "unexplained";
}

/** A key segment that looks like an email, a phone number or a hash is replaced so a key path cannot carry PII. */
function safeKeySegment(key: string): string {
  return /@|\d{7,}|[a-fA-F0-9]{32,}/.test(key) ? "[redacted]" : key;
}

function isRecord(value: DualRunPropertyValue | undefined): value is { readonly [key: string]: DualRunPropertyValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function flattenProperties(record: { readonly [key: string]: DualRunPropertyValue }, prefix: string, out: Map<string, DualRunPropertyValue>): void {
  for (const key of Object.keys(record).sort(compareCodePoints)) {
    const path = prefix ? `${prefix}.${safeKeySegment(key)}` : safeKeySegment(key);
    const value = record[key]!;
    if (isRecord(value) && Object.keys(value).length > 0) flattenProperties(value, path, out);
    else out.set(path, value);
  }
}

function propertyType(value: DualRunPropertyValue): string {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

/** Nearest-rank percentile of an ascending list. */
function percentile(sorted: readonly number[], p: number): number | null {
  return sorted.length === 0 ? null : sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

function queueMap(events: readonly Ev[], keyOf: (ev: Ev) => string | undefined): Map<string, Ev[]> {
  const out = new Map<string, Ev[]>();
  for (const ev of events) {
    const key = keyOf(ev);
    if (key === undefined) continue;
    const queue = out.get(key) ?? [];
    queue.push(ev);
    out.set(key, queue);
  }
  return out;
}

const orderKey = (ev: Ev): string | undefined =>
  ev.e.order_id && (ev.name === "purchase" || ev.name === "refund") ? `${ev.name}\u0000${ev.e.order_id}` : undefined;

type OrderAmounts = { amount: number; tax: number; shipping: number };

function orderTotals(events: readonly Ev[], kind: "purchase" | "refund"): Map<string, Map<string, OrderAmounts>> {
  const out = new Map<string, Map<string, OrderAmounts>>();
  for (const { e, name } of events) {
    const amount = kind === "purchase" ? e.revenue_minor : e.refund_minor ?? e.revenue_minor;
    if (name !== kind || !e.order_id || !e.currency || amount === undefined) continue;
    const orders = out.get(e.currency) ?? new Map<string, OrderAmounts>();
    const prev = orders.get(e.order_id);
    // A purchase is one sale per order; repeated copies are deduplicated. Refunds on one order add up.
    if (kind === "purchase" && prev) continue;
    orders.set(e.order_id, {
      amount: (prev?.amount ?? 0) + amount,
      tax: Math.max(prev?.tax ?? 0, e.tax_minor ?? 0),
      shipping: Math.max(prev?.shipping ?? 0, e.shipping_minor ?? 0),
    });
    out.set(e.currency, orders);
  }
  return out;
}

const totals = (incumbent: number, archway: number): MinorTotals => ({ incumbent_minor: incumbent, archway_minor: archway, delta_minor: archway - incumbent });

function revenueDeltas(kind: "purchase" | "refund", inc: readonly Ev[], arch: readonly Ev[], sample: (d: Omit<DualRunSampleDiff, "count">) => void): DualRunRevenueDelta[] {
  const incTotals = orderTotals(inc, kind);
  const archTotals = orderTotals(arch, kind);
  const rows: DualRunRevenueDelta[] = [];
  for (const currency of [...new Set([...incTotals.keys(), ...archTotals.keys()])].sort(compareCodePoints)) {
    const i = incTotals.get(currency) ?? new Map<string, OrderAmounts>();
    const a = archTotals.get(currency) ?? new Map<string, OrderAmounts>();
    const causes = new Map<DualRunRevenueCause, { orders: number; delta_minor: number }>();
    const sum = { inc: 0, arch: 0, incTax: 0, archTax: 0, incShip: 0, archShip: 0 };
    const orderIds = new Set([...i.keys(), ...a.keys()]);
    for (const id of orderIds) {
      const io = i.get(id);
      const ao = a.get(id);
      sum.inc += io?.amount ?? 0;
      sum.arch += ao?.amount ?? 0;
      sum.incTax += io?.tax ?? 0;
      sum.archTax += ao?.tax ?? 0;
      sum.incShip += io?.shipping ?? 0;
      sum.archShip += ao?.shipping ?? 0;
      const delta = (ao?.amount ?? 0) - (io?.amount ?? 0);
      if (delta === 0) continue;
      const tax = Math.max(io?.tax ?? 0, ao?.tax ?? 0);
      const shipping = Math.max(io?.shipping ?? 0, ao?.shipping ?? 0);
      const gap = Math.abs(delta);
      const cause: DualRunRevenueCause = !ao ? "missing_in_archway" : !io ? "missing_in_incumbent"
        : kind === "refund" ? "refund_amount"
        : tax > 0 && gap === tax ? "tax"
        : shipping > 0 && gap === shipping ? "shipping"
        : tax + shipping > 0 && gap === tax + shipping ? "tax_and_shipping"
        : "unexplained";
      const entry = causes.get(cause) ?? { orders: 0, delta_minor: 0 };
      causes.set(cause, { orders: entry.orders + 1, delta_minor: entry.delta_minor + delta });
      sample({ event_name: kind, kind: "revenue_drift", cause, numeric_delta: delta });
    }
    rows.push({
      kind, currency, orders_compared: orderIds.size, ...totals(sum.inc, sum.arch), drift_ppm: ppm(sum.arch - sum.inc, sum.inc),
      tax: totals(sum.incTax, sum.archTax), shipping: totals(sum.incShip, sum.archShip),
      discrepancies: [...causes].map(([cause, v]) => ({ cause, ...v })).sort((x, y) => compareCodePoints(x.cause, y.cause)),
    });
  }
  return rows;
}

function parseStream(raw: unknown): { ok: true; events: Parsed[] } | { ok: false; issues: number } {
  const parsed = DualRunStreamSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.length };
  return { ok: true, events: Array.isArray(parsed.data) ? parsed.data : parsed.data.events };
}

function readinessScore(verdict: ParityVerdict, joined: number, incumbent: number, archway: number, blockers: number, reviews: number): number {
  const base = Math.max(incumbent, archway) === 0 ? 0 : Math.round((joined * 100) / Math.max(incumbent, archway));
  const score = Math.min(100, Math.max(0, base - 25 * blockers - 5 * reviews));
  return verdict === "blocked" ? Math.min(score, 49) : verdict === "review_required" ? Math.min(score, 89) : score;
}

/**
 * Joins live incumbent and Archway event streams (by `event_id`, then by order ID and canonical purchase or refund
 * name) and returns event, revenue, identifier, consent, property and latency deltas, a verdict, and the
 * thresholds that should roll a cutover back. Streams are validated here; options are validated and throw.
 */
export function diffDualRunEvents(incumbentStream: unknown, archwayStream: unknown, options: DualRunDiffOptions = {}): DualRunParityDiff {
  const opts = DualRunDiffOptionsSchema.parse(options);
  const blockers: ParityFinding[] = [];
  const reviews: ParityFinding[] = [];
  const add = (f: ParityFinding) => (f.severity === "blocker" ? blockers : reviews).push(f);
  const samples = new Map<string, DualRunSampleDiff>();
  const sample = (d: Omit<DualRunSampleDiff, "count">) => {
    const key = canonicalJsonV1(d);
    samples.set(key, { ...d, count: (samples.get(key)?.count ?? 0) + 1 });
  };

  const sides = [["incumbent", parseStream(incumbentStream)], ["archway", parseStream(archwayStream)]] as const;
  for (const [side, parsed] of sides) {
    if (!parsed.ok) add({ code: "invalid_stream", severity: "blocker", subject: side, count: parsed.issues, detail: `The ${side} stream does not match the dual-run event schema.` });
  }
  const toEvs = (p: (typeof sides)[number][1]): Ev[] => (p.ok ? p.events.map((e) => ({ e, name: bucketOf(e) })) : []);
  const inc = toEvs(sides[0][1]);
  const arch = toEvs(sides[1][1]);

  // Join: event_id first, then (canonical purchase/refund name, order_id) for copies whose event_id differs.
  const partner = new Map<Ev, Ev>();
  const via = new Map<Ev, "event_id" | "order_id">();
  const join = (incEvents: readonly Ev[], archEvents: readonly Ev[], keyOf: (ev: Ev) => string | undefined, how: "event_id" | "order_id") => {
    const queues = queueMap(incEvents, keyOf);
    for (const a of archEvents) {
      const key = keyOf(a);
      const match = key === undefined ? undefined : queues.get(key)?.shift();
      if (!match) continue;
      partner.set(a, match);
      partner.set(match, a);
      via.set(a, how);
    }
  };
  join(inc, arch, (ev) => (ev.e.event_id ? `id:${ev.e.event_id}` : undefined), "event_id");
  join(inc.filter((ev) => !partner.has(ev)), arch.filter((ev) => !partner.has(ev)), orderKey, "order_id");
  const pairs = arch.filter((a) => partner.has(a)).map((a) => ({ inc: partner.get(a)!, arch: a }));
  const missing = inc.filter((ev) => !partner.has(ev));
  const extra = arch.filter((ev) => !partner.has(ev));

  // Consent: intentional privacy blocks are set apart; gate bugs and conflicts are violations.
  const consent = { archway_blocked: 0, intentional_privacy_blocks: 0, blocked_despite_grant: 0, consent_signal_lost: 0, delivered_despite_incumbent_denial: 0, scope_mismatch: 0 };
  const intentional = new Set<Ev>();
  const intentionalByName = new Map<string, number>();
  const markIntentional = (ev: Ev) => {
    consent.intentional_privacy_blocks++;
    intentional.add(ev);
    intentionalByName.set(ev.name, (intentionalByName.get(ev.name) ?? 0) + 1);
  };
  const delivery = { delivered: 0, failed: 0, skipped: 0, blocked_consent: 0, status_missing: 0 };
  for (const a of arch) {
    const status = a.e.delivery_status;
    if (status === "delivered") delivery.delivered++;
    else if (status === "failed") delivery.failed++;
    else if (status === "skipped") delivery.skipped++;
    else if (status === "blocked_consent") delivery.blocked_consent++;
    else delivery.status_missing++;
    const match = partner.get(a);
    if (status === "blocked_consent") {
      consent.archway_blocked++;
      if (a.e.consent_scope === "marketing") {
        consent.blocked_despite_grant++;
        sample({ event_name: a.name, kind: "consent_violation", cause: "blocked_despite_grant", numeric_delta: null });
      } else if (match?.e.consent_scope === "marketing") {
        consent.consent_signal_lost++;
        sample({ event_name: a.name, kind: "consent_violation", cause: "consent_signal_lost", numeric_delta: null });
      } else {
        markIntentional(a);
        if (match) intentional.add(match);
      }
    } else if ((a.e.consent_scope === "denied" || match?.e.consent_scope === "denied") && (status === "delivered" || status === undefined)) {
      consent.delivered_despite_incumbent_denial++;
      sample({
        event_name: a.name,
        kind: "consent_violation",
        cause: a.e.consent_scope === "denied" && match?.e.consent_scope !== "denied" ? "delivered_despite_archway_denial" : "delivered_despite_incumbent_denial",
        numeric_delta: null,
      });
    }
    if (match && match.e.consent_scope && a.e.consent_scope && match.e.consent_scope !== a.e.consent_scope) consent.scope_mismatch++;
  }
  // An incumbent event Archway never emitted because the visitor denied consent is a privacy block, not a loss.
  for (const ev of missing) {
    if (ev.e.consent_scope === "denied") markIntentional(ev);
    sample({ event_name: ev.name, kind: "missing_in_archway", cause: ev.e.consent_scope === "denied" ? "consent_denied" : "unjoined", numeric_delta: null });
  }
  for (const ev of extra) sample({ event_name: ev.name, kind: "extra_in_archway", cause: "unjoined", numeric_delta: null });
  const violations = consent.blocked_despite_grant + consent.consent_signal_lost + consent.delivered_despite_incumbent_denial;
  if (consent.blocked_despite_grant > 0) {
    add({ code: "consent_gate_blocked_granted_events", severity: "blocker", count: consent.blocked_despite_grant, detail: "Archway blocked events that carry a marketing grant. This is a bug in collection or routing, not a privacy choice." });
  }
  if (consent.consent_signal_lost > 0) {
    add({ code: "consent_signal_lost", severity: "blocker", count: consent.consent_signal_lost, detail: "The incumbent saw a marketing grant that Archway did not receive. Map the consent categories in the collector before cutover." });
  }
  if (consent.delivered_despite_incumbent_denial > 0) {
    add({ code: "consent_conflict", severity: "blocker", count: consent.delivered_despite_incumbent_denial, detail: "Archway delivered events marked as denied. Reconcile the consent gate and consent source before cutover." });
  }
  if (consent.scope_mismatch > 0) {
    add({ code: "consent_scope_mismatch", severity: "review", count: consent.scope_mismatch, detail: "Joined events carry a different consent scope on each side. Confirm both pipelines read the same consent source." });
  }

  // Coverage.
  const missingDenied = missing.filter((ev) => intentional.has(ev)).length;
  const unexplainedMissingPpm = ppm(missing.length - missingDenied, inc.length);
  const errorRatePpm = ppm(delivery.failed, arch.length);
  if (!blockers.some((b) => b.code === "invalid_stream")) {
    if (inc.length === 0 || arch.length === 0) {
      add({ code: "empty_stream", severity: "blocker", count: 0, detail: "Both the incumbent and the Archway stream must contain at least one event." });
    } else if (pairs.length === 0) {
      add({ code: "no_joined_events", severity: "blocker", count: inc.length, detail: "No event joined by event_id or order ID. Parity cannot be proven." });
    }
  }
  if (inc.length > 0 && unexplainedMissingPpm > opts.maxMissingRatePpm) {
    add({ code: "missing_events", severity: "blocker", count: missing.length - missingDenied, detail: `Archway is missing ${unexplainedMissingPpm} ppm of incumbent events for no privacy reason (limit ${opts.maxMissingRatePpm} ppm).` });
  }
  if (arch.length > 0 && ppm(extra.length, arch.length) > opts.maxMissingRatePpm) {
    add({ code: "extra_events", severity: "review", count: extra.length, detail: "Archway emitted events the incumbent did not. Check for duplicates or new tracking." });
  }
  if (delivery.failed > 0) {
    add({ code: "archway_delivery_failures", severity: errorRatePpm > opts.maxMissingRatePpm ? "blocker" : "review", count: delivery.failed, detail: `Archway failed ${errorRatePpm} ppm of deliveries (limit ${opts.maxMissingRatePpm} ppm).` });
  }
  if (delivery.skipped > 0) {
    add({ code: "archway_delivery_skipped", severity: "review", count: delivery.skipped, detail: "Archway skipped deliveries. Confirm destination filters, money settings and event mappings." });
  }
  if (delivery.status_missing > 0) {
    add({ code: "archway_delivery_status_missing", severity: "review", count: delivery.status_missing, detail: "Archway events omitted delivery_status, so failed or skipped deliveries cannot be told apart from delivered ones." });
  }

  // Event counts per canonical name.
  const deltas = new Map<string, { incumbent: number; archway: number; joined: number; missing: number; extra: number }>();
  const delta = (name: string) => {
    const d = deltas.get(name) ?? { incumbent: 0, archway: 0, joined: 0, missing: 0, extra: 0 };
    deltas.set(name, d);
    return d;
  };
  for (const ev of inc) delta(ev.name).incumbent++;
  for (const ev of arch) {
    const s = ev.e.delivery_status;
    if (s !== "blocked_consent" && s !== "failed" && s !== "skipped") delta(ev.name).archway++;
  }
  for (const p of pairs) delta(p.arch.name).joined++;
  for (const ev of missing) delta(ev.name).missing++;
  for (const ev of extra) delta(ev.name).extra++;
  const event_deltas: DualRunEventDelta[] = [...deltas.keys()].sort(compareCodePoints).map((name) => {
    const d = deltas.get(name)!;
    const blocked = intentionalByName.get(name) ?? 0;
    const unexplained = d.archway + blocked - d.incumbent;
    return {
      event_name: name, incumbent: d.incumbent, archway_delivered: d.archway, joined: d.joined, missing_in_archway: d.missing,
      extra_in_archway: d.extra, intentional_privacy_blocks: blocked, unexplained_delta: unexplained, count_drift_ppm: ppm(unexplained, d.incumbent),
    };
  });
  for (const row of event_deltas) {
    if (row.incumbent > 0 && row.archway_delivered === 0 && row.intentional_privacy_blocks === 0) {
      add({ code: "missing_event_type", severity: "blocker", subject: row.event_name, count: row.incumbent, detail: `Archway delivered no "${row.event_name}" events. Check the collector, tracking plan and destination filters.` });
    } else if (row.count_drift_ppm > opts.maxCountDriftPpm) {
      add({ code: "event_count_drift", severity: "review", subject: row.event_name, count: row.unexplained_delta, detail: `"${row.event_name}" counts drift by ${row.count_drift_ppm} ppm after intentional privacy blocks (limit ${opts.maxCountDriftPpm} ppm).` });
    }
  }

  // Money in minor units. Events Archway withheld for privacy are left out on both sides.
  const incMoney = inc.filter((ev) => !intentional.has(ev));
  const archMoney = arch.filter((ev) => ev.e.delivery_status !== "blocked_consent" && ev.e.delivery_status !== "failed" && ev.e.delivery_status !== "skipped");
  const revenue_deltas = [...revenueDeltas("purchase", incMoney, archMoney, sample), ...revenueDeltas("refund", incMoney, archMoney, sample)];
  for (const row of revenue_deltas) {
    const orders = row.discrepancies.reduce((n, d) => n + d.orders, 0);
    if (row.drift_ppm > opts.maxRevenueDriftPpm) {
      const causes = row.discrepancies.map((d) => d.cause);
      const basisOnly = row.kind === "purchase" && causes.length > 0 && causes.every((c) => c === "tax" || c === "shipping" || c === "tax_and_shipping");
      if (basisOnly) {
        add({ code: "revenue_basis_mismatch", severity: "review", subject: row.currency, count: orders, detail: `Purchase totals differ by ${causes.join(", ")} only. The incumbent used a different amount basis; set config.money.purchase to match.` });
      } else {
        add({ code: row.kind === "refund" ? "refund_drift" : "revenue_drift", severity: "blocker", subject: row.currency, count: orders, detail: `${row.kind === "refund" ? "Refund" : "Purchase"} totals drift by ${row.drift_ppm} ppm (limit ${opts.maxRevenueDriftPpm} ppm; causes: ${causes.join(", ") || "none"}).` });
      }
    }
    for (const part of ["tax", "shipping"] as const) {
      if (ppm(row[part].delta_minor, row[part].incumbent_minor) > opts.maxRevenueDriftPpm) {
        add({ code: `${part}_drift`, severity: "review", subject: `${row.kind}:${row.currency}`, count: row.orders_compared, detail: `${part === "tax" ? "Tax" : "Shipping"} on ${row.kind} events drifts beyond ${opts.maxRevenueDriftPpm} ppm.` });
      }
    }
  }

  // Match inputs, properties and latency on joined events.
  const inputs = new Map<string, { incumbent_present: number; archway_present: number; dropped: number; compared: number; matched: number; causes: Map<IdentifierCause, number> }>();
  const inputRow = (input: string) => {
    const r = inputs.get(input) ?? { incumbent_present: 0, archway_present: 0, dropped: 0, compared: 0, matched: 0, causes: new Map<IdentifierCause, number>() };
    inputs.set(input, r);
    return r;
  };
  const props = new Map<string, { event_name: string; property_key: string; compared: number; drifting: number } & Record<PropertyDriftCategory, number>>();
  const skews: number[] = [];
  for (const pair of pairs) {
    const name = pair.arch.name;
    const incAt = pair.inc.e.received_at;
    const archAt = pair.arch.e.received_at;
    if (incAt && archAt) {
      const skew = Math.abs(Date.parse(archAt) - Date.parse(incAt));
      skews.push(skew);
      if (skew > opts.maxLatencySkewMs) sample({ event_name: name, kind: "latency_breach", cause: "received_at_skew", numeric_delta: skew });
    }
    if (intentional.has(pair.inc)) continue;

    const ids: [string, IdentifierValue | undefined, IdentifierValue | undefined, (a: IdentifierValue, b: IdentifierValue) => IdentifierCause][] = [
      ["email", emailValue(pair.inc.e), emailValue(pair.arch.e), emailCause],
      ["phone", phoneValue(pair.inc.e), phoneValue(pair.arch.e), phoneCause],
    ];
    const incClicks = pair.inc.e.identifiers?.click_ids ?? {};
    const archClicks = pair.arch.e.identifiers?.click_ids ?? {};
    for (const click of [...new Set([...Object.keys(incClicks), ...Object.keys(archClicks)])].sort(compareCodePoints)) {
      const a = incClicks[click];
      const b = archClicks[click];
      ids.push([`click_id:${click}`, a ? { hash: sha256(a) } : undefined, b ? { hash: sha256(b) } : undefined, () => "unexplained"]);
    }
    for (const [input, a, b, explain] of ids) {
      if (!a && !b) continue;
      const r = inputRow(input);
      if (a) r.incumbent_present++;
      if (b) r.archway_present++;
      if (a && !b) r.dropped++;
      if (!a || !b) continue;
      r.compared++;
      if (a.hash === b.hash) {
        r.matched++;
        continue;
      }
      const cause = explain(a, b);
      r.causes.set(cause, (r.causes.get(cause) ?? 0) + 1);
      sample({ event_name: name, kind: "identifier_mismatch", cause: `${input}/${cause}`, numeric_delta: null });
    }

    const incProps = new Map<string, DualRunPropertyValue>();
    const archProps = new Map<string, DualRunPropertyValue>();
    flattenProperties(pair.inc.e.properties ?? {}, "", incProps);
    flattenProperties(pair.arch.e.properties ?? {}, "", archProps);
    for (const key of new Set([...incProps.keys(), ...archProps.keys()])) {
      const a = incProps.get(key);
      const b = archProps.get(key);
      const category: PropertyDriftCategory | null = b === undefined ? "missing_in_archway" : a === undefined ? "extra_in_archway"
        : propertyType(a) !== propertyType(b) ? "type_mismatch"
        : canonicalJsonV1(a) !== canonicalJsonV1(b) ? "value_mismatch"
        : null;
      const id = `${name}\u0000${key}`;
      const row = props.get(id) ?? { event_name: name, property_key: key, compared: 0, drifting: 0, missing_in_archway: 0, extra_in_archway: 0, type_mismatch: 0, value_mismatch: 0 };
      props.set(id, row);
      row.compared++;
      if (!category) continue;
      row.drifting++;
      row[category]++;
      sample({ event_name: name, kind: "property_drift", cause: category, numeric_delta: null });
    }
  }

  const identifier_parity: DualRunIdentifierParity[] = [...inputs].sort(([a], [b]) => compareCodePoints(a, b)).map(([input, r]) => ({
    input, incumbent_present: r.incumbent_present, archway_present: r.archway_present, dropped_by_archway: r.dropped,
    compared: r.compared, matched: r.matched, match_rate_ppm: r.compared === 0 ? null : Math.round((r.matched * 1_000_000) / r.compared),
    mismatch_causes: [...r.causes].map(([cause, count]) => ({ cause, count })).sort((x, y) => compareCodePoints(x.cause, y.cause)),
  }));
  for (const r of identifier_parity) {
    if (ppm(r.dropped_by_archway, r.incumbent_present) > opts.maxMissingRatePpm) {
      add({ code: "match_input_dropped", severity: "review", subject: r.input, count: r.dropped_by_archway, detail: `Archway is missing ${r.input} on more than ${opts.maxMissingRatePpm} ppm of joined events where the incumbent had it.` });
    }
    for (const { cause, count } of r.mismatch_causes) {
      if (cause === "gmail_dot_plus_normalization") {
        add({ code: "email_normalization_differs", severity: "review", subject: r.input, count, detail: "Hashes differ only by Gmail dot and +tag removal. Confirm each destination gets its own rule." });
      } else if (cause === "case_or_whitespace" || cause === "phone_e164_format") {
        add({ code: "identifier_format_differs", severity: "review", subject: r.input, count, detail: `Hashes differ only by ${cause === "phone_e164_format" ? "the E.164 + prefix" : "case or whitespace"}. The incumbent hashed an unnormalized value.` });
      } else {
        add({ code: "identifier_hash_mismatch", severity: "blocker", subject: r.input, count, detail: `${r.input} differs between the incumbent and Archway on the same event for no known normalization reason.` });
      }
    }
  }

  const drifting = [...props.values()].filter((r) => r.drifting > 0)
    .sort((a, b) => compareCodePoints(a.event_name, b.event_name) || compareCodePoints(a.property_key, b.property_key))
    .map((r): DualRunPropertyDrift => ({
      event_name: r.event_name, property_key: r.property_key, compared: r.compared, missing_in_archway: r.missing_in_archway,
      extra_in_archway: r.extra_in_archway, type_mismatch: r.type_mismatch, value_mismatch: r.value_mismatch, drift_rate_ppm: ppm(r.drifting, r.compared),
    }));
  const overLimit = new Map<string, number>();
  for (const r of drifting) if (r.drift_rate_ppm > opts.maxPropertyDriftRatePpm) overLimit.set(r.event_name, (overLimit.get(r.event_name) ?? 0) + 1);
  for (const [name, keys] of overLimit) {
    add({ code: "property_drift", severity: "review", subject: name, count: keys, detail: `${keys} property key(s) on "${name}" drift on more than ${opts.maxPropertyDriftRatePpm} ppm of joined events.` });
  }

  skews.sort((a, b) => a - b);
  const latency_skew_ms: DualRunLatencySkew = {
    compared: skews.length, p50: percentile(skews, 0.5), p95: percentile(skews, 0.95), max: skews.at(-1) ?? null,
    breaches: skews.filter((s) => s > opts.maxLatencySkewMs).length,
  };
  if (latency_skew_ms.p95 !== null && latency_skew_ms.p95 > opts.maxLatencySkewMs) {
    add({ code: "latency_skew", severity: "review", count: latency_skew_ms.breaches, detail: `p95 received_at skew is ${latency_skew_ms.p95} ms (limit ${opts.maxLatencySkewMs} ms).` });
  }

  const verdict: ParityVerdict = blockers.length > 0 ? "blocked" : reviews.length > 0 ? "review_required" : "ready_for_cutover";
  const order = (a: ParityFinding, b: ParityFinding) => compareCodePoints(`${a.code}\u0000${a.subject ?? ""}`, `${b.code}\u0000${b.subject ?? ""}`);
  blockers.sort(order);
  reviews.sort(order);
  const sample_diffs = [...samples.values()].sort((a, b) =>
    SAMPLE_KIND_ORDER.indexOf(a.kind) - SAMPLE_KIND_ORDER.indexOf(b.kind)
    || compareCodePoints(a.event_name, b.event_name)
    || compareCodePoints(a.cause, b.cause)
    || (a.numeric_delta ?? -Infinity) - (b.numeric_delta ?? -Infinity)).slice(0, opts.maxSampleDiffs);
  const maxRevenueDrift = Math.max(0, ...revenue_deltas.map((r) => r.drift_ppm));
  const { incumbent, maxSampleDiffs: _maxSampleDiffs, ...thresholds } = opts;

  const body: Omit<DualRunParityDiff, "diff_sha256"> = {
    verdict,
    readiness_score_0_100: readinessScore(verdict, pairs.length, inc.length, arch.length, blockers.length, reviews.length),
    incumbent: incumbent ?? null,
    thresholds,
    summary: {
      incumbent_events: inc.length, archway_events: arch.length,
      joined_by_event_id: pairs.filter((p) => via.get(p.arch) === "event_id").length,
      joined_by_order_id: pairs.filter((p) => via.get(p.arch) === "order_id").length,
      missing_in_archway: missing.length, extra_in_archway: extra.length,
      intentional_privacy_blocks: consent.intentional_privacy_blocks, unexplained_missing_ppm: unexplainedMissingPpm,
    },
    delivery: { ...delivery, error_rate_ppm: errorRatePpm },
    event_deltas,
    revenue_deltas,
    identifier_parity,
    consent_divergence: { ...consent, violations },
    property_drifts: drifting.slice(0, MAX_PROPERTY_DRIFT_ROWS),
    property_drifts_truncated: Math.max(0, drifting.length - MAX_PROPERTY_DRIFT_ROWS),
    latency_skew_ms,
    sample_diffs,
    blockers,
    reviews,
    auto_rollback_triggers: [
      { metric: "delivery_error_rate_ppm", comparator: "gt", threshold: opts.maxMissingRatePpm, observed: errorRatePpm, unit: "ppm" },
      { metric: "revenue_drift_ppm", comparator: "gt", threshold: opts.maxRevenueDriftPpm, observed: maxRevenueDrift, unit: "ppm" },
      { metric: "missing_event_ppm", comparator: "gt", threshold: opts.maxMissingRatePpm, observed: unexplainedMissingPpm, unit: "ppm" },
      { metric: "consent_gate_violations", comparator: "gt", threshold: 0, observed: violations, unit: "count" },
    ],
  };
  return { ...body, diff_sha256: sha256(canonicalJsonV1(body)) };
}
