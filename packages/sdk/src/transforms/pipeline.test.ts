import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, describe, it } from "node:test";
import { applyConsentGate, parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { readableView } from "./mapper.ts";
import { compileTransformPipeline, previewTransform, runTransformPipeline, TransformSpecError } from "./pipeline.ts";
import type { CompiledTransformPipeline, TransformResult } from "./pipeline.ts";
import { constantOutputModule, forbiddenImportModule, infiniteLoopModule, inputLengthModule } from "./wasm-fixtures.test.ts";

const EMAIL = "ada@example.com";
function sampleEvent(scope: string, over: Record<string, unknown> = {}): ArchwayEvent {
  const r = parseEvent({
    event_id: "purchase_ord_998877",
    event_name: "page_view",
    occurred_at: "2026-12-11T12:00:00Z",
    source: "web",
    identity: { instance_id: "cid_1", user_id: "u_42" },
    traits: { email: EMAIL },
    context: { page_path: "/pricing", page_url: "https://shop.test/pricing?gclid=abc&x=1", ip: "203.0.113.9", click_ids: { gclid: "abc", ga: "GA1.1.1" } },
    consent: { scope },
    properties: { plan: "pro", order_id: "ord_998877" },
    ...over,
  });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const pipelines: CompiledTransformPipeline[] = [];
function compile(ops: unknown[], wasmModules: Uint8Array[] = []): CompiledTransformPipeline {
  const p = compileTransformPipeline({ version: "archway.transform/1", ops }, { wasmModules });
  pipelines.push(p);
  return p;
}
after(async () => {
  await Promise.all(pipelines.map((p) => p.dispose()));
});
const keep = (r: TransformResult) => {
  assert.equal(r.kind, "keep", JSON.stringify(r));
  return (r as Extract<TransformResult, { kind: "keep" }>).event;
};
/** Every field but event_name and properties. */
const protectedFields = (e: ArchwayEvent) => {
  const { event_name: _n, properties: _p, ...rest } = e;
  return rest;
};

const EVERY_OP = [
  { op: "rename_event", to: "renamed" },
  { op: "set", target: "properties.s", value: "v" },
  { op: "copy", from: "context.page_url", target: "properties.url" },
  { op: "rename", from: "properties.s", target: "properties.t" },
  { op: "coerce", target: "properties.t", to: "uppercase" },
  { op: "map_enum", target: "properties.plan", mapping: { pro: "PRO" } },
  { op: "hash_sha256", from: "traits.email", target: "properties.email_sha256" },
  { op: "template", target: "properties.label", template: "{{event_name}} {{properties.plan}}" },
  { op: "delete", target: "properties.nothing" },
  { op: "allowlist_properties", keys: ["t", "plan", "email_sha256", "label", "url", "order_id"] },
];

describe("consent-gate invariant", () => {
  it("gates the input itself, so a caller that forgot to gate still sends nothing unconsented", async () => {
    const event = sampleEvent("unknown");
    const out = keep(await runTransformPipeline(event, compile([])));
    const gated = applyConsentGate(event);
    assert.deepEqual(protectedFields(out), protectedFields(gated));
    assert.deepEqual(out.context.click_ids, {});
    assert.deepEqual(out.traits, {});
    assert.equal(out.identity.user_id, null);
    assert.equal(out.context.page_url, "https://shop.test/pricing?x=1");
    assert.equal("order_id" in out.properties, false);
  });

  it("keeps every protected field identical whatever the ops do", async () => {
    for (const scope of ["marketing", "analytics", "unknown", "denied"]) {
      const event = sampleEvent(scope);
      const out = keep(await runTransformPipeline(event, compile(EVERY_OP)));
      assert.deepEqual(protectedFields(out), protectedFields(applyConsentGate(event)), scope);
      assert.equal(out.event_id, event.event_id);
      assert.deepEqual(out.consent, event.consent);
      assert.equal(out.source, event.source);
    }
  });

  it("re-gates the output: identity-link properties written under too little consent are removed, and the trace says so", async () => {
    const ops = [
      { op: "set", target: "properties.email", value: EMAIL },
      { op: "rename", from: "properties.plan", target: "properties.customer_id" },
      { op: "set", target: "properties.order_id", value: "forged" },
    ];
    const low = await runTransformPipeline(sampleEvent("unknown"), compile(ops));
    assert.deepEqual(keep(low).properties, {});
    const last = low.kind === "keep" ? low.trace.at(-1) : undefined;
    assert.deepEqual(last, { step: 3, op: "consent_gate", outcome: "applied", removed: ["email", "customer_id", "order_id"] });
    const high = keep(await runTransformPipeline(sampleEvent("analytics"), compile(ops)));
    assert.deepEqual(high.properties, { order_id: "forged", email: EMAIL, customer_id: "pro" });
  });

  it("cannot hash what the gate stripped", async () => {
    const r = await runTransformPipeline(sampleEvent("unknown"), compile([{ op: "hash_sha256", from: "traits.email", target: "properties.h" }]));
    assert.equal(keep(r).properties.h, undefined);
    assert.equal(r.kind === "keep" && r.trace[0]!.outcome, "skipped_missing");
  });

  it("keeps values out of the trace", async () => {
    const r = await runTransformPipeline(sampleEvent("marketing"), compile(EVERY_OP));
    const text = JSON.stringify(r.kind === "keep" && r.trace);
    for (const secret of [EMAIL, "pro", "PRO", "shop.test", "ord_998877", createHash("sha256").update(EMAIL).digest("hex")]) {
      assert.equal(text.includes(`"${secret}"`) || text.includes(secret + " "), false, secret);
    }
  });

  it("the WASM view holds no traits, identity, ip, user agent, click ids, device or event id", () => {
    const gated = applyConsentGate(sampleEvent("marketing"));
    const view = JSON.stringify(readableView(gated, { event_name: gated.event_name, properties: gated.properties }));
    for (const secret of [EMAIL, "u_42", "cid_1", "203.0.113.9", '"gclid"', "GA1.1.1", "purchase_ord_998877"]) assert.equal(view.includes(secret), false, secret);
  });
});

describe("WASM steps in a pipeline", () => {
  it("applies a real module's output, then continues with declarative ops", async () => {
    const mod = inputLengthModule();
    const r = await runTransformPipeline(sampleEvent("marketing"), compile([
      { op: "wasm", module_sha256: sha(mod) },
      { op: "set", target: "properties.after", value: true },
    ], [mod]));
    const out = keep(r);
    assert.equal(out.event_name, "wasm_seen");
    assert.equal(typeof out.properties.input_len, "number");
    assert.equal(out.properties.after, true);
    assert.deepEqual(protectedFields(out), protectedFields(sampleEvent("marketing")));
  });

  it("re-gates what a module returns", async () => {
    const mod = constantOutputModule(`{"action":"keep","properties":{"email":"${EMAIL}","plan":"pro"}}`);
    const out = keep(await runTransformPipeline(sampleEvent("denied"), compile([{ op: "wasm", module_sha256: sha(mod) }], [mod])));
    assert.deepEqual(out.properties, { plan: "pro" });
  });

  it("drops on the module's word, skips on `when`, and fails closed on a timeout", async () => {
    const drop = constantOutputModule('{"action":"drop","reason":"bot"}');
    const loop = infiniteLoopModule();
    const pipeline = compile([
      { op: "wasm", module_sha256: sha(loop), timeout_ms: 20, when: 'event_name == "never"' },
      { op: "wasm", module_sha256: sha(drop) },
    ], [drop, loop]);
    const dropped = await runTransformPipeline(sampleEvent("marketing"), pipeline);
    assert.deepEqual(dropped, { kind: "drop", reason: "bot", trace: [{ step: 0, op: "wasm", outcome: "skipped_condition" }, { step: 1, op: "wasm", outcome: "dropped" }] });
    const timed = await runTransformPipeline(sampleEvent("marketing"), compile([{ op: "wasm", module_sha256: sha(loop), timeout_ms: 20 }], [loop]));
    assert.equal(timed.kind === "error" && timed.code, "wasm_timeout");
    assert.equal(timed.kind === "error" && timed.step, 0);
  });

  it("refuses to compile with a missing or forbidden module", () => {
    assert.throws(() => compile([{ op: "wasm", module_sha256: "0".repeat(64) }]), (e: unknown) => e instanceof TransformSpecError && e.issues[0]!.path === "ops.0.module_sha256");
    const bad = forbiddenImportModule();
    assert.throws(() => compile([{ op: "wasm", module_sha256: sha(bad) }], [bad]), /imports/);
  });
});

describe("output bounds", () => {
  it("errors on more than 128 properties or more than 64 KiB", async () => {
    const many = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`p${i}`, i]));
    const r1 = await runTransformPipeline(sampleEvent("marketing", { properties: many }), compile([]));
    assert.equal(r1.kind === "error" && r1.code, "output_too_many_properties");
    const trimmed = await runTransformPipeline(sampleEvent("marketing", { properties: many }), compile([{ op: "allowlist_properties", keys: ["p1"] }]));
    assert.deepEqual(keep(trimmed).properties, { p1: 1 });
    const r2 = await runTransformPipeline(sampleEvent("marketing", { properties: { big: "x".repeat(70_000) } }), compile([]));
    assert.equal(r2.kind === "error" && r2.code, "output_too_large");
  });
});

describe("Segment property copies", () => {
  const copy = { op: "copy", from: "properties.cart.item.label", target: "properties.result" };
  const segment = { ...copy, path_mode: "segment" };

  it("preserves a falsy parent only when requested, with the same result in preview and delivery", async () => {
    const ops = [{ ...copy, target: "properties.strict" }, segment];
    const pipeline = compile(ops);
    for (const item of [null, false, 0, ""]) {
      const event = sampleEvent("marketing", { properties: { cart: { item } } });
      const output = keep(await runTransformPipeline(event, pipeline));
      assert.deepEqual(output.properties, { cart: { item }, result: item });
      const preview = await previewTransform({ version: "archway.transform/1", ops }, event);
      assert.ok(preview.ok);
      assert.deepEqual(keep(preview.result), output);
    }
  });

  it("skips missing and inherited fields, preserves nested Unicode values and applies both consent gates", async () => {
    const label = { text: "東京 👩🏾‍💻", options: [false, null, "Cafe\u0301"] };
    const properties = { cart: { item: { label } }, plan: "trial", email: EMAIL };
    const ops = [
      segment,
      { ...segment, from: "properties.cart.toString", target: "properties.inherited" },
      { ...segment, from: "properties.plan.title", target: "properties.absent" },
      { ...segment, from: "properties.email", target: "properties.raw" },
      { ...segment, from: "properties.plan", target: "properties.customer_id" },
    ];
    const output = keep(await runTransformPipeline(sampleEvent("unknown", { properties }), compile(ops)));
    assert.deepEqual(output.properties, { cart: properties.cart, plan: "trial", result: label });
  });
});

describe("previewTransform", () => {
  it("lists changed paths and the new event name, and returns issues for a bad spec", async () => {
    const preview = await previewTransform({ version: "archway.transform/1", ops: [
      { op: "rename_event", to: "viewed" },
      { op: "set", target: "properties.meta.source", value: "web" },
      { op: "map_enum", target: "properties.plan", mapping: { pro: "PRO" } },
      { op: "delete", target: "properties.order_id" },
    ] }, sampleEvent("marketing"));
    assert.ok(preview.ok);
    assert.deepEqual(preview.changes, { added: ["properties.meta.source"], removed: ["properties.order_id"], changed: ["properties.plan"], event_name: { from: "page_view", to: "viewed" } });
    const bad = await previewTransform({ version: "archway.transform/1", ops: [{ op: "set", target: "consent.scope", value: "marketing" }] }, sampleEvent("unknown"));
    assert.equal(bad.ok, false);
    assert.equal(!bad.ok && bad.issues[0]!.path, "ops.0.target");
  });
});
