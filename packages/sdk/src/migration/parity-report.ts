// Shadow parity: compare what the incumbent delivered with what Archway would deliver for the same traffic.
// Pure and deterministic. The report holds counts, names and codes only: never an identifier, a hash or an order ID.
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJsonV1 } from "../config-v1.ts";
import { canonicalEventName, compareCodePoints } from "./types.ts";
import type { CutoverMode, CutoverTarget, MigrationIncumbent } from "./types.ts";

const ConsentScope = z.enum(["marketing", "analytics", "denied", "unknown"]);
const Minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const ParitySampleEventSchema = z.strictObject({
  /** Join key. Archway keeps the Segment `messageId` as its `event_id`. */
  event_id: z.string().min(1).max(256).optional(),
  event_name: z.string().min(1).max(256),
  source: z.enum(["browser", "server"]).optional(),
  order_id: z.string().min(1).max(256).optional(),
  currency: z.string().regex(/^[A-Za-z]{3}$/).transform((c) => c.toUpperCase()).optional(),
  /** The amount the destination received, in minor units. */
  revenue_minor: Minor.optional(),
  tax_minor: Minor.optional(),
  shipping_minor: Minor.optional(),
  refund_minor: Minor.optional(),
  identifiers: z.strictObject({
    email: z.string().max(320).optional(),
    email_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    phone: z.string().max(40).optional(),
    phone_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    click_ids: z.record(z.string().regex(/^[a-z_]{2,32}$/), z.string().min(1).max(512)).optional(),
  }).optional(),
  consent_scope: ConsentScope.optional(),
  /** Archway side only: what the consent gate and router decided. */
  delivery_status: z.enum(["delivered", "blocked_consent", "skipped", "failed"]).optional(),
});

export const ParitySampleSchema = z.strictObject({
  events: z.array(ParitySampleEventSchema).max(100_000),
});

export type ParitySampleEvent = z.input<typeof ParitySampleEventSchema>;
export type ParitySample = z.input<typeof ParitySampleSchema>;
type SampleEvent = z.output<typeof ParitySampleEventSchema>;

export type ParityVerdict = "ready_for_cutover" | "review_required" | "blocked";

export type ParityFinding = {
  readonly code: string;
  readonly severity: "blocker" | "review";
  readonly detail: string;
  readonly subject?: string;
  readonly count?: number;
};

export type EventCountRow = {
  readonly event_name: string;
  readonly incumbent: number;
  readonly archway: number;
  readonly intentional_privacy_blocks: number;
  readonly unexplained_delta: number;
  readonly variance_ppm: number;
};

export type RevenueCause = "tax" | "shipping" | "tax_and_shipping" | "refund_amount" | "missing_in_archway" | "missing_in_incumbent" | "unexplained";

export type RevenueRow = {
  readonly kind: "purchase" | "refund";
  readonly currency: string;
  readonly orders_compared: number;
  readonly incumbent_minor: number;
  readonly archway_minor: number;
  readonly delta_minor: number;
  readonly variance_ppm: number;
  readonly discrepancies: readonly { readonly cause: RevenueCause; readonly orders: number; readonly delta_minor: number }[];
};

export type IdentifierCause = "gmail_dot_plus_normalization" | "case_or_whitespace" | "phone_e164_format" | "unexplained";

export type IdentifierRow = {
  readonly input: string;
  readonly incumbent_present: number;
  readonly archway_present: number;
  readonly dropped_by_archway: number;
  readonly compared: number;
  readonly matched: number;
  readonly mismatch_causes: readonly { readonly cause: IdentifierCause; readonly count: number }[];
};

export type ConsentSummary = {
  readonly archway_blocked: number;
  readonly intentional_privacy_blocks: number;
  readonly consent_signal_lost: number;
  readonly blocked_despite_grant: number;
  readonly delivered_despite_incumbent_denial: number;
};

export type CutoverStep = {
  readonly order: number;
  readonly action: "preview_handoff" | "drain" | "switch_handoff" | "enable_direct" | "verify" | "disable_incumbent" | "rollback" | "keep_relay" | "keep_incumbent";
  readonly decision_card: boolean;
  readonly api?: string;
  readonly mcp_tool?: string;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly detail: string;
};

export type CutoverPlanEntry = {
  readonly incumbent_destination: string;
  readonly archway_destination: string | null;
  readonly mode: CutoverMode;
  readonly steps: readonly CutoverStep[];
};

export type ShadowParityReport = {
  readonly verdict: ParityVerdict;
  readonly blockers: readonly ParityFinding[];
  readonly reviews: readonly ParityFinding[];
  readonly sample: { readonly incumbent_events: number; readonly archway_events: number; readonly joined_events: number };
  readonly event_counts: readonly EventCountRow[];
  readonly name_normalization: readonly { readonly incumbent: string; readonly archway: string; readonly count: number }[];
  readonly revenue: readonly RevenueRow[];
  readonly identifiers: readonly IdentifierRow[];
  readonly consent: ConsentSummary;
  readonly cutover_plan: { readonly status: "ready" | "held"; readonly held_by: readonly string[]; readonly targets: readonly CutoverPlanEntry[] };
  /** SHA-256 of the canonical report body. A Decision Card approves exactly this report. */
  readonly report_sha256: string;
};

export type ShadowParityOptions = {
  readonly incumbent?: MigrationIncumbent;
  /** `cutover_targets` from an importer. Each becomes a cutover plan entry. */
  readonly targets?: readonly CutoverTarget[];
};

/** Revenue and refund totals may differ by at most 0.1% (1,000 parts per million). */
export const REVENUE_VARIANCE_PPM = 1_000;
/** Event counts and match-input presence may differ by at most 1% after intentional privacy blocks. */
export const COUNT_VARIANCE_PPM = 10_000;

const PURCHASE_NAMES = new Set(["purchase", "purchase_observed", "order_completed"]);
const REFUND_NAMES = new Set(["refund", "order_refunded"]);

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const ppm = (delta: number, base: number): number => (base === 0 ? (delta === 0 ? 0 : 1_000_000) : Math.round((Math.abs(delta) * 1_000_000) / base));

function countKey(name: string): string {
  return PURCHASE_NAMES.has(name) ? "purchase" : REFUND_NAMES.has(name) ? "refund" : name;
}

function normalizedName(event: SampleEvent): string {
  return canonicalEventName(event.event_name, { server: event.source === "server" }) ?? event.event_name.trim();
}

function joinKey(event: SampleEvent, name: string): string | undefined {
  if (event.event_id) return `id:${event.event_id}`;
  if (event.order_id && PURCHASE_NAMES.has(name)) return `purchase:${event.order_id}`;
  return undefined;
}

function gmailCanonical(email: string): string {
  const lower = email.trim().toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at < 1) return lower;
  const domain = lower.slice(at + 1);
  if (domain !== "gmail.com" && domain !== "googlemail.com") return lower;
  return `${lower.slice(0, at).split("+")[0]!.replaceAll(".", "")}@${domain}`;
}

type IdentifierValue = { hash: string; raw?: string };

function emailValue(e: SampleEvent): IdentifierValue | undefined {
  const ids = e.identifiers;
  if (ids?.email_sha256) return { hash: ids.email_sha256.toLowerCase(), ...(ids.email ? { raw: ids.email } : {}) };
  if (ids?.email) return { hash: sha256(ids.email.trim().toLowerCase()), raw: ids.email };
  return undefined;
}

function phoneValue(e: SampleEvent): IdentifierValue | undefined {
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

type OrderAmounts = { amount: number; tax: number; shipping: number };

function orderTotals(events: readonly SampleEvent[], names: ReadonlySet<string>, field: "revenue_minor" | "refund_minor") {
  const out = new Map<string, Map<string, OrderAmounts>>();
  for (const e of events) {
    const name = normalizedName(e);
    const amount = e[field] ?? (field === "refund_minor" ? e.revenue_minor : undefined);
    if (!names.has(name) || !e.order_id || !e.currency || amount === undefined || e.delivery_status === "blocked_consent") continue;
    const orders = out.get(e.currency) ?? new Map<string, OrderAmounts>();
    const prev = orders.get(e.order_id);
    // A purchase is one sale per order; repeated copies are deduplicated. Refunds on one order add up.
    if (field === "revenue_minor" && prev) continue;
    orders.set(e.order_id, {
      amount: (prev?.amount ?? 0) + amount,
      tax: Math.max(prev?.tax ?? 0, e.tax_minor ?? 0),
      shipping: Math.max(prev?.shipping ?? 0, e.shipping_minor ?? 0),
    });
    out.set(e.currency, orders);
  }
  return out;
}

function revenueRows(kind: "purchase" | "refund", inc: readonly SampleEvent[], arch: readonly SampleEvent[]): RevenueRow[] {
  const names = kind === "purchase" ? PURCHASE_NAMES : REFUND_NAMES;
  const field = kind === "purchase" ? "revenue_minor" : "refund_minor";
  const incTotals = orderTotals(inc, names, field);
  const archTotals = orderTotals(arch, names, field);
  const rows: RevenueRow[] = [];
  for (const currency of [...new Set([...incTotals.keys(), ...archTotals.keys()])].sort(compareCodePoints)) {
    const i = incTotals.get(currency) ?? new Map<string, OrderAmounts>();
    const a = archTotals.get(currency) ?? new Map<string, OrderAmounts>();
    const causes = new Map<RevenueCause, { orders: number; delta_minor: number }>();
    let incumbentMinor = 0;
    let archwayMinor = 0;
    const orderIds = new Set([...i.keys(), ...a.keys()]);
    for (const id of orderIds) {
      const io = i.get(id);
      const ao = a.get(id);
      incumbentMinor += io?.amount ?? 0;
      archwayMinor += ao?.amount ?? 0;
      const delta = (ao?.amount ?? 0) - (io?.amount ?? 0);
      if (delta === 0) continue;
      const tax = Math.max(io?.tax ?? 0, ao?.tax ?? 0);
      const shipping = Math.max(io?.shipping ?? 0, ao?.shipping ?? 0);
      const gap = Math.abs(delta);
      const cause: RevenueCause = !ao ? "missing_in_archway" : !io ? "missing_in_incumbent"
        : kind === "refund" ? "refund_amount"
        : tax > 0 && gap === tax ? "tax"
        : shipping > 0 && gap === shipping ? "shipping"
        : tax + shipping > 0 && gap === tax + shipping ? "tax_and_shipping"
        : "unexplained";
      const entry = causes.get(cause) ?? { orders: 0, delta_minor: 0 };
      causes.set(cause, { orders: entry.orders + 1, delta_minor: entry.delta_minor + delta });
    }
    rows.push({
      kind, currency, orders_compared: orderIds.size, incumbent_minor: incumbentMinor, archway_minor: archwayMinor,
      delta_minor: archwayMinor - incumbentMinor, variance_ppm: ppm(archwayMinor - incumbentMinor, incumbentMinor),
      discrepancies: [...causes].map(([cause, v]) => ({ cause, ...v })).sort((x, y) => compareCodePoints(x.cause, y.cause)),
    });
  }
  return rows;
}

function cutoverSteps(target: CutoverTarget, incumbent: MigrationIncumbent | undefined): CutoverStep[] {
  const vendor = incumbent ?? "the incumbent";
  switch (target.mode) {
    case "segment_handoff": {
      const api = "POST /admin/v1/workspaces/{workspace}/destinations/{relay_id}/segment-handoff";
      const body = { direct_id: `{id of "${target.archway_destination}"}`, target: target.segment_target, to: "direct" };
      return [
        { order: 1, action: "preview_handoff", decision_card: false, api, body, detail: `Read-only comparison for "${target.segment_target}" on relay "${target.relay_destination}". Omit revision.` },
        { order: 2, action: "drain", decision_card: false, detail: "Wait until pending retries, in-flight work and ambiguous sends settle on both routes, then preview again." },
        { order: 3, action: "switch_handoff", decision_card: true, api, body: { ...body, revision: "{revision from the latest preview}" }, detail: "Switch the target to the direct destination in one transaction. A stale revision or unsettled queue returns HTTP 409." },
        { order: 4, action: "verify", decision_card: false, detail: `Confirm new event IDs arrive in "${target.archway_destination}" and downstream totals match.` },
        { order: 5, action: "rollback", decision_card: true, api, body: { ...body, to: "segment", revision: "{revision from a rollback preview}" }, detail: "Only if verify fails. Rollback changes future delivery only." },
      ];
    }
    case "direct_enable":
      return [
        { order: 1, action: "enable_direct", decision_card: true, mcp_tool: "connections_config_apply", body: { destination: target.archway_destination, enabled: true, testMode: false }, detail: "Diff with connections_config_diff, then apply with the plan_hash and expected_revision from that diff." },
        { order: 2, action: "verify", decision_card: false, detail: `Confirm deliveries in "${target.archway_destination}" and compare vendor totals with ${vendor}.` },
        { order: 3, action: "disable_incumbent", decision_card: false, detail: `Turn off "${target.incumbent_destination}" in ${vendor} so each event is sent once.` },
        { order: 4, action: "rollback", decision_card: true, mcp_tool: "connections_config_apply", body: { destination: target.archway_destination, enabled: false }, detail: `Only if verify fails: disable the Archway destination and turn "${target.incumbent_destination}" back on in ${vendor}.` },
      ];
    case "relay_only":
      return [{ order: 1, action: "keep_relay", decision_card: false, detail: `Keep "${target.segment_target}" on relay "${target.relay_destination}" until a direct adapter exists.` }];
    case "keep_incumbent":
      return [{ order: 1, action: "keep_incumbent", decision_card: false, detail: `Leave "${target.incumbent_destination}" running in ${vendor}. Archway cannot carry it yet.` }];
  }
}

function digest(body: Omit<ShadowParityReport, "report_sha256">): ShadowParityReport {
  return { ...body, report_sha256: sha256(canonicalJsonV1(body)) };
}

/**
 * Compares an incumbent delivery sample with the Archway shadow sample for the same traffic and returns a
 * verdict with explicit blockers: missing event types, revenue or refund variance above 0.1%, consent-gate
 * bugs (as opposed to intentional privacy blocks), and identifier hash mismatches. Inputs are validated here.
 */
export function computeShadowParityReport(incumbentSample: unknown, archwaySample: unknown, options: ShadowParityOptions = {}): ShadowParityReport {
  const blockers: ParityFinding[] = [];
  const reviews: ParityFinding[] = [];
  const add = (f: ParityFinding) => (f.severity === "blocker" ? blockers : reviews).push(f);

  const parsedInc = ParitySampleSchema.safeParse(incumbentSample);
  const parsedArch = ParitySampleSchema.safeParse(archwaySample);
  for (const [side, parsed] of [["incumbent", parsedInc], ["archway", parsedArch]] as const) {
    if (!parsed.success) {
      add({ code: "invalid_sample", severity: "blocker", subject: side, count: parsed.error.issues.length, detail: `The ${side} sample does not match the parity sample schema.` });
    }
  }
  const inc = parsedInc.success ? parsedInc.data.events : [];
  const arch = parsedArch.success ? parsedArch.data.events : [];

  // Names.
  const normalization = new Map<string, { archway: string; count: number }>();
  for (const e of inc) {
    const name = normalizedName(e);
    if (name !== e.event_name) {
      const entry = normalization.get(e.event_name) ?? { archway: name, count: 0 };
      normalization.set(e.event_name, { archway: name, count: entry.count + 1 });
    }
  }

  // Join incumbent and Archway copies of the same event.
  const incByKey = new Map<string, SampleEvent>();
  for (const e of inc) {
    const key = joinKey(e, normalizedName(e));
    if (key && !incByKey.has(key)) incByKey.set(key, e);
  }
  const pairs: { inc: SampleEvent; arch: SampleEvent }[] = [];
  const pairedInc = new Set<SampleEvent>();
  const pairedArch = new Set<SampleEvent>();
  const consentByIncumbent = new Map<SampleEvent, "intentional" | "bug">();
  const consent = { archway_blocked: 0, intentional_privacy_blocks: 0, consent_signal_lost: 0, blocked_despite_grant: 0, delivered_despite_incumbent_denial: 0 };
  const intentionalByName = new Map<string, number>();
  for (const e of arch) {
    const name = normalizedName(e);
    const key = joinKey(e, name);
    const match = key ? incByKey.get(key) : undefined;
    if (match) {
      pairs.push({ inc: match, arch: e });
      pairedInc.add(match);
      pairedArch.add(e);
    }
    if (e.delivery_status === "blocked_consent") {
      consent.archway_blocked++;
      if (e.consent_scope === "marketing") consent.blocked_despite_grant++;
      else if (match?.consent_scope === "marketing") consent.consent_signal_lost++;
      else {
        consent.intentional_privacy_blocks++;
        intentionalByName.set(countKey(name), (intentionalByName.get(countKey(name)) ?? 0) + 1);
      }
      if (match) consentByIncumbent.set(match, e.consent_scope === "marketing" || match.consent_scope === "marketing" ? "bug" : "intentional");
    } else if (match?.consent_scope === "denied" && e.delivery_status !== "skipped" && e.delivery_status !== "failed") {
      consent.delivered_despite_incumbent_denial++;
    }
  }
  if (consent.blocked_despite_grant > 0) {
    add({ code: "consent_gate_blocked_granted_events", severity: "blocker", count: consent.blocked_despite_grant, detail: "Archway blocked events that carry a marketing grant. This is a bug in collection or routing, not a privacy choice." });
  }
  if (consent.consent_signal_lost > 0) {
    add({ code: "consent_signal_lost", severity: "blocker", count: consent.consent_signal_lost, detail: "The incumbent saw a marketing grant that Archway did not receive. Map the consent categories in the collector before cutover." });
  }
  if (consent.delivered_despite_incumbent_denial > 0) {
    add({ code: "consent_conflict", severity: "blocker", count: consent.delivered_despite_incumbent_denial, detail: "Archway delivered events the incumbent recorded as denied. Reconcile the consent source before cutover." });
  }

  if (!blockers.some((b) => b.code === "invalid_sample")) {
    if (inc.length === 0 || arch.length === 0) {
      add({
        code: "empty_sample",
        severity: "blocker",
        count: 0,
        detail: "Both incumbent and Archway shadow samples must contain at least one event before cutover.",
      });
    } else if (pairs.length === 0) {
      add({
        code: "no_paired_events",
        severity: "blocker",
        count: inc.length,
        detail: "Zero events paired between incumbent and Archway samples; cannot prove delivery or identifier parity.",
      });
    } else {
      const incUnpaired = inc.length - pairedInc.size;
      const archUnpaired = arch.length - pairedArch.size;
      if (ppm(incUnpaired, inc.length) > COUNT_VARIANCE_PPM || ppm(archUnpaired, arch.length) > COUNT_VARIANCE_PPM) {
        add({
          code: "low_paired_coverage",
          severity: "review",
          count: Math.max(incUnpaired, archUnpaired),
          detail: "More than 1% of shadow sample events could not be paired by event_id or order_id. Provide matched samples before cutover.",
        });
      }
    }
  }

  // Event counts per canonical name, with intentional privacy blocks set apart and failed/skipped deliveries counted explicitly.
  const incCounts = new Map<string, number>();
  for (const e of inc) incCounts.set(countKey(normalizedName(e)), (incCounts.get(countKey(normalizedName(e))) ?? 0) + 1);
  const archCounts = new Map<string, number>();
  let failedDeliveries = 0;
  let skippedDeliveries = 0;
  let missingDeliveryStatus = 0;
  for (const e of arch) {
    if (e.delivery_status === "blocked_consent") continue;
    if (e.delivery_status === "failed") {
      failedDeliveries++;
      continue;
    }
    if (e.delivery_status === "skipped") {
      skippedDeliveries++;
      continue;
    }
    if (e.delivery_status === undefined) {
      missingDeliveryStatus++;
    }
    archCounts.set(countKey(normalizedName(e)), (archCounts.get(countKey(normalizedName(e))) ?? 0) + 1);
  }
  if (failedDeliveries > 0) {
    add({
      code: "archway_delivery_failures",
      severity: "blocker",
      count: failedDeliveries,
      detail: "Archway recorded failed deliveries in the shadow sample. Resolve destination errors before cutover.",
    });
  }
  if (skippedDeliveries > 0) {
    add({
      code: "archway_delivery_skipped",
      severity: "review",
      count: skippedDeliveries,
      detail: "Archway skipped deliveries in the shadow sample. Confirm destination filters, money settings, and event mappings before cutover.",
    });
  }
  if (missingDeliveryStatus > 0) {
    add({
      code: "archway_delivery_status_missing",
      severity: "review",
      count: missingDeliveryStatus,
      detail: "Archway shadow sample events omitted delivery_status. Include explicit delivery outcomes before cutover so failed or skipped deliveries cannot pass as delivered.",
    });
  }
  const eventCounts: EventCountRow[] = [];
  for (const name of [...new Set([...incCounts.keys(), ...archCounts.keys()])].sort(compareCodePoints)) {
    const incumbent = incCounts.get(name) ?? 0;
    const archway = archCounts.get(name) ?? 0;
    const intentional = intentionalByName.get(name) ?? 0;
    const unexplained = archway + intentional - incumbent;
    const variance = ppm(unexplained, incumbent);
    eventCounts.push({ event_name: name, incumbent, archway, intentional_privacy_blocks: intentional, unexplained_delta: unexplained, variance_ppm: variance });
    if (incumbent > 0 && archway === 0 && intentional === 0) {
      add({ code: "missing_event_type", severity: "blocker", subject: name, count: incumbent, detail: `Archway produced no "${name}" events. Check the collector, tracking plan and destination filters.` });
    } else if (incumbent > 0 && variance > COUNT_VARIANCE_PPM) {
      add({ code: "event_count_variance", severity: "review", subject: name, count: unexplained, detail: `"${name}" differs by more than 1% after intentional privacy blocks.` });
    }
  }

  // Money in minor units.
  const revenue = [...revenueRows("purchase", inc, arch), ...revenueRows("refund", inc, arch)];
  for (const row of revenue) {
    if (row.variance_ppm <= REVENUE_VARIANCE_PPM) continue;
    const causes = row.discrepancies.map((d) => d.cause);
    const basisOnly = row.kind === "purchase" && causes.length > 0 && causes.every((c) => c === "tax" || c === "shipping" || c === "tax_and_shipping");
    if (basisOnly) {
      const fix = row.delta_minor > 0 ? `"revenue"` : `"order_total"`;
      add({ code: "revenue_basis_mismatch", severity: "review", subject: row.currency, count: row.discrepancies.reduce((n, d) => n + d.orders, 0), detail: `Purchase totals differ by ${causes.join(", ")} only. The incumbent used a different amount basis; set config.money.purchase to ${fix} if it should match.` });
    } else {
      add({ code: row.kind === "refund" ? "refund_variance" : "revenue_variance", severity: "blocker", subject: row.currency, count: row.discrepancies.reduce((n, d) => n + d.orders, 0), detail: `${row.kind === "refund" ? "Refund" : "Purchase"} totals differ by more than 0.1% (causes: ${causes.join(", ") || "none"}).` });
    }
  }

  // Match inputs: presence and hash parity on joined events.
  const inputs = new Map<string, { incumbent_present: number; archway_present: number; dropped: number; compared: number; matched: number; causes: Map<IdentifierCause, number> }>();
  const row = (input: string) => {
    const r = inputs.get(input) ?? { incumbent_present: 0, archway_present: 0, dropped: 0, compared: 0, matched: 0, causes: new Map<IdentifierCause, number>() };
    inputs.set(input, r);
    return r;
  };
  for (const pair of pairs) {
    if (consentByIncumbent.get(pair.inc) === "intentional") continue;
    const sides: [string, IdentifierValue | undefined, IdentifierValue | undefined, (a: IdentifierValue, b: IdentifierValue) => IdentifierCause][] = [
      ["email", emailValue(pair.inc), emailValue(pair.arch), emailCause],
      ["phone", phoneValue(pair.inc), phoneValue(pair.arch), phoneCause],
    ];
    const clickNames = new Set([...Object.keys(pair.inc.identifiers?.click_ids ?? {}), ...Object.keys(pair.arch.identifiers?.click_ids ?? {})]);
    for (const name of clickNames) {
      const a = pair.inc.identifiers?.click_ids?.[name];
      const b = pair.arch.identifiers?.click_ids?.[name];
      sides.push([`click_id:${name}`, a ? { hash: sha256(a) } : undefined, b ? { hash: sha256(b) } : undefined, () => "unexplained"]);
    }
    for (const [input, a, b, explain] of sides) {
      if (!a && !b) continue;
      const r = row(input);
      if (a) r.incumbent_present++;
      if (b) r.archway_present++;
      if (a && !b) r.dropped++;
      if (a && b) {
        r.compared++;
        if (a.hash === b.hash) r.matched++;
        else {
          const cause = explain(a, b);
          r.causes.set(cause, (r.causes.get(cause) ?? 0) + 1);
        }
      }
    }
  }
  const identifiers: IdentifierRow[] = [...inputs].sort(([a], [b]) => compareCodePoints(a, b)).map(([input, r]) => ({
    input, incumbent_present: r.incumbent_present, archway_present: r.archway_present, dropped_by_archway: r.dropped,
    compared: r.compared, matched: r.matched,
    mismatch_causes: [...r.causes].map(([cause, count]) => ({ cause, count })).sort((x, y) => compareCodePoints(x.cause, y.cause)),
  }));
  for (const r of identifiers) {
    if (ppm(r.dropped_by_archway, r.incumbent_present) > COUNT_VARIANCE_PPM) {
      add({ code: "match_input_dropped", severity: "review", subject: r.input, count: r.dropped_by_archway, detail: `Archway is missing ${r.input} on more than 1% of events where the incumbent had it. Expect lower match rates.` });
    }
    for (const { cause, count } of r.mismatch_causes) {
      if (cause === "gmail_dot_plus_normalization") {
        add({ code: "email_normalization_differs", severity: "review", subject: r.input, count, detail: "Hashes differ only by Gmail dot and +tag removal. Google Ads expects them removed; Meta expects trim and lower-case only. Confirm each destination gets its own rule." });
      } else if (cause === "case_or_whitespace" || cause === "phone_e164_format") {
        add({ code: "identifier_format_differs", severity: "review", subject: r.input, count, detail: `Hashes differ only by ${cause === "phone_e164_format" ? "the E.164 + prefix" : "case or whitespace"}. The incumbent hashed an unnormalized value.` });
      } else {
        add({ code: "identifier_hash_mismatch", severity: "blocker", subject: r.input, count, detail: `${r.input} differs between the incumbent and Archway on the same event for no known normalization reason.` });
      }
    }
  }

  const verdict: ParityVerdict = blockers.length > 0 ? "blocked" : reviews.length > 0 ? "review_required" : "ready_for_cutover";
  const order = (a: ParityFinding, b: ParityFinding) => compareCodePoints(`${a.code}\u0000${a.subject ?? ""}`, `${b.code}\u0000${b.subject ?? ""}`);
  blockers.sort(order);
  reviews.sort(order);
  const targets = [...(options.targets ?? [])].sort((a, b) => compareCodePoints(a.incumbent_destination, b.incumbent_destination));

  return digest({
    verdict,
    blockers,
    reviews,
    sample: { incumbent_events: inc.length, archway_events: arch.length, joined_events: pairs.length },
    event_counts: eventCounts,
    name_normalization: [...normalization].map(([incumbent, v]) => ({ incumbent, ...v })).sort((a, b) => compareCodePoints(a.incumbent, b.incumbent)),
    revenue,
    identifiers,
    consent,
    cutover_plan: {
      status: verdict === "ready_for_cutover" ? "ready" : "held",
      held_by: [...new Set([...blockers, ...reviews].map((f) => f.code))].sort(compareCodePoints),
      targets: targets.map((t) => ({
        incumbent_destination: t.incumbent_destination, archway_destination: t.archway_destination, mode: t.mode,
        steps: cutoverSteps(t, options.incumbent),
      })),
    },
  });
}
