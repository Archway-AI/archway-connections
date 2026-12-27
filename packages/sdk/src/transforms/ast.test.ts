import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_TRANSFORM_OPS, parseTemplate, parseTransformSpec, TRANSFORM_SPEC_VERSION } from "./ast.ts";

const spec = (ops: unknown[]) => ({ version: TRANSFORM_SPEC_VERSION, ops });
const accepts = (ops: unknown[]) => assert.equal(parseTransformSpec(spec(ops)).ok, true, JSON.stringify(ops));
const rejects = (ops: unknown[]) => assert.equal(parseTransformSpec(spec(ops)).ok, false, JSON.stringify(ops));

describe("TransformSpec schema", () => {
  it("accepts every operation, with `when` as a DSL string or an AST", () => {
    const parsed = parseTransformSpec(spec([
      { op: "rename_event", to: "order_completed", when: 'event_name == "purchase"' },
      { op: "drop_event", reason: "internal traffic", when: { op: "eq", path: "properties.internal", value: true } },
      { op: "set", target: "properties.platform", value: "web", overwrite: false },
      { op: "copy", from: "context.page_path", target: "properties.path" },
      { op: "rename", from: "properties.value_minor", target: "properties.value_cents" },
      { op: "delete", target: "properties.debug" },
      { op: "coerce", target: "properties.qty", to: "integer" },
      { op: "map_enum", target: "properties.plan", mapping: { "pro-annual": "pro", "pro-monthly": "pro" }, default: "other" },
      { op: "hash_sha256", from: "traits.email", target: "properties.email_sha256", normalize: "trim_lower" },
      { op: "template", target: "properties.label", template: "{{event_name}} on {{ context.page_path }}", maxLength: 64 },
      { op: "allowlist_properties", keys: ["plan", "label"] },
      { op: "wasm", module_sha256: "a".repeat(64), timeout_ms: 50 },
    ]));
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.ok && parsed.spec.ops[0]!.op === "rename_event" && parsed.spec.ops[0]!.when, { op: "eq", path: "event_name", value: "purchase" });
  });

  it("refuses writes outside properties: consent, trust, identity, traits, click ids, event id, tenant", () => {
    for (const target of ["consent.scope", "source", "identity.user_id", "traits.email", "context.click_ids.gclid", "event_id", "tenant_id", "event_name", "properties"]) {
      rejects([{ op: "set", target, value: "x" }]);
      rejects([{ op: "delete", target }]);
      rejects([{ op: "copy", from: "properties.a", target }]);
    }
  });

  it("refuses reading raw identity into properties, but lets hash_sha256 read traits and identity", () => {
    for (const from of ["traits.email", "identity.user_id", "context.ip", "context.user_agent", "context.click_ids.fbc", "context.device.id", "event_id", "consent.scope"]) {
      rejects([{ op: "copy", from, target: "properties.x" }]);
      rejects([{ op: "template", target: "properties.x", template: `hi {{${from}}}` }]);
    }
    accepts([{ op: "hash_sha256", from: "traits.email", target: "properties.h" }]);
    accepts([{ op: "hash_sha256", from: "identity.user_id", target: "properties.h" }]);
    rejects([{ op: "hash_sha256", from: "context.ip", target: "properties.h" }]);
    rejects([{ op: "hash_sha256", from: "context.click_ids.gclid", target: "properties.h" }]);
  });

  it("refuses __proto__, constructor and prototype at every segment and in every key list", () => {
    for (const bad of ["__proto__", "constructor", "prototype"]) {
      rejects([{ op: "set", target: `properties.${bad}`, value: 1 }]);
      rejects([{ op: "set", target: `properties.a.${bad}.b`, value: 1 }]);
      rejects([{ op: "copy", from: `properties.${bad}`, target: "properties.a" }]);
      rejects([{ op: "allowlist_properties", keys: [bad] }]);
      rejects([{ op: "template", target: "properties.a", template: `{{properties.${bad}}}` }]);
      rejects([{ op: "set", target: "properties.a", value: 1, when: `properties.${bad} == 1` }]);
    }
    const proto = JSON.parse('{"op":"map_enum","target":"properties.a","mapping":{"__proto__":"x"}}');
    rejects([proto]);
  });

  it("allows Segment path handling only for copies from safe property paths", () => {
    const copy = { op: "copy", from: "properties.cart.item", target: "properties.item", path_mode: "segment" };
    accepts([copy]);
    for (const from of ["identity.user_id", "traits.email", "context.title", "properties.cart[0]", "properties.constructor"]) {
      rejects([{ ...copy, from }]);
    }
    rejects([{ ...copy, path_mode: "other" }]);
    rejects([{ ...copy, op: "rename" }]);
  });

  it("refuses unknown fields on an op, so `consent` cannot ride along", () => {
    rejects([{ op: "set", target: "properties.a", value: 1, consent: { scope: "marketing" } }]);
    assert.equal(parseTransformSpec({ ...spec([]), consent: { scope: "marketing" } }).ok, false);
  });

  it("enforces the bounds: 64 ops, depth 8, 64 KiB, the version", () => {
    const set = { op: "set", target: "properties.a", value: 1 };
    accepts(Array.from({ length: MAX_TRANSFORM_OPS }, () => set));
    rejects(Array.from({ length: MAX_TRANSFORM_OPS + 1 }, () => set));
    accepts([{ op: "set", target: "properties.a.b.c.d.e.f.g", value: 1 }]);
    rejects([{ op: "set", target: "properties.a.b.c.d.e.f.g.h", value: 1 }]);
    const big = parseTransformSpec({ ...spec([]), name: "x", pad: "y".repeat(70_000) });
    assert.deepEqual(big.ok ? [] : big.issues.map((i) => i.path), ["spec"]);
    assert.equal(parseTransformSpec({ version: "archway.transform/2", ops: [] }).ok, false);
    assert.equal(parseTransformSpec(undefined).ok, false);
  });

  it("rejects event names and values the envelope would refuse", () => {
    rejects([{ op: "rename_event", to: "Order Completed" }]);
    rejects([{ op: "set", target: "properties.a", value: Number.NaN }]);
    rejects([{ op: "set", target: "properties.a", value: { nested: true } }]);
  });
});

describe("parseTemplate", () => {
  it("splits literals and paths without regular expressions over the template", () => {
    assert.deepEqual(parseTemplate("a {{ properties.x }} b {{event_name}}"), [{ text: "a " }, { path: "properties.x" }, { text: " b " }, { path: "event_name" }]);
    assert.equal(typeof parseTemplate("open {{properties.x"), "string");
    assert.equal(typeof parseTemplate("{{}}"), "string");
    assert.equal(typeof parseTemplate("{{properties.a}}".repeat(17)), "string");
  });
});
