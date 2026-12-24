// The visual AudienceIR builder's state: an editable tree that converts to and from `audience-ir/1` without loss.
// Rules mirror packages/cdp/src/audience-ir.ts (AudienceConditionSchema and assertAudienceIrBounds), so the Studio refuses what the server refuses.

export const FILTER_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains", "exists", "not_exists"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];
export const EVENT_QUANTIFIER_OPS = [">=", ">", "=", "<=", "<", "!="] as const;
export type EventQuantifierOp = (typeof EVENT_QUANTIFIER_OPS)[number];
export const RELATION_QUANTIFIER_OPS = ["at_least", "at_most", "exactly"] as const;
export type RelationQuantifierOp = (typeof RELATION_QUANTIFIER_OPS)[number];
export const CONSENT_CHANNELS = ["email", "sms", "push", "in_app", "ads", "analytics"] as const;
export type ConsentChannel = (typeof CONSENT_CHANNELS)[number];
export const CONDITION_KINDS = ["property", "trait", "event", "completed_sequence", "relation", "audience_ref", "consent"] as const;
export type ConditionKind = (typeof CONDITION_KINDS)[number];

export type TimeWindow =
  | { readonly kind: "last_days"; readonly days: number }
  | { readonly kind: "between"; readonly startIso: string; readonly endIso: string }
  | { readonly kind: "all_time" };

/** One editable value. `valueText` is what the operator types; see parseValueText for the rules. */
export interface FilterRow { readonly key: string; readonly op: FilterOp; readonly valueText: string }

export type BuilderNode =
  | { readonly id: string; readonly kind: "group"; readonly op: "and" | "or"; readonly negated: boolean; readonly children: readonly BuilderNode[] }
  | { readonly id: string; readonly kind: "property"; readonly property: string; readonly op: FilterOp; readonly valueText: string }
  | { readonly id: string; readonly kind: "trait"; readonly trait: string; readonly op: FilterOp; readonly valueText: string }
  | {
      readonly id: string; readonly kind: "event"; readonly eventName: string; readonly quantifierOp: EventQuantifierOp;
      readonly quantifierValue: number; readonly window: TimeWindow; readonly filters: readonly FilterRow[];
    }
  | {
      readonly id: string; readonly kind: "completed_sequence"; readonly steps: readonly { readonly eventName: string; readonly negated: boolean }[];
      readonly conversionWindowSec: number; readonly window: TimeWindow;
    }
  | {
      readonly id: string; readonly kind: "relation"; readonly relation: string; readonly quantifierOp: RelationQuantifierOp;
      readonly count: number; readonly where: BuilderNode | null;
    }
  | { readonly id: string; readonly kind: "audience_ref"; readonly audienceId: string; readonly member: boolean }
  | { readonly id: string; readonly kind: "consent"; readonly channel: ConsentChannel; readonly purpose: string; readonly status: string };

export type GroupNode = Extract<BuilderNode, { kind: "group" }>;

/** The wire format, as packages/cdp defines AudienceCondition. */
export type AudienceCondition =
  | { readonly kind: "group"; readonly op: "and" | "or"; readonly negated?: boolean; readonly children: readonly AudienceCondition[] }
  | { readonly kind: "property"; readonly property: string; readonly op: FilterOp; readonly value?: unknown }
  | { readonly kind: "trait"; readonly trait: string; readonly op: FilterOp; readonly value?: unknown }
  | { readonly kind: "relation"; readonly relation: string; readonly quantifier: { readonly op: RelationQuantifierOp; readonly count: number }; readonly where?: AudienceCondition }
  | {
      readonly kind: "event"; readonly eventName: string; readonly quantifier: { readonly op: EventQuantifierOp; readonly value: number };
      readonly window: TimeWindow; readonly propertyFilters?: readonly { readonly key: string; readonly op: FilterOp; readonly value?: unknown }[];
    }
  | { readonly kind: "completed_sequence"; readonly steps: readonly { readonly eventName: string; readonly negated?: boolean }[]; readonly conversionWindowSec: number; readonly window: TimeWindow }
  | { readonly kind: "audience_ref"; readonly audienceId: string; readonly member: boolean }
  | { readonly kind: "consent"; readonly channel: ConsentChannel; readonly purpose?: string; readonly status: string };

export interface AudienceIR { readonly version: "audience-ir/1"; readonly workspaceId: string; readonly parentModel: string; readonly root: AudienceCondition }

export interface BuilderIssue { readonly nodeId: string; readonly message: string }
export type BuildResult = { readonly ok: true; readonly ir: AudienceIR } | { readonly ok: false; readonly issues: readonly BuilderIssue[] };

export const MAX_DEPTH = 8;
export const MAX_NODES = 64;
export const MAX_IN_VALUES = 100;
export const MAX_SUBQUERIES = 10;
const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/;
const ISO_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

let seq = 0;
const nextId = () => `n${++seq}`;

// ---- Values ---------------------------------------------------------------------------------------------------------

function parseScalar(text: string): unknown {
  const t = text.trim();
  if (/^-?\d+(\.\d+)?$/.test(t) || t === "true" || t === "false" || t === "null" || /^".*"$/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      return t;
    }
  }
  return t;
}

/** Text to value. Empty is "no value". `in`/`not_in` take a comma list or a JSON array. Numbers, booleans, null and "quoted" strings parse as JSON. */
export function parseValueText(text: string, op: FilterOp): unknown {
  const t = text.trim();
  if (op === "exists" || op === "not_exists" || t === "") return undefined;
  if (op === "in" || op === "not_in") {
    if (t.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(t);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // fall through to the comma list
      }
    }
    return t.split(",").map((part) => parseScalar(part)).filter((v) => v !== "");
  }
  return parseScalar(t);
}

function formatScalar(value: unknown): string {
  if (typeof value === "string") return parseScalar(value) === value && !value.includes(",") && value.trim() === value ? value : JSON.stringify(value);
  return JSON.stringify(value) ?? "";
}

/** Value to text, so that parseValueText(formatValueText(v, op), op) deep-equals v. */
export function formatValueText(value: unknown, op: FilterOp): string {
  if (value === undefined) return "";
  if ((op === "in" || op === "not_in") && Array.isArray(value)) {
    const simple = value.length > 0 && value.every((v) => (typeof v === "string" && v !== "" && formatScalar(v) === v) || typeof v === "number" || typeof v === "boolean");
    return simple ? value.map((v) => formatScalar(v)).join(", ") : JSON.stringify(value);
  }
  return formatScalar(value);
}

// ---- Construction ---------------------------------------------------------------------------------------------------

export function newGroup(op: "and" | "or" = "and", children: readonly BuilderNode[] = []): GroupNode {
  return { id: nextId(), kind: "group", op, negated: false, children };
}

export function newCondition(kind: ConditionKind): BuilderNode {
  const id = nextId();
  switch (kind) {
    case "property": return { id, kind, property: "country", op: "eq", valueText: "US" };
    case "trait": return { id, kind, trait: "ltv_minor", op: "gte", valueText: "10000" };
    case "event": return { id, kind, eventName: "purchase", quantifierOp: ">=", quantifierValue: 1, window: { kind: "last_days", days: 30 }, filters: [] };
    case "completed_sequence":
      return { id, kind, steps: [{ eventName: "add_to_cart", negated: false }, { eventName: "purchase", negated: true }], conversionWindowSec: 86_400, window: { kind: "last_days", days: 7 } };
    case "relation": return { id, kind, relation: "orders", quantifierOp: "at_least", count: 1, where: null };
    case "audience_ref": return { id, kind, audienceId: "", member: true };
    case "consent": return { id, kind, channel: "email", purpose: "", status: "subscribed" };
  }
}

export function emptyAudience(): GroupNode {
  return newGroup("and", [newCondition("property")]);
}

// ---- Tree edits (immutable) -----------------------------------------------------------------------------------------

function mapTree(node: BuilderNode, fn: (n: BuilderNode) => BuilderNode | null): BuilderNode | null {
  const mapped = fn(node);
  if (!mapped) return null;
  if (mapped.kind === "group") {
    return { ...mapped, children: mapped.children.map((c) => mapTree(c, fn)).filter((c): c is BuilderNode => c !== null) };
  }
  if (mapped.kind === "relation" && mapped.where) return { ...mapped, where: mapTree(mapped.where, fn) };
  return mapped;
}

export function findNode(root: BuilderNode, id: string): BuilderNode | undefined {
  if (root.id === id) return root;
  if (root.kind === "group") {
    for (const child of root.children) {
      const hit = findNode(child, id);
      if (hit) return hit;
    }
  }
  if (root.kind === "relation" && root.where) return findNode(root.where, id);
  return undefined;
}

export function replaceNode(root: BuilderNode, id: string, next: BuilderNode): BuilderNode {
  return mapTree(root, (n) => (n.id === id ? next : n)) ?? root;
}

export function removeNode(root: BuilderNode, id: string): BuilderNode {
  if (root.id === id) return root;
  return mapTree(root, (n) => (n.id === id ? null : n)) ?? root;
}

export function addChild(root: BuilderNode, groupId: string, child: BuilderNode): BuilderNode {
  return mapTree(root, (n) => (n.id === groupId && n.kind === "group" ? { ...n, children: [...n.children, child] } : n)) ?? root;
}

// ---- Conversion -----------------------------------------------------------------------------------------------------

function windowIssues(window: TimeWindow): string | null {
  if (window.kind === "last_days") return Number.isInteger(window.days) && window.days >= 1 && window.days <= 3650 ? null : "Days must be a whole number from 1 to 3650.";
  if (window.kind === "between") return ISO_OFFSET.test(window.startIso) && ISO_OFFSET.test(window.endIso) ? null : "Start and end must be ISO times with an offset.";
  return null;
}

/** Builder tree to `audience-ir/1`. Returns every problem with the id of the node that has it, instead of the first. */
export function toAudienceIr(root: BuilderNode, opts: { readonly workspaceId: string; readonly parentModel?: string }): BuildResult {
  const issues: BuilderIssue[] = [];
  let nodes = 0;
  let subqueries = 0;
  const issue = (nodeId: string, message: string) => issues.push({ nodeId, message });
  const ident = (nodeId: string, label: string, value: string) => {
    if (!SAFE_IDENT.test(value)) issue(nodeId, `${label} must be lower_snake_case.`);
  };
  const filterValue = (nodeId: string, op: FilterOp, text: string): unknown => {
    const value = parseValueText(text, op);
    if ((op === "in" || op === "not_in") && (!Array.isArray(value) || value.length === 0)) issue(nodeId, "List at least one value.");
    if (Array.isArray(value) && value.length > MAX_IN_VALUES) issue(nodeId, `Lists hold at most ${MAX_IN_VALUES} values.`);
    if (op !== "exists" && op !== "not_exists" && value === undefined) issue(nodeId, "Enter a value.");
    return value;
  };
  const withValue = <T extends object>(base: T, value: unknown): T => (value === undefined ? base : { ...base, value });

  const visit = (node: BuilderNode, depth: number): AudienceCondition => {
    nodes += 1;
    if (depth > MAX_DEPTH) issue(node.id, `Nesting is limited to ${MAX_DEPTH} levels.`);
    switch (node.kind) {
      case "group": {
        if (node.children.length === 0) issue(node.id, "A group needs at least one condition.");
        const children = node.children.map((c) => visit(c, depth + 1));
        return node.negated ? { kind: "group", op: node.op, negated: true, children } : { kind: "group", op: node.op, children };
      }
      case "property":
        ident(node.id, "Property", node.property);
        return withValue({ kind: "property", property: node.property, op: node.op }, filterValue(node.id, node.op, node.valueText));
      case "trait":
        ident(node.id, "Trait", node.trait);
        return withValue({ kind: "trait", trait: node.trait, op: node.op }, filterValue(node.id, node.op, node.valueText));
      case "event": {
        subqueries += 1;
        ident(node.id, "Event name", node.eventName);
        if (!Number.isInteger(node.quantifierValue) || node.quantifierValue < 0 || node.quantifierValue > 1_000_000) issue(node.id, "Count must be a whole number from 0 to 1000000.");
        const w = windowIssues(node.window);
        if (w) issue(node.id, w);
        if (node.filters.length > 20) issue(node.id, "At most 20 property filters.");
        const propertyFilters = node.filters.map((f) => {
          ident(node.id, "Filter key", f.key);
          return withValue({ key: f.key, op: f.op }, filterValue(node.id, f.op, f.valueText));
        });
        const base = { kind: "event" as const, eventName: node.eventName, quantifier: { op: node.quantifierOp, value: node.quantifierValue }, window: node.window };
        return propertyFilters.length ? { ...base, propertyFilters } : base;
      }
      case "completed_sequence": {
        subqueries += 1;
        if (node.steps.length < 2 || node.steps.length > 20) issue(node.id, "A sequence has 2 to 20 steps.");
        for (const s of node.steps) ident(node.id, "Step event", s.eventName);
        if (!Number.isInteger(node.conversionWindowSec) || node.conversionWindowSec < 1 || node.conversionWindowSec > 31_536_000) issue(node.id, "Conversion window must be 1 second to 365 days.");
        const w = windowIssues(node.window);
        if (w) issue(node.id, w);
        return {
          kind: "completed_sequence",
          steps: node.steps.map((s) => (s.negated ? { eventName: s.eventName, negated: true } : { eventName: s.eventName })),
          conversionWindowSec: node.conversionWindowSec,
          window: node.window,
        };
      }
      case "relation": {
        subqueries += 1;
        ident(node.id, "Relation", node.relation);
        if (!Number.isInteger(node.count) || node.count < 0 || node.count > 100_000) issue(node.id, "Count must be a whole number from 0 to 100000.");
        const base = { kind: "relation" as const, relation: node.relation, quantifier: { op: node.quantifierOp, count: node.count } };
        return node.where ? { ...base, where: visit(node.where, depth + 1) } : base;
      }
      case "audience_ref":
        if (!node.audienceId || node.audienceId.length > 205) issue(node.id, "Choose an audience.");
        return { kind: "audience_ref", audienceId: node.audienceId, member: node.member };
      case "consent":
        if (!node.status || node.status.length > 64) issue(node.id, "Status is required.");
        if (node.purpose.length > 64) issue(node.id, "Purpose is at most 64 characters.");
        return node.purpose ? { kind: "consent", channel: node.channel, purpose: node.purpose, status: node.status } : { kind: "consent", channel: node.channel, status: node.status };
    }
  };

  const tree = visit(root, 0);
  if (nodes > MAX_NODES) issue(root.id, `An audience holds at most ${MAX_NODES} conditions.`);
  if (subqueries > MAX_SUBQUERIES) issue(root.id, `At most ${MAX_SUBQUERIES} event, sequence or relation conditions.`);
  const parentModel = opts.parentModel ?? "customers";
  if (!SAFE_IDENT.test(parentModel)) issue(root.id, "Parent model must be lower_snake_case.");
  if (issues.length) return { ok: false, issues };
  return { ok: true, ir: { version: "audience-ir/1", workspaceId: opts.workspaceId, parentModel, root: tree } };
}

/** `audience-ir/1` to an editable tree. Throws on a document that is not an AudienceIR, so a bad saved audience is visible, not silently dropped. */
export function fromAudienceIr(input: unknown): { readonly root: BuilderNode; readonly parentModel: string } {
  if (!input || typeof input !== "object") throw new TypeError("Not an AudienceIR document.");
  const ir = input as Partial<AudienceIR>;
  if (ir.version !== "audience-ir/1" || !ir.root) throw new TypeError("Not an audience-ir/1 document.");
  const visit = (c: AudienceCondition): BuilderNode => {
    const id = nextId();
    switch (c.kind) {
      case "group": return { id, kind: "group", op: c.op, negated: c.negated === true, children: c.children.map(visit) };
      case "property": return { id, kind: "property", property: c.property, op: c.op, valueText: formatValueText(c.value, c.op) };
      case "trait": return { id, kind: "trait", trait: c.trait, op: c.op, valueText: formatValueText(c.value, c.op) };
      case "event":
        return {
          id, kind: "event", eventName: c.eventName, quantifierOp: c.quantifier.op, quantifierValue: c.quantifier.value, window: c.window,
          filters: (c.propertyFilters ?? []).map((f) => ({ key: f.key, op: f.op, valueText: formatValueText(f.value, f.op) })),
        };
      case "completed_sequence":
        return { id, kind: "completed_sequence", steps: c.steps.map((s) => ({ eventName: s.eventName, negated: s.negated === true })), conversionWindowSec: c.conversionWindowSec, window: c.window };
      case "relation": return { id, kind: "relation", relation: c.relation, quantifierOp: c.quantifier.op, count: c.quantifier.count, where: c.where ? visit(c.where) : null };
      case "audience_ref": return { id, kind: "audience_ref", audienceId: c.audienceId, member: c.member };
      case "consent": return { id, kind: "consent", channel: c.channel, purpose: c.purpose ?? "", status: c.status };
      default: throw new TypeError(`Unknown condition kind ${String((c as { kind?: unknown }).kind)}.`);
    }
  };
  return { root: visit(ir.root), parentModel: ir.parentModel ?? "customers" };
}

/** One-line reading of a condition, for summaries and the explain view. */
export function describeCondition(node: BuilderNode): string {
  switch (node.kind) {
    case "group": return `${node.negated ? "NOT " : ""}${node.op.toUpperCase()} of ${node.children.length}`;
    case "property": return `${node.property} ${node.op} ${node.valueText}`.trim();
    case "trait": return `trait ${node.trait} ${node.op} ${node.valueText}`.trim();
    case "event": return `${node.eventName} ${node.quantifierOp} ${node.quantifierValue} times`;
    case "completed_sequence": return node.steps.map((s) => (s.negated ? `not ${s.eventName}` : s.eventName)).join(" then ");
    case "relation": return `${node.quantifierOp.replace("_", " ")} ${node.count} ${node.relation}`;
    case "audience_ref": return `${node.member ? "in" : "not in"} audience ${node.audienceId}`;
    case "consent": return `${node.channel} consent is ${node.status}`;
  }
}
