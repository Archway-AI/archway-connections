import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatCalendarDate, formatProfileDate, formatRelativeTime } from "../src/lib/format.ts";
import { studioJsonResponse } from "../src/lib/studio-backend.ts";
import { parseSseBuffer, prependStreamEvents, resumeCursor } from "../src/lib/studio-sse.ts";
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
import {
  LOADING_WRITE_ACCESS,
  writeAccessFromCsrf,
  writeAccessFromError,
} from "../src/lib/write-access-state.ts";
import {
  SAMPLE_PREVIEW_EVENT,
  TRANSFORM_SPEC_VERSION,
  compileFieldMappingsToTransform,
  hydrateFieldMappingsFromConfig,
  previewFieldMappings,
  type FieldMappingRow,
} from "../src/lib/transform-mapper.ts";
import type { EventRecord } from "../src/lib/types.ts";

describe("Operator dates", () => {
  it("keeps older years and shows the time for an identity seen today", () => {
    const now = new Date(2026, 11, 27, 14);
    assert.equal(formatProfileDate("2026-09-14", now), "14\u00a0Sep");
    assert.equal(formatProfileDate("2025-09-14", now), "14\u00a0Sep\u00a02025");
    assert.equal(formatProfileDate(new Date(2026, 11, 27, 7, 2).toISOString(), now), "Today, 7:02");
    assert.equal(formatProfileDate(null, now), "—");
  });
  it("uses words for recent dates and a day, month and year for older dates", () => {
    const today = Date.parse("2026-12-27T12:00:00Z");
    assert.equal(formatRelativeTime("2026-12-27T11:59:00Z", today), "1 min ago");
    assert.equal(formatRelativeTime("2026-12-27T11:57:00Z", today), "3 min ago");
    assert.equal(formatRelativeTime("2026-12-18T12:00:00Z", today), "9 days ago");
    assert.equal(formatRelativeTime("2026-11-02T12:00:00Z", today), "2\u00a0Nov\u00a02026");
    assert.equal(formatCalendarDate("2026-11-02"), "2\u00a0Nov\u00a02026");
    assert.equal(formatCalendarDate("2026-11-02", false), "2\u00a0Nov");
  });
});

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
        dry_run: 13,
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
    assert.equal(funnel.dryRun, 13);
    assert.equal(funnel.filtered, 368);
    assert.equal(funnel.queued, 6);
    assert.equal(funnel.failed, 3);
    assert.equal(funnel.pendingOrFailed, 16);
    assert.equal(funnel.totalEligible, funnel.delivered + funnel.filtered + funnel.pendingOrFailed);
    assert.equal(funnel.totalEligible, 12224);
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

describe("Wave 4 SSE frame parser and live stream deduplication", () => {
  it("parses chunked SSE frames, ignores : ping comments, and preserves trailing remainder", () => {
    const chunk1 = [
      ": ping",
      "",
      "event: ready",
      'data: {"cursor":"2026-12-24T22:00:00.000Z|11111111-1111-4111-8111-111111111111"}',
      "",
      "id: 2026-12-24T22:00:01.000Z|22222222-2222-4222-8222-222222222222",
      "event: event",
      'data: {"id":"22222222-2222-4222-8222-222222222222",',
    ].join("\n");

    const first = parseSseBuffer(chunk1);
    assert.equal(first.frames.length, 1);
    assert.equal(first.frames[0]?.event, "ready");
    assert.ok(first.remainder.includes("event: event"));

    const chunk2 = `${first.remainder}\ndata: "event_name":"purchase"}\n\n`;
    const second = parseSseBuffer(chunk2);
    assert.equal(second.frames.length, 1);
    assert.equal(second.frames[0]?.event, "event");
    assert.equal(
      second.frames[0]?.id,
      "2026-12-24T22:00:01.000Z|22222222-2222-4222-8222-222222222222",
    );
    assert.deepEqual(JSON.parse(second.frames[0]!.data), {
      id: "22222222-2222-4222-8222-222222222222",
      event_name: "purchase",
    });
    assert.equal(second.remainder, "");
  });

  it("prepends live events cleanly without duplicating existing row IDs", () => {
    const makeEv = (id: string, name: string): EventRecord => ({
      id,
      event_id: `evt_${id}`,
      event_name: name,
      source_id: "src_1",
      occurred_at: "2026-12-24T22:00:00Z",
      received_at: "2026-12-24T22:00:00Z",
      consent_scope: "marketing",
      payload: {},
      deliveries: [],
    });

    assert.equal(resumeCursor("2026-12-24T22:00:01.000Z|22222222-2222-4222-8222-222222222222"),
      "2026-12-24T21:59:59.000Z|00000000-0000-0000-0000-000000000000");
    const existing = [makeEv("2", "page_viewed"), makeEv("1", "identify")];
    const late = makeEv("9", "late");
    assert.deepEqual(prependStreamEvents(existing, [{ ...late, received_at: "2026-12-24T21:59:59Z" }], 2), existing);
    const merged = prependStreamEvents(existing, [makeEv("3", "purchase"), makeEv("2", "page_viewed")], 3);
    assert.deepEqual(
      merged.map((e) => e.id),
      ["3", "2", "1"],
    );
  });
});

describe("Wave 4 archway.transform/1 visual field mapper", () => {
  it("compiles, round-trips, and previews visual field mappings cleanly", () => {
    const rows: readonly FieldMappingRow[] = [
      { id: "r1", op: "copy", source: "properties.currency", target: "properties.currency_code" },
      {
        id: "r2",
        op: "coerce",
        source: "properties.currency_code",
        target: "properties.currency_code",
        coerceTo: "uppercase",
      },
      {
        id: "r3",
        op: "hash_sha256",
        source: "traits.email",
        target: "properties.email_sha256",
        normalize: "trim_lower",
      },
      {
        id: "r4",
        op: "template",
        source: "Order {{properties.order_id}} ({{properties.currency_code}})",
        target: "properties.summary",
        maxLength: 512,
      },
      { id: "r5", op: "set", source: "42", target: "properties.schema_ver", valueType: "number", overwrite: true },
      { id: "r5sci", op: "set", source: "1e+21", target: "properties.big_num", valueType: "number", overwrite: true },
      { id: "r5s", op: "set", source: "02134", target: "properties.zip_code", valueType: "string", overwrite: true },
      { id: "r5b", op: "set", source: "true", target: "properties.flag_text", valueType: "string", overwrite: true },
      { id: "r6", op: "rename_event", source: "event_name", target: "order_completed" },
      { id: "r7", op: "delete", source: "properties.coupon", target: "properties.coupon" },
    ];

    const compiled = compileFieldMappingsToTransform(rows, "Commerce reshape");
    assert.equal(compiled.ok, true);
    if (!compiled.ok || !compiled.transform) throw new Error("Expected valid compiled transform");
    assert.equal(compiled.transform["version"], TRANSFORM_SPEC_VERSION);
    assert.equal(compiled.transform["name"], "Commerce reshape");
    const ops = compiled.transform["ops"] as Array<Record<string, unknown>>;
    assert.equal(ops[3]?.["maxLength"], 512);
    assert.equal(ops[4]?.["value"], 42);
    assert.equal(ops[5]?.["value"], 1e21);
    assert.strictEqual(ops[6]?.["value"], "02134");
    assert.strictEqual(ops[7]?.["value"], "true");

    const hydrated = hydrateFieldMappingsFromConfig({ transform: compiled.transform });
    assert.equal(hydrated.kind, "hydrated");
    if (hydrated.kind === "hydrated") {
      assert.equal(hydrated.name, "Commerce reshape");
      assert.equal(hydrated.rows.length, rows.length);
      assert.equal(hydrated.rows[3]?.maxLength, 512);
      assert.equal(hydrated.rows[5]?.valueType, "number");
      assert.equal(hydrated.rows[6]?.valueType, "string");
      const recompiled = compileFieldMappingsToTransform(hydrated.rows, hydrated.name);
      assert.deepEqual(recompiled, compiled);
    }

    const previews = previewFieldMappings(rows, SAMPLE_PREVIEW_EVENT);
    assert.equal(previews["r1"], "usd");
    assert.equal(previews["r2"], "USD");
    assert.equal(previews["r3"], "sha256(buyer@example.com)");
    assert.equal(previews["r4"], "Order FW-20491 (USD)");
    assert.equal(previews["r5"], "42");
    assert.equal(previews["r5sci"], "1e+21");
    assert.equal(previews["r5s"], "02134");
    assert.equal(previews["r5b"], "true");
    assert.equal(previews["r6"], "order_completed");
    assert.equal(previews["r7"], "Removed");
  });

  it("blocks raw PII copy, prototype-polluting keys, invalid event names, and preserves complex WASM specs", () => {
    const bad = compileFieldMappingsToTransform([
      { id: "pii", op: "copy", source: "traits.email", target: "properties.leaked_email" },
      { id: "proto", op: "copy", source: "properties.ok", target: "properties.__proto__.x" },
      { id: "evt", op: "rename_event", source: "event_name", target: "Not Snake Case!" },
      { id: "tmpl", op: "template", source: "Hi {{traits.email}}", target: "properties.note" },
    ]);
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.ok(bad.errors["pii"]);
      assert.ok(bad.errors["proto"]);
      assert.ok(bad.errors["evt"]);
      assert.ok(bad.errors["tmpl"]);
    }

    const wasmHydrated = hydrateFieldMappingsFromConfig({
      transform: {
        version: TRANSFORM_SPEC_VERSION,
        ops: [{ op: "wasm", module_sha256: "a".repeat(64), timeout_ms: 25 }],
      },
    });
    assert.equal(wasmHydrated.kind, "complex");

    const conditionalHydrated = hydrateFieldMappingsFromConfig({
      transform: {
        version: TRANSFORM_SPEC_VERSION,
        ops: [
          {
            op: "set",
            target: "properties.vip",
            value: true,
            when: { op: "gte", path: "properties.value_minor", value: 10000 },
          },
        ],
      },
    });
    assert.equal(conditionalHydrated.kind, "complex");
  });
});

it("preserves strict order total thresholds when reopening a destination filter", () => {
  const rule = { op: "gt", path: "properties.order_total_minor", value: 0 };
  const result = hydrateVisualTriggerFromAst(rule);
  assert.equal(result.kind, "hydrated");
  if (result.kind === "hydrated") assert.deepEqual(buildAstFromTriggerRows(result.combinator, result.rows), rule);
});

describe("Write-access discriminated state", () => {
  it("separates loading, error, read_only, and writable states so CSRF errors never read as read-only", () => {
    assert.equal(LOADING_WRITE_ACCESS.status, "loading");
    assert.equal(LOADING_WRITE_ACCESS.canWrite, false);

    const errored = writeAccessFromError("Write protection is not configured. Ask an administrator to enable it.");
    assert.equal(errored.status, "error");
    assert.equal(errored.canWrite, false);
    assert.match(errored.error, /Write protection/);

    const readOnly = writeAccessFromCsrf({
      canWrite: false,
      csrfToken: "",
      role: { org_role: "member", local_role: "viewer", actor_kind: "person" },
    });
    assert.equal(readOnly.status, "read_only");
    assert.equal(readOnly.canWrite, false);

    const writable = writeAccessFromCsrf({
      canWrite: true,
      csrfToken: "tok_1",
      role: { org_role: "owner", local_role: "operator", actor_kind: "person" },
    });
    assert.equal(writable.status, "writable");
    assert.equal(writable.canWrite, true);
    assert.equal(writable.csrfToken, "tok_1");
  });
});
