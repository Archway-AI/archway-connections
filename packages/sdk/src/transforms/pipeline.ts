// One pipeline per destination: consent gate, then each step in order (declarative or WASM), then bounds, then the consent gate again.
// Only `event_name` and `properties` flow from the steps into the result. Every other field is copied from the gated input by reference,
// so no step can change consent, source (trust), identity, traits, click ids, event id or tenant.
import { createHash } from "node:crypto";
import { applyConsentGate, effectiveScope } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { evaluateFilter } from "../filter.ts";
import type { FilterNode } from "../filter.ts";
import { MAX_OUTPUT_PROPERTIES, MAX_PATH_DEPTH, MAX_TRANSFORM_JSON_BYTES, parseTransformSpec } from "./ast.ts";
import type { TransformOpName, TransformSpecIssue } from "./ast.ts";
import { compileDeclarativeOp, readableView } from "./mapper.ts";
import type { CompiledDeclarativeOp, StepOutcome, WorkingEvent } from "./mapper.ts";
import { loadWasmTransform, WASM_ABI_VERSION, WasmModuleRejectedError } from "./wasm-runner.ts";
import type { WasmErrorCode, WasmTransform } from "./wasm-runner.ts";

/** One line per step. Op names, configured paths, outcome codes and property key names only: never a property value. */
export type TransformStepTrace = {
  step: number;
  op: TransformOpName | "consent_gate";
  outcome: StepOutcome;
  target?: string;
  /** For `consent_gate`: property keys the final gate removed. */
  removed?: string[];
};

export type TransformErrorCode = WasmErrorCode | "output_too_many_properties" | "output_too_large";
export type TransformResult =
  | { kind: "keep"; event: ArchwayEvent; trace: TransformStepTrace[] }
  | { kind: "drop"; reason: string; trace: TransformStepTrace[] }
  | { kind: "error"; code: TransformErrorCode; message: string; step?: number };

export class TransformSpecError extends Error {
  readonly issues: TransformSpecIssue[];
  constructor(issues: TransformSpecIssue[]) {
    super(`invalid transform spec: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
    this.name = "TransformSpecError";
    this.issues = issues;
  }
}

export type CompiledStep = { op: TransformOpName; target?: string; when?: FilterNode } & (
  | { kind: "declarative"; apply: CompiledDeclarativeOp }
  | { kind: "wasm"; module: WasmTransform; timeoutMs?: number }
);

export interface CompiledTransformPipeline {
  readonly name?: string;
  readonly steps: readonly CompiledStep[];
  /** Stops the WASM workers. Idle workers never keep the process alive, so this is for tidy shutdown and config reloads. */
  dispose(): Promise<void>;
}

export type CompileTransformOptions = {
  /** Module binaries the spec may reference by `module_sha256`. Unreferenced ones are ignored. */
  wasmModules?: Iterable<Uint8Array>;
};

/** Validates the spec and every referenced WASM module. Throws TransformSpecError. Starts no worker and runs no module code. */
export function compileTransformPipeline(raw: unknown, opts: CompileTransformOptions = {}): CompiledTransformPipeline {
  const parsed = parseTransformSpec(raw);
  if (!parsed.ok) throw new TransformSpecError(parsed.issues);
  const available = new Map<string, Uint8Array>();
  for (const bytes of opts.wasmModules ?? []) available.set(createHash("sha256").update(bytes).digest("hex"), bytes);
  const loaded = new Map<string, WasmTransform>();
  const steps = parsed.spec.ops.map((op, i): CompiledStep => {
    if (op.op !== "wasm") return { kind: "declarative", op: op.op, target: "target" in op ? op.target : op.op === "rename_event" ? "event_name" : undefined, when: "when" in op ? op.when : undefined, apply: compileDeclarativeOp(op) };
    let module = loaded.get(op.module_sha256);
    if (!module) {
      const bytes = available.get(op.module_sha256);
      if (!bytes) throw new TransformSpecError([{ path: `ops.${i}.module_sha256`, message: "no module with this sha256 was supplied" }]);
      try {
        module = loadWasmTransform(bytes);
      } catch (e) {
        if (e instanceof WasmModuleRejectedError) throw new TransformSpecError([{ path: `ops.${i}.module_sha256`, message: `module rejected: ${e.message}` }]);
        throw e;
      }
      loaded.set(op.module_sha256, module);
    }
    return { kind: "wasm", op: "wasm", module, timeoutMs: op.timeout_ms, when: op.when };
  });
  return {
    name: parsed.spec.name,
    steps,
    async dispose() {
      await Promise.all([...loaded.values()].map((m) => m.dispose()));
    },
  };
}

/**
 * Runs a compiled pipeline on one event. The event is gated here first (gating is idempotent, so a caller that already gated loses nothing),
 * and the output is gated again, so a step that writes an identity-link property under too little consent has it removed. The input is never mutated.
 */
export async function runTransformPipeline(event: ArchwayEvent, compiled: CompiledTransformPipeline): Promise<TransformResult> {
  const gated = applyConsentGate(event);
  const work: WorkingEvent = { event_name: gated.event_name, properties: structuredClone(gated.properties) };
  const trace: TransformStepTrace[] = [];
  for (const [i, step] of compiled.steps.entries()) {
    const line = (outcome: StepOutcome): TransformStepTrace => (step.target ? { step: i, op: step.op, outcome, target: step.target } : { step: i, op: step.op, outcome });
    if (step.when && !evaluateFilter(step.when, { ...gated, ...work })) {
      trace.push(line("skipped_condition"));
      continue;
    }
    if (step.kind === "wasm") {
      const input = { abi: WASM_ABI_VERSION, consent_scope: effectiveScope(gated.consent), event: readableView(gated, work) };
      const ran = await step.module.run(input, { timeoutMs: step.timeoutMs });
      if (!ran.ok) return { kind: "error", code: ran.code, message: ran.message, step: i };
      if (ran.output.action === "drop") {
        trace.push(line("dropped"));
        return { kind: "drop", reason: ran.output.reason, trace };
      }
      work.properties = ran.output.properties;
      if (ran.output.event_name) work.event_name = ran.output.event_name;
      trace.push(line("applied"));
      continue;
    }
    const result = step.apply(work, gated);
    trace.push(line(result.outcome));
    if (result.outcome === "dropped") return { kind: "drop", reason: result.reason, trace };
  }
  if (Object.keys(work.properties).length > MAX_OUTPUT_PROPERTIES) {
    return { kind: "error", code: "output_too_many_properties", message: `output has more than ${MAX_OUTPUT_PROPERTIES} properties` };
  }
  if (Buffer.byteLength(JSON.stringify(work.properties), "utf8") > MAX_TRANSFORM_JSON_BYTES) {
    return { kind: "error", code: "output_too_large", message: `output properties exceed ${MAX_TRANSFORM_JSON_BYTES} bytes` };
  }
  const regated = applyConsentGate({ ...gated, event_name: work.event_name, properties: work.properties });
  const removed = Object.keys(work.properties).filter((k) => !Object.hasOwn(regated.properties, k));
  trace.push(removed.length > 0 ? { step: compiled.steps.length, op: "consent_gate", outcome: "applied", removed } : { step: compiled.steps.length, op: "consent_gate", outcome: "unchanged" });
  return { kind: "keep", event: { ...gated, event_name: work.event_name, properties: regated.properties }, trace };
}

export type TransformChanges = { event_name?: { from: string; to: string }; added: string[]; removed: string[]; changed: string[] };
export type TransformPreview =
  | { ok: true; result: TransformResult; changes?: TransformChanges }
  | { ok: false; issues: TransformSpecIssue[] };

/** Every leaf under `properties`, down to the path depth limit, mapped to its serialized value (compared, never returned). */
function leafPaths(properties: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (value: unknown, path: string, depth: number): void => {
    if (depth < MAX_PATH_DEPTH && typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 0) {
      for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`, depth + 1);
    } else out.set(path, JSON.stringify(value) ?? "undefined");
  };
  for (const [k, v] of Object.entries(properties)) walk(v, `properties.${k}`, 2);
  return out;
}

/** Dry run for the console, CLI and agents: compiles, runs once, disposes, and lists which property paths changed (paths only, never values). */
export async function previewTransform(raw: unknown, event: ArchwayEvent, opts: CompileTransformOptions = {}): Promise<TransformPreview> {
  let compiled: CompiledTransformPipeline;
  try {
    compiled = compileTransformPipeline(raw, opts);
  } catch (e) {
    if (e instanceof TransformSpecError) return { ok: false, issues: e.issues };
    throw e;
  }
  try {
    const result = await runTransformPipeline(event, compiled);
    if (result.kind !== "keep") return { ok: true, result };
    const before = leafPaths(applyConsentGate(event).properties);
    const after = leafPaths(result.event.properties);
    const changes: TransformChanges = {
      added: [...after.keys()].filter((p) => !before.has(p)),
      removed: [...before.keys()].filter((p) => !after.has(p)),
      changed: [...after.keys()].filter((p) => before.has(p) && before.get(p) !== after.get(p)),
    };
    if (result.event.event_name !== event.event_name) changes.event_name = { from: event.event_name, to: result.event.event_name };
    return { ok: true, result, changes };
  } finally {
    await compiled.dispose();
  }
}
