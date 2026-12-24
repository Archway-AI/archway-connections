import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { canonicalJsonV1 } from "../config-v1.ts";
import { synthesizeCutoverPlan } from "./cutover-synthesis.ts";
import type { CutoverSynthesisBundle, CutoverSynthesisInput } from "./cutover-synthesis.ts";
import { diffDualRunEvents, DualRunDiffOptionsSchema, DualRunEventSchema } from "./dual-run-diff.ts";
import type { DualRunEvent, DualRunParityDiff } from "./dual-run-diff.ts";
import type { CutoverTarget } from "./types.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1) + seconds * 1_000).toISOString();
const delivered = (e: DualRunEvent): DualRunEvent => ({ ...e, delivery_status: "delivered" });
const codes = (findings: readonly { code: string }[]) => findings.map((f) => f.code);

/** n page views and n purchases that match exactly on both sides. */
function cleanStreams(n: number): { inc: DualRunEvent[]; arch: DualRunEvent[] } {
  const inc: DualRunEvent[] = [];
  for (let i = 0; i < n; i++) {
    inc.push({ event_id: `pv-${i}`, event_name: "page_view", received_at: at(i), properties: { path: `/p/${i}` } });
    inc.push({ event_id: `buy-${i}`, event_name: "purchase", source: "server", order_id: `order-${i}`, currency: "USD", revenue_minor: 1_000 + i, received_at: at(i) });
  }
  return { inc, arch: inc.map(delivered) };
}

const TARGETS: CutoverTarget[] = [
  { incumbent_destination: "Google Analytics 4", mode: "segment_handoff", archway_destination: "GA4 Direct", archway_type: "ga4", relay_destination: "Segment Relay", segment_target: "Google Analytics 4" },
  { incumbent_destination: "Facebook CAPI", mode: "direct_enable", archway_destination: "Meta Direct", archway_type: "meta", relay_destination: null, segment_target: null },
  { incumbent_destination: "Mixpanel", mode: "keep_incumbent", archway_destination: null, archway_type: null, relay_destination: null, segment_target: null },
];
const CONFIG_SHA = "c".repeat(64);

function synth(diff: DualRunParityDiff | Record<string, unknown>, extra: Partial<CutoverSynthesisInput> = {}): CutoverSynthesisBundle {
  return synthesizeCutoverPlan({
    incumbent: "segment", workspace_id: "acme-shop", config_sha256: CONFIG_SHA, dual_run_diff: diff as CutoverSynthesisInput["dual_run_diff"],
    cutover_targets: TARGETS, secrets_env_confirmed: true, ...extra,
  });
}

const SWITCHING = new Set(["preview_handoff", "switch_handoff", "enable_direct", "rollback_handoff", "disable_direct"]);

describe("diffDualRunEvents", () => {
  it("joins by event_id, then by order ID and canonical name for purchases and refunds only", () => {
    const inc: DualRunEvent[] = [
      { event_id: "a1", event_name: "Product Viewed" },
      { event_id: "browser-1", event_name: "Order Completed", order_id: "o-1", currency: "USD", revenue_minor: 5_000 },
      { event_id: "r-inc", event_name: "Order Refunded", order_id: "o-1", currency: "USD", refund_minor: 1_000 },
      { event_id: "c-inc", event_name: "Checkout Started", order_id: "o-1" },
      { event_id: "lost", event_name: "Product Viewed" },
    ];
    const arch = ([
      { event_id: "a1", event_name: "product_view" },
      { event_id: "server-1", event_name: "purchase", source: "server", order_id: "o-1", currency: "USD", revenue_minor: 5_000 },
      { event_id: "r-arch", event_name: "refund", order_id: "o-1", currency: "USD", refund_minor: 1_000 },
      { event_id: "c-arch", event_name: "checkout_started", order_id: "o-1" },
    ] satisfies DualRunEvent[]).map(delivered);
    const diff = diffDualRunEvents({ events: inc }, arch);
    assert.deepEqual(diff.summary, {
      incumbent_events: 5, archway_events: 4, joined_by_event_id: 1, joined_by_order_id: 2,
      missing_in_archway: 2, extra_in_archway: 1, intentional_privacy_blocks: 0, unexplained_missing_ppm: 400_000,
    });
    const byName = Object.fromEntries(diff.event_deltas.map((d) => [d.event_name, d]));
    assert.equal(byName.purchase!.joined, 1);
    assert.equal(byName.refund!.joined, 1);
    assert.deepEqual([byName.checkout_started!.missing_in_archway, byName.checkout_started!.extra_in_archway], [1, 1]);
    assert.equal(byName.product_view!.missing_in_archway, 1);
    assert.equal(diff.verdict, "blocked");
    assert.ok(codes(diff.blockers).includes("missing_events"));
    assert.deepEqual(diff.revenue_deltas.map((r) => [r.kind, r.drift_ppm]), [["purchase", 0], ["refund", 0]]);
  });

  it("measures revenue, tax, shipping and refund drift in minor units", () => {
    const base = { currency: "USD", source: "server" as const };
    const inc: DualRunEvent[] = [
      { ...base, event_id: "A", event_name: "purchase", order_id: "A", revenue_minor: 10_000, tax_minor: 800 },
      { ...base, event_id: "B", event_name: "purchase", order_id: "B", revenue_minor: 5_000 },
      { ...base, event_id: "D", event_name: "purchase", order_id: "D", revenue_minor: 3_000, shipping_minor: 500 },
      { ...base, event_id: "C", event_name: "refund", order_id: "C", refund_minor: 2_000 },
    ];
    const arch: DualRunEvent[] = [
      { ...base, event_id: "A", event_name: "purchase", order_id: "A", revenue_minor: 9_200, tax_minor: 800 },
      { ...base, event_id: "B", event_name: "purchase", order_id: "B", revenue_minor: 4_000 },
      { ...base, event_id: "D", event_name: "purchase", order_id: "D", revenue_minor: 3_000 },
      { ...base, event_id: "C", event_name: "refund", order_id: "C", refund_minor: 1_500 },
    ].map(delivered);
    const diff = diffDualRunEvents(inc, arch);
    const [purchase, refund] = diff.revenue_deltas;
    assert.deepEqual(purchase, {
      kind: "purchase", currency: "USD", orders_compared: 3, incumbent_minor: 18_000, archway_minor: 16_200, delta_minor: -1_800, drift_ppm: 100_000,
      tax: { incumbent_minor: 800, archway_minor: 800, delta_minor: 0 },
      shipping: { incumbent_minor: 500, archway_minor: 0, delta_minor: -500 },
      discrepancies: [{ cause: "tax", orders: 1, delta_minor: -800 }, { cause: "unexplained", orders: 1, delta_minor: -1_000 }],
    });
    assert.deepEqual([refund!.kind, refund!.delta_minor, refund!.drift_ppm, refund!.discrepancies], ["refund", -500, 250_000, [{ cause: "refund_amount", orders: 1, delta_minor: -500 }]]);
    assert.deepEqual(codes(diff.blockers), ["refund_drift", "revenue_drift"]);
    assert.ok(diff.reviews.some((r) => r.code === "shipping_drift" && r.subject === "purchase:USD"));
    assert.deepEqual(diff.sample_diffs.filter((s) => s.kind === "revenue_drift").map((s) => [s.event_name, s.cause, s.numeric_delta]), [
      ["purchase", "tax", -800], ["purchase", "unexplained", -1_000], ["refund", "refund_amount", -500],
    ]);
    assert.equal(diff.auto_rollback_triggers.find((t) => t.metric === "revenue_drift_ppm")!.observed, 250_000);
  });

  it("counts property key drift per event name without echoing values", () => {
    const inc = [{ event_id: "e1", event_name: "product_view", properties: { sku: "SKU-1", price: 10, tags: ["a"], meta: { color: "crimson", size: "m" }, "jane@example.com": true } }];
    const arch = [delivered({ event_id: "e1", event_name: "product_view", properties: { sku: "SKU-2", price: "10", tags: ["a"], meta: { color: "crimson", weight: 2 } } })];
    const diff = diffDualRunEvents(inc, arch);
    assert.deepEqual(diff.property_drifts.map((r) => [r.property_key, r.missing_in_archway, r.extra_in_archway, r.type_mismatch, r.value_mismatch, r.drift_rate_ppm]), [
      ["[redacted]", 1, 0, 0, 0, 1_000_000],
      ["meta.size", 1, 0, 0, 0, 1_000_000],
      ["meta.weight", 0, 1, 0, 0, 1_000_000],
      ["price", 0, 0, 1, 0, 1_000_000],
      ["sku", 0, 0, 0, 1, 1_000_000],
    ]);
    assert.ok(diff.reviews.some((r) => r.code === "property_drift" && r.subject === "product_view" && r.count === 5));
    const text = JSON.stringify(diff);
    for (const value of ["SKU-1", "SKU-2", "jane@example.com", "crimson"]) assert.equal(text.includes(value), false, value);
  });

  it("reports p50, p95 and max received_at skew and flags p95 above the limit", () => {
    const inc: DualRunEvent[] = [];
    const arch: DualRunEvent[] = [];
    for (let i = 1; i <= 21; i++) {
      inc.push({ event_id: `l${i}`, event_name: "page_view", received_at: at(0) });
      arch.push(delivered({ event_id: `l${i}`, event_name: "page_view", received_at: at(i === 21 ? 120 : i) }));
    }
    const loose = diffDualRunEvents(inc, arch);
    assert.deepEqual(loose.latency_skew_ms, { compared: 21, p50: 11_000, p95: 20_000, max: 120_000, breaches: 1 });
    assert.equal(codes(loose.reviews).includes("latency_skew"), false);
    assert.deepEqual(loose.sample_diffs.filter((s) => s.kind === "latency_breach").map((s) => s.numeric_delta), [120_000]);

    const tight = diffDualRunEvents(inc, arch, { maxLatencySkewMs: 15_000 });
    assert.equal(tight.latency_skew_ms.breaches, 6);
    assert.ok(codes(tight.reviews).includes("latency_skew"));
  });

  it("sets intentional privacy blocks apart from consent-gate violations", () => {
    const inc: DualRunEvent[] = [
      { event_id: "k1", event_name: "page_view", consent_scope: "denied" },
      { event_id: "k2", event_name: "page_view", consent_scope: "marketing" },
      { event_id: "k3", event_name: "page_view", consent_scope: "denied" },
      { event_id: "k4", event_name: "page_view", consent_scope: "marketing" },
    ];
    const arch: DualRunEvent[] = [
      { event_id: "k1", event_name: "page_view", consent_scope: "denied", delivery_status: "blocked_consent" },
      { event_id: "k2", event_name: "page_view", consent_scope: "marketing", delivery_status: "blocked_consent" },
      { event_id: "k4", event_name: "page_view", consent_scope: "marketing", delivery_status: "delivered" },
    ];
    const diff = diffDualRunEvents(inc, arch);
    assert.equal(diff.summary.intentional_privacy_blocks, 2);
    assert.equal(diff.summary.unexplained_missing_ppm, 0);
    assert.deepEqual(diff.consent_divergence, {
      archway_blocked: 2, intentional_privacy_blocks: 2, blocked_despite_grant: 1, consent_signal_lost: 0,
      delivered_despite_incumbent_denial: 0, scope_mismatch: 0, violations: 1,
    });
    assert.deepEqual(codes(diff.blockers), ["consent_gate_blocked_granted_events"]);
    assert.equal(diff.auto_rollback_triggers.find((t) => t.metric === "consent_gate_violations")!.observed, 1);
  });

  it("treats Archway-side denied consent delivered (or status omitted) as a consent violation and blocker", () => {
    const inc: DualRunEvent[] = [
      { event_id: "d1", event_name: "page_view", consent_scope: "marketing" },
      { event_id: "d2", event_name: "page_view" },
    ];
    const arch: DualRunEvent[] = [
      { event_id: "d1", event_name: "page_view", consent_scope: "denied", delivery_status: "delivered" },
      { event_id: "d2", event_name: "page_view", consent_scope: "denied" },
      { event_id: "d3-unjoined", event_name: "page_view", consent_scope: "denied", delivery_status: "delivered" },
    ];
    const diff = diffDualRunEvents(inc, arch);
    assert.equal(diff.verdict, "blocked");
    assert.equal(diff.consent_divergence.delivered_despite_incumbent_denial, 3);
    assert.equal(diff.consent_divergence.violations, 3);
    assert.ok(codes(diff.blockers).includes("consent_conflict"));
    assert.equal(diff.auto_rollback_triggers.find((t) => t.metric === "consent_gate_violations")!.observed, 3);
    assert.ok(diff.sample_diffs.some((s) => s.kind === "consent_violation" && s.cause === "delivered_despite_archway_denial" && s.count === 3));
  });

  it("never emits raw emails, phones, IPs, click IDs, identity hashes or order IDs", () => {
    const email = "Jane.Doe+promo@gmail.com";
    const archEmailHash = sha("janedoe@gmail.com");
    const inc: DualRunEvent[] = [{
      event_id: "p1", event_name: "Order Completed", order_id: "ORD-99812", currency: "USD", revenue_minor: 4_200,
      identifiers: { email, phone: "+14155550100", click_ids: { gclid: "Cj0KCQiA-gclid-value" } },
      properties: { ip: "203.0.113.9", contact: { phone: "4155550100" }, "user@example.com": 1 },
    }];
    const arch: DualRunEvent[] = [delivered({
      event_id: "p1-server", event_name: "purchase", source: "server", order_id: "ORD-99812", currency: "USD", revenue_minor: 4_100,
      identifiers: { email_sha256: archEmailHash, phone_sha256: sha("14155550100"), click_ids: { gclid: "Cj0KCQiA-other-gclid" } },
      properties: { ip: "198.51.100.7", contact: { phone: "+14155550100" } },
    })];
    const diff = diffDualRunEvents(inc, arch);
    assert.equal(diff.summary.joined_by_order_id, 1);
    assert.deepEqual(diff.identifier_parity.map((r) => [r.input, r.mismatch_causes.map((c) => c.cause)]), [
      ["click_id:gclid", ["unexplained"]], ["email", ["gmail_dot_plus_normalization"]], ["phone", ["phone_e164_format"]],
    ]);
    const forbidden = [
      email, email.toLowerCase(), "janedoe@gmail.com", "user@example.com", "+14155550100", "4155550100", "203.0.113.9", "198.51.100.7",
      "Cj0KCQiA-gclid-value", "Cj0KCQiA-other-gclid", "ORD-99812", archEmailHash, sha(email.toLowerCase()), sha("+14155550100"), sha("14155550100"),
    ];
    const bundle = synth(diff, { secrets_env_confirmed: false });
    for (const [label, out] of [["diff", diff], ["bundle", bundle]] as const) {
      const text = JSON.stringify(out);
      for (const value of forbidden) assert.equal(text.includes(value), false, `${label} leaked ${value.slice(0, 8)}…`);
    }
  });

  it("is ready with score 100 on matching streams and has a stable, order-independent digest", () => {
    const { inc, arch } = cleanStreams(50);
    const diff = diffDualRunEvents(inc, arch, { incumbent: "segment" });
    assert.equal(diff.verdict, "ready_for_cutover");
    assert.equal(diff.readiness_score_0_100, 100);
    assert.deepEqual([diff.blockers, diff.reviews, diff.sample_diffs], [[], [], []]);
    const { diff_sha256, ...body } = diff;
    assert.equal(diff_sha256, sha(canonicalJsonV1(body)));
    assert.equal(diffDualRunEvents([...inc].reverse(), [...arch].reverse(), { incumbent: "segment" }).diff_sha256, diff_sha256);
    assert.notEqual(diffDualRunEvents(inc, arch, { incumbent: "segment", maxCountDriftPpm: 1 }).diff_sha256, diff_sha256);
  });

  it("blocks invalid streams and rejects unknown options and event keys", () => {
    const bad = diffDualRunEvents({ events: [{ event_name: "x", ssn: "123" }] }, []);
    assert.equal(bad.verdict, "blocked");
    assert.ok(bad.blockers.some((b) => b.code === "invalid_stream" && b.subject === "incumbent"));
    assert.equal(JSON.stringify(bad).includes("123"), false);
    assert.equal(DualRunEventSchema.safeParse({ event_name: "x", occurred_at: "yesterday" }).success, false);
    assert.equal(DualRunDiffOptionsSchema.safeParse({ maxSampleDiffs: 101 }).success, false);
    assert.throws(() => diffDualRunEvents([], [], { surprise: 1 } as never));
  });

  it("bounds sample diffs and dedupes identical ones with a count", () => {
    const inc = Array.from({ length: 300 }, (_, i) => ({ event_id: `m${i}`, event_name: `event_${i % 40}` }));
    const diff = diffDualRunEvents(inc, [delivered({ event_id: "m0", event_name: "event_0" })], { maxSampleDiffs: 7 });
    assert.equal(diff.sample_diffs.length, 7);
    assert.deepEqual(diff.sample_diffs[0], { event_name: "event_0", kind: "missing_in_archway", cause: "unjoined", numeric_delta: null, count: 7 });
  });
});

describe("synthesizeCutoverPlan", () => {
  const ready = diffDualRunEvents(cleanStreams(20).inc, cleanStreams(20).arch);

  function assertNoSwitching(bundle: CutoverSynthesisBundle) {
    assert.equal(bundle.status, "held");
    assert.equal(bundle.one_command_script, null);
    assert.deepEqual(bundle.rollback_plan.steps, []);
    assert.deepEqual(bundle.phases.map((p) => p.phase), ["preflight", "canary", "handoff", "verify", "retire_incumbent"]);
    assert.ok(bundle.phases.every((p) => p.steps.every((s) => !SWITCHING.has(s.action) && !s.decision_card)));
    assert.ok(bundle.phases.filter((p) => p.phase !== "preflight").every((p) => p.steps.length === 0));
  }

  it("holds a blocked diff with explicit reasons and no traffic-switching command", () => {
    const blocked = diffDualRunEvents([{ event_id: "x", event_name: "page_view" }], []);
    const bundle = synth(blocked);
    assertNoSwitching(bundle);
    assert.deepEqual(bundle.held_by, ["parity_verdict_ready", "parity:empty_stream", "parity:missing_event_type", "parity:missing_events"]);
    assert.deepEqual(bundle.rollback_plan.auto_rollback_triggers, blocked.auto_rollback_triggers);
  });

  it("holds without targets, without secrets confirmation, and when the diff was edited", () => {
    assert.deepEqual(synth(ready, { cutover_targets: [] }).held_by, ["cutover_targets_present"]);
    assert.deepEqual(synth(ready, { cutover_targets: [TARGETS[2]!] }).held_by, ["cutover_targets_present"]);
    assert.deepEqual(synth(ready, { secrets_env_confirmed: false }).held_by, ["secrets_env_confirmed"]);
    const editedReady = { ...ready, readiness_score_0_100: 99 };
    const editedBundle = synth(editedReady);
    assertNoSwitching(editedBundle);
    assert.deepEqual(editedBundle.held_by, ["parity_digest_intact"]);
    const forged = { ...diffDualRunEvents([{ event_id: "x", event_name: "page_view" }], []), verdict: "ready_for_cutover", blockers: [] };
    const bundle = synth(forged);
    assertNoSwitching(bundle);
    assert.deepEqual(bundle.held_by, ["parity_digest_intact", "parity_verdict_ready"]);
  });

  it("holds when a re-signed ready diff has remaining findings, breached rollback triggers, incumbent mismatch, or duplicate switchable targets", () => {
    const resign = (patch: Record<string, unknown>) => {
      const { diff_sha256: _old, ...base } = ready;
      const body = { ...base, ...patch };
      return { ...body, diff_sha256: sha(canonicalJsonV1(body)) };
    };

    const withBlocker = synth(resign({ blockers: [{ code: "revenue_drift", severity: "blocker", count: 1, detail: "drift" }] }));
    assertNoSwitching(withBlocker);
    assert.deepEqual(withBlocker.held_by, ["parity_verdict_ready", "parity:revenue_drift"]);

    const withReview = synth(resign({ reviews: [{ code: "latency_skew", severity: "review", count: 1, detail: "skew" }] }));
    assertNoSwitching(withReview);
    assert.deepEqual(withReview.held_by, ["parity_verdict_ready", "parity:latency_skew"]);

    const withBreachedTrigger = synth(resign({
      auto_rollback_triggers: ready.auto_rollback_triggers.map((t) => (t.metric === "revenue_drift_ppm" ? { ...t, observed: t.threshold + 1 } : t)),
    }));
    assertNoSwitching(withBreachedTrigger);
    assert.deepEqual(withBreachedTrigger.held_by, ["parity_verdict_ready"]);

    const wrongIncumbent = synth(resign({ incumbent: "rudderstack" }), { incumbent: "segment" });
    assertNoSwitching(wrongIncumbent);
    assert.deepEqual(wrongIncumbent.held_by, ["parity_verdict_ready"]);

    const matchingIncumbent = synth(resign({ incumbent: "segment" }), { incumbent: "segment" });
    assert.equal(matchingIncumbent.status, "ready");

    const duplicateTargets = synth(ready, {
      cutover_targets: [
        TARGETS[0]!,
        { ...TARGETS[1]!, archway_destination: TARGETS[0]!.archway_destination },
      ],
    });
    assertNoSwitching(duplicateTargets);
    assert.deepEqual(duplicateTargets.held_by, ["cutover_targets_present"]);

    // Multiple non-switchable targets with archway_destination: null are allowed alongside unique switchable targets.
    const multiKeep = synth(ready, {
      cutover_targets: [
        ...TARGETS,
        { incumbent_destination: "Amplitude", mode: "keep_incumbent", archway_destination: null, archway_type: null, relay_destination: null, segment_target: null },
      ],
    });
    assert.equal(multiKeep.status, "ready");
  });

  it("plans canary, soak, handoff, verify, retire and an instant rollback when ready", () => {
    const bundle = synth(ready, { canary_pct: 50, soak_minutes: 30 });
    assert.equal(bundle.status, "ready");
    assert.deepEqual(bundle.held_by, []);
    assert.deepEqual(bundle.preflight_checks.map((c) => [c.id, c.status]), [
      ["parity_digest_intact", "pass"], ["parity_verdict_ready", "pass"], ["zero_consent_blockers", "pass"],
      ["secrets_env_confirmed", "pass"], ["cutover_targets_present", "pass"], ["config_digest_match", "at_run"],
    ]);
    const actions = Object.fromEntries(bundle.phases.map((p) => [p.phase, p.steps.map((s) => s.action)]));
    assert.deepEqual(actions, {
      preflight: ["verify_parity_digest", "verify_config_digest", "check_destination_health", "check_destination_health"],
      canary: ["enable_direct", "soak"],
      handoff: ["preview_handoff", "switch_handoff", "keep_incumbent"],
      verify: ["soak", "verify", "verify", "verify"],
      retire_incumbent: ["disable_incumbent", "disable_incumbent"],
    });
    const orders = bundle.phases.flatMap((p) => p.steps.map((s) => s.order));
    assert.deepEqual(orders, orders.map((_, i) => i + 1));
    const healthApis = bundle.phases.flatMap((p) => p.steps).filter((s) => s.api?.includes("/health")).map((s) => s.api!.split("/health")[1]);
    assert.deepEqual(healthApis, ["?hours=1", "?hours=1", "?hours=1&since={canary switch time}", "?hours=1&since={handoff switch time}"]);
    assert.deepEqual(bundle.phases[1]!.steps[1]!.body, { soak_minutes: 30, auto_rollback_triggers: ["delivery_error_rate_ppm", "revenue_drift_ppm", "missing_event_ppm", "consent_gate_violations"] });
    assert.deepEqual(bundle.rollback_plan.steps.map((s) => [s.order, s.action, s.decision_card]), [[1, "rollback_handoff", true], [2, "disable_direct", true]]);
    assert.deepEqual(bundle.rollback_plan.auto_rollback_triggers, ready.auto_rollback_triggers);

    const script = bundle.one_command_script!;
    assert.match(script, /^#!\/usr\/bin\/env bash\n/);
    assert.ok(script.includes("set -euo pipefail\n"));
    assert.ok(script.includes(`"\${ARCHWAY_ADMIN_KEY:?`));
    assert.ok(script.includes(`CONFIG_SHA256='${CONFIG_SHA}'`));
    assert.ok(script.includes("SOAK_SECONDS=1800"));

    const { bundle_sha256, ...body } = bundle;
    assert.equal(bundle_sha256, sha(canonicalJsonV1(body)));
    assert.equal(synth(ready, { canary_pct: 50, soak_minutes: 30, cutover_targets: [...TARGETS].reverse() }).bundle_sha256, bundle_sha256);
  });

  it("rejects unknown keys, out-of-range knobs and incomplete targets", () => {
    assert.throws(() => synth(ready, { surprise: true } as never));
    assert.throws(() => synth(ready, { canary_pct: 0 }));
    assert.throws(() => synth(ready, { soak_minutes: 2 }));
    assert.throws(() => synth(ready, { cutover_targets: [{ ...TARGETS[0]!, relay_destination: null }] }));
    assert.throws(() => synth({ verdict: "ready_for_cutover" }));
  });

  describe("one_command_script against a stub Admin API", () => {
    const KEY = "ak_live_STUBKEY_0123456789abcdef";
    const STUB_CURL = `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
let method = "GET", body, auth = false;
for (let i = 0; i < a.length - 1; i++) {
  if (a[i] === "-X") method = a[++i];
  else if (a[i] === "--data-binary") body = JSON.parse(a[++i]);
  else if (a[i] === "-D" || a[i] === "-o") i++;
  else if (a[i] === "-H") { const h = a[++i]; if (h.startsWith("@")) auth = fs.readFileSync(h.slice(1), "utf8").trim() === "authorization: Bearer " + process.env.ARCHWAY_ADMIN_KEY; }
}
const url = new URL(a[a.length - 1]);
const path = url.pathname.replace(/^\\/admin\\/v1\\/workspaces\\/acme-shop/, "") + url.search;
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ argv: a, method, path, body, auth }) + "\\n");
if (!auth) process.exit(22);
const out = (v) => process.stdout.write(JSON.stringify(v));
const ids = { "Segment Relay": "11111111-1111-4111-8111-111111111111", "GA4 Direct": "22222222-2222-4222-8222-222222222222", "Meta Direct": "33333333-3333-4333-8333-333333333333" };
if (path === "/config/export") process.stdout.write("HTTP/1.1 200 OK\\r\\nx-archway-config-sha256: " + process.env.STUB_CONFIG_SHA + "\\r\\n\\r\\n");
else if (path === "/destinations") out(Object.entries(ids).map(([name, id]) => ({ id, name })));
else if (path.includes("/health")) {
  const id = path.split("/")[2];
  const calls = fs.readFileSync(process.env.STUB_LOG, "utf8").split("\\n").filter((l) => l.includes(id + "/health")).length;
  if (id === process.env.STUB_EMPTY_HEALTH && calls > 1) {
    out({ success_rate: null, counts: {}, queue: { pending: 0, in_flight: 0 }, needs_reauth: false, paused: false });
  } else if (id === process.env.STUB_RETRY_ONLY && calls > 1) {
    out({ success_rate: null, counts: { pending: 12 }, queue: { pending: 12, in_flight: 0 }, needs_reauth: false, paused: false });
  } else if (id === process.env.STUB_QUEUED && calls > 1) {
    out({ success_rate: 1, counts: { delivered: 10, pending: 30, in_flight: 10 }, queue: { pending: 30, in_flight: 10 }, needs_reauth: false, paused: false });
  } else if (id === process.env.STUB_UNHEALTHY && calls > 1) {
    out({ success_rate: 0.5, counts: { delivered: 5, dead: 5 }, queue: { pending: 0, in_flight: 0 }, needs_reauth: false, paused: false });
  } else if (calls === 1) {
    // Preflight on a freshly-created disabled destination may have zero deliveries.
    out({ success_rate: null, counts: {}, queue: { pending: 0, in_flight: 0 }, needs_reauth: false, paused: false });
  } else {
    out({ success_rate: 1, counts: { delivered: 10 }, queue: { pending: 0, in_flight: 0 }, needs_reauth: false, paused: false });
  }
}
else if (path.endsWith("/segment-handoff")) out({ revision: "f".repeat(64), applied: body.revision !== undefined });
else if (method === "PATCH") out({ id: path.split("/")[2] });
else process.exit(22);
`;

    function run(opts: { unhealthy?: string; emptyHealth?: string; retryOnly?: string; queued?: string; soakMinutes?: number; maxQueuedRatio?: number } = {}): { status: number | null; calls: { method: string; path: string; body?: Record<string, string | boolean> }[]; log: string } {
      const dir = mkdtempSync(join(tmpdir(), "cutover-script-"));
      try {
        writeFileSync(join(dir, "curl"), STUB_CURL);
        writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n");
        chmodSync(join(dir, "curl"), 0o755);
        chmodSync(join(dir, "sleep"), 0o755);
        const script = synth(ready, {
          canary_pct: 50,
          ...(opts.soakMinutes ? { soak_minutes: opts.soakMinutes } : {}),
          ...(opts.maxQueuedRatio !== undefined ? { max_queued_ratio: opts.maxQueuedRatio } : {}),
        }).one_command_script!;
        writeFileSync(join(dir, "cutover.sh"), script);
        const log = join(dir, "calls.ndjson");
        writeFileSync(log, "");
        const res = spawnSync("bash", [join(dir, "cutover.sh")], {
          encoding: "utf8",
          env: {
            PATH: `${dir}:${process.env.PATH}`, ARCHWAY_ADMIN_KEY: KEY, CONNECTIONS_URL: "http://stub.test/", STUB_LOG: log, STUB_CONFIG_SHA: CONFIG_SHA,
            ...(opts.unhealthy ? { STUB_UNHEALTHY: opts.unhealthy } : {}),
            ...(opts.emptyHealth ? { STUB_EMPTY_HEALTH: opts.emptyHealth } : {}),
            ...(opts.retryOnly ? { STUB_RETRY_ONLY: opts.retryOnly } : {}),
            ...(opts.queued ? { STUB_QUEUED: opts.queued } : {}),
          },
        });
        const text = readFileSync(log, "utf8");
        return { status: res.status, calls: text.trim().split("\n").map((l) => JSON.parse(l)), log: text + res.stdout + res.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    /** Calls in order, with each `since` value replaced by `<since>`. `sinceOf` reads the real value. */
    const summary = (calls: ReturnType<typeof run>["calls"]) =>
      calls.map((c) => `${c.method} ${c.path.replace(/since=[^&]+/, "since=<since>")}${c.body?.to ? ` to=${c.body.to}` : ""}${c.body?.revision ? " apply" : ""}${c.body?.enabled !== undefined ? ` enabled=${c.body.enabled}` : ""}`);
    const sinceOf = (path: string) => {
      const raw = new URL(path, "http://x").searchParams.get("since");
      return raw === null ? null : Date.parse(raw);
    };

    it("runs the canary, soak, handoff and verify in order and keeps the key off argv", () => {
      const res = run();
      assert.equal(res.status, 0, res.log);
      const meta = "33333333-3333-4333-8333-333333333333";
      const relay = "11111111-1111-4111-8111-111111111111";
      const ga4 = "22222222-2222-4222-8222-222222222222";
      assert.deepEqual(summary(res.calls), [
        "GET /config/export", "GET /destinations", "GET /destinations", "GET /destinations",
        `GET /destinations/${meta}/health?hours=1`, `GET /destinations/${ga4}/health?hours=1`,
        `PATCH /destinations/${meta} enabled=true`,
        `GET /destinations/${meta}/health?hours=1&since=<since>`,
        `POST /destinations/${relay}/segment-handoff to=direct`, `POST /destinations/${relay}/segment-handoff to=direct apply`,
        `GET /destinations/${meta}/health?hours=1&since=<since>`, `GET /destinations/${ga4}/health?hours=1&since=<since>`,
      ]);
      assert.equal(res.log.includes(KEY), false);
    });

    it("windows each post-soak health check from its own wave's switch time with ?since=", () => {
      const started = Date.now();
      const res = run();
      assert.equal(res.status, 0, res.log);
      const health = res.calls.filter((c) => c.path.includes("/health"));
      assert.deepEqual(health.slice(0, 2).map((c) => sinceOf(c.path)), [null, null], "preflight checks the plain hours window");
      const post = health.slice(2);
      assert.ok(post.every((c) => /&since=\d{4}-\d{2}-\d{2}T\d{2}%3A\d{2}%3A\d{2}\.\d{3}Z$/.test(c.path)), "since is a URI-encoded ISO timestamp");
      const [canarySoak, canaryVerify, handoffVerify] = post.map((c) => sinceOf(c.path)!);
      assert.equal(canaryVerify, canarySoak, "the canary keeps its canary switch time through verify");
      assert.ok(canarySoak! >= started && handoffVerify! >= canarySoak!, "handoff targets count from the later handoff switch");
      const enable = res.calls.findIndex((c) => c.method === "PATCH");
      const preview = res.calls.findIndex((c) => c.path.endsWith("/segment-handoff"));
      assert.ok(enable > 0 && preview > enable, "switch times are taken right before each wave");
    });

    it("fails closed and rolls back when the post-soak queued share exceeds max_queued_ratio", () => {
      const meta = "33333333-3333-4333-8333-333333333333";
      const res = run({ queued: meta });
      assert.notEqual(res.status, 0);
      assert.match(res.log, /queued ratio 0\.8000 > max_queued_ratio 0\.5 \(queued=40, settled=10\)/);
      assert.match(res.log, /rolling back 1 target/);
      const calls = summary(res.calls);
      assert.equal(calls.some((c) => c.includes("segment-handoff")), false);
      assert.equal(calls.at(-1), `PATCH /destinations/${meta} enabled=false`);

      const tolerant = run({ queued: meta, maxQueuedRatio: 0.9 });
      assert.equal(tolerant.status, 0, tolerant.log);
    });

    it("bakes max_queued_ratio into the script and rejects ratios outside 0..1", () => {
      assert.ok(synth(ready).one_command_script!.includes("\nMAX_QUEUED_RATIO=0.5\n"));
      assert.ok(synth(ready, { max_queued_ratio: 0.25 }).one_command_script!.includes("\nMAX_QUEUED_RATIO=0.25\n"));
      assert.throws(() => synth(ready, { max_queued_ratio: 1.5 }));
      assert.throws(() => synth(ready, { max_queued_ratio: -0.1 }));
    });

    it("rolls the canary back when its health breaches the error-rate trigger", () => {
      const meta = "33333333-3333-4333-8333-333333333333";
      const res = run({ unhealthy: meta });
      assert.notEqual(res.status, 0);
      const calls = summary(res.calls);
      assert.deepEqual(calls.slice(-3), [`PATCH /destinations/${meta} enabled=true`, `GET /destinations/${meta}/health?hours=1&since=<since>`, `PATCH /destinations/${meta} enabled=false`]);
      assert.equal(calls.some((c) => c.includes("segment-handoff")), false);
      assert.match(res.log, /rolling back 1 target/);
    });

    it("fails closed and rolls back when post-soak canary has null success_rate (zero deliveries) or retries-only", () => {
      const meta = "33333333-3333-4333-8333-333333333333";
      const emptyRes = run({ emptyHealth: meta });
      assert.notEqual(emptyRes.status, 0);
      assert.equal(summary(emptyRes.calls).some((c) => c.includes("segment-handoff")), false);
      assert.match(emptyRes.log, /no settled deliveries after soak/);
      assert.match(emptyRes.log, /rolling back 1 target/);

      const retryRes = run({ retryOnly: meta });
      assert.notEqual(retryRes.status, 0);
      assert.equal(summary(retryRes.calls).some((c) => c.includes("segment-handoff")), false);
      assert.match(retryRes.log, /queued=12/);
      assert.match(retryRes.log, /rolling back 1 target/);
    });

    it("scales the health check window to cover multi-hour soaks", () => {
      const res = run({ soakMinutes: 180 });
      assert.equal(res.status, 0, res.log);
      const healthCalls = res.calls.filter((c) => c.path.includes("/health"));
      assert.ok(healthCalls.length > 0 && healthCalls.every((c) => /\/health\?hours=3(&since=[^&]+)?$/.test(c.path)));
    });
  });
});
