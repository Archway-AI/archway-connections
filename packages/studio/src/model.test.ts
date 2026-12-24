import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AudienceIRSchema, buildJourneyHoldoutLiftReport, FrequencyCapPolicySchema, simulateJourney, validateJourneyGraph } from "@archwayai/connections-cdp";
import type { HoldoutArmRevenue, JourneyGraph } from "@archwayai/connections-cdp";
// Differential oracle: the server's own tracking plan parser. The Studio validator must accept and refuse the same documents.
import { parseTrackingPlan } from "../../server/src/contracts/rules.ts";
import type { DestinationHealth, GrowthOverview, InspectedEvent, JourneyHoldoutLiftResponse, OrderTrace, ProfileDecisionResponse } from "./api-client.ts";
import {
  decisionRequest, describeFrequencyCaps, formatDecisionSummary, liftQueryFromForm, signedMinor, STARTER_FREQUENCY_CAPS, summarizeHoldoutLift, validateFrequencyCapDraft,
} from "./model/experiments-and-caps.ts";
import {
  addChild, CONDITION_KINDS, emptyAudience, formatValueText, fromAudienceIr, newCondition, newGroup, parseValueText, removeNode, toAudienceIr,
} from "./model/audience-builder.ts";
import type { AudienceIR, BuilderNode, FilterOp } from "./model/audience-builder.ts";
import { clockTimeline, edgePath, layoutJourney, SAMPLE_JOURNEY, SAMPLE_PROFILES, statusChangeWarning, TILE_TYPES } from "./model/journey-layout.ts";
import type { GraphShape } from "./model/journey-layout.ts";
import { filterEvents, healthCard, mergeEvents, reconcile, replayRange } from "./model/operations.ts";
import { PAIRED_HOLD_REASON, summarizeTrace } from "./model/order-trace.ts";
import { checkPlanText, STARTER_PLAN, validateTrackingPlan } from "./model/tracking-plan.ts";

const WS = "ws_test";

const RICH_IR: AudienceIR = {
  version: "audience-ir/1",
  workspaceId: WS,
  parentModel: "customers",
  root: {
    kind: "group", op: "and", children: [
      { kind: "property", property: "country", op: "in", value: ["US", "CA", "GB"] },
      { kind: "property", property: "email", op: "exists" },
      { kind: "trait", trait: "ltv_minor", op: "gte", value: 50_000 },
      { kind: "trait", trait: "tier", op: "eq", value: "1234" },
      { kind: "event", eventName: "purchase", quantifier: { op: ">=", value: 2 }, window: { kind: "last_days", days: 90 }, propertyFilters: [{ key: "value_minor", op: "gt", value: 1_000 }, { key: "currency", op: "not_in", value: ["JPY", "a,b"] }] },
      { kind: "completed_sequence", steps: [{ eventName: "add_to_cart" }, { eventName: "purchase", negated: true }], conversionWindowSec: 86_400, window: { kind: "between", startIso: "2026-01-01T00:00:00Z", endIso: "2026-02-01T00:00:00+02:00" } },
      { kind: "relation", relation: "orders", quantifier: { op: "at_least", count: 3 }, where: { kind: "group", op: "or", children: [{ kind: "property", property: "status", op: "eq", value: "paid" }] } },
      { kind: "group", op: "or", negated: true, children: [
        { kind: "audience_ref", audienceId: "0b0b6a4e-2d55-4c34-9a37-0f4f5d1c0a11", member: true },
        { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
        { kind: "consent", channel: "sms", status: "unsubscribed" },
        { kind: "event", eventName: "page_view", quantifier: { op: "=", value: 0 }, window: { kind: "all_time" } },
      ] },
    ],
  },
};

describe("AudienceIR visual builder", () => {
  it("round-trips a document using every condition kind without loss", () => {
    const { root, parentModel } = fromAudienceIr(RICH_IR);
    const rebuilt = toAudienceIr(root, { workspaceId: WS, parentModel });
    assert.ok(rebuilt.ok, JSON.stringify(!rebuilt.ok && rebuilt.issues));
    assert.deepEqual(rebuilt.ir, RICH_IR);
    // The server-side schema accepts what the builder emits.
    assert.deepEqual(AudienceIRSchema.parse(rebuilt.ir), RICH_IR);
  });

  it("emits valid audience-ir/1 for every new condition the UI can add", () => {
    let tree: BuilderNode = newGroup("and");
    for (const kind of CONDITION_KINDS) {
      const c = newCondition(kind);
      tree = addChild(tree, tree.id, kind === "audience_ref" ? { ...c, audienceId: "name:vip" } as BuilderNode : c);
    }
    const out = toAudienceIr(tree, { workspaceId: WS });
    assert.ok(out.ok, JSON.stringify(!out.ok && out.issues));
    assert.equal(AudienceIRSchema.safeParse(out.ir).success, true);
    assert.equal(out.ir.root.kind === "group" && out.ir.root.children.length, CONDITION_KINDS.length);
  });

  it("names the node behind each problem instead of emitting an IR the server refuses", () => {
    const bad = { ...newCondition("property"), property: "Country" } as BuilderNode;
    const tooMany = { ...newCondition("property"), op: "in", valueText: JSON.stringify(Array.from({ length: 101 }, (_, i) => i)) } as BuilderNode;
    const out = toAudienceIr(newGroup("and", [bad, tooMany]), { workspaceId: WS });
    assert.equal(out.ok, false);
    assert.ok(!out.ok && out.issues.some((i) => i.nodeId === bad.id));
    assert.ok(!out.ok && out.issues.some((i) => i.nodeId === tooMany.id));
  });

  it("enforces the server's depth and subquery bounds", () => {
    let deep: BuilderNode = newCondition("property");
    for (let i = 0; i < 9; i++) deep = newGroup("and", [deep]);
    assert.equal(toAudienceIr(deep, { workspaceId: WS }).ok, false);
    const events = newGroup("or", Array.from({ length: 11 }, () => newCondition("event")));
    const out = toAudienceIr(events, { workspaceId: WS });
    assert.ok(!out.ok && out.issues.some((i) => /At most 10/.test(i.message)));
    assert.equal(AudienceIRSchema.safeParse({ ...RICH_IR, root: { kind: "group", op: "and", children: [] } }).success, false);
    assert.equal(toAudienceIr(newGroup("and"), { workspaceId: WS }).ok, false);
  });

  it("removes nodes anywhere in the tree, including inside relation filters", () => {
    const { root } = fromAudienceIr(RICH_IR);
    const relation = root.kind === "group" ? root.children.find((c) => c.kind === "relation") : undefined;
    assert.ok(relation && relation.kind === "relation" && relation.where);
    const out = toAudienceIr(removeNode(root, relation.where.id), { workspaceId: WS });
    assert.ok(out.ok);
    const rel = out.ir.root.kind === "group" ? out.ir.root.children.find((c) => c.kind === "relation") : undefined;
    assert.deepEqual(rel, { kind: "relation", relation: "orders", quantifier: { op: "at_least", count: 3 } });
    assert.equal(removeNode(root, root.id), root, "the root cannot be removed");
  });

  it("reads typed values from text the way an operator types them", () => {
    const cases: [string, FilterOp, unknown][] = [
      ["US", "eq", "US"], ["42", "gte", 42], ["true", "eq", true], ["\"42\"", "eq", "42"], ["US, CA", "in", ["US", "CA"]],
      ["[1, \"a\"]", "not_in", [1, "a"]], ["", "exists", undefined], ["anything", "not_exists", undefined],
    ];
    for (const [text, op, value] of cases) {
      assert.deepEqual(parseValueText(text, op), value, text);
      assert.deepEqual(parseValueText(formatValueText(value, op), op), value, `format ${text}`);
    }
    assert.ok(emptyAudience().kind === "group");
  });
});

describe("journey canvas layout", () => {
  const sample = SAMPLE_JOURNEY as unknown as GraphShape;

  it("lays out the sample graph with all 12 tile types and labelled branches", () => {
    assert.doesNotThrow(() => validateJourneyGraph(SAMPLE_JOURNEY as unknown as JourneyGraph));
    const layout = layoutJourney(sample);
    assert.deepEqual(layout.issues, []);
    assert.deepEqual(new Set(layout.boxes.map((b) => b.type)), new Set(Object.keys(TILE_TYPES)));
    const col = (id: string) => layout.boxes.find((b) => b.id === id)!.column;
    assert.equal(col("entry"), 0);
    // Every forward edge moves right; the join sits after its furthest predecessor.
    for (const e of layout.edges) assert.ok(col(e.to) > col(e.from), `${e.from} -> ${e.to}`);
    const labels = (from: string) => layout.edges.filter((e) => e.from === from).map((e) => e.label);
    assert.deepEqual(labels("hold_purchase"), ["purchased", "timeout"]);
    assert.deepEqual(labels("split_value"), ["high value", "else"]);
    assert.deepEqual(labels("ab"), ["coupon 50%", "holdout 50% holdout"]);
    assert.ok(layout.boxes.every((b) => b.reachable && b.x + 196 <= layout.width && b.y + 64 <= layout.height));
    assert.ok(layout.boxes.filter((b) => b.effect).map((b) => b.type).includes("webhook"));
  });

  it("marks loop edges, unreachable tiles and dangling targets without hanging", () => {
    const graph: GraphShape = {
      entryNodeId: "a",
      nodes: [
        { id: "a", type: "entry", next: "b" },
        { id: "b", type: "time_delay", next: "c" },
        { id: "c", type: "conditional_split", branches: [{ label: "again", next: "b" }], elseNext: "gone" },
        { id: "orphan", type: "path_join", next: null },
      ],
    };
    const layout = layoutJourney(graph);
    const loop = layout.edges.find((e) => e.from === "c" && e.to === "b");
    assert.equal(loop?.back, true);
    assert.equal(layout.edges.filter((e) => e.back).length, 1);
    assert.ok(layout.issues.some((i) => i.includes("missing node \"gone\"")));
    assert.ok(layout.issues.some((i) => i.includes("loop")));
    const orphan = layout.boxes.find((b) => b.id === "orphan")!;
    assert.equal(orphan.reachable, false);
    assert.equal(orphan.column, Math.max(...layout.boxes.map((b) => b.column)));
    const [from, to] = [layout.boxes.find((b) => b.id === "c")!, layout.boxes.find((b) => b.id === "b")!];
    assert.match(edgePath(from, to, true), /^M [\d.]+ [\d.]+ C /);
  });

  it("asks for explicit confirmation only when a tile moves to live", () => {
    assert.match(statusChangeWarning("send_message", "draft", "live") ?? "", /cannot be recalled/);
    assert.match(statusChangeWarning("path_join", "manual", "live") ?? "", /goes live/);
    assert.equal(statusChangeWarning("send_message", "live", "live"), null);
    assert.equal(statusChangeWarning("send_message", "live", "disabled"), null);
    assert.equal(statusChangeWarning("webhook", undefined, "manual"), null);
  });

  it("folds a 30-day simulation into day-ordered steps with exits", () => {
    const report = simulateJourney(SAMPLE_JOURNEY as unknown as JourneyGraph, SAMPLE_PROFILES as never);
    assert.equal(report.horizonSec, 30 * 86_400);
    const clock = clockTimeline(report);
    assert.equal(clock.length, SAMPLE_PROFILES.length);
    for (const p of clock) {
      assert.equal(p.steps[0]?.kind, "enter");
      for (let i = 1; i < p.steps.length; i++) assert.ok(p.steps[i]!.atOffsetSec >= p.steps[i - 1]!.atOffsetSec);
      assert.ok(p.steps.every((s) => s.day === Math.floor(s.atOffsetSec / 86_400)));
    }
    const fast = clock.find((p) => p.profileId === "buys-fast")!;
    assert.equal(fast.finalStatus, "exited");
    assert.equal(fast.steps.at(-1)?.kind, "exit");
    const sends = clock.flatMap((p) => p.steps.filter((s) => s.kind === "send"));
    assert.ok(sends.length > 0, "someone reaches a send tile");
  });
});

describe("tracking plan validator", () => {
  const docs: unknown[] = [
    STARTER_PLAN,
    { ...STARTER_PLAN, status: "active", enforcement_mode: "drop" },
    { name: "x", enforcement_mode: "observe", rules: { events: {} } },
    { ...STARTER_PLAN, name: "-bad" },
    { ...STARTER_PLAN, enforcement_mode: "block" },
    { ...STARTER_PLAN, status: "paused" },
    { ...STARTER_PLAN, rules: { events: { Purchase: {} } } },
    { ...STARTER_PLAN, rules: { events: { purchase: { max_per_minute: 0 } } } },
    { ...STARTER_PLAN, rules: { events: { purchase: { properties: { amount: { type: "integer", enum: [1, 2.5] } } } } } },
    { ...STARTER_PLAN, rules: { events: { purchase: { properties: { amount: { type: "integer", enum: [1, 2] } } } } } },
    { ...STARTER_PLAN, rules: { events: { purchase: { properties: { amount: { type: "decimal" } } } } } },
    { ...STARTER_PLAN, rules: { events: { purchase: { unknown_flag: true } } } },
    { ...STARTER_PLAN, rules: { allow_unlisted_events: "yes", events: {} } },
    { ...STARTER_PLAN, extra: 1 },
    { ...STARTER_PLAN, rules: { events: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`e${i}`, {}])) } },
  ];

  it("accepts and refuses the same documents as the server's parser", () => {
    for (const doc of docs) {
      assert.equal(validateTrackingPlan(doc).ok, parseTrackingPlan(doc) !== undefined, JSON.stringify(doc).slice(0, 160));
    }
  });

  it("points at the failing path", () => {
    const r = validateTrackingPlan({ ...STARTER_PLAN, rules: { events: { purchase: { properties: { amount: { type: "integer", enum: [1, 2.5] } } } } } });
    assert.ok(!r.ok && r.issues.some((i) => i.path === "rules.events.purchase.properties.amount.enum"));
    const text = checkPlanText("{ not json");
    assert.ok(!text.ok && text.issues[0]?.path === "");
  });
});

describe("order trace grouping", () => {
  const delivery = (event_id: string, trust: number, status: "delivered" | "blocked_consent" | "skipped", last_error: string | null = null) => ({
    event_id, event_name: null, trust, destination_id: "d1", destination_name: "Ads", destination_type: "meta", status, attempts: 1, delivered_at: null, last_error, match_inputs: null,
  });
  const obs = (event_id: string, at: string, scope: "marketing" | "denied" | "unknown", stated = true) => ({
    event_id, event_name: "purchase", source_kind: "pixel", source_name: "Storefront pixel", occurred_at: at, received_at: at,
    consent_scope: scope, consent_stated: stated, currency: "USD", value_minor: 5_000, payload: {},
  });
  const trace: OrderTrace = {
    order_id: "1001", paired_shop: true,
    verified_purchase: { ...obs("purchase_1001", "2026-03-01T10:05:00Z", "marketing"), source_kind: "engine", source_name: "Commerce" },
    browser_observations: [obs("evt_browser", "2026-03-01T10:00:00Z", "unknown", false)],
    refunds: [
      { event_id: "refund_1001_r2", refund_id: "r2", occurred_at: "2026-03-04T09:00:00Z", received_at: "2026-03-04T09:00:00Z", consent_scope: "marketing", currency: "USD", value_minor: 250 },
      { event_id: "refund_1001_r1", refund_id: "r1", occurred_at: "2026-03-03T09:00:00Z", received_at: "2026-03-03T09:00:00Z", consent_scope: "denied", currency: "USD", value_minor: 1_000 },
    ],
    refund_total_minor: 1_250,
    deliveries: [delivery("evt_browser", 1, "skipped", PAIRED_HOLD_REASON), delivery("purchase_1001", 2, "delivered"), delivery("refund_1001_r1", 2, "blocked_consent")],
    engine_rejections: [{ id: "x1", topic: "refunds/create", code: "unknown_order", error: "order not found", refund_id: "r9", created_at: "2026-03-03T08:00:00Z" }],
  };

  it("groups browser, verified, refund and rejection entries by day in time order", () => {
    const s = summarizeTrace(trace);
    assert.equal(s.verdict, "verified");
    assert.deepEqual(s.days.map((d) => d.day), ["2026-03-01", "2026-03-03", "2026-03-04"]);
    assert.deepEqual(s.days[0]!.entries.map((e) => [e.lane, e.trust]), [["browser", 1], ["verified", 2]]);
    assert.deepEqual(s.days[1]!.entries.map((e) => e.lane), ["rejection", "refund"]);
    assert.equal(s.heldBrowserDeliveries, 1);
    assert.equal(s.deliveredCount, 1);
    assert.equal(s.blockedConsentCount, 1);
    assert.equal(s.refundTotal, "12.50 USD");
    const browser = s.days[0]!.entries[0]!;
    assert.equal(browser.consent, "undecided");
    assert.equal(browser.deliveries[0]?.last_error, PAIRED_HOLD_REASON);
    assert.equal(s.days[1]!.entries[1]!.consent, "blocked");
  });

  it("says browser only when no verified order arrived, and not found for an empty trace", () => {
    assert.equal(summarizeTrace({ ...trace, verified_purchase: null }).verdict, "browser_only");
    const none = summarizeTrace({ ...trace, verified_purchase: null, browser_observations: [], refunds: [], engine_rejections: [], deliveries: [] });
    assert.equal(none.verdict, "not_found");
    assert.deepEqual(none.days, []);
    assert.equal(none.refundTotal, null);
  });
});

describe("inspector and destination models", () => {
  const ev = (id: number, name: string, at: string, scope: "marketing" | "denied" = "marketing", source = "s1"): InspectedEvent => ({
    id, event_id: `e${id}`, event_name: name, source_id: source, occurred_at: at, received_at: at, consent_scope: scope, payload: {}, deliveries: [],
  });

  it("merges overlapping polls into one newest-first stream and filters it", () => {
    const first = [ev(1, "page_view", "2026-01-01T00:00:01Z"), ev(2, "purchase", "2026-01-01T00:00:02Z")];
    const second = [ev(2, "purchase", "2026-01-01T00:00:02Z"), ev(3, "purchase", "2026-01-01T00:00:03Z", "denied", "s2")];
    const merged = mergeEvents(first, second);
    assert.deepEqual(merged.map((e) => e.id), [3, 2, 1]);
    assert.deepEqual(mergeEvents(merged, [], 2).map((e) => e.id), [3, 2]);
    assert.deepEqual(filterEvents(merged, { name: "purch", sourceId: "", consentScope: "" }).map((e) => e.id), [3, 2]);
    assert.deepEqual(filterEvents(merged, { name: "", sourceId: "s2", consentScope: "denied" }).map((e) => e.id), [3]);
  });

  it("turns health into a card with circuit, dead letter and consent counts", () => {
    const base: DestinationHealth = {
      destination_id: "d", type: "meta", enabled: true, test_mode: false, window_hours: 24, needs_reauth: false, paused: false, paused_reason: null,
      counts: { delivered: 97, dead: 2, dropped: 1, blocked_consent: 5, pending: 3 }, success_rate: 0.97, queue: { pending: 3, in_flight: 1 },
      last_error: null, last_success_at: null, match_inputs: { events: 100, present: { em: 90 } },
    };
    const c = healthCard(base);
    assert.deepEqual([c.state, c.delivered, c.failed, c.deadLetter, c.blockedConsent, c.queued, c.circuitOpen, c.successRate], ["healthy", 97, 3, 2, 5, 4, false, "97.0%"]);
    const paused = healthCard({ ...base, paused: true, paused_reason: "too many 5xx" });
    assert.deepEqual([paused.state, paused.circuitOpen, paused.pausedReason, paused.tone], ["paused", true, "too many 5xx", "danger"]);
    assert.equal(healthCard({ ...base, success_rate: 0.5 }).state, "degraded");
    assert.equal(healthCard({ ...base, counts: {}, success_rate: null }).successRate, "n/a");
  });

  it("reconciles delivery outcomes without counting consent blocks as failures", () => {
    const overview = {
      consent: [{ scope: "marketing", events: 30 }, { scope: "denied", events: 10 }],
      destinations: [
        { id: "1", name: "Ads", type: "meta", enabled: true, test_mode: false, paused_reason: null, needs_reauth: false, delivered: 90, failed: 10, blocked_consent: 40, pending: 1, success_rate: 0.9 },
        { id: "2", name: "Analytics", type: "ga4", enabled: true, test_mode: false, paused_reason: "circuit", needs_reauth: false, delivered: 10, failed: 0, blocked_consent: 0, pending: 0, success_rate: 1 },
      ],
    } as unknown as GrowthOverview;
    const r = reconcile(overview);
    assert.deepEqual([r.delivered, r.failed, r.blockedConsent, r.deliveryRate, r.marketingConsentShare], [100, 10, 40, "90.9%", "75.0%"]);
    assert.deepEqual(r.attention.map((a) => a.destination), ["Ads", "Analytics"]);
  });

  it("validates replay windows", () => {
    const now = new Date("2026-05-10T12:00:00Z");
    assert.equal(replayRange("2026-05-10T10:00", "2026-05-09T10:00", now).ok, false);
    assert.equal(replayRange("", "2026-05-09T10:00", now).ok, false);
    assert.equal(replayRange("2026-05-09T10:00Z", "2026-05-12T10:00Z", now).ok, false);
    const ok = replayRange("2026-05-08T12:00:00Z", "2026-05-10T11:00:00Z", now);
    assert.ok(ok.ok);
    assert.deepEqual([ok.from, ok.to, ok.days], ["2026-05-08T12:00:00.000Z", "2026-05-10T11:00:00.000Z", 2]);
  });
});

describe("holdout lift summary", () => {
  const arm = (profiles: number, converters: number, net: number, variance: number): HoldoutArmRevenue =>
    ({ profiles, converters, grossRevenueMinor: net + 1_000, refundsMinor: 1_000, netRevenueMinor: net, netRevenueVariance: variance });
  // The real report builder is the oracle: the summary reads what the server sends.
  const report = (over: { expectedHoldoutShare?: number; cuped?: boolean } = {}) => buildJourneyHoldoutLiftReport({
    journeyId: "j1", splitNodeId: "split", currency: "USD", windowDays: 30, asOf: "2026-02-01T00:00:00Z", minProfilesPerArm: 100,
    treatment: arm(4_000, 600, 4_000 * 900, 250_000), holdout: arm(1_000, 100, 1_000 * 600, 250_000),
    excluded: { suppressed: 3, erased: 1 },
    ...(over.cuped ? { cuped: { lookbackDays: 30, treatmentPreMean: 500, holdoutPreMean: 505, treatmentPreVariance: 200_000, holdoutPreVariance: 200_000, treatmentCovariance: 150_000, holdoutCovariance: 150_000 } } : {}),
    ...(over.expectedHoldoutShare !== undefined ? { expectedHoldoutShare: over.expectedHoldoutShare } : {}),
    sequentialAlpha: 0.05,
  }) as unknown as JourneyHoldoutLiftResponse;

  it("formats arms and raw lift as signed money in the report currency", () => {
    const r = report();
    const s = summarizeHoldoutLift(r);
    assert.deepEqual(s.arms.map((a) => [a.arm, a.profiles, a.perUser]), [["Treatment", 4_000, "9.00 USD"], ["Holdout", 1_000, "6.00 USD"]]);
    assert.equal(s.raw.lift, "+3.00 USD");
    assert.equal(s.raw.lift, signedMinor(r.net_revenue_per_user.absolute_lift_minor, "USD"));
    assert.equal(s.cuped, null);
    assert.equal(s.srm.tone, "neutral", "no expected share means SRM was not checked, which is not the same as healthy");
    assert.match(s.notes.join(" "), /Left out 3 suppressed and 1 erased/);
  });

  it("shows CUPED variance reduction and the mSPRT verdict", () => {
    const r = report({ cuped: true, expectedHoldoutShare: 0.2 });
    const s = summarizeHoldoutLift(r);
    assert.ok(r.cuped && r.sequential?.net_revenue_per_user);
    assert.equal(s.cuped!.varianceReduction, `${r.cuped.variance_reduction_pct.toFixed(1)}%`);
    assert.ok(r.cuped.variance_reduction_pct > 0);
    assert.equal(s.cuped!.lookbackDays, 30);
    assert.equal(s.srm.tone, "ok");
    const seq = r.sequential.net_revenue_per_user;
    assert.equal(s.sequential.tone, seq.statistically_significant ? "ok" : "neutral");
    assert.match(s.sequential.badge, seq.statistically_significant ? /safe to stop/ : /keep collecting/);
    assert.equal(s.sequential.basis, "CUPED-adjusted revenue");
    assert.equal(s.verdict.tone, r.cuped.statistically_significant ? "ok" : "neutral");
  });

  it("raises a danger SRM alert and refuses to call the test when assignment is broken", () => {
    const r = report({ cuped: true, expectedHoldoutShare: 0.5 });
    assert.equal(r.srm?.detected, true);
    const s = summarizeHoldoutLift(r);
    assert.equal(s.srm.tone, "danger");
    assert.match(s.srm.text, /Sample ratio mismatch: holdout is 20\.0% of profiles, expected 50\.0%/);
    assert.deepEqual(s.verdict, { tone: "danger", text: "Not trustworthy: sample ratio mismatch." });
    assert.notEqual(s.sequential.tone, "ok");
  });

  it("shows neutral not-tested SRM status when total profiles across arms is below 20", () => {
    const small = buildJourneyHoldoutLiftReport({
      journeyId: "j1", splitNodeId: "split", currency: "USD", windowDays: 30, asOf: "2026-02-01T00:00:00Z", minProfilesPerArm: 100,
      treatment: arm(12, 2, 12 * 900, 100), holdout: arm(4, 1, 4 * 600, 100),
      excluded: { suppressed: 0, erased: 0 }, expectedHoldoutShare: 0.2, sequentialAlpha: 0.05,
    }) as unknown as JourneyHoldoutLiftResponse;
    const s = summarizeHoldoutLift(small);
    assert.equal(s.srm.tone, "neutral");
    assert.match(s.srm.text, /Sample ratio not tested yet/);
  });

  it("checks the lift form against the server's bounds", () => {
    const form = { currency: "usd", windowDays: "30", cupedLookbackDays: "30", expectedHoldoutShare: "", sequentialAlpha: "0.05", splitNodeId: " " };
    assert.deepEqual(liftQueryFromForm(form), { ok: true, query: { currency: "USD", windowDays: 30, sequentialAlpha: 0.05, cupedLookbackDays: 30 } });
    assert.deepEqual(liftQueryFromForm({ ...form, cupedLookbackDays: "", expectedHoldoutShare: "0.1", splitNodeId: "split" }),
      { ok: true, query: { currency: "USD", windowDays: 30, sequentialAlpha: 0.05, expectedHoldoutShare: 0.1, splitNodeId: "split" } });
    for (const bad of [{ currency: "US" }, { windowDays: "0" }, { windowDays: "1.5" }, { cupedLookbackDays: "400" }, { expectedHoldoutShare: "1" }, { sequentialAlpha: "0.5" }]) {
      assert.equal(liftQueryFromForm({ ...form, ...bad }).ok, false, JSON.stringify(bad));
    }
  });
});

describe("frequency cap draft validation", () => {
  const rule = { id: "r1", scope: "email", maxSends: 2, windowSec: 86_400 };
  const drafts: unknown[] = [
    STARTER_FREQUENCY_CAPS,
    { rules: [] },
    { rules: [rule], cooldownSec: { sms: 60 }, quietHours: { startHour: 22, endHour: 8, timezone: "Europe/Berlin" } },
    { rules: [rule], quietHours: { startHour: 0, endHour: 23, timezone: "UTC" } },
    { rules: [{ ...rule, allowTransactionalOverride: true }] },
    { rules: [rule, { ...rule }] },
    { rules: [{ ...rule, scope: "fax" }] },
    { rules: [{ ...rule, maxSends: 0 }] },
    { rules: [{ ...rule, maxSends: 10_001 }] },
    { rules: [{ ...rule, maxSends: 1.5 }] },
    { rules: [{ ...rule, windowSec: 0 }] },
    { rules: [{ ...rule, windowSec: 366 * 86_400 + 1 }] },
    { rules: [{ ...rule, id: "-bad" }] },
    { rules: [{ ...rule, extra: 1 }] },
    { rules: [{ ...rule, allowTransactionalOverride: "yes" }] },
    { rules: Array.from({ length: 51 }, (_, i) => ({ ...rule, id: `r${i}` })) },
    { rules: [rule], cooldownSec: { fax: 60 } },
    { rules: [rule], cooldownSec: { email: 0 } },
    { rules: [rule], quietHours: { startHour: 5, endHour: 5, timezone: "UTC" } },
    { rules: [rule], quietHours: { startHour: 24, endHour: 5, timezone: "UTC" } },
    { rules: [rule], quietHours: { startHour: 22, endHour: 8, timezone: "Mars/Base" } },
    { rules: [rule], quietHours: { startHour: 22, endHour: 8, timezone: "Europe/Berlin", extra: true } },
    { rules: "none" },
    { rules: [rule], extra: true },
    {},
  ];

  it("accepts and refuses exactly what the server's policy schema does", () => {
    for (const draft of drafts) {
      const server = FrequencyCapPolicySchema.safeParse({ workspaceId: "00000000-0000-4000-8000-000000000001", ...(draft as object) }).success;
      assert.equal(validateFrequencyCapDraft(JSON.stringify(draft)).ok, server, JSON.stringify(draft).slice(0, 120));
    }
  });

  it("lists every problem, not just the first", () => {
    const r = validateFrequencyCapDraft(JSON.stringify({ rules: [rule, { ...rule, maxSends: 0 }], quietHours: { startHour: 5, endHour: 5, timezone: "Mars/Base" } }));
    assert.deepEqual(r.ok ? [] : r.errors, [
      "Rule 2: id r1 is used twice. Rule ids must be unique.",
      "Rule 2: maxSends is a whole number from 1 to 10000.",
      "quietHours needs distinct start and end hours.",
      "quietHours.timezone is an IANA timezone, such as Europe/Berlin (got Mars/Base).",
    ]);
    const broken = validateFrequencyCapDraft("{");
    assert.match(broken.ok ? "" : broken.errors[0]!, /^Not valid JSON/);
  });

  it("reads a policy back in plain words", () => {
    assert.deepEqual(describeFrequencyCaps(STARTER_FREQUENCY_CAPS), [
      "all-daily: at most 3 all channels sends per 1d",
      "sms-weekly: at most 2 sms sends per 7d",
      "cooldown: 1h after the last all channels send",
      "quiet hours: 21:00 to 08:00 America/New_York",
    ]);
  });
});

describe("profile decision summary", () => {
  const resolved = (over: Partial<Extract<ProfileDecisionResponse, { status: "resolved" }>> = {}): ProfileDecisionResponse => ({
    status: "resolved", as_of: "2026-01-02T00:00:00Z", profile_id: "p1", matched_by: { id_type: "email_hash", id_value_norm: "ab".repeat(32) },
    traits: { tier: "gold" }, scores: { p_alive: 0.4 }, audiences: [{ audience_id: "a1", name: "VIP" }, { audience_id: "a2", name: null }],
    holdouts: [{ journey_id: "j1", split_node_id: "s", arm: "control", is_holdout: true, assigned_at: "2026-01-01T00:00:00Z" }],
    consent: { sms: "subscribed", email: "unsubscribed" }, cache: { hit: true }, ...over,
  });

  it("summarizes a resolved decision without the matched identifier value", () => {
    const s = formatDecisionSummary(resolved());
    assert.deepEqual([s.status, s.statusTone, s.cache, s.cacheTone, s.profileId, s.matchedBy, s.audienceCount], ["resolved", "ok", "HIT", "ok", "p1", "email_hash", 2]);
    assert.deepEqual(s.audiences.map((a) => a.name), ["VIP", "a2"]);
    assert.deepEqual(s.holdouts.map((h) => h.label), ["holdout · control"]);
    assert.deepEqual(s.consent.map((c) => [c.channel, c.status, c.tone]), [["email", "unsubscribed", "warn"], ["sms", "subscribed", "ok"]]);
    assert.equal(JSON.stringify(s).includes("ab".repeat(32)), false);
  });

  it("calls out suppression, erasure, misses and cache misses", () => {
    const suppressed = formatDecisionSummary(resolved({ consent: { email: "suppressed" }, cache: { hit: false } }));
    assert.deepEqual([suppressed.status, suppressed.statusTone, suppressed.cache, suppressed.statusText], ["suppressed", "warn", "MISS", "Resolved, but suppressed on email."]);
    const erased = formatDecisionSummary({ status: "erased", as_of: "2026-01-02T00:00:00Z", profile_id: "p1" });
    assert.deepEqual([erased.status, erased.statusTone, erased.cache, erased.audienceCount], ["erased", "danger", "MISS", 0]);
    const missing = formatDecisionSummary({ status: "not_found", as_of: "2026-01-02T00:00:00Z" });
    assert.deepEqual([missing.status, missing.profileId, missing.cache], ["not_found", null, "MISS"]);
  });

  it("builds the strict request body the decision route accepts", () => {
    assert.deepEqual(decisionRequest("user_id", " u-42 ", { bypassCache: false }), { ok: true, input: { customer_id: "u-42" } });
    assert.deepEqual(decisionRequest("email", "ada@example.com", { bypassCache: true }), { ok: true, input: { email: "ada@example.com", bypass_cache: true } });
    assert.deepEqual(decisionRequest("profile_id", "9F0C0C3E-0000-4000-8000-000000000001", { bypassCache: false }), { ok: true, input: { profile_id: "9F0C0C3E-0000-4000-8000-000000000001" } });
    for (const [lookup, value] of [["profile_id", "p1"], ["email", "ada"], ["phone", "123"], ["user_id", ""], ["user_id", "x".repeat(129)]] as const) {
      assert.equal(decisionRequest(lookup, value, { bypassCache: false }).ok, false, `${lookup} ${value}`);
    }
  });
});
