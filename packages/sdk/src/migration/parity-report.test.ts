import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { computeShadowParityReport, importSegmentPlan } from "./index.ts";
import type { CutoverTarget, ParitySample, ParitySampleEvent } from "./index.ts";
import { segmentCatalog } from "./fixtures.test.ts";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const EMAIL = "Jane.Doe+promo@Gmail.com";
const ORDER = "ord_private_1001";

function incumbent(): ParitySample {
  return {
    events: [
      { event_id: "msg_view_0001", event_name: "Product Viewed", identifiers: { email: EMAIL, click_ids: { fbclid: "fbclid_private" } }, consent_scope: "marketing" },
      { event_id: "msg_order_001", event_name: "Order Completed", source: "server", order_id: ORDER, currency: "usd", revenue_minor: 5000, tax_minor: 400, shipping_minor: 500, identifiers: { email_sha256: sha(EMAIL.toLowerCase()), phone: "+1 (415) 555-0100" }, consent_scope: "marketing" },
      { event_id: "msg_refund_01", event_name: "Order Refunded", order_id: ORDER, currency: "USD", refund_minor: 1000, consent_scope: "marketing" },
      { event_id: "msg_view_0002", event_name: "Product Viewed", consent_scope: "denied" },
    ],
  };
}

function archway(overrides: Record<string, Partial<ParitySampleEvent>> = {}, drop: readonly string[] = []): ParitySample {
  const events: ParitySampleEvent[] = [
    { event_id: "msg_view_0001", event_name: "product_view", identifiers: { email: EMAIL, click_ids: { fbclid: "fbclid_private" } }, consent_scope: "marketing", delivery_status: "delivered" },
    { event_id: "msg_order_001", event_name: "purchase", source: "server", order_id: ORDER, currency: "USD", revenue_minor: 5000, tax_minor: 400, shipping_minor: 500, identifiers: { email: EMAIL, phone: "+14155550100" }, consent_scope: "marketing", delivery_status: "delivered" },
    { event_id: "msg_refund_01", event_name: "refund", order_id: ORDER, currency: "USD", refund_minor: 1000, consent_scope: "marketing", delivery_status: "delivered" },
    { event_id: "msg_view_0002", event_name: "product_view", consent_scope: "denied", delivery_status: "blocked_consent" },
  ];
  return { events: events.filter((e) => !drop.includes(e.event_id!)).map((e) => ({ ...e, ...overrides[e.event_id!] })) };
}

function targets(): CutoverTarget[] {
  const result = importSegmentPlan({ catalog: segmentCatalog });
  assert.ok(result.ok);
  return [...result.cutover_targets];
}

function assertNoPii(report: unknown): void {
  const text = JSON.stringify(report);
  for (const value of [EMAIL, EMAIL.toLowerCase(), sha(EMAIL.toLowerCase()), sha("janedoe@gmail.com"), ORDER, "msg_view_0001", "fbclid_private", "4155550100"]) {
    assert.equal(text.includes(value), false, `report leaks ${value.slice(0, 8)}…`);
  }
}

describe("computeShadowParityReport", () => {
  it("is ready_for_cutover when only intentional privacy blocks differ", () => {
    const report = computeShadowParityReport(incumbent(), archway(), { incumbent: "segment", targets: targets() });
    assert.equal(report.verdict, "ready_for_cutover", JSON.stringify([report.blockers, report.reviews]));
    assert.deepEqual(report.consent, { archway_blocked: 1, intentional_privacy_blocks: 1, consent_signal_lost: 0, blocked_despite_grant: 0, delivered_despite_incumbent_denial: 0 });
    assert.deepEqual(report.event_counts.find((r) => r.event_name === "product_view"), {
      event_name: "product_view", incumbent: 2, archway: 1, intentional_privacy_blocks: 1, unexplained_delta: 0, variance_ppm: 0,
    });
    assert.deepEqual(report.name_normalization.map((n) => [n.incumbent, n.archway]), [
      ["Order Completed", "purchase"], ["Order Refunded", "refund"], ["Product Viewed", "product_view"],
    ]);
    assert.deepEqual(report.revenue.map((r) => [r.kind, r.currency, r.incumbent_minor, r.archway_minor, r.variance_ppm]), [
      ["purchase", "USD", 5000, 5000, 0], ["refund", "USD", 1000, 1000, 0],
    ]);
    assert.ok(report.identifiers.every((r) => r.matched === r.compared && r.dropped_by_archway === 0), JSON.stringify(report.identifiers));
    assert.equal(report.cutover_plan.status, "ready");
    const meta = report.cutover_plan.targets.find((t) => t.incumbent_destination === "Meta CAPI");
    assert.equal(meta?.mode, "segment_handoff");
    assert.deepEqual(meta?.steps.map((s) => [s.action, s.decision_card]), [
      ["preview_handoff", false], ["drain", false], ["switch_handoff", true], ["verify", false], ["rollback", true],
    ]);
    assert.equal(meta?.steps[2]?.api, "POST /admin/v1/workspaces/{workspace}/destinations/{relay_id}/segment-handoff");
    assert.deepEqual(meta?.steps[2]?.body, { direct_id: '{id of "Meta CAPI"}', target: "Facebook Conversions API (Actions)", to: "direct", revision: "{revision from the latest preview}" });
    assertNoPii(report);
  });

  it("is review_required for a Gmail normalization difference and a tax-and-shipping revenue basis", () => {
    const report = computeShadowParityReport(incumbent(), archway({
      msg_view_0001: { identifiers: { email_sha256: sha("janedoe@gmail.com"), click_ids: { fbclid: "fbclid_private" } } },
      msg_order_001: { revenue_minor: 5900 },
    }), { targets: targets() });
    assert.equal(report.verdict, "review_required", JSON.stringify(report.blockers));
    assert.deepEqual(report.reviews.map((f) => [f.code, f.subject]), [["email_normalization_differs", "email"], ["revenue_basis_mismatch", "USD"]]);
    assert.match(report.reviews[0]!.detail, /Google Ads expects them removed; Meta expects trim and lower-case only/);
    assert.match(report.reviews[1]!.detail, /config\.money\.purchase to "revenue"/);
    assert.deepEqual(report.revenue[0]?.discrepancies, [{ cause: "tax_and_shipping", orders: 1, delta_minor: 900 }]);
    assert.equal(report.cutover_plan.status, "held");
    assert.deepEqual(report.cutover_plan.held_by, ["email_normalization_differs", "revenue_basis_mismatch"]);
    assertNoPii(report);
  });

  it("is blocked by a missing event type, unexplained revenue variance, a lost consent signal and a hash mismatch", () => {
    const report = computeShadowParityReport(incumbent(), archway({
      msg_view_0001: { delivery_status: "blocked_consent", consent_scope: "unknown" },
      msg_order_001: { revenue_minor: 4000, identifiers: { email_sha256: sha("someone.else@example.com"), phone: "+14155550100" } },
    }, ["msg_refund_01"]));
    assert.equal(report.verdict, "blocked");
    assert.deepEqual(report.blockers.map((f) => [f.code, f.subject ?? null]), [
      ["consent_signal_lost", null],
      ["identifier_hash_mismatch", "email"],
      ["missing_event_type", "refund"],
      ["refund_variance", "USD"],
      ["revenue_variance", "USD"],
    ]);
    assert.deepEqual(report.revenue.find((r) => r.kind === "refund")?.discrepancies, [{ cause: "missing_in_archway", orders: 1, delta_minor: -1000 }]);
    assertNoPii(report);
  });

  it("flags a gate that blocks granted events as a bug, not a privacy choice", () => {
    const report = computeShadowParityReport(incumbent(), archway({ msg_view_0001: { delivery_status: "blocked_consent" } }));
    assert.equal(report.verdict, "blocked");
    assert.equal(report.consent.blocked_despite_grant, 1);
    assert.ok(report.blockers.some((f) => f.code === "consent_gate_blocked_granted_events"));
  });

  it("tolerates revenue drift up to 0.1% and blocks above it", () => {
    const within = computeShadowParityReport(
      { events: [{ event_name: "purchase", order_id: "a", currency: "USD", revenue_minor: 100_000 }] },
      { events: [{ event_name: "purchase", order_id: "a", currency: "USD", revenue_minor: 100_100, delivery_status: "delivered" }] },
    );
    assert.equal(within.verdict, "ready_for_cutover");
    const above = computeShadowParityReport(
      { events: [{ event_name: "purchase", order_id: "a", currency: "USD", revenue_minor: 100_000 }] },
      { events: [{ event_name: "purchase", order_id: "a", currency: "USD", revenue_minor: 100_101, delivery_status: "delivered" }] },
    );
    assert.equal(above.verdict, "blocked");
  });

  it("is deterministic and blocks invalid samples instead of throwing", () => {
    const a = computeShadowParityReport(incumbent(), archway(), { targets: targets() });
    const b = computeShadowParityReport(incumbent(), archway(), { targets: [...targets()].reverse() });
    assert.equal(a.report_sha256, b.report_sha256);
    assert.deepEqual(a, b);
    assert.notEqual(computeShadowParityReport(incumbent(), archway({ msg_order_001: { revenue_minor: 5001 } })).report_sha256, a.report_sha256);
    const invalid = computeShadowParityReport({ events: [{ event_name: "x", email: EMAIL }] }, null);
    assert.equal(invalid.verdict, "blocked");
    assert.deepEqual(invalid.blockers.map((f) => [f.code, f.subject]), [["invalid_sample", "archway"], ["invalid_sample", "incumbent"]]);
    assertNoPii(invalid);
  });

  it("holds cutover on empty samples, zero paired events, or failed/skipped Archway deliveries", () => {
    const empty = computeShadowParityReport({ events: [] }, { events: [] }, { incumbent: "segment", targets: targets() });
    assert.equal(empty.verdict, "blocked");
    assert.equal(empty.cutover_plan.status, "held");
    assert.ok(empty.blockers.some((b) => b.code === "empty_sample"));

    const unpaired = computeShadowParityReport(
      { events: [{ event_id: "inc_only_1", event_name: "Product Viewed", consent_scope: "marketing" }] },
      { events: [{ event_id: "arch_only_2", event_name: "product_view", consent_scope: "marketing", delivery_status: "delivered" }] },
      { incumbent: "segment", targets: targets() },
    );
    assert.equal(unpaired.verdict, "blocked");
    assert.equal(unpaired.cutover_plan.status, "held");
    assert.ok(unpaired.blockers.some((b) => b.code === "no_paired_events"));

    const failed = computeShadowParityReport(
      incumbent(),
      archway({ msg_view_0001: { delivery_status: "failed" } }),
      { incumbent: "segment", targets: targets() },
    );
    assert.equal(failed.verdict, "blocked");
    assert.equal(failed.cutover_plan.status, "held");
    assert.ok(failed.blockers.some((b) => b.code === "archway_delivery_failures"));

    const skipped = computeShadowParityReport(
      { events: [{ event_id: "sk_1", event_name: "Product Viewed", consent_scope: "marketing" }] },
      { events: [{ event_id: "sk_1", event_name: "product_view", consent_scope: "marketing", delivery_status: "skipped" }] },
      { incumbent: "segment", targets: targets() },
    );
    assert.equal(skipped.verdict, "blocked");
    assert.equal(skipped.cutover_plan.status, "held");
    assert.ok(skipped.blockers.some((b) => b.code === "missing_event_type"));
    assert.ok(skipped.reviews.some((r) => r.code === "archway_delivery_skipped"));

    // Even 1 skipped delivery out of 100 paired events holds cutover for review.
    const inc100: ParitySampleEvent[] = [];
    const arch100: ParitySampleEvent[] = [];
    for (let i = 0; i < 100; i++) {
      const id = `ev_${String(i).padStart(3, "0")}`;
      inc100.push({ event_id: id, event_name: "Product Viewed", consent_scope: "marketing" });
      arch100.push({
        event_id: id,
        event_name: "product_view",
        consent_scope: "marketing",
        delivery_status: i === 0 ? "skipped" : "delivered",
      });
    }
    const oneSkipped = computeShadowParityReport(
      { events: inc100 },
      { events: arch100 },
      { incumbent: "segment", targets: targets() },
    );
    assert.equal(oneSkipped.verdict, "review_required");
    assert.equal(oneSkipped.cutover_plan.status, "held");
    assert.ok(oneSkipped.reviews.some((r) => r.code === "archway_delivery_skipped"));

    // Omitted delivery_status on Archway events cannot pass as confirmed delivery evidence.
    const archNoStatus: ParitySampleEvent[] = inc100.map((e) => ({
      event_id: e.event_id,
      event_name: "product_view",
      consent_scope: "marketing",
    }));
    const omittedStatus = computeShadowParityReport(
      { events: inc100 },
      { events: archNoStatus },
      { incumbent: "segment", targets: targets() },
    );
    assert.equal(omittedStatus.verdict, "review_required");
    assert.equal(omittedStatus.cutover_plan.status, "held");
    assert.ok(omittedStatus.reviews.some((r) => r.code === "archway_delivery_status_missing"));

    // 100 events per side with only 1 shared event_id (99 unmatched per side) cannot pass as ready_for_cutover.
    const archMostlyUnpaired: ParitySampleEvent[] = inc100.map((e, i) => ({
      event_id: i === 0 ? e.event_id : `arch_unpaired_${i}`,
      event_name: "product_view",
      consent_scope: "marketing",
      delivery_status: "delivered",
    }));
    const mostlyUnpaired = computeShadowParityReport(
      { events: inc100 },
      { events: archMostlyUnpaired },
      { incumbent: "segment", targets: targets() },
    );
    assert.equal(mostlyUnpaired.verdict, "review_required");
    assert.equal(mostlyUnpaired.cutover_plan.status, "held");
    assert.ok(mostlyUnpaired.reviews.some((r) => r.code === "low_paired_coverage"));
  });
});
