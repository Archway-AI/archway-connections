// Safe subscription filter AST, DSL parser, and evaluator for destination routing & declarative actions.
// Zero eval, zero user-supplied RegExp (no ReDoS), strict prototype-key blocking, and bounded depth/node limits.
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { z } from "zod";

export const MAX_FILTER_DEPTH = 10;
export const MAX_FILTER_NODES = 64;
export const MAX_FILTER_EXPR_LENGTH = 2048;

const BLOCKED_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export type ScalarValue = string | number | boolean | null;

export const ScalarValueSchema = z.union([z.string().max(512), z.number().finite(), z.boolean(), z.null()]);

export const FilterPathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((p) => {
    const parts = p.split(".");
    return parts.length >= 1 && parts.length <= 8 && parts.every((seg) => SAFE_SEGMENT.test(seg) && !BLOCKED_SEGMENTS.has(seg));
  }, "filter path must be 1..8 safe dot-separated identifiers");

export type FilterNode =
  | { op: "and"; children: FilterNode[] }
  | { op: "or"; children: FilterNode[] }
  | { op: "not"; child: FilterNode }
  | { op: "eq" | "neq"; path: string; value: ScalarValue }
  | { op: "in" | "not_in"; path: string; values: ScalarValue[] }
  | { op: "gt" | "gte" | "lt" | "lte"; path: string; value: number }
  | { op: "contains" | "starts_with" | "ends_with"; path: string; value: string; caseInsensitive?: boolean }
  | { op: "exists"; path: string; value: boolean };

/**
 * Iterative pre-validation bounds check executed BEFORE recursive Zod parsing so maliciously deep or huge AST payloads
 * fail cleanly with a validation error instead of overflowing the call stack.
 */
function checkRawFilterBounds(raw: unknown): string | undefined {
  const stack: { value: unknown; depth: number }[] = [{ value: raw, depth: 1 }];
  let nodes = 0;
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (depth > MAX_FILTER_DEPTH) return `filter exceeds maximum depth of ${MAX_FILTER_DEPTH}`;
    nodes++;
    if (nodes > MAX_FILTER_NODES) return `filter exceeds maximum of ${MAX_FILTER_NODES} nodes`;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const rec = value as Record<string, unknown>;
    if (rec.op === "not" && Object.hasOwn(rec, "child")) {
      stack.push({ value: rec.child, depth: depth + 1 });
    } else if ((rec.op === "and" || rec.op === "or") && Array.isArray(rec.children)) {
      if (nodes + rec.children.length > MAX_FILTER_NODES) return `filter exceeds maximum of ${MAX_FILTER_NODES} nodes`;
      for (const child of rec.children) stack.push({ value: child, depth: depth + 1 });
    }
  }
  return undefined;
}

const BaseFilterNodeSchema: z.ZodType<FilterNode> = z.lazy(() =>
  z.discriminatedUnion("op", [
    z.object({ op: z.literal("and"), children: z.array(BaseFilterNodeSchema).min(1).max(32) }),
    z.object({ op: z.literal("or"), children: z.array(BaseFilterNodeSchema).min(1).max(32) }),
    z.object({ op: z.literal("not"), child: BaseFilterNodeSchema }),
    z.object({ op: z.literal("eq"), path: FilterPathSchema, value: ScalarValueSchema }),
    z.object({ op: z.literal("neq"), path: FilterPathSchema, value: ScalarValueSchema }),
    z.object({ op: z.literal("in"), path: FilterPathSchema, values: z.array(ScalarValueSchema).min(1).max(64) }),
    z.object({ op: z.literal("not_in"), path: FilterPathSchema, values: z.array(ScalarValueSchema).min(1).max(64) }),
    z.object({ op: z.literal("gt"), path: FilterPathSchema, value: z.number().finite() }),
    z.object({ op: z.literal("gte"), path: FilterPathSchema, value: z.number().finite() }),
    z.object({ op: z.literal("lt"), path: FilterPathSchema, value: z.number().finite() }),
    z.object({ op: z.literal("lte"), path: FilterPathSchema, value: z.number().finite() }),
    z.object({ op: z.literal("contains"), path: FilterPathSchema, value: z.string().max(256), caseInsensitive: z.boolean().optional() }),
    z.object({ op: z.literal("starts_with"), path: FilterPathSchema, value: z.string().max(256), caseInsensitive: z.boolean().optional() }),
    z.object({ op: z.literal("ends_with"), path: FilterPathSchema, value: z.string().max(256), caseInsensitive: z.boolean().optional() }),
    z.object({ op: z.literal("exists"), path: FilterPathSchema, value: z.boolean() }),
  ]),
);

export const FilterNodeSchema: z.ZodType<FilterNode> = z
  .unknown()
  .superRefine((raw, ctx) => {
    const problem = checkRawFilterBounds(raw);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  })
  .pipe(BaseFilterNodeSchema);

/** Reads a dot-separated path safely from an event object without touching prototype properties. */
export function readPath(target: unknown, path: string): unknown {
  let current: unknown = target;
  for (const segment of path.split(".")) {
    if (BLOCKED_SEGMENTS.has(segment)) return undefined;
    if (current === null || current === undefined || typeof current !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Evaluates a validated FilterNode against a (post-consent-gate) ArchwayEvent. */
export function evaluateFilter(node: FilterNode, event: ArchwayEvent | Record<string, unknown>): boolean {
  switch (node.op) {
    case "and":
      return node.children.every((child) => evaluateFilter(child, event));
    case "or":
      return node.children.some((child) => evaluateFilter(child, event));
    case "not":
      return !evaluateFilter(node.child, event);
    case "exists": {
      const v = readPath(event, node.path);
      const present = v !== undefined && v !== null;
      return node.value ? present : !present;
    }
    case "eq": {
      const v = readPath(event, node.path);
      return node.value === null ? v === null || v === undefined : v === node.value;
    }
    case "neq": {
      const v = readPath(event, node.path);
      return node.value === null ? v !== null && v !== undefined : v !== node.value;
    }
    case "in": {
      const v = readPath(event, node.path);
      return node.values.some((item) => (item === null ? v === null || v === undefined : v === item));
    }
    case "not_in": {
      const v = readPath(event, node.path);
      return !node.values.some((item) => (item === null ? v === null || v === undefined : v === item));
    }
    case "gt": {
      const v = readPath(event, node.path);
      return typeof v === "number" && Number.isFinite(v) && v > node.value;
    }
    case "gte": {
      const v = readPath(event, node.path);
      return typeof v === "number" && Number.isFinite(v) && v >= node.value;
    }
    case "lt": {
      const v = readPath(event, node.path);
      return typeof v === "number" && Number.isFinite(v) && v < node.value;
    }
    case "lte": {
      const v = readPath(event, node.path);
      return typeof v === "number" && Number.isFinite(v) && v <= node.value;
    }
    case "contains": {
      const v = readPath(event, node.path);
      if (typeof v !== "string") return false;
      return node.caseInsensitive ? v.toLowerCase().includes(node.value.toLowerCase()) : v.includes(node.value);
    }
    case "starts_with": {
      const v = readPath(event, node.path);
      if (typeof v !== "string") return false;
      return node.caseInsensitive ? v.toLowerCase().startsWith(node.value.toLowerCase()) : v.startsWith(node.value);
    }
    case "ends_with": {
      const v = readPath(event, node.path);
      if (typeof v !== "string") return false;
      return node.caseInsensitive ? v.toLowerCase().endsWith(node.value.toLowerCase()) : v.endsWith(node.value);
    }
  }
}

// ---- Recursive-descent DSL parser for human & agent filter expressions ----
// Examples:
//   event_name == "purchase" && properties.value_minor >= 5000
//   properties.currency in ["USD", "CAD"] && !(source == "web" && properties.test == true)
//   exists(identity.user_id) && context.page_path starts_with "/pricing"

type Token =
  | { kind: "lparen" | "rparen" | "lbracket" | "rbracket" | "comma" | "and" | "or" | "not" }
  | { kind: "op"; value: "==" | "!=" | ">=" | "<=" | ">" | "<" }
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "ident"; value: string };

export class FilterSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FilterSyntaxError";
  }
}

function tokenize(input: string): Token[] {
  if (input.length > MAX_FILTER_EXPR_LENGTH) throw new FilterSyntaxError(`filter expression exceeds ${MAX_FILTER_EXPR_LENGTH} characters`);
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    if (tokens.length > 256) throw new FilterSyntaxError("filter expression exceeds maximum token limit");
    const ch = input[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "(") { tokens.push({ kind: "lparen" }); i++; continue; }
    if (ch === ")") { tokens.push({ kind: "rparen" }); i++; continue; }
    if (ch === "[") { tokens.push({ kind: "lbracket" }); i++; continue; }
    if (ch === "]") { tokens.push({ kind: "rbracket" }); i++; continue; }
    if (ch === ",") { tokens.push({ kind: "comma" }); i++; continue; }
    const two = input.slice(i, i + 2);
    if (two === "&&") { tokens.push({ kind: "and" }); i += 2; continue; }
    if (two === "||") { tokens.push({ kind: "or" }); i += 2; continue; }
    if (two === "==" || two === "!=" || two === ">=" || two === "<=") { tokens.push({ kind: "op", value: two }); i += 2; continue; }
    if (ch === "!") { tokens.push({ kind: "not" }); i++; continue; }
    if (ch === ">" || ch === "<") { tokens.push({ kind: "op", value: ch }); i++; continue; }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let val = "";
      i++;
      while (i < input.length && input[i] !== quote) {
        if (input[i] === "\\") {
          i++;
          if (i >= input.length) throw new FilterSyntaxError("unterminated string escape");
          const esc = input[i]!;
          if (esc === "n") val += "\n";
          else if (esc === "r") val += "\r";
          else if (esc === "t") val += "\t";
          else if (esc === "b") val += "\b";
          else if (esc === "f") val += "\f";
          else if (esc === '"' || esc === "'" || esc === "\\" || esc === "/") val += esc;
          else if (esc === "u") {
            const hex = input.slice(i + 1, i + 5);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new FilterSyntaxError("invalid unicode escape in string literal");
            val += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else {
            throw new FilterSyntaxError(`unsupported string escape '\\${esc}'`);
          }
        } else {
          val += input[i]!;
        }
        i++;
      }
      if (i >= input.length) throw new FilterSyntaxError("unterminated string literal");
      i++;
      tokens.push({ kind: "string", value: val });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "-" && /[0-9]/.test(input[i + 1] ?? ""))) {
      const start = i;
      if (ch === "-") i++;
      while (i < input.length && /[0-9]/.test(input[i]!)) i++;
      if (input[i] === "." && /[0-9]/.test(input[i + 1] ?? "")) {
        i++;
        while (i < input.length && /[0-9]/.test(input[i]!)) i++;
      }
      if (input[i] === "e" || input[i] === "E") {
        let j = i + 1;
        if (input[j] === "+" || input[j] === "-") j++;
        if (!/[0-9]/.test(input[j] ?? "")) throw new FilterSyntaxError(`invalid exponent at position ${start}`);
        i = j;
        while (i < input.length && /[0-9]/.test(input[i]!)) i++;
      }
      const n = Number(input.slice(start, i));
      if (!Number.isFinite(n)) throw new FilterSyntaxError(`invalid number at position ${start}`);
      tokens.push({ kind: "number", value: n });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < input.length && /[A-Za-z0-9_.-]/.test(input[i]!)) i++;
      const ident = input.slice(start, i);
      if (ident === "and" || ident === "AND") tokens.push({ kind: "and" });
      else if (ident === "or" || ident === "OR") tokens.push({ kind: "or" });
      else if (ident === "not" || ident === "NOT") tokens.push({ kind: "not" });
      else tokens.push({ kind: "ident", value: ident });
      continue;
    }
    throw new FilterSyntaxError(`unexpected character '${ch}' at position ${i}`);
  }
  return tokens;
}

/** Parses a filter DSL string into a validated FilterNode AST. */
export function parseFilterExpression(expr: string): FilterNode {
  const tokens = tokenize(expr);
  if (tokens.length === 0) throw new FilterSyntaxError("empty filter expression");
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  const parseScalar = (): ScalarValue => {
    const t = next();
    if (!t) throw new FilterSyntaxError("expected literal value");
    if (t.kind === "string" || t.kind === "number") return t.value;
    if (t.kind === "ident") {
      if (t.value === "true") return true;
      if (t.value === "false") return false;
      if (t.value === "null") return null;
    }
    throw new FilterSyntaxError(`expected scalar literal, got ${t.kind}`);
  };

  const parseArray = (): ScalarValue[] => {
    const open = next();
    if (open?.kind !== "lbracket") throw new FilterSyntaxError("expected '['");
    const values: ScalarValue[] = [];
    if (peek()?.kind === "rbracket") throw new FilterSyntaxError("empty list is not allowed");
    for (;;) {
      values.push(parseScalar());
      if (peek()?.kind === "comma") { next(); continue; }
      break;
    }
    if (next()?.kind !== "rbracket") throw new FilterSyntaxError("expected ']'");
    return values;
  };

  const parseOr = (depth: number): FilterNode => {
    if (depth > MAX_FILTER_DEPTH) throw new FilterSyntaxError(`filter exceeds max depth ${MAX_FILTER_DEPTH}`);
    const children = [parseAnd(depth)];
    while (peek()?.kind === "or") {
      next();
      children.push(parseAnd(depth));
    }
    return children.length === 1 ? children[0]! : { op: "or", children };
  };

  const parseAnd = (depth: number): FilterNode => {
    const children = [parseUnary(depth)];
    while (peek()?.kind === "and") {
      next();
      children.push(parseUnary(depth));
    }
    return children.length === 1 ? children[0]! : { op: "and", children };
  };

  const parseUnary = (depth: number): FilterNode => {
    if (peek()?.kind === "not") {
      next();
      return { op: "not", child: parseUnary(depth + 1) };
    }
    return parsePrimary(depth);
  };

  const parsePrimary = (depth: number): FilterNode => {
    if (peek()?.kind === "lparen") {
      next();
      const inner = parseOr(depth + 1);
      if (next()?.kind !== "rparen") throw new FilterSyntaxError("expected ')'");
      return inner;
    }
    const lhs = next();
    if (!lhs || lhs.kind !== "ident") throw new FilterSyntaxError("expected field path or exists(...)");
    if (lhs.value === "exists" && peek()?.kind === "lparen") {
      next();
      const arg = next();
      if (!arg || arg.kind !== "ident") throw new FilterSyntaxError("exists(...) expects a field path");
      if (next()?.kind !== "rparen") throw new FilterSyntaxError("expected ')' after exists path");
      return { op: "exists", path: arg.value, value: true };
    }
    const path = lhs.value;
    const opTok = next();
    if (!opTok) throw new FilterSyntaxError(`expected operator after ${path}`);
    if (opTok.kind === "op") {
      if (opTok.value === "==" || opTok.value === "!=") return { op: opTok.value === "==" ? "eq" : "neq", path, value: parseScalar() };
      const rhs = parseScalar();
      if (typeof rhs !== "number") throw new FilterSyntaxError(`${opTok.value} requires a numeric literal`);
      const map = { ">": "gt", ">=": "gte", "<": "lt", "<=": "lte" } as const;
      return { op: map[opTok.value], path, value: rhs };
    }
    if (opTok.kind === "ident") {
      if (opTok.value === "in") return { op: "in", path, values: parseArray() };
      if (opTok.value === "not_in") return { op: "not_in", path, values: parseArray() };
      if (opTok.value === "contains" || opTok.value === "starts_with" || opTok.value === "ends_with") {
        const rhs = parseScalar();
        if (typeof rhs !== "string") throw new FilterSyntaxError(`${opTok.value} requires a string literal`);
        return { op: opTok.value, path, value: rhs };
      }
      if (opTok.value === "icontains" || opTok.value === "istarts_with" || opTok.value === "iends_with") {
        const rhs = parseScalar();
        if (typeof rhs !== "string") throw new FilterSyntaxError(`${opTok.value} requires a string literal`);
        const baseOp = opTok.value.slice(1) as "contains" | "starts_with" | "ends_with";
        return { op: baseOp, path, value: rhs, caseInsensitive: true };
      }
    }
    if (opTok.kind === "not" && peek()?.kind === "ident" && (peek() as { kind: "ident"; value: string }).value === "in") {
      next();
      return { op: "not_in", path, values: parseArray() };
    }
    throw new FilterSyntaxError(`unexpected operator after ${path}`);
  };

  const ast = parseOr(1);
  if (pos !== tokens.length) throw new FilterSyntaxError("unexpected trailing tokens in filter expression");
  const validated = FilterNodeSchema.safeParse(ast);
  if (!validated.success) throw new FilterSyntaxError(validated.error.issues[0]?.message ?? "invalid filter AST");
  return validated.data;
}

/** Accepts either a FilterNode AST object or a DSL expression string and returns a validated FilterNode. */
export const FilterInputSchema = z.union([FilterNodeSchema, z.string().min(1).max(MAX_FILTER_EXPR_LENGTH)]).transform((val, ctx) => {
  if (typeof val !== "string") return val;
  try {
    return parseFilterExpression(val);
  } catch (e) {
    ctx.addIssue({ code: "custom", message: (e as Error).message });
    return z.NEVER;
  }
});

/** Formats a FilterNode back into a canonical readable DSL expression. */
export function formatFilterExpression(node: FilterNode): string {
  const lit = (v: ScalarValue) => (typeof v === "string" ? JSON.stringify(v) : String(v));
  switch (node.op) {
    case "and":
      return node.children.map((c) => (c.op === "or" ? `(${formatFilterExpression(c)})` : formatFilterExpression(c))).join(" && ");
    case "or":
      return node.children.map((c) => formatFilterExpression(c)).join(" || ");
    case "not":
      return `!(${formatFilterExpression(node.child)})`;
    case "exists":
      return node.value ? `exists(${node.path})` : `!exists(${node.path})`;
    case "eq":
      return `${node.path} == ${lit(node.value)}`;
    case "neq":
      return `${node.path} != ${lit(node.value)}`;
    case "gt":
      return `${node.path} > ${node.value}`;
    case "gte":
      return `${node.path} >= ${node.value}`;
    case "lt":
      return `${node.path} < ${node.value}`;
    case "lte":
      return `${node.path} <= ${node.value}`;
    case "in":
      return `${node.path} in [${node.values.map(lit).join(", ")}]`;
    case "not_in":
      return `${node.path} not_in [${node.values.map(lit).join(", ")}]`;
    case "contains":
      return `${node.path} ${node.caseInsensitive ? "icontains" : "contains"} ${lit(node.value)}`;
    case "starts_with":
      return `${node.path} ${node.caseInsensitive ? "istarts_with" : "starts_with"} ${lit(node.value)}`;
    case "ends_with":
      return `${node.path} ${node.caseInsensitive ? "iends_with" : "ends_with"} ${lit(node.value)}`;
  }
}
