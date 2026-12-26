// Tier 1: executes the declarative operations of a transform spec against a working copy of one gated event.
// The working copy holds only `event_name` and `properties`; every other field of the event is read-only and never reaches this module's writers.
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { readPath } from "../filter.ts";
import { isSha256Hex, sha256Hex, trimLower } from "../hashing.ts";
import { DEFAULT_TEMPLATE_MAX_LENGTH, parseTemplate } from "./ast.ts";
import type { CoerceTarget, HashNormalize, JsonPrimitive, TemplatePart, TransformOp } from "./ast.ts";

/** The only state a transform can change. */
export type WorkingEvent = { event_name: string; properties: Record<string, unknown> };

/** What one step did. Codes only: a trace never carries a property value. */
export type StepOutcome = "applied" | "unchanged" | "skipped_condition" | "skipped_missing" | "not_coercible" | "conflict" | "dropped";
export type StepResult = { outcome: Exclude<StepOutcome, "dropped"> } | { outcome: "dropped"; reason: string };

export type DeclarativeOp = Exclude<TransformOp, { op: "wasm" }>;
export type CompiledDeclarativeOp = (work: WorkingEvent, gated: ArchwayEvent) => StepResult;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const done = (outcome: Exclude<StepOutcome, "dropped">): StepResult => ({ outcome });

/** The part of a gated event that `copy`, `template` and WASM modules may read. It excludes traits, identity, ip, user agent, click ids, device and event id. */
export function readableView(gated: ArchwayEvent, work: WorkingEvent): Obj {
  const c = gated.context;
  return {
    event_name: work.event_name,
    type: gated.type,
    source: gated.source,
    environment: gated.environment,
    occurred_at: gated.occurred_at,
    properties: work.properties,
    context: {
      page_url: c.page_url, page_path: c.page_path, title: c.title, referrer: c.referrer, referrer_origin: c.referrer_origin,
      locale: c.locale, timezone: c.timezone, campaign: c.campaign, library: c.library,
    },
  };
}

const hashSourceView = (gated: ArchwayEvent, work: WorkingEvent): Obj => ({ ...readableView(gated, work), traits: gated.traits, identity: gated.identity });
/** `properties.a.b` → ["a", "b"]. Paths were validated by the schema. */
const propSegments = (path: string): string[] => path.split(".").slice(1);
const getProp = (work: WorkingEvent, path: string): unknown => readPath(work, path);

function readSegmentProperty(properties: Obj, segments: readonly string[]): unknown {
  let value: unknown = properties;
  for (const key of segments) {
    if (value === null || value === false || value === 0 || value === "") return value;
    value = readPath(value, key);
  }
  return value;
}

function setProp(work: WorkingEvent, path: string, value: unknown, overwrite = true): StepResult {
  const segs = propSegments(path);
  // Check the whole path before creating anything, so a conflict leaves the working copy untouched.
  let probe: unknown = work.properties;
  for (const seg of segs.slice(0, -1)) {
    if (!isObj(probe) || !Object.hasOwn(probe, seg)) break;
    probe = probe[seg];
    if (!isObj(probe)) return done("conflict");
  }
  let node: Obj = work.properties;
  for (const seg of segs.slice(0, -1)) {
    if (!Object.hasOwn(node, seg)) node[seg] = {};
    node = node[seg] as Obj;
  }
  const leaf = segs.at(-1)!;
  if (Object.hasOwn(node, leaf) && !overwrite) return done("unchanged");
  node[leaf] = value;
  return done("applied");
}

function deleteProp(work: WorkingEvent, path: string): boolean {
  const segs = propSegments(path);
  let node: unknown = work.properties;
  for (const seg of segs.slice(0, -1)) {
    if (!isObj(node) || !Object.hasOwn(node, seg)) return false;
    node = node[seg];
  }
  const leaf = segs.at(-1)!;
  if (!isObj(node) || !Object.hasOwn(node, leaf)) return false;
  delete node[leaf];
  return true;
}

const DECIMAL = /^-?(?:\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const TRUE_WORDS = new Set(["true", "1", "yes", "y", "on"]);
const FALSE_WORDS = new Set(["false", "0", "no", "n", "off"]);

function toNumber(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!DECIMAL.test(s)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

export function coerceValue(v: unknown, to: CoerceTarget): { ok: true; value: JsonPrimitive } | { ok: false } {
  switch (to) {
    case "string":
      if (typeof v === "string") return { ok: true, value: v };
      return (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean" ? { ok: true, value: String(v) } : { ok: false };
    case "number": {
      const n = toNumber(v);
      return n === undefined ? { ok: false } : { ok: true, value: n };
    }
    case "integer": {
      const n = toNumber(v);
      if (n === undefined) return { ok: false };
      const i = Math.trunc(n);
      return Number.isSafeInteger(i) ? { ok: true, value: i } : { ok: false };
    }
    case "boolean": {
      if (typeof v === "boolean") return { ok: true, value: v };
      const s = typeof v === "number" || typeof v === "string" ? String(v).trim().toLowerCase() : undefined;
      if (s !== undefined && TRUE_WORDS.has(s)) return { ok: true, value: true };
      if (s !== undefined && FALSE_WORDS.has(s)) return { ok: true, value: false };
      return { ok: false };
    }
    case "lowercase":
      return typeof v === "string" ? { ok: true, value: v.toLowerCase() } : { ok: false };
    case "uppercase":
      return typeof v === "string" ? { ok: true, value: v.toUpperCase() } : { ok: false };
    case "trim":
      return typeof v === "string" ? { ok: true, value: v.trim() } : { ok: false };
  }
}

function normalizeForHash(raw: string, mode: HashNormalize): string {
  if (mode === "none") return raw;
  if (mode === "trim_lower") return trimLower(raw);
  let digits = "";
  for (const ch of raw) if (ch >= "0" && ch <= "9") digits += ch;
  return digits;
}

const scalarText = (v: unknown): string => (typeof v === "string" ? v : (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean" ? String(v) : "");
/** Truncates by code point, so a cut never leaves a lone surrogate (which Postgres jsonb refuses). */
const truncate = (s: string, max: number): string => (s.length <= max ? s : Array.from(s).slice(0, max).join(""));

function renderTemplate(parts: TemplatePart[], view: Obj, maxLength: number): string {
  let out = "";
  for (const part of parts) out += "text" in part ? part.text : scalarText(readPath(view, part.path));
  return truncate(out, maxLength);
}

/** Turns one validated declarative op into a step function. All parsing (templates, enum maps) happens here, once. */
export function compileDeclarativeOp(op: DeclarativeOp): CompiledDeclarativeOp {
  switch (op.op) {
    case "rename_event":
      return (work) => {
        if (work.event_name === op.to) return done("unchanged");
        work.event_name = op.to;
        return done("applied");
      };
    case "drop_event":
      return () => ({ outcome: "dropped", reason: op.reason });
    case "set":
      return (work) => setProp(work, op.target, op.value, op.overwrite ?? true);
    case "copy": {
      const segments = op.path_mode === "segment" ? propSegments(op.from) : undefined;
      return (work, gated) => {
        const value = segments ? readSegmentProperty(work.properties, segments) : readPath(readableView(gated, work), op.from);
        return value === undefined ? done("skipped_missing") : setProp(work, op.target, structuredClone(value));
      };
    }
    case "rename": {
      // Moving a value into itself (a → a.b) or out of itself (a.b → a) has no sensible result.
      const nested = op.target.startsWith(`${op.from}.`) || op.from.startsWith(`${op.target}.`);
      return (work) => {
        const value = getProp(work, op.from);
        if (value === undefined) return done("skipped_missing");
        if (op.from === op.target) return done("unchanged");
        if (nested) return done("conflict");
        const written = setProp(work, op.target, value);
        if (written.outcome === "applied") deleteProp(work, op.from);
        return written;
      };
    }
    case "delete":
      return (work) => done(deleteProp(work, op.target) ? "applied" : "skipped_missing");
    case "coerce":
      return (work) => {
        const value = getProp(work, op.target);
        if (value === undefined) return done("skipped_missing");
        const coerced = coerceValue(value, op.to);
        if (!coerced.ok) return done("not_coercible");
        return coerced.value === value ? done("unchanged") : setProp(work, op.target, coerced.value);
      };
    case "map_enum": {
      const mapping = new Map(Object.entries(op.mapping));
      return (work) => {
        const value = getProp(work, op.target);
        if (value === undefined) return done("skipped_missing");
        const key = typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
        const next = key !== undefined && mapping.has(key) ? mapping.get(key) : op.default;
        return next === undefined ? done("unchanged") : setProp(work, op.target, next);
      };
    }
    case "hash_sha256":
      return (work, gated) => {
        const value = readPath(hashSourceView(gated, work), op.from);
        if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) return done("skipped_missing");
        const raw = String(value);
        if (isSha256Hex(raw.trim())) return setProp(work, op.target, raw.trim().toLowerCase());
        const normalized = normalizeForHash(raw, op.normalize ?? "trim_lower");
        return normalized === "" ? done("skipped_missing") : setProp(work, op.target, sha256Hex(normalized));
      };
    case "template": {
      const parts = parseTemplate(op.template);
      if (typeof parts === "string") throw new Error(parts);
      const max = op.maxLength ?? DEFAULT_TEMPLATE_MAX_LENGTH;
      return (work, gated) => setProp(work, op.target, renderTemplate(parts, readableView(gated, work), max));
    }
    case "allowlist_properties": {
      const keys = op.keys;
      return (work) => {
        const kept: Obj = {};
        for (const key of keys) if (Object.hasOwn(work.properties, key)) kept[key] = work.properties[key];
        const changed = Object.keys(work.properties).length !== Object.keys(kept).length;
        work.properties = kept;
        return done(changed ? "applied" : "unchanged");
      };
    }
  }
}
