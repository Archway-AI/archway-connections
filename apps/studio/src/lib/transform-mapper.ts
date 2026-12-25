/**
 * Visual field-mapping compiler, lossless hydrator, and browser preview evaluator for
 * Connections' canonical `archway.transform/1` pipeline specification (`config.transform`).
 *
 * Mirrors `packages/sdk/src/transforms/ast.ts` constraints:
 * - Writable root is strictly `properties.<key>[.<key>...]` (2..8 safe segments).
 * - Never allows `__proto__`, `constructor`, or `prototype` anywhere in a path.
 * - `hash_sha256` may read `traits.*` and `identity.*`; `copy` and `template` only read non-PII paths.
 * - Complex specs (WASM steps, per-op `when` conditions, `map_enum`, `drop_event`, `allowlist_properties`)
 *   are detected and preserved untouched instead of silently overwritten.
 */

export const TRANSFORM_SPEC_VERSION = "archway.transform/1" as const;

export type FieldMappingOpKind =
  | "copy"
  | "rename"
  | "set"
  | "hash_sha256"
  | "template"
  | "coerce"
  | "rename_event"
  | "delete";

export type CoerceTarget =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "lowercase"
  | "uppercase"
  | "trim";

export type HashNormalizeMode = "trim_lower" | "digits" | "none";
export type SetValueType = "string" | "number" | "boolean" | "null";

export interface FieldMappingRow {
  readonly id: string;
  readonly op: FieldMappingOpKind;
  readonly source: string;
  readonly target: string;
  readonly valueType?: SetValueType | undefined;
  readonly maxLength?: number | undefined;
  readonly normalize?: HashNormalizeMode | undefined;
  readonly coerceTo?: CoerceTarget | undefined;
  readonly overwrite?: boolean | undefined;
}

export type HydratedTransformState =
  | { readonly kind: "empty" }
  | { readonly kind: "hydrated"; readonly name?: string | undefined; readonly rows: readonly FieldMappingRow[] }
  | { readonly kind: "complex"; readonly reason: string; readonly opCount: number };

export type CompiledTransformResult =
  | { readonly ok: true; readonly transform: Record<string, unknown> | undefined }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> };

const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const EVENT_NAME_RE = /^[a-z][a-z0-9_]*$/;
const MAX_PATH_DEPTH = 8;

const READABLE_EXACT = new Set([
  "event_name",
  "type",
  "source",
  "environment",
  "occurred_at",
  "context.page_url",
  "context.page_path",
  "context.title",
  "context.referrer",
  "context.referrer_origin",
  "context.locale",
  "context.timezone",
]);
const READABLE_PREFIXES = ["properties.", "context.campaign.", "context.library."] as const;
const HASH_SOURCE_PREFIXES = ["traits.", "identity."] as const;
const COERCE_TARGETS = new Set<CoerceTarget>([
  "string",
  "number",
  "integer",
  "boolean",
  "lowercase",
  "uppercase",
  "trim",
]);
const HASH_MODES = new Set<HashNormalizeMode>(["none", "trim_lower", "digits"]);

function safeSegments(path: string): string[] | null {
  const parts = path.split(".");
  if (parts.length === 0 || parts.length > MAX_PATH_DEPTH) return null;
  return parts.every((seg) => SAFE_SEGMENT.test(seg) && !BLOCKED_KEYS.has(seg)) ? parts : null;
}

export function isWritablePropertyPath(path: string): boolean {
  const parts = safeSegments(path);
  return parts !== null && parts.length >= 2 && parts[0] === "properties";
}

export function isReadableTransformPath(path: string): boolean {
  if (!safeSegments(path)) return false;
  return READABLE_EXACT.has(path) || READABLE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function isHashableTransformPath(path: string): boolean {
  if (isReadableTransformPath(path)) return true;
  if (!safeSegments(path)) return false;
  return HASH_SOURCE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function validateTemplate(template: string): string | null {
  let i = 0;
  let placeholders = 0;
  while (i < template.length) {
    const open = template.indexOf("{{", i);
    if (open < 0) break;
    const close = template.indexOf("}}", open + 2);
    if (close < 0) return "Template has an unclosed {{ placeholder.";
    const path = template.slice(open + 2, close).trim();
    if (!isReadableTransformPath(path)) {
      return `Placeholder {{${path.slice(0, 48)}}} is not a readable path.`;
    }
    placeholders += 1;
    if (placeholders > 16) return "Templates support at most 16 placeholders.";
    i = close + 2;
  }
  return null;
}

function parseSetTypedValue(
  raw: string,
  valueType: SetValueType = "string",
): { readonly ok: true; readonly value: string | number | boolean | null } | { readonly ok: false; readonly error: string } {
  if (valueType === "string") return { ok: true, value: raw };
  if (valueType === "null") return { ok: true, value: null };
  const trimmed = raw.trim();
  if (valueType === "boolean") {
    if (trimmed === "true") return { ok: true, value: true };
    if (trimmed === "false") return { ok: true, value: false };
    return { ok: false, error: 'Boolean constant must be "true" or "false".' };
  }
  if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return { ok: false, error: "Number constant must be a finite decimal number." };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { ok: false, error: "Number constant must be a finite decimal number." };
  }
  return { ok: true, value: num };
}

function detectSetValueType(value: unknown): SetValueType {
  if (value === null) return "null";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  return "string";
}

function formatSetScalar(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  return typeof value === "string" ? value : "";
}

/**
 * Hydrates a destination's `config.transform` object into visual mapping rows, or flags it as
 * `complex` when it contains operations that cannot be losslessly round-tripped in the visual form.
 */
export function hydrateFieldMappingsFromConfig(
  config: Readonly<Record<string, unknown>>,
): HydratedTransformState {
  const raw = config["transform"];
  if (raw === undefined || raw === null) {
    return { kind: "empty" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      kind: "complex",
      reason: "Existing config.transform is not a standard archway.transform/1 object. Edit it in Settings > Raw config JSON.",
      opCount: 0,
    };
  }
  const spec = raw as Record<string, unknown>;
  if (spec["version"] !== TRANSFORM_SPEC_VERSION || !Array.isArray(spec["ops"])) {
    return {
      kind: "complex",
      reason: "Existing config.transform uses a non-standard version or structure. Edit it in Settings > Raw config JSON.",
      opCount: 0,
    };
  }

  const ops = spec["ops"] as unknown[];
  const rows: FieldMappingRow[] = [];

  for (let i = 0; i < ops.length; i += 1) {
    const item = ops[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { kind: "complex", reason: "Transform contains an unrecognized operation.", opCount: ops.length };
    }
    const opObj = item as Record<string, unknown>;
    if (opObj["when"] !== undefined) {
      return {
        kind: "complex",
        reason: "Existing transform uses conditional `when` predicates on operations. Keep or edit it in Settings > Raw config JSON.",
        opCount: ops.length,
      };
    }

    const op = opObj["op"];
    const id = `fm_${i}`;
    if (op === "copy" && typeof opObj["from"] === "string" && typeof opObj["target"] === "string") {
      rows.push({ id, op: "copy", source: opObj["from"], target: opObj["target"] });
    } else if (op === "rename" && typeof opObj["from"] === "string" && typeof opObj["target"] === "string") {
      rows.push({ id, op: "rename", source: opObj["from"], target: opObj["target"] });
    } else if (op === "set" && typeof opObj["target"] === "string") {
      rows.push({
        id,
        op: "set",
        source: formatSetScalar(opObj["value"]),
        target: opObj["target"],
        valueType: detectSetValueType(opObj["value"]),
        overwrite: typeof opObj["overwrite"] === "boolean" ? opObj["overwrite"] : true,
      });
    } else if (op === "hash_sha256" && typeof opObj["from"] === "string" && typeof opObj["target"] === "string") {
      const norm =
        typeof opObj["normalize"] === "string" && HASH_MODES.has(opObj["normalize"] as HashNormalizeMode)
          ? (opObj["normalize"] as HashNormalizeMode)
          : "trim_lower";
      rows.push({ id, op: "hash_sha256", source: opObj["from"], target: opObj["target"], normalize: norm });
    } else if (op === "template" && typeof opObj["template"] === "string" && typeof opObj["target"] === "string") {
      const maxLength =
        typeof opObj["maxLength"] === "number" && Number.isInteger(opObj["maxLength"])
          ? opObj["maxLength"]
          : undefined;
      rows.push({
        id,
        op: "template",
        source: opObj["template"],
        target: opObj["target"],
        ...(maxLength !== undefined ? { maxLength } : {}),
      });
    } else if (
      op === "coerce" &&
      typeof opObj["target"] === "string" &&
      typeof opObj["to"] === "string" &&
      COERCE_TARGETS.has(opObj["to"] as CoerceTarget)
    ) {
      rows.push({
        id,
        op: "coerce",
        source: opObj["target"],
        target: opObj["target"],
        coerceTo: opObj["to"] as CoerceTarget,
      });
    } else if (op === "rename_event" && typeof opObj["to"] === "string") {
      rows.push({ id, op: "rename_event", source: "event_name", target: opObj["to"] });
    } else if (op === "delete" && typeof opObj["target"] === "string") {
      rows.push({ id, op: "delete", source: opObj["target"], target: opObj["target"] });
    } else {
      return {
        kind: "complex",
        reason: `Existing transform uses advanced operation "${String(op)}" (such as WASM, drop_event, map_enum, or allowlist_properties). Keep or edit it in Settings > Raw config JSON.`,
        opCount: ops.length,
      };
    }
  }

  return {
    kind: "hydrated",
    ...(typeof spec["name"] === "string" && spec["name"].trim() ? { name: spec["name"] } : {}),
    rows,
  };
}

/**
 * Compiles visual rows into a strictly valid `archway.transform/1` JSON object, returning per-row
 * validation errors if any source or target path violates Connections' transform safety contract.
 */
export function compileFieldMappingsToTransform(
  rows: readonly FieldMappingRow[],
  name?: string,
): CompiledTransformResult {
  const errors: Record<string, string> = {};
  const ops: Record<string, unknown>[] = [];

  for (const row of rows) {
    const src = row.source.trim();
    const tgt = row.target.trim();

    if (row.op === "copy") {
      if (!src && !tgt) continue;
      if (!isReadableTransformPath(src)) {
        errors[row.id] = "Source must be a readable path (e.g. properties.*, context.page_url, event_name).";
        continue;
      }
      if (!isWritablePropertyPath(tgt)) {
        errors[row.id] = "Destination target must start with properties.<key>.";
        continue;
      }
      ops.push({ op: "copy", from: src, target: tgt });
    } else if (row.op === "rename") {
      if (!src && !tgt) continue;
      if (!isWritablePropertyPath(src)) {
        errors[row.id] = "Rename source must be a properties.<key> path.";
        continue;
      }
      if (!isWritablePropertyPath(tgt)) {
        errors[row.id] = "Destination target must start with properties.<key>.";
        continue;
      }
      ops.push({ op: "rename", from: src, target: tgt });
    } else if (row.op === "set") {
      if (!src && !tgt && row.valueType !== "null") continue;
      if (!isWritablePropertyPath(tgt)) {
        errors[row.id] = "Destination target must start with properties.<key>.";
        continue;
      }
      const parsedVal = parseSetTypedValue(row.source, row.valueType ?? "string");
      if (!parsedVal.ok) {
        errors[row.id] = parsedVal.error;
        continue;
      }
      const op: Record<string, unknown> = {
        op: "set",
        target: tgt,
        value: parsedVal.value,
      };
      if (row.overwrite === false) {
        op["overwrite"] = false;
      }
      ops.push(op);
    } else if (row.op === "hash_sha256") {
      if (!src && !tgt) continue;
      if (!isHashableTransformPath(src)) {
        errors[row.id] = "Hash source must be readable or start with traits.* or identity.*.";
        continue;
      }
      if (!isWritablePropertyPath(tgt)) {
        errors[row.id] = "Destination target must start with properties.<key>.";
        continue;
      }
      ops.push({
        op: "hash_sha256",
        from: src,
        target: tgt,
        normalize: row.normalize ?? "trim_lower",
      });
    } else if (row.op === "template") {
      if (!src && !tgt) continue;
      const tmplErr = validateTemplate(row.source);
      if (tmplErr) {
        errors[row.id] = tmplErr;
        continue;
      }
      if (!isWritablePropertyPath(tgt)) {
        errors[row.id] = "Destination target must start with properties.<key>.";
        continue;
      }
      const op: Record<string, unknown> = { op: "template", target: tgt, template: row.source };
      if (row.maxLength !== undefined && Number.isInteger(row.maxLength) && row.maxLength >= 1 && row.maxLength <= 1024) {
        op["maxLength"] = row.maxLength;
      }
      ops.push(op);
    } else if (row.op === "coerce") {
      if (!tgt) continue;
      if (!isWritablePropertyPath(tgt)) {
        errors[row.id] = "Coerce target must start with properties.<key>.";
        continue;
      }
      ops.push({ op: "coerce", target: tgt, to: row.coerceTo ?? "string" });
    } else if (row.op === "rename_event") {
      if (!tgt) continue;
      if (!EVENT_NAME_RE.test(tgt)) {
        errors[row.id] = "Event name must be lower_snake_case (e.g. checkout_completed).";
        continue;
      }
      ops.push({ op: "rename_event", to: tgt });
    } else if (row.op === "delete") {
      if (!tgt) continue;
      if (!isWritablePropertyPath(tgt)) {
        errors[row.id] = "Delete target must start with properties.<key>.";
        continue;
      }
      ops.push({ op: "delete", target: tgt });
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  if (ops.length === 0) {
    return { ok: true, transform: undefined };
  }

  if (ops.length > 64) {
    return { ok: false, errors: { _form: "Transforms support at most 64 operations." } };
  }

  return {
    ok: true,
    transform: {
      version: TRANSFORM_SPEC_VERSION,
      ...(name && name.trim() ? { name: name.trim() } : {}),
      ops,
    },
  };
}

function readPathValue(root: Record<string, unknown>, path: string): unknown {
  const parts = safeSegments(path);
  if (!parts) return undefined;
  let cur: unknown = root;
  for (const part of parts) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function setNestedProperty(props: Record<string, unknown>, path: string, value: unknown): void {
  const parts = safeSegments(path);
  if (!parts || parts.length < 2 || parts[0] !== "properties") return;
  let cur = props;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const key = parts[i]!;
    const existing = cur[key];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      cur[key] = {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

function deleteNestedProperty(props: Record<string, unknown>, path: string): void {
  const parts = safeSegments(path);
  if (!parts || parts.length < 2 || parts[0] !== "properties") return;
  let cur: Record<string, unknown> = props;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const next = cur[parts[i]!];
    if (!next || typeof next !== "object" || Array.isArray(next)) return;
    cur = next as Record<string, unknown>;
  }
  delete cur[parts[parts.length - 1]!];
}

function formatPreviewScalar(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/**
 * Evaluates visual field mappings sequentially against a sample event payload so operators can
 * toggle "Show preview values" and see the live output of each mapping row before saving.
 */
export function previewFieldMappings(
  rows: readonly FieldMappingRow[],
  sampleEvent: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> {
  const working = structuredClone(sampleEvent) as Record<string, unknown>;
  if (!working["properties"] || typeof working["properties"] !== "object" || Array.isArray(working["properties"])) {
    working["properties"] = {};
  }
  const props = working["properties"] as Record<string, unknown>;
  const previews: Record<string, string> = {};

  for (const row of rows) {
    const src = row.source.trim();
    const tgt = row.target.trim();
    if (row.op === "copy") {
      const val = isReadableTransformPath(src) ? readPathValue(working, src) : undefined;
      if (val !== undefined && isWritablePropertyPath(tgt)) {
        setNestedProperty(props, tgt, val);
      }
      previews[row.id] = val === undefined ? "No sample value" : formatPreviewScalar(val);
    } else if (row.op === "rename") {
      const val = isWritablePropertyPath(src) ? readPathValue(working, src) : undefined;
      if (val !== undefined && isWritablePropertyPath(tgt)) {
        deleteNestedProperty(props, src);
        setNestedProperty(props, tgt, val);
      }
      previews[row.id] = val === undefined ? "No sample value" : formatPreviewScalar(val);
    } else if (row.op === "set") {
      const parsedVal = parseSetTypedValue(row.source, row.valueType ?? "string");
      if (!parsedVal.ok) {
        previews[row.id] = parsedVal.error;
        continue;
      }
      const scalar = parsedVal.value;
      if (isWritablePropertyPath(tgt)) {
        const existing = readPathValue(working, tgt);
        if (row.overwrite !== false || existing === undefined) {
          setNestedProperty(props, tgt, scalar);
        }
      }
      previews[row.id] = formatPreviewScalar(scalar);
    } else if (row.op === "hash_sha256") {
      const val = isHashableTransformPath(src) ? readPathValue(working, src) : undefined;
      if (val === undefined || val === null || val === "") {
        previews[row.id] = "No sample value";
      } else {
        const rawStr = String(val);
        const norm = row.normalize ?? "trim_lower";
        const normalized =
          norm === "trim_lower"
            ? rawStr.trim().toLowerCase()
            : norm === "digits"
              ? rawStr.replace(/\D/g, "")
              : rawStr;
        const label = `sha256(${normalized.slice(0, 24)}${normalized.length > 24 ? "…" : ""})`;
        if (isWritablePropertyPath(tgt)) setNestedProperty(props, tgt, label);
        previews[row.id] = label;
      }
    } else if (row.op === "template") {
      const rendered = row.source.replace(/\{\{([^}]+)\}\}/g, (_match, rawPath: string) => {
        const p = rawPath.trim();
        const v = isReadableTransformPath(p) ? readPathValue(working, p) : undefined;
        return v === undefined || v === null ? "" : String(v);
      });
      if (isWritablePropertyPath(tgt)) setNestedProperty(props, tgt, rendered);
      previews[row.id] = rendered || "(empty)";
    } else if (row.op === "coerce") {
      const val = isWritablePropertyPath(tgt) ? readPathValue(working, tgt) : undefined;
      if (val === undefined) {
        previews[row.id] = "No sample value";
      } else {
        let coerced: unknown = val;
        const mode = row.coerceTo ?? "string";
        if (mode === "string") coerced = String(val);
        else if (mode === "number") coerced = Number(val);
        else if (mode === "integer") coerced = Math.trunc(Number(val));
        else if (mode === "boolean") coerced = Boolean(val) && val !== "false" && val !== "0";
        else if (mode === "lowercase") coerced = String(val).toLowerCase();
        else if (mode === "uppercase") coerced = String(val).toUpperCase();
        else if (mode === "trim") coerced = String(val).trim();
        setNestedProperty(props, tgt, coerced);
        previews[row.id] = formatPreviewScalar(coerced);
      }
    } else if (row.op === "rename_event") {
      if (EVENT_NAME_RE.test(tgt)) working["event_name"] = tgt;
      previews[row.id] = tgt || "-";
    } else if (row.op === "delete") {
      if (isWritablePropertyPath(tgt)) deleteNestedProperty(props, tgt);
      previews[row.id] = "Removed";
    }
  }

  return previews;
}

export const SAMPLE_PREVIEW_EVENT: Readonly<Record<string, unknown>> = {
  event_name: "purchase",
  type: "track",
  source: "http",
  environment: "production",
  occurred_at: "2026-12-24T22:15:00.000Z",
  traits: {
    email: "buyer@example.com",
    phone: "+1-555-019-2834",
  },
  properties: {
    order_id: "FW-20491",
    currency: "usd",
    value_minor: 14900,
    coupon: "WINTER15",
    channel: "storefront",
  },
  context: {
    page_url: "https://fieldworkgoods.example.com/checkout/thank-you",
    page_path: "/checkout/thank-you",
    title: "Order confirmation",
    campaign: {
      source: "google",
      medium: "cpc",
      name: "winter-stoneware",
    },
  },
};
