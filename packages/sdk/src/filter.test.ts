import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import {
  evaluateFilter,
  FilterInputSchema,
  FilterNodeSchema,
  FilterSyntaxError,
  formatFilterExpression,
  parseFilterExpression,
  readPath,
} from "./filter.ts";

function sampleEvent(over: Record<string, unknown> = {}) {
  const r = parseEvent({
    event_id: "evt_filter_0001",
    event_name: "purchase",
    occurred_at: "2026-12-11T12:00:00Z",
    source: "server",
    environment: "production",
    identity: { instance_id: "cid_1", user_id: "u_42" },
    context: { page_path: "/pricing/enterprise", campaign: { source: "newsletter" } },
    consent: { scope: "marketing" },
    properties: { order_id: "ord_1", currency: "USD", value_minor: 12500, plan: "pro-annual", test: false },
    ...over,
  });
  assert.equal(r.ok, true);
  return r.event;
}

describe("subscription filter AST & DSL", () => {
  it("parses and evaluates compound boolean, comparison, list, string, and exists expressions", () => {
    const evt = sampleEvent();
    const expr = 'event_name == "purchase" && properties.value_minor >= 5000 && properties.currency in ["USD", "CAD"] && context.page_path starts_with "/pricing" && exists(identity.user_id) && !(properties.test == true)';
    const ast = parseFilterExpression(expr);
    assert.equal(evaluateFilter(ast, evt), true);

    const formatted = formatFilterExpression(ast);
    assert.equal(evaluateFilter(parseFilterExpression(formatted), evt), true);

    assert.equal(evaluateFilter(ast, sampleEvent({ properties: { order_id: "ord_2", currency: "EUR", value_minor: 12500 } })), false);
    assert.equal(evaluateFilter(ast, sampleEvent({ properties: { order_id: "ord_3", currency: "USD", value_minor: 1000 } })), false);
  });

  it("supports contains, ends_with, not_in, neq, and OR precedence", () => {
    const evt = sampleEvent();
    assert.equal(evaluateFilter(parseFilterExpression('properties.plan contains "annual" && properties.plan ends_with "annual"'), evt), true);
    assert.equal(evaluateFilter(parseFilterExpression('source not_in ["web", "ios"]'), evt), true);
    assert.equal(evaluateFilter(parseFilterExpression('source not in ["web", "ios"]'), evt), true);
    assert.equal(evaluateFilter(parseFilterExpression('event_name == "lead" || properties.value_minor > 10000'), evt), true);
    assert.equal(evaluateFilter(parseFilterExpression('properties.missing != null'), evt), false);
    assert.equal(evaluateFilter(parseFilterExpression('properties.missing == null'), evt), true);
  });

  it("blocks prototype traversal paths and rejects unsafe or overly deep filters", () => {
    const evt = sampleEvent();
    assert.equal(readPath(evt, "__proto__.toString"), undefined);
    assert.equal(readPath(evt, "properties.constructor"), undefined);
    assert.throws(() => parseFilterExpression('__proto__.polluted == "x"'), FilterSyntaxError);
    assert.throws(() => parseFilterExpression('properties.constructor.name == "Object"'), FilterSyntaxError);
    assert.throws(() => parseFilterExpression(""), FilterSyntaxError);
    assert.throws(() => parseFilterExpression('event_name == "x" &&'), FilterSyntaxError);
    assert.throws(() => parseFilterExpression("((((((((((((event_name == \"a\"))))))))))))"), FilterSyntaxError);
    assert.equal(FilterNodeSchema.safeParse({ op: "eq", path: "properties.__proto__", value: "x" }).success, false);
  });

  it("FilterInputSchema accepts either DSL strings or structured FilterNode ASTs", () => {
    const fromStr = FilterInputSchema.parse('event_name == "lead"');
    assert.deepEqual(fromStr, { op: "eq", path: "event_name", value: "lead" });
    const fromAst = FilterInputSchema.parse({ op: "gte", path: "properties.value_minor", value: 100 });
    assert.deepEqual(fromAst, { op: "gte", path: "properties.value_minor", value: 100 });
    assert.equal(FilterInputSchema.safeParse('bad === "syntax"').success, false);
  });

  it("rejects maliciously deep or huge AST payloads iteratively without stack overflow", () => {
    let deep: Record<string, unknown> = { op: "eq", path: "event_name", value: "purchase" };
    for (let i = 0; i < 20_000; i++) deep = { op: "not", child: deep };
    const deepRes = FilterNodeSchema.safeParse(deep);
    assert.equal(deepRes.success, false);
    assert.match(deepRes.error.issues[0]?.message ?? "", /maximum depth/);

    const wide = { op: "or", children: Array.from({ length: 100 }, (_, i) => ({ op: "eq", path: "event_name", value: `e_${i}` })) };
    const wideRes = FilterNodeSchema.safeParse(wide);
    assert.equal(wideRes.success, false);
    assert.match(wideRes.error.issues[0]?.message ?? "", /maximum of 64 nodes/);
  });

  it("round-trips JSON string escapes, scientific notation numbers, and case-insensitive string operators losslessly", () => {
    const specialStr = 'line1\r\n\t\b\f\u001f"quoted"\\slash';
    const strAst = { op: "eq" as const, path: "properties.note", value: specialStr };
    const strFormatted = formatFilterExpression(strAst);
    assert.deepEqual(parseFilterExpression(strFormatted), strAst);
    assert.equal(evaluateFilter(parseFilterExpression(strFormatted), sampleEvent({ event_name: "note_logged", properties: { note: specialStr } })), true);

    for (const num of [1e-7, 2.5e3, -1.25e-4, 1e21]) {
      const numAst = { op: "gte" as const, path: "properties.score", value: num };
      const numFormatted = formatFilterExpression(numAst);
      assert.deepEqual(parseFilterExpression(numFormatted), numAst);
    }
    assert.throws(() => parseFilterExpression("properties.score >= 1e"), FilterSyntaxError);
    assert.throws(() => parseFilterExpression("properties.score >= 1e+"), FilterSyntaxError);

    const evt = sampleEvent({ event_name: "plan_updated", properties: { plan: "Enterprise-Annual" } });
    for (const [op, expr] of [
      ["contains", 'properties.plan icontains "PRISE"'],
      ["starts_with", 'properties.plan istarts_with "ENTER"'],
      ["ends_with", 'properties.plan iends_with "ANNUAL"'],
    ] as const) {
      const ast = parseFilterExpression(expr);
      assert.deepEqual(ast, { op, path: "properties.plan", value: (ast as { value: string }).value, caseInsensitive: true });
      assert.equal(evaluateFilter(ast, evt), true);
      const formatted = formatFilterExpression(ast);
      assert.equal(formatted, expr);
      assert.deepEqual(parseFilterExpression(formatted), ast);
    }
  });
});
