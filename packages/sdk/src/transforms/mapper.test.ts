import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { sha256Hex } from "../hashing.ts";
import { coerceValue } from "./mapper.ts";
import { compileTransformPipeline, runTransformPipeline } from "./pipeline.ts";
import type { TransformResult } from "./pipeline.ts";

function sampleEvent(over: Record<string, unknown> = {}): ArchwayEvent {
  const r = parseEvent({
    event_id: "evt_transform_0001",
    event_name: "page_view",
    occurred_at: "2026-12-11T12:00:00Z",
    source: "web",
    identity: { instance_id: "cid_1", user_id: "u_42" },
    traits: { email: "  Ada@Example.COM ", phone: "+1 (415) 555-0100" },
    context: { page_path: "/pricing", title: "Pricing", campaign: { source: "newsletter" } },
    consent: { scope: "marketing" },
    properties: { plan: "pro-annual", qty: "3", flag: "yes", nested: { a: 1 }, debug: true },
    ...over,
  });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

async function run(ops: unknown[], event = sampleEvent()): Promise<TransformResult> {
  return runTransformPipeline(event, compileTransformPipeline({ version: "archway.transform/1", ops }));
}
async function kept(ops: unknown[], event = sampleEvent()) {
  const result = await run(ops, event);
  assert.equal(result.kind, "keep", JSON.stringify(result));
  return result as Extract<TransformResult, { kind: "keep" }>;
}

describe("declarative operations", () => {
  it("renames and drops events, honouring `when`", async () => {
    const renamed = await kept([{ op: "rename_event", to: "viewed_page", when: 'event_name == "page_view"' }]);
    assert.equal(renamed.event.event_name, "viewed_page");
    const skipped = await kept([{ op: "rename_event", to: "x", when: 'event_name == "purchase"' }]);
    assert.equal(skipped.event.event_name, "page_view");
    assert.equal(skipped.trace[0]!.outcome, "skipped_condition");
    const dropped = await run([{ op: "drop_event", reason: "debug traffic", when: "properties.debug == true" }, { op: "set", target: "properties.never", value: 1 }]);
    assert.equal(dropped.kind, "drop");
    assert.equal(dropped.kind === "drop" && dropped.reason, "debug traffic");
    assert.equal(dropped.kind === "drop" && dropped.trace.length, 1);
  });

  it("sets with and without overwrite, creating intermediate objects", async () => {
    const r = await kept([
      { op: "set", target: "properties.plan", value: "kept?", overwrite: false },
      { op: "set", target: "properties.meta.platform", value: "web" },
      { op: "set", target: "properties.qty", value: 9 },
    ]);
    assert.equal(r.event.properties.plan, "pro-annual");
    assert.deepEqual(r.event.properties.meta, { platform: "web" });
    assert.equal(r.event.properties.qty, 9);
    assert.deepEqual(r.trace.slice(0, 3).map((t) => t.outcome), ["unchanged", "applied", "applied"]);
  });

  it("reports a conflict and changes nothing when a path crosses a non-object or a rename overlaps itself", async () => {
    const r = await kept([
      { op: "set", target: "properties.plan.tier.name", value: "x" },
      { op: "rename", from: "properties.nested", target: "properties.nested.inner" },
      { op: "rename", from: "properties.nested.a", target: "properties.nested" },
    ]);
    assert.equal(r.event.properties.plan, "pro-annual");
    assert.deepEqual(r.event.properties.nested, { a: 1 });
    assert.deepEqual(r.trace.slice(0, 3).map((t) => t.outcome), ["conflict", "conflict", "conflict"]);
  });

  it("copies readable context, renames and deletes properties", async () => {
    const r = await kept([
      { op: "copy", from: "context.page_path", target: "properties.path" },
      { op: "copy", from: "properties.nested", target: "properties.nested_copy" },
      { op: "set", target: "properties.nested_copy.a", value: 2 },
      { op: "rename", from: "properties.plan", target: "properties.tier" },
      { op: "delete", target: "properties.debug" },
      { op: "delete", target: "properties.missing" },
      { op: "copy", from: "context.campaign.medium", target: "properties.none" },
    ]);
    assert.equal(r.event.properties.path, "/pricing");
    assert.deepEqual(r.event.properties.nested, { a: 1 }, "copy is deep: changing the copy leaves the source alone");
    assert.deepEqual(r.event.properties.nested_copy, { a: 2 });
    assert.equal(r.event.properties.tier, "pro-annual");
    assert.equal("plan" in r.event.properties, false);
    assert.equal("debug" in r.event.properties, false);
    assert.deepEqual(r.trace.slice(5, 7).map((t) => t.outcome), ["skipped_missing", "skipped_missing"]);
  });

  it("coerces types and reports values it cannot coerce", async () => {
    const r = await kept([
      { op: "coerce", target: "properties.qty", to: "integer" },
      { op: "coerce", target: "properties.flag", to: "boolean" },
      { op: "coerce", target: "properties.plan", to: "number" },
      { op: "coerce", target: "properties.plan", to: "uppercase" },
    ]);
    assert.equal(r.event.properties.qty, 3);
    assert.equal(r.event.properties.flag, true);
    assert.equal(r.event.properties.plan, "PRO-ANNUAL");
    assert.equal(r.trace[2]!.outcome, "not_coercible");
  });

  it("coerceValue covers every target", () => {
    assert.deepEqual(coerceValue(12.5, "string"), { ok: true, value: "12.5" });
    assert.deepEqual(coerceValue(" 1e3 ", "number"), { ok: true, value: 1000 });
    assert.deepEqual(coerceValue("0x10", "number"), { ok: false });
    assert.deepEqual(coerceValue("", "number"), { ok: false });
    assert.deepEqual(coerceValue("-7.9", "integer"), { ok: true, value: -7 });
    assert.deepEqual(coerceValue("1e300", "integer"), { ok: false });
    assert.deepEqual(coerceValue("OFF", "boolean"), { ok: true, value: false });
    assert.deepEqual(coerceValue("maybe", "boolean"), { ok: false });
    assert.deepEqual(coerceValue("  x ", "trim"), { ok: true, value: "x" });
    assert.deepEqual(coerceValue("AbC", "lowercase"), { ok: true, value: "abc" });
    assert.deepEqual(coerceValue({ a: 1 }, "string"), { ok: false });
  });

  it("maps enums with a default and leaves unmatched values without one", async () => {
    const r = await kept([
      { op: "map_enum", target: "properties.plan", mapping: { "pro-annual": "pro" } },
      { op: "map_enum", target: "properties.flag", mapping: { no: false }, default: null },
      { op: "map_enum", target: "properties.qty", mapping: { "4": 4 } },
    ]);
    assert.equal(r.event.properties.plan, "pro");
    assert.equal(r.event.properties.flag, null);
    assert.equal(r.event.properties.qty, "3");
  });

  it("hashes traits with each normalization and never double-hashes", async () => {
    const already = sha256Hex("x");
    const r = await kept([
      { op: "hash_sha256", from: "traits.email", target: "properties.email_sha256" },
      { op: "hash_sha256", from: "traits.phone", target: "properties.phone_sha256", normalize: "digits" },
      { op: "hash_sha256", from: "traits.email", target: "properties.raw_sha256", normalize: "none" },
      { op: "set", target: "properties.pre", value: already.toUpperCase() },
      { op: "hash_sha256", from: "properties.pre", target: "properties.pre" },
    ]);
    assert.equal(r.event.properties.email_sha256, sha256Hex("ada@example.com"));
    assert.equal(r.event.properties.phone_sha256, sha256Hex("14155550100"));
    assert.equal(r.event.properties.raw_sha256, sha256Hex("  Ada@Example.COM "));
    assert.equal(r.event.properties.pre, already);
  });

  it("renders templates from readable paths only, truncating by code point", async () => {
    const r = await kept([
      { op: "template", target: "properties.label", template: "{{event_name}}:{{context.page_path}}:{{properties.nested}}:{{properties.missing}}" },
      { op: "set", target: "properties.emoji", value: "a😀b" },
      { op: "template", target: "properties.cut", template: "{{properties.emoji}}", maxLength: 2 },
    ]);
    assert.equal(r.event.properties.label, "page_view:/pricing::");
    assert.equal(r.event.properties.cut, "a😀");
  });

  it("allowlists properties", async () => {
    const r = await kept([{ op: "allowlist_properties", keys: ["plan", "absent"] }]);
    assert.deepEqual(r.event.properties, { plan: "pro-annual" });
  });

  it("never mutates the input event and is deterministic", async () => {
    const event = sampleEvent();
    const snapshot = JSON.stringify(event);
    const deepFreeze = (o: unknown): void => {
      if (o && typeof o === "object") {
        Object.freeze(o);
        for (const v of Object.values(o)) deepFreeze(v);
      }
    };
    deepFreeze(event);
    const ops = [
      { op: "set", target: "properties.nested.a", value: 99 },
      { op: "rename", from: "properties.plan", target: "properties.tier" },
      { op: "allowlist_properties", keys: ["tier", "nested"] },
      { op: "rename_event", to: "renamed" },
    ];
    const first = await kept(ops, event);
    const second = await kept(ops, event);
    assert.equal(JSON.stringify(event), snapshot);
    assert.deepEqual(first, second);
    assert.deepEqual(first.event.properties, { tier: "pro-annual", nested: { a: 99 } });
  });
});
