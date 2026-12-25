import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { studioJsonResponse } from "../src/lib/studio-backend.ts";
import {
  buildAstFromTriggerRows,
  computeDeliveryFunnel,
  formatCsvCell,
  hydrateVisualTriggerFromAst,
  MAX_TRACKING_PLAN_PER_MINUTE,
  parseTrackingPlanRateLimit,
  sanitizeConfigRecord,
  type VisualTriggerRow,
} from "../src/lib/studio-ui-helpers.ts";

describe("Visual Event Trigger Builder AST compiler & hydrator", () => {
  it("compiles single and multi-condition triggers with typed scalar coercion and prototype-key blocking", () => {
    const single = buildAstFromTriggerRows("and", [
      { id: "1", fieldType: "event_name", fieldKey: "", op: "eq", value: "purchase" },
    ]);
    assert.deepEqual(single, { op: "eq", path: "event_name", value: "purchase" });

    const multi = buildAstFromTriggerRows("or", [
      { id: "1", fieldType: "property", fieldKey: "value_minor", op: "gte", value: "5000" },
      { id: "2", fieldType: "trait", fieldKey: "email", op: "exists", value: "" },
      { id: "3", fieldType: "consent_scope", fieldKey: "", op: "neq", value: "denied" },
      { id: "4", fieldType: "property", fieldKey: "is_vip", op: "eq", value: "true" },
      { id: "5", fieldType: "property", fieldKey: "note", op: "contains", value: "gift" },
      { id: "6", fieldType: "property", fieldKey: "coupon", op: "not_exists", value: "" },
      // Prototype-polluting key must be ignored
      { id: "7", fieldType: "property", fieldKey: "__proto__.polluted", op: "eq", value: "1" },
      { id: "8", fieldType: "trait", fieldKey: "constructor", op: "exists", value: "" },
    ]);

    assert.deepEqual(multi, {
      op: "or",
      children: [
        { op: "gte", path: "properties.value_minor", value: 5000 },
        { op: "exists", path: "traits.email", value: true },
        { op: "neq", path: "consent.scope", value: "denied" },
        { op: "eq", path: "properties.is_vip", value: true },
        { op: "contains", path: "properties.note", value: "gift" },
        { op: "exists", path: "properties.coupon", value: false },
      ],
    });
  });

  it("round-trips compiled ASTs via hydrateVisualTriggerFromAst and guards complex ASTs", () => {
    const rows: readonly VisualTriggerRow[] = [
      { id: "r1", fieldType: "event_name", fieldKey: "", op: "eq", value: "checkout_started" },
      { id: "r2", fieldType: "property", fieldKey: "value_minor", op: "gte", value: "1000" },
      { id: "r3", fieldType: "trait", fieldKey: "email", op: "exists", value: "" },
    ];
    const ast = buildAstFromTriggerRows("and", rows);
    const hydrated = hydrateVisualTriggerFromAst(ast);
    assert.equal(hydrated.kind, "hydrated");
    if (hydrated.kind === "hydrated") {
      assert.equal(hydrated.combinator, "and");
      assert.equal(hydrated.rows.length, 3);
      assert.deepEqual(buildAstFromTriggerRows(hydrated.combinator, hydrated.rows), ast);
    }

    assert.deepEqual(hydrateVisualTriggerFromAst(null), { kind: "empty" });
    assert.deepEqual(hydrateVisualTriggerFromAst(undefined), { kind: "empty" });

    // Advanced AST with `not` / `in` / nested groups is preserved as complex, not silently overwritten
    const complexAst = {
      op: "and",
      children: [
        { op: "in", path: "event_name", values: ["purchase", "refund"] },
        { op: "not", child: { op: "eq", path: "consent.scope", value: "denied" } },
      ],
    };
    const complexRes = hydrateVisualTriggerFromAst(complexAst);
    assert.equal(complexRes.kind, "complex");

    const dslRes = hydrateVisualTriggerFromAst('properties.value_minor >= 1000 && consent.scope == "marketing"');
    assert.equal(dslRes.kind, "complex");
  });
});

describe("Delivery Overview funnel reconciliation", () => {
  it("strictly reconciles delivered + filtered + pendingOrFailed (including maybe_delivered) == totalEligible", () => {
    const funnel = computeDeliveryFunnel({
      counts: {
        delivered: 11840,
        maybe_delivered: 7,
        dead: 2,
        dropped: 1,
        blocked_consent: 310,
        skipped: 45,
      },
      queue: { pending: 4, in_flight: 2 },
    });

    assert.equal(funnel.delivered, 11840);
    assert.equal(funnel.maybeDelivered, 7);
    assert.equal(funnel.filtered, 355);
    assert.equal(funnel.queued, 6);
    assert.equal(funnel.failed, 3);
    assert.equal(funnel.pendingOrFailed, 16);
    assert.equal(funnel.totalEligible, funnel.delivered + funnel.filtered + funnel.pendingOrFailed);
    assert.equal(funnel.totalEligible, 12211);
  });
});

describe("CSV formula neutralization, config sanitization & tracking plan rate bounds", () => {
  it("neutralizes spreadsheet formula prefixes while escaping quotes", () => {
    assert.equal(formatCsvCell("=CMD|' /C calc'!A0"), `"'=CMD|' /C calc'!A0"`);
    assert.equal(formatCsvCell("+1+1"), `"'+1+1"`);
    assert.equal(formatCsvCell("-2+3"), `"'-2+3"`);
    assert.equal(formatCsvCell("@SUM(A1:A2)"), `"'@SUM(A1:A2)"`);
    assert.equal(formatCsvCell("\t=1"), `"'\t=1"`);
    assert.equal(formatCsvCell("\r=1"), `"'\r=1"`);
    assert.equal(formatCsvCell(`say "hi"`), `"say ""hi"""`);
    assert.equal(formatCsvCell(42), `"42"`);
  });

  it("strips managed money and prototype-polluting keys from destination config records", () => {
    const raw = JSON.parse(
      '{"pixel_id":"123","money":{"purchase":"revenue"},"__proto__":{"polluted":true},"constructor":"x","prototype":"y"}',
    ) as Record<string, unknown>;
    const sanitized = sanitizeConfigRecord(raw);
    assert.deepEqual(Object.keys(sanitized), ["pixel_id"]);
    assert.equal(sanitized["pixel_id"], "123");
    assert.equal(Object.hasOwn(sanitized, "money"), false);
    assert.equal(Object.hasOwn(sanitized, "__proto__"), false);
    assert.equal(Object.hasOwn(sanitized, "constructor"), false);
    assert.equal(Object.hasOwn(sanitized, "prototype"), false);
  });

  it("enforces server tracking-plan max_per_minute bounds (1..100,000)", () => {
    assert.deepEqual(parseTrackingPlanRateLimit(""), { ok: true, value: undefined });
    assert.deepEqual(parseTrackingPlanRateLimit("1"), { ok: true, value: 1 });
    assert.deepEqual(parseTrackingPlanRateLimit(String(MAX_TRACKING_PLAN_PER_MINUTE)), {
      ok: true,
      value: MAX_TRACKING_PLAN_PER_MINUTE,
    });
    assert.equal(parseTrackingPlanRateLimit("0").ok, false);
    assert.equal(parseTrackingPlanRateLimit("-5").ok, false);
    assert.equal(parseTrackingPlanRateLimit("12.5").ok, false);
    assert.equal(parseTrackingPlanRateLimit(String(MAX_TRACKING_PLAN_PER_MINUTE + 1)).ok, false);
  });
});

describe("studioJsonResponse null-body HTTP statuses", () => {
  it("handles 204, 205, and 304 without throwing while preserving private, no-store headers", () => {
    for (const status of [204, 205, 304]) {
      const res = studioJsonResponse({ ignored: true }, status);
      assert.equal(res.status, status);
      assert.equal(res.body, null);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
    }
    const okRes = studioJsonResponse({ ok: true }, 200);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "application/json; charset=utf-8");
  });
});
