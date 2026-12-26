// The transform spec (`archway.transform/1`): a JSON, config-as-code list of operations that reshape one event for one destination.
// Transforms run after the consent gate and may write only `event_name`, `properties.*` and a drop decision.
// No eval, no Function, no operator-supplied RegExp; every path segment is an identifier and never __proto__, constructor or prototype.
import { z } from "zod";
import { FilterInputSchema } from "../filter.ts";

export const TRANSFORM_SPEC_VERSION = "archway.transform/1" as const;
export const MAX_TRANSFORM_OPS = 64;
export const MAX_PATH_DEPTH = 8;
export const MAX_OUTPUT_PROPERTIES = 128;
export const MAX_TRANSFORM_JSON_BYTES = 64 * 1024;
export const MAX_WASM_STEPS = 4;
export const MAX_TEMPLATE_LENGTH = 1024;
export const MAX_TEMPLATE_PLACEHOLDERS = 16;
export const DEFAULT_TEMPLATE_MAX_LENGTH = 256;

export const BLOCKED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const isSafeSegment = (s: string): boolean => SAFE_SEGMENT.test(s) && !BLOCKED_KEYS.has(s);

/**
 * What a transform may read. Raw identity (traits, identity, ip, user agent, click ids, device) and the event id (which can carry an order id) are not readable,
 * so `copy`, `template` and WASM cannot move them into properties. `hash_sha256` may also read traits and identity, because it writes only a digest.
 */
const READABLE_EXACT: ReadonlySet<string> = new Set([
  "event_name", "type", "source", "environment", "occurred_at",
  "context.page_url", "context.page_path", "context.title", "context.referrer", "context.referrer_origin", "context.locale", "context.timezone",
]);
const READABLE_PREFIXES = ["properties.", "context.campaign.", "context.library."] as const;
const HASH_SOURCE_PREFIXES = ["traits.", "identity."] as const;

function safeSegments(path: string): string[] | undefined {
  const parts = path.split(".");
  return parts.length <= MAX_PATH_DEPTH && parts.every(isSafeSegment) ? parts : undefined;
}

export const isReadablePath = (path: string): boolean =>
  safeSegments(path) !== undefined && (READABLE_EXACT.has(path) || READABLE_PREFIXES.some((p) => path.startsWith(p)));
export const isHashSourcePath = (path: string): boolean =>
  isReadablePath(path) || (safeSegments(path) !== undefined && HASH_SOURCE_PREFIXES.some((p) => path.startsWith(p)));

/** `properties.<key>[.<key>...]`, 2 to 8 segments. The only writable root. */
export const PropertyPathSchema = z.string().max(512).refine((p) => {
  const parts = safeSegments(p);
  return parts !== undefined && parts.length >= 2 && parts[0] === "properties";
}, "path must be properties.<key>, up to 8 safe dot-separated identifiers");
export const ReadablePathSchema = z.string().max(512).refine(isReadablePath, "path is not readable by a transform (allowed: event_name, type, source, environment, occurred_at, properties.*, context.page_*, context.title, context.referrer*, context.locale, context.timezone, context.campaign.*, context.library.*)");
export const HashSourcePathSchema = z.string().max(512).refine(isHashSourcePath, "path is not hashable (allowed: any readable path, traits.*, identity.*)");

export type JsonPrimitive = string | number | boolean | null;
export const JsonPrimitiveSchema = z.union([z.string().max(1024), z.number().finite(), z.boolean(), z.null()]);

/** Lower snake case, as the event envelope requires. */
export const TransformEventNameSchema = z.string().min(1).max(128).regex(/^[a-z][a-z0-9_]*$/);
const SafeKeySchema = z.string().refine(isSafeSegment, "key must be a safe identifier");
const ReasonSchema = z.string().min(1).max(128);
const when = FilterInputSchema.optional();

export const CoerceTargetSchema = z.enum(["string", "number", "integer", "boolean", "lowercase", "uppercase", "trim"]);
export type CoerceTarget = z.infer<typeof CoerceTargetSchema>;
export const HashNormalizeSchema = z.enum(["none", "trim_lower", "digits"]);
export type HashNormalize = z.infer<typeof HashNormalizeSchema>;

const MappingSchema = z.record(z.string().max(256), JsonPrimitiveSchema).refine((m) => {
  const keys = Object.keys(m);
  return keys.length >= 1 && keys.length <= MAX_OUTPUT_PROPERTIES && !keys.some((k) => BLOCKED_KEYS.has(k));
}, `mapping needs 1 to ${MAX_OUTPUT_PROPERTIES} keys, none of __proto__, constructor or prototype`);

export const TransformOpSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("rename_event"), to: TransformEventNameSchema, when }),
  z.strictObject({ op: z.literal("drop_event"), reason: ReasonSchema, when }),
  z.strictObject({ op: z.literal("set"), target: PropertyPathSchema, value: JsonPrimitiveSchema, overwrite: z.boolean().optional(), when }),
  z.strictObject({
    op: z.literal("copy"), from: ReadablePathSchema, target: PropertyPathSchema, path_mode: z.literal("segment").optional(), when,
  }).refine(op => op.path_mode === undefined || op.from.startsWith("properties."), {
    path: ["from"], message: "Segment path mode requires a properties source",
  }),
  z.strictObject({ op: z.literal("rename"), from: PropertyPathSchema, target: PropertyPathSchema, when }),
  z.strictObject({ op: z.literal("delete"), target: PropertyPathSchema, when }),
  z.strictObject({ op: z.literal("coerce"), target: PropertyPathSchema, to: CoerceTargetSchema, when }),
  z.strictObject({ op: z.literal("map_enum"), target: PropertyPathSchema, mapping: MappingSchema, default: JsonPrimitiveSchema.optional(), when }),
  z.strictObject({ op: z.literal("hash_sha256"), from: HashSourcePathSchema, target: PropertyPathSchema, normalize: HashNormalizeSchema.optional(), when }),
  z.strictObject({ op: z.literal("template"), target: PropertyPathSchema, template: z.string().min(1).max(MAX_TEMPLATE_LENGTH), maxLength: z.number().int().min(1).max(MAX_TEMPLATE_LENGTH).optional(), when }),
  z.strictObject({ op: z.literal("allowlist_properties"), keys: z.array(SafeKeySchema).max(MAX_OUTPUT_PROPERTIES) }),
  z.strictObject({ op: z.literal("wasm"), module_sha256: z.string().regex(/^[a-f0-9]{64}$/), timeout_ms: z.number().int().min(1).max(100).optional(), when }),
]);
export type TransformOp = z.infer<typeof TransformOpSchema>;
export type TransformOpName = TransformOp["op"];

export const TransformSpecSchema = z.strictObject({
  version: z.literal(TRANSFORM_SPEC_VERSION),
  name: z.string().min(1).max(128).optional(),
  ops: z.array(TransformOpSchema).max(MAX_TRANSFORM_OPS),
}).superRefine((spec, ctx) => {
  if (spec.ops.filter((op) => op.op === "wasm").length > MAX_WASM_STEPS) ctx.addIssue({ code: "custom", path: ["ops"], message: `at most ${MAX_WASM_STEPS} wasm steps` });
  for (const [i, op] of spec.ops.entries()) {
    if (op.op === "template") {
      const parsed = parseTemplate(op.template);
      if (typeof parsed === "string") ctx.addIssue({ code: "custom", path: ["ops", i, "template"], message: parsed });
    }
  }
});
export type TransformSpec = z.infer<typeof TransformSpecSchema>;
/** What an author writes: `when` may be a DSL string, which parses to a FilterNode. */
export type TransformSpecInput = z.input<typeof TransformSpecSchema>;

export type TransformSpecIssue = { path: string; message: string };
export type TransformSpecParseResult = { ok: true; spec: TransformSpec } | { ok: false; issues: TransformSpecIssue[] };

/** Validates a raw spec (from JSON, config-as-code or an agent). Checks the 64 KiB size bound before any schema work. */
export function parseTransformSpec(raw: unknown): TransformSpecParseResult {
  let json: string | undefined;
  try {
    json = JSON.stringify(raw);
  } catch {
    return { ok: false, issues: [{ path: "spec", message: "spec is not serializable JSON" }] };
  }
  if (json === undefined) return { ok: false, issues: [{ path: "spec", message: "spec is not a JSON object" }] };
  if (Buffer.byteLength(json, "utf8") > MAX_TRANSFORM_JSON_BYTES) return { ok: false, issues: [{ path: "spec", message: `spec exceeds ${MAX_TRANSFORM_JSON_BYTES} bytes` }] };
  const parsed = TransformSpecSchema.safeParse(raw);
  if (parsed.success) return { ok: true, spec: parsed.data };
  return { ok: false, issues: parsed.error.issues.slice(0, 20).map((i) => ({ path: i.path.join(".") || "spec", message: i.message })) };
}

export type TemplatePart = { text: string } | { path: string };

/** Splits `Hello {{properties.name}}` into literal and path parts. Returns an error message when the template is malformed or reads an unreadable path. */
export function parseTemplate(template: string): TemplatePart[] | string {
  const parts: TemplatePart[] = [];
  let i = 0;
  while (i < template.length) {
    const open = template.indexOf("{{", i);
    if (open < 0) {
      parts.push({ text: template.slice(i) });
      break;
    }
    if (open > i) parts.push({ text: template.slice(i, open) });
    const close = template.indexOf("}}", open + 2);
    if (close < 0) return "template has an unclosed {{";
    const path = template.slice(open + 2, close).trim();
    if (!isReadablePath(path)) return `template placeholder {{${path.slice(0, 64)}}} is not a readable path`;
    parts.push({ path });
    if (parts.filter((p) => "path" in p).length > MAX_TEMPLATE_PLACEHOLDERS) return `template has more than ${MAX_TEMPLATE_PLACEHOLDERS} placeholders`;
    i = close + 2;
  }
  return parts;
}
