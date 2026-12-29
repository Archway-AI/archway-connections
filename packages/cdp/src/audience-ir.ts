import { z } from "zod";
import { audienceParentModel, DATA_GRAPH_IDENTIFIER, dataGraphModelSchema, isGovernedDataGraph } from "./data-graph.ts";
import {
  evaluateColumnAccess,
  evaluateEventPropertyAccess,
  evaluateTraitAccess,
} from "./privacy-firewall.ts";
import type { ColumnAccessContext, ColumnAccessVerdict, SchemaGraph } from "./privacy-firewall.ts";

export type WarehouseKind = "postgres" | "clickhouse" | "bigquery" | "snowflake" | "databricks";

export interface WarehouseCapabilities {
  readonly tier: "postgres_bounded" | "clickhouse_native" | "external_warehouse";
  readonly inWarehouseCdc: boolean;
  readonly incrementalMaterializedViews: boolean;
  readonly nativeWindowFunnel: boolean;
  readonly nativeRetention: boolean;
  readonly nativeSequenceMatch: boolean;
  readonly maxScanDays: number | null;
  readonly maxFunnelSteps: number;
  readonly maxGroupByLimit: number;
}

export const POSTGRES_CAPABILITIES: WarehouseCapabilities = Object.freeze({
  tier: "postgres_bounded",
  inWarehouseCdc: true,
  incrementalMaterializedViews: false,
  nativeWindowFunnel: false,
  nativeRetention: false,
  nativeSequenceMatch: false,
  maxScanDays: 90,
  maxFunnelSteps: 5,
  maxGroupByLimit: 1_000,
});

export const CLICKHOUSE_CAPABILITIES: WarehouseCapabilities = Object.freeze({
  tier: "clickhouse_native",
  inWarehouseCdc: true,
  incrementalMaterializedViews: true,
  nativeWindowFunnel: true,
  nativeRetention: true,
  nativeSequenceMatch: true,
  maxScanDays: null,
  maxFunnelSteps: 20,
  maxGroupByLimit: 20_000,
});

/** Operators every driver compiles: Postgres, ClickHouse and the external warehouses. */
export const PORTABLE_FILTER_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains", "exists", "not_exists"] as const;
export type PortableFilterOp = typeof PORTABLE_FILTER_OPS[number];
export const FilterOpSchema = z.enum([
  ...PORTABLE_FILTER_OPS,
  "starts_with", "ends_with", "not_contains", "in_last_hours", "more_than_days_ago", "birthday_in_next_days", "array_contains",
]);
export type FilterOp = z.infer<typeof FilterOpSchema>;

const portableOps: ReadonlySet<string> = new Set(PORTABLE_FILTER_OPS);
export function isPortableFilterOp(op: FilterOp): op is PortableFilterOp {
  return portableOps.has(op);
}

const MAX_FILTER_TEXT = 1024;
const wholeNumber = (min: number, max: number) => (value: unknown) => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
const needle = (value: unknown) => typeof value === "string" && value.length >= 1 && value.length <= MAX_FILTER_TEXT;
/** The value each Postgres-only operator takes. Portable operators keep their compile-time coercion. */
const FILTER_VALUE_RULES: Partial<Record<FilterOp, readonly [(value: unknown) => boolean, string]>> = {
  starts_with: [needle, `a string of 1 to ${MAX_FILTER_TEXT} characters`],
  ends_with: [needle, `a string of 1 to ${MAX_FILTER_TEXT} characters`],
  not_contains: [needle, `a string of 1 to ${MAX_FILTER_TEXT} characters`],
  in_last_hours: [wholeNumber(1, 87_600), "a whole number of hours from 1 to 87600"],
  more_than_days_ago: [wholeNumber(0, 36_500), "a whole number of days from 0 to 36500"],
  birthday_in_next_days: [wholeNumber(0, 366), "a whole number of days from 0 to 366"],
  array_contains: [
    (value) => (typeof value === "string" && value.length <= MAX_FILTER_TEXT) || (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean",
    "a string, number or boolean",
  ],
};
/** A Postgres-only operator fixes the kind of field it reads, whatever the type of its value. */
const OP_VALUE_KIND: Partial<Record<FilterOp, FilterValueKind>> = {
  starts_with: "string", ends_with: "string", not_contains: "string",
  in_last_hours: "timestamp", more_than_days_ago: "timestamp", birthday_in_next_days: "timestamp",
};
/** Inside a JSON path, a negative operator means that no value at the path matches its positive form. */
const POSITIVE_FORM: Partial<Record<FilterOp, FilterOp>> = { neq: "eq", not_in: "in", not_contains: "contains", not_exists: "exists" };

function checkFilterValue(filter: { readonly op: FilterOp; readonly value?: unknown }, ctx: z.RefinementCtx): void {
  const rule = FILTER_VALUE_RULES[filter.op];
  if (rule && !rule[0](filter.value)) ctx.addIssue({ code: "custom", path: ["value"], message: `${filter.op} needs ${rule[1]}.` });
}

const PATH_SEGMENT = "[a-z_][a-z0-9_]*(?:\\[\\])?";
/** `items[].sku`: up to 8 identifiers joined by dots. `[]` after a segment visits each element of its array. */
export const AUDIENCE_PROPERTY_PATH = new RegExp(`^${PATH_SEGMENT}(?:\\.${PATH_SEGMENT}){0,7}$`);
export const OBJECT_TYPE_SLUG = /^[a-z][a-z0-9_]{0,62}$/;

interface PathSegment {
  readonly name: string;
  readonly each: boolean;
}

function parsePropertyPath(path: string): readonly PathSegment[] {
  return path.split(".").map((segment) => segment.endsWith("[]") ? { name: segment.slice(0, -2), each: true } : { name: segment, each: false });
}

const isNestedPath = (key: string): boolean => key.includes(".") || key.endsWith("[]");

export const EVENT_AGGREGATES = ["count", "sum", "avg", "min", "max"] as const;
export type EventAggregate = typeof EVENT_AGGREGATES[number];
const MAX_AGGREGATE_THRESHOLD = 1e15;

const isExternalUse = (context: ColumnAccessContext): boolean =>
  context === "external_sync" || context === "external_destination" || context === "warehouse_export";

export const TimeWindowSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("last_days"), days: z.number().int().min(1).max(3650) }),
  z.object({ kind: z.literal("between"), startIso: z.iso.datetime({ offset: true }), endIso: z.iso.datetime({ offset: true }) }),
  z.object({ kind: z.literal("all_time") }),
]);
export type TimeWindow = z.infer<typeof TimeWindowSchema>;

const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/;

export const MAX_AUDIENCE_IR_DEPTH = 8;
export const MAX_AUDIENCE_IR_NODES = 64;
export const MAX_AUDIENCE_IN_VALUES = 100;
export const MAX_AUDIENCE_SUBQUERIES = 10;
export const MAX_EXCLUDE_AUDIENCE_IDS = 50;

/** Typed error for safe, user-facing AudienceIR validation, complexity-bound, or Privacy Firewall refusals. */
export class AudienceCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudienceCompileError";
  }
}

/** Iterative pre-parse AST bounds check preventing recursive stack overflows, query fanout DoS, and oversized IN lists. */
export function assertAudienceIrBounds(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const root = (raw as { root?: unknown }).root;
  if (!root || typeof root !== "object") return;
  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];
  let nodes = 0;
  let subqueries = 0;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (!cur.node || typeof cur.node !== "object" || Array.isArray(cur.node)) continue;
    if (cur.depth > MAX_AUDIENCE_IR_DEPTH) {
      throw new AudienceCompileError(`AudienceIR nesting depth exceeds maximum of ${MAX_AUDIENCE_IR_DEPTH}.`);
    }
    nodes += 1;
    if (nodes > MAX_AUDIENCE_IR_NODES) {
      throw new AudienceCompileError(`AudienceIR node count exceeds maximum of ${MAX_AUDIENCE_IR_NODES}.`);
    }
    const rec = cur.node as Record<string, unknown>;
    const kind = rec.kind;
    if ((rec.op === "in" || rec.op === "not_in") && Array.isArray(rec.value) && rec.value.length > MAX_AUDIENCE_IN_VALUES) {
      throw new AudienceCompileError(`AudienceIR "${String(rec.op)}" list exceeds maximum of ${MAX_AUDIENCE_IN_VALUES} values.`);
    }
    if (kind === "group" && Array.isArray(rec.children)) {
      for (const child of rec.children) stack.push({ node: child, depth: cur.depth + 1 });
    } else if (kind === "relation") {
      subqueries += 1;
      if (subqueries > MAX_AUDIENCE_SUBQUERIES) {
        throw new AudienceCompileError(`AudienceIR subquery count exceeds maximum of ${MAX_AUDIENCE_SUBQUERIES}.`);
      }
      if (rec.where !== undefined) stack.push({ node: rec.where, depth: cur.depth + 1 });
    } else if (kind === "event" || kind === "completed_sequence" || kind === "list_ref" || kind === "object") {
      subqueries += 1;
      if (subqueries > MAX_AUDIENCE_SUBQUERIES) {
        throw new AudienceCompileError(`AudienceIR subquery count exceeds maximum of ${MAX_AUDIENCE_SUBQUERIES}.`);
      }
      const filters = kind === "event" ? rec.propertyFilters : kind === "object" ? rec.where : undefined;
      if (Array.isArray(filters)) {
        for (const pf of filters) {
          if (pf && typeof pf === "object") {
            const pfRec = pf as Record<string, unknown>;
            if ((pfRec.op === "in" || pfRec.op === "not_in") && Array.isArray(pfRec.value) && pfRec.value.length > MAX_AUDIENCE_IN_VALUES) {
              const label = kind === "event" ? "event property" : "custom object";
              throw new AudienceCompileError(`AudienceIR ${label} "${String(pfRec.op)}" list exceeds maximum of ${MAX_AUDIENCE_IN_VALUES} values.`);
            }
          }
        }
      }
    }
  }
}

/** A filter on a JSON field. `key` is a property name or, in event and custom-object filters, a path such as `items[].sku`. */
export interface AudiencePropertyFilter {
  readonly key: string;
  readonly op: FilterOp;
  readonly value?: unknown;
}

export type AudienceCondition =
  | { readonly kind: "group"; readonly op: "and" | "or"; readonly negated?: boolean; readonly children: readonly AudienceCondition[] }
  | { readonly kind: "property"; readonly property: string; readonly op: FilterOp; readonly value?: unknown }
  | { readonly kind: "trait"; readonly trait: string; readonly op: FilterOp; readonly value?: unknown }
  | {
      readonly kind: "relation";
      readonly relation: string;
      readonly quantifier: { readonly op: "at_least" | "at_most" | "exactly"; readonly count: number };
      readonly where?: AudienceCondition;
    }
  | {
      readonly kind: "event";
      readonly eventName: string;
      /** Compares the aggregate (the event count by default) with `value`. */
      readonly quantifier: { readonly op: ">=" | ">" | "=" | "<=" | "<" | "!="; readonly value: number };
      readonly window: TimeWindow;
      readonly propertyFilters?: readonly AudiencePropertyFilter[];
      /** `sum`, `avg`, `min` and `max` read the numeric event property `aggregateField`. A sum over no events is 0. */
      readonly aggregate?: EventAggregate;
      readonly aggregateField?: string;
    }
  | {
      readonly kind: "completed_sequence";
      readonly steps: readonly { readonly eventName: string; readonly negated?: boolean }[];
      readonly conversionWindowSec: number;
      readonly window: TimeWindow;
    }
  | { readonly kind: "audience_ref"; readonly audienceId: string; readonly member: boolean }
  | { readonly kind: "consent"; readonly channel: "email" | "sms" | "push" | "in_app" | "ads" | "analytics"; readonly purpose?: string; readonly status: string }
  /** Membership of a static list. A list that does not exist matches no profile, whatever `member` says. */
  | { readonly kind: "list_ref"; readonly listId: string; readonly member: boolean }
  /** Whether the profile has a custom-object record of type `slug` that matches every `where` filter. An unknown type matches no profile. */
  | { readonly kind: "object"; readonly slug: string; readonly exists: boolean; readonly where?: readonly AudiencePropertyFilter[] };

const PropertyFilterSchema = z.object({
  key: z.string().regex(AUDIENCE_PROPERTY_PATH),
  op: FilterOpSchema,
  value: z.unknown().optional(),
}).superRefine(checkFilterValue);

export const AudienceConditionSchema: z.ZodType<AudienceCondition> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("group"),
      op: z.enum(["and", "or"]),
      negated: z.boolean().optional(),
      children: z.array(AudienceConditionSchema).min(1).max(100),
    }),
    z.object({
      kind: z.literal("property"),
      property: z.string().regex(SAFE_IDENT),
      op: FilterOpSchema,
      value: z.unknown().optional(),
    }).superRefine(checkFilterValue),
    z.object({
      kind: z.literal("trait"),
      trait: z.string().regex(SAFE_IDENT),
      op: FilterOpSchema,
      value: z.unknown().optional(),
    }).superRefine(checkFilterValue),
    z.object({
      kind: z.literal("relation"),
      relation: z.string().regex(SAFE_IDENT),
      quantifier: z.object({
        op: z.enum(["at_least", "at_most", "exactly"]),
        count: z.number().int().min(0).max(100000),
      }),
      where: AudienceConditionSchema.optional(),
    }),
    z.object({
      kind: z.literal("event"),
      eventName: z.string().regex(SAFE_IDENT),
      quantifier: z.object({
        op: z.enum([">=", ">", "=", "<=", "<", "!="]),
        value: z.number(),
      }),
      window: TimeWindowSchema,
      propertyFilters: z.array(PropertyFilterSchema).max(20).optional(),
      aggregate: z.enum(EVENT_AGGREGATES).optional(),
      aggregateField: z.string().regex(SAFE_IDENT).optional(),
    }).superRefine((node, ctx) => {
      const value = node.quantifier.value;
      if ((node.aggregate ?? "count") === "count") {
        if (node.aggregateField !== undefined) ctx.addIssue({ code: "custom", path: ["aggregateField"], message: "aggregateField needs sum, avg, min or max." });
        if (!Number.isInteger(value) || value < 0 || value > 1_000_000) {
          ctx.addIssue({ code: "custom", path: ["quantifier", "value"], message: "An event count is a whole number from 0 to 1000000." });
        }
      } else {
        if (node.aggregateField === undefined) ctx.addIssue({ code: "custom", path: ["aggregateField"], message: `${node.aggregate} needs aggregateField.` });
        if (Math.abs(value) > MAX_AGGREGATE_THRESHOLD) {
          ctx.addIssue({ code: "custom", path: ["quantifier", "value"], message: `An aggregate threshold is at most ${MAX_AGGREGATE_THRESHOLD} in magnitude.` });
        }
      }
    }),
    z.object({
      kind: z.literal("completed_sequence"),
      steps: z.array(z.object({ eventName: z.string().regex(SAFE_IDENT), negated: z.boolean().optional() })).min(2).max(20),
      conversionWindowSec: z.number().int().min(1).max(31_536_000),
      window: TimeWindowSchema,
    }),
    z.object({
      kind: z.literal("audience_ref"),
      audienceId: z.union([z.string().min(1).max(128), z.string().startsWith("name:").max(205)]),
      member: z.boolean(),
    }),
    z.object({
      kind: z.literal("consent"),
      channel: z.enum(["email", "sms", "push", "in_app", "ads", "analytics"]),
      purpose: z.string().min(1).max(64).optional(),
      status: z.string().min(1).max(64),
    }),
    z.object({
      kind: z.literal("list_ref"),
      listId: z.string().uuid(),
      member: z.boolean(),
    }),
    z.object({
      kind: z.literal("object"),
      slug: z.string().regex(OBJECT_TYPE_SLUG),
      exists: z.boolean(),
      where: z.array(PropertyFilterSchema).max(20).optional(),
    }),
  ]),
);

export const AudienceIRSchema = z.object({
  version: z.literal("audience-ir/1"),
  workspaceId: z.string().min(1).max(128),
  parentModel: z.string().regex(SAFE_IDENT).default("customers"),
  root: AudienceConditionSchema,
});
export type AudienceIR = z.infer<typeof AudienceIRSchema>;

export type PortabilityTier = "shopify_core" | "archway_cdp";

const SHOPIFY_CORE_PROPS = new Set(["country", "orders_count", "ltv_minor", "tier"]);

/** The ledger `source` of a consent row written from web cookie/tracking consent. Keep in step with the server's consent-channels.ts. */
const COOKIE_CONSENT_SOURCE = "v1_consent";
/** Channels where an explicit consent row stands through a cookie withdrawal. */
const MESSAGING_CONSENT_CHANNELS: ReadonlySet<string> = new Set(["email", "sms", "push", "whatsapp"]);

/** Auto-classifies an AudienceIR as portable `shopify_core` (<=10 flat property/consent clauses) vs full `archway_cdp`. */
export function classifyPortabilityTier(ir: AudienceIR): PortabilityTier {
  let clauses = 0;
  let coreOnly = true;

  const visit = (node: AudienceCondition, depth: number): void => {
    if (!coreOnly) return;
    if (node.kind === "group") {
      if (node.negated || depth > 1) {
        coreOnly = false;
        return;
      }
      for (const child of node.children) visit(child, depth + 1);
      return;
    }
    clauses += 1;
    if (clauses > 10) {
      coreOnly = false;
      return;
    }
    if (node.kind === "property") {
      if (!SHOPIFY_CORE_PROPS.has(node.property) || !isPortableFilterOp(node.op)) coreOnly = false;
      return;
    }
    if (node.kind === "consent" && node.channel === "email") return;
    coreOnly = false;
  };

  visit(ir.root, 0);
  return coreOnly ? "shopify_core" : "archway_cdp";
}

export interface AliasSnapshot {
  /** Maps canonical event name -> all historical/aliased raw event names to match identically. */
  readonly eventAliases: Readonly<Record<string, readonly string[]>>;
}

export interface CompileAudienceOptions {
  readonly context?: ColumnAccessContext;
  readonly aliases?: AliasSnapshot;
  readonly excludeAudienceIds?: readonly string[];
  readonly holdout?: { readonly pct: number; readonly salt: string; readonly arm: "treatment" | "holdout" };
  readonly nowIso?: string;
  /** Governed server workspaces consult published memberships except while rebuilding dependencies in order. */
  readonly audienceMemberships?: "published" | "rebuilding";
  /** Reconcile router `consent_withdrawals` alongside `cdp_consent_ledger` (enabled inside Connections server). */
  readonly reconcileConsentWithdrawals?: boolean;
  /** Restrict compilation to a single profile UUID so point queries avoid workspace-wide CTE scans. */
  readonly targetProfileId?: string;
  /** Skip trailing ORDER BY when the caller consumes the result set in a join or set diff. */
  readonly omitOrderBy?: boolean;
}

export interface CompiledExplainSql {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export interface CompiledSql {
  readonly dialect: WarehouseKind;
  readonly tier: WarehouseCapabilities["tier"];
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly portabilityTier: PortabilityTier;
  readonly guardrails: readonly string[];
}

export interface WarehouseDriver {
  readonly kind: WarehouseKind;
  readonly capabilities: WarehouseCapabilities;
  compileAudience(ir: AudienceIR, graph: SchemaGraph, options?: CompileAudienceOptions): CompiledSql;
}

function assertSafeIdent(ident: string, label: string): string {
  if (!SAFE_IDENT.test(ident)) throw new AudienceCompileError(`Unsafe SQL identifier for ${label}: ${ident}`);
  return ident;
}

function quoteGraphIdentifier(ident: string): string {
  if (!DATA_GRAPH_IDENTIFIER.test(ident)) throw new AudienceCompileError("Unsafe Data Graph identifier.");
  return `"${ident}"`;
}

function expandEventNames(name: string, aliases?: AliasSnapshot): string[] {
  const map = aliases?.eventAliases;
  const extra = map && Object.hasOwn(map, name) ? (map[name] ?? []) : [];
  return [...new Set([name, ...extra])];
}

function audienceAccess(context: ColumnAccessContext, governed: boolean): readonly ColumnAccessContext[] {
  if (!governed) return [context];
  if (context === "external_sync" || context === "external_destination" || context === "warehouse_export") return ["segmentation", context];
  return ["segmentation"];
}

function requireAccess(contexts: readonly ColumnAccessContext[], evaluate: (context: ColumnAccessContext) => ColumnAccessVerdict): void {
  for (const context of contexts) {
    const verdict = evaluate(context);
    if (!verdict.allowed) throw new AudienceCompileError(verdict.reason ?? "Privacy Firewall refused audience field.");
  }
}

function assertCompileOptions(options: CompileAudienceOptions): void {
  if ((options.excludeAudienceIds?.length ?? 0) > MAX_EXCLUDE_AUDIENCE_IDS) {
    throw new AudienceCompileError(`excludeAudienceIds exceeds maximum of ${MAX_EXCLUDE_AUDIENCE_IDS}.`);
  }
  if (options.holdout) {
    if (!Number.isFinite(options.holdout.pct) || options.holdout.pct < 0 || options.holdout.pct > 100) {
      throw new AudienceCompileError("holdout.pct must be a finite number between 0 and 100.");
    }
    if (!options.holdout.salt || options.holdout.salt.length > 128) {
      throw new AudienceCompileError("holdout.salt must be a non-empty string up to 128 characters.");
    }
  }
}

function escapePgLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/** The TIMESTAMPTZ columns of `cdp_profiles` an audience may filter on directly. */
const PROFILE_TIMESTAMP_COLUMNS: ReadonlySet<string> = new Set(["created_at", "updated_at", "suppressed_at"]);

function isPhysicalParentColumn(graph: SchemaGraph, parentModelName: string, col: string): boolean {
  const pk = graph.models[parentModelName]?.primaryKey ?? "profile_id";
  return col === pk || col === "profile_id";
}

function assertSupportedParentModel(graph: SchemaGraph, parentModelName: string): void {
  const def = Object.hasOwn(graph.models, parentModelName) ? graph.models[parentModelName] : undefined;
  if (!def || def.kind !== "parent" || def.tableName !== "cdp_profiles") {
    throw new AudienceCompileError(`Unsupported parentModel "${parentModelName}": expected parent model backed by cdp_profiles.`);
  }
}

type FilterValueKind = "string" | "number" | "boolean" | "timestamp";

/** A declared type wins. Otherwise a Postgres-only operator implies the kind, and a portable one takes the kind of its value. */
function valueKindForColumn(meta: { readonly valueType: string } | undefined, value: unknown, op?: FilterOp): FilterValueKind {
  if (meta?.valueType === "boolean") return "boolean";
  if (meta?.valueType === "timestamp") return "timestamp";
  if (meta?.valueType === "integer" || meta?.valueType === "number") return "number";
  if (meta?.valueType === "string" || meta?.valueType === "uuid") return "string";
  const implied = op === undefined ? undefined : OP_VALUE_KIND[op];
  if (implied) return implied;
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  return "string";
}

function traitValueKind(graph: SchemaGraph, modelName: string, trait: string, value: unknown, op: FilterOp): FilterValueKind {
  const meta =
    (graph.traits && Object.hasOwn(graph.traits, trait) ? graph.traits[trait] : undefined) ??
    graph.models[modelName]?.columns[trait];
  return valueKindForColumn(meta, value, op);
}

function eventPropertyValueKind(graph: SchemaGraph, key: string, value: unknown, op: FilterOp): FilterValueKind {
  const meta = graph.eventProperties && Object.hasOwn(graph.eventProperties, key) ? graph.eventProperties[key] : undefined;
  return valueKindForColumn(meta, value, op);
}

function assertBooleanLiteral(value: unknown, label: string): 1 | 0 {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === "true" || value === 1) return 1;
  if (value === "false" || value === 0) return 0;
  throw new AudienceCompileError(`Expected boolean value for ${label}.`);
}

function assertNumericLiteral(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new AudienceCompileError(`Expected finite numeric value for ${label}.`);
  return n;
}

export class PostgresWarehouseDriver implements WarehouseDriver {
  readonly kind = "postgres" as const;
  readonly capabilities = POSTGRES_CAPABILITIES;

  private buildContext(ir: AudienceIR, graph: SchemaGraph, options: CompileAudienceOptions) {
    assertAudienceIrBounds(ir);
    assertCompileOptions(options);
    const validated = AudienceIRSchema.parse(ir);
    const rootModel = audienceParentModel(graph, validated.parentModel);
    assertSupportedParentModel(graph, rootModel);
    const context = options.context ?? "analytics";
    const governed = isGovernedDataGraph(graph);
    const access = audienceAccess(context, governed);
    const checkColumn = (model: string, column: string) => requireAccess(access, (use) => evaluateColumnAccess(graph, model, column, use));
    const columnSql = (name: string) => governed ? quoteGraphIdentifier(name) : assertSafeIdent(name, "column");
    const tableSql = (name: string) => {
      const model = Object.hasOwn(graph.models, name) ? graph.models[name] : undefined;
      if (!model) throw new AudienceCompileError(`Unknown target model "${name}".`);
      if (!governed) return assertSafeIdent(model.tableName, "table");
      const schema = dataGraphModelSchema(model);
      if (!schema) throw new AudienceCompileError("Relation storage is outside the Data Graph allowlist.");
      return `${quoteGraphIdentifier(schema)}.${quoteGraphIdentifier(model.tableName)}`;
    };
    const nowIso = options.nowIso ?? new Date().toISOString();
    const params: unknown[] = [];
    const guardrails: string[] = [];
    const push = (val: unknown): string => {
      params.push(val);
      return `$${params.length}`;
    };

    const wsParam = push(validated.workspaceId);
    const targetParam = options.targetProfileId ? push(options.targetProfileId) : undefined;
    const requiredRefs = new Set<string>();
    let sharedNowParam: string | undefined;
    const getNowParam = (): string => (sharedNowParam ??= push(nowIso));
    const consentCtes = new Map<string, string>();
    const consentCteSqls: string[] = [];
    let needsWithdrawals = false;

    /** Text of a JSON value, NULL unless its JSON type matches `kind` (and, for a timestamp, unless it parses). */
    const typedJsonText = (raw: string, text: string, kind: FilterValueKind): string => {
      const type = kind === "number" || kind === "boolean" ? kind : "string";
      const validTimestamp = kind === "timestamp" ? ` AND pg_input_is_valid(${text}, 'timestamptz')` : "";
      return `(CASE WHEN jsonb_typeof(${raw}) = '${type}'${validTimestamp} THEN ${text} END)`;
    };
    const jsonField = (json: string, key: string, kind: FilterValueKind): { readonly text: string; readonly raw: string } => {
      const param = push(key);
      const text = `${json} ->> ${param}`;
      const raw = `${json} -> ${param}`;
      return { text: governed ? typedJsonText(raw, text, kind) : text, raw };
    };
    const jsonScalar = (json: string, key: string, kind: FilterValueKind): string => jsonField(json, key, kind).text;

    const joinColumn = (model: string, alias: string, column: string, profileAttribute: boolean) => {
      if (governed) checkColumn(model, column);
      if (profileAttribute && alias === "p") {
        const type = graph.models[model]?.columns[column]?.valueType;
        const value = jsonScalar("p.attributes", column, valueKindForColumn(graph.models[model]?.columns[column], undefined));
        switch (type) {
          case "uuid": return `(CASE WHEN pg_input_is_valid(${value}, 'uuid') THEN (${value})::uuid END)`;
          case "number":
          case "integer": return `(${value})::numeric`;
          case "boolean": return `(${value})::boolean`;
          case "timestamp": return `(${value})::timestamptz`;
          default: return value;
        }
      }
      return `${alias}.${columnSql(column)}`;
    };

    // A value that does not parse matches nothing, so one malformed attribute cannot fail the whole audience query.
    const parsedAs = (expr: string, isJsonText: boolean, type: "timestamptz" | "date"): string =>
      isJsonText ? `(CASE WHEN pg_input_is_valid(${expr}, '${type}') THEN (${expr})::${type} END)` : `(${expr})::${type}`;
    // The next anniversary, this year or next, with February 29 observed on February 28 outside leap years (UTC calendar).
    const birthdayWithin = (born: string, days: unknown): string => {
      const today = `(${getNowParam()}::timestamptz AT TIME ZONE 'UTC')::date`;
      const anniversary = `LEAST(m.month_start + (extract(day FROM b.born)::int - 1), (m.month_start + interval '1 month - 1 day')::date)`;
      return `EXISTS (SELECT 1 FROM (SELECT ${born} AS born, ${today} AS today) b CROSS JOIN LATERAL (VALUES (0), (1)) y(ahead)` +
        ` CROSS JOIN LATERAL (SELECT make_date(extract(year FROM b.today)::int + y.ahead, extract(month FROM b.born)::int, 1) AS month_start) m` +
        ` WHERE b.born IS NOT NULL AND ${anniversary} BETWEEN b.today AND b.today + ${push(days)}::int)`;
    };

    const compileAttrFilter = (field: string, op: FilterOp, value: unknown, kind: FilterValueKind, isJsonText: boolean, json?: string): string => {
      // PostgreSQL's ->> also serializes whole objects. A scalar comparison must not search their unclassified children.
      const expr = json && !governed && op !== "exists" && op !== "not_exists"
        ? `(CASE WHEN jsonb_typeof(${json}) NOT IN ('object','array') THEN (${field}) END)`
        : field;
      const text = isJsonText ? expr : `(${expr})::text`;
      const like = (pattern: string) => `${text} ILIKE ${push(pattern)} ESCAPE '\\'`;
      if ((op === "in_last_hours" || op === "more_than_days_ago" || op === "birthday_in_next_days") && !isJsonText && kind !== "timestamp") {
        throw new AudienceCompileError(`${op} needs a timestamp field.`);
      }
      const lhs =
        isJsonText && kind === "number"
          ? `(${expr})::numeric`
          : isJsonText && kind === "timestamp"
            ? `(${expr})::timestamptz`
            : isJsonText && kind === "boolean"
              ? `(${expr})::boolean`
              : expr;
      const paramVal = (v: unknown): unknown => {
        if (kind === "boolean") return assertBooleanLiteral(v, op) === 1;
        if (kind === "number") return assertNumericLiteral(v, op);
        if (kind === "string") return String(v ?? "");
        return v;
      };
      switch (op) {
        case "exists": return `${expr} IS NOT NULL`;
        case "not_exists": return `${expr} IS NULL`;
        case "eq": return `${lhs} = ${push(paramVal(value))}`;
        case "neq": return `${lhs} <> ${push(paramVal(value))}`;
        case "gt": return `${lhs} > ${push(paramVal(value))}`;
        case "gte": return `${lhs} >= ${push(paramVal(value))}`;
        case "lt": return `${lhs} < ${push(paramVal(value))}`;
        case "lte": return `${lhs} <= ${push(paramVal(value))}`;
        case "in": {
          const vals = (Array.isArray(value) ? value : [value]).map(paramVal);
          return `${lhs} = ANY(${push(vals)})`;
        }
        case "not_in": {
          const vals = (Array.isArray(value) ? value : [value]).map(paramVal);
          return `NOT (${lhs} = ANY(${push(vals)}))`;
        }
        case "contains": return `${isJsonText ? expr : `(${expr})::text`} ILIKE ${push(`%${escapePgLike(String(value ?? ""))}%`)} ESCAPE '\\'`;
        case "starts_with": return like(`${escapePgLike(String(value))}%`);
        case "ends_with": return like(`%${escapePgLike(String(value))}`);
        case "not_contains": return `NOT (${like(`%${escapePgLike(String(value))}%`)})`;
        case "in_last_hours": {
          const at = parsedAs(expr, isJsonText, "timestamptz");
          const now = getNowParam();
          return `(${at} >= ${now}::timestamptz - (${push(value)}::int * interval '1 hour') AND ${at} <= ${now}::timestamptz)`;
        }
        case "more_than_days_ago":
          return `${parsedAs(expr, isJsonText, "timestamptz")} < ${getNowParam()}::timestamptz - (${push(value)}::int * interval '1 day')`;
        case "birthday_in_next_days": return birthdayWithin(parsedAs(expr, isJsonText, "date"), value);
        case "array_contains":
          if (!json) throw new AudienceCompileError("array_contains needs a JSON field.");
          return `${json} @> ${push(JSON.stringify([value]))}::jsonb`;
      }
    };

    // Each path segment is a validated identifier, so the JSON path is built from identifiers and bound as one parameter.
    let leafCounter = 0;
    const compilePathFilter = (json: string, filter: AudiencePropertyFilter, kind: FilterValueKind): string => {
      const path = parsePropertyPath(filter.key);
      const jsonPath = "$" + path.map((segment) => `."${segment.name}"${segment.each ? "[*]" : ""}`).join("");
      const positive = POSITIVE_FORM[filter.op];
      const op = positive ?? filter.op;
      const leaf = `_leaf${++leafCounter}`;
      const raw = `${leaf}.value`;
      const text = `${raw} #>> '{}'`;
      const predicate = op === "exists"
        ? `jsonb_typeof(${raw}) <> 'null'`
        : compileAttrFilter(governed || kind !== "string" ? typedJsonText(raw, text, kind) : text, op, filter.value, kind, true, raw);
      const matched = `EXISTS (SELECT 1 FROM jsonb_path_query(${json}, ${push(jsonPath)}::jsonpath) AS ${leaf}(value) WHERE ${predicate})`;
      return positive ? `NOT ${matched}` : matched;
    };
    // Free-form JSON keys (event properties and custom-object attributes) share the event-property firewall, segment by segment.
    const checkJsonPath = (key: string): string => {
      const path = parsePropertyPath(key);
      for (const segment of path) requireAccess(access, (use) => evaluateEventPropertyAccess(graph, segment.name, use));
      const leaf = path[path.length - 1]!.name;
      if (governed && graph.eventProperties?.[leaf]?.valueType === "jsonb") throw new AudienceCompileError("Filtering whole Data Graph JSON fields is refused.");
      return leaf;
    };
    const compileEventMeasure = (node: Extract<AudienceCondition, { kind: "event" }>): string => {
      const aggregate = node.aggregate ?? "count";
      if (aggregate === "count") return "count(*)";
      const field = node.aggregateField;
      if (field === undefined) throw new AudienceCompileError(`${aggregate} needs aggregateField.`);
      if (governed && graph.eventProperties?.[field]?.valueType === "jsonb") throw new AudienceCompileError("Filtering whole Data Graph JSON fields is refused.");
      requireAccess(access, (use) => evaluateEventPropertyAccess(graph, field, use));
      const param = push(field);
      const value = `(CASE WHEN jsonb_typeof(e.properties -> ${param}) = 'number' THEN (e.properties ->> ${param})::numeric END)`;
      return { sum: `coalesce(sum(${value}), 0)`, avg: `avg(${value})`, min: `min(${value})`, max: `max(${value})` }[aggregate];
    };

    const compileWindow = (col: string, window: TimeWindow): string => {
      if (window.kind === "all_time") return "TRUE";
      if (window.kind === "between") {
        return `${col} >= ${push(window.startIso)}::timestamptz AND ${col} <= ${push(window.endIso)}::timestamptz`;
      }
      const maxDays = this.capabilities.maxScanDays;
      let days = window.days;
      if (maxDays !== null && days > maxDays) {
        days = maxDays;
        guardrails.push(`postgres_bounded clamped event scan window from ${window.days}d to ${maxDays}d`);
      }
      return `${col} >= (${push(nowIso)}::timestamptz - (${push(days)}::int * interval '1 day')) AND ${col} <= ${push(nowIso)}::timestamptz`;
    };

    let relCounter = 0;
    const compileNode = (node: AudienceCondition, modelName: string, parentAlias = "p", refsOut: Set<string> = requiredRefs): string => {
      switch (node.kind) {
        case "group": {
          const joiner = node.op === "and" ? " AND " : " OR ";
          const inner = node.children.map((c) => `(${compileNode(c, modelName, parentAlias, refsOut)})`).join(joiner);
          return node.negated ? `NOT (${inner})` : inner;
        }
        case "property": {
          const col = assertSafeIdent(node.property, "property");
          if (col === "properties" && (modelName === "events" || graph.models[modelName]?.tableName === "cdp_events")) {
            throw new AudienceCompileError(`Filtering whole ${modelName}.properties is refused; use an event condition with per-key propertyFilters so privacy classification is enforced.`);
          }
          checkColumn(modelName, col);
          const colMeta = graph.models[modelName]?.columns[col];
          if (governed && colMeta?.valueType === "jsonb") throw new AudienceCompileError("Filtering whole Data Graph JSON fields is refused.");
          const kind = valueKindForColumn(colMeta, node.value, node.op);
          if (parentAlias === "p") {
            if (isPhysicalParentColumn(graph, modelName, col)) {
              const physExpr = node.op === "exists" || node.op === "not_exists" ? `p.${columnSql(col)}` : `p.${columnSql(col)}::text`;
              return compileAttrFilter(physExpr, node.op, node.value, "string", false);
            }
            // A timestamp column the graph declares on cdp_profiles itself (created_at, ...) is a TIMESTAMPTZ column, not a JSON attribute.
            if (PROFILE_TIMESTAMP_COLUMNS.has(col) && colMeta?.valueType === "timestamp") {
              return compileAttrFilter(`p.${columnSql(col)}`, node.op, node.value, "timestamp", false);
            }
            const field = jsonField("p.attributes", col, kind);
            return compileAttrFilter(field.text, node.op, node.value, kind, true, field.raw);
          }
          return compileAttrFilter(`${parentAlias}.${columnSql(col)}`, node.op, node.value, kind, false);
        }
        case "trait": {
          const trait = assertSafeIdent(node.trait, "trait");
          if (governed && (parentAlias !== "p" || (graph.traits?.[trait] ?? graph.models[modelName]?.columns[trait])?.valueType === "jsonb")) {
            throw new AudienceCompileError("Trait filters require a scalar trait on the Data Graph parent model.");
          }
          requireAccess(access, (use) => evaluateTraitAccess(graph, modelName, trait, use));
          const kind = traitValueKind(graph, modelName, trait, node.value, node.op);
          const field = jsonField("p.traits_cache", trait, kind);
          return compileAttrFilter(field.text, node.op, node.value, kind, true, field.raw);
        }
        case "relation": {
          const relName = assertSafeIdent(node.relation, "relation");
          const parent = graph.models[modelName];
          const rel = parent?.relations?.find((r) => r.name === relName);
          if (!rel) throw new AudienceCompileError(`Unknown relation "${relName}" on model "${modelName}".`);
          const table = tableSql(rel.targetModel);
          const childAlias = `r${++relCounter}`;
          const jsonJoin = governed && parentAlias === "p" && !isPhysicalParentColumn(graph, modelName, rel.parentKey);
          const source = joinColumn(modelName, parentAlias, rel.parentKey, jsonJoin);
          let association: string;
          if (rel.cardinality === "many_to_many") {
            if (!rel.through) throw new AudienceCompileError("Many-to-many relations require a junction model.");
            const { model, sourceKey, targetKey } = rel.through;
            const junction = `r${++relCounter}`;
            const matchSource = joinColumn(model, junction, sourceKey, jsonJoin);
            const matchTarget = joinColumn(model, junction, targetKey, false);
            const target = joinColumn(rel.targetModel, childAlias, rel.foreignKey, false);
            association = `EXISTS (SELECT 1 FROM ${tableSql(model)} ${junction} WHERE ${junction}.workspace_id = ${parentAlias}.workspace_id AND ${matchSource} = ${source} AND ${matchTarget} = ${target})`;
          } else {
            association = `${joinColumn(rel.targetModel, childAlias, rel.foreignKey, jsonJoin)} = ${source}`;
          }
          const whereClause = node.where ? ` AND (${compileNode(node.where, rel.targetModel, childAlias, refsOut)})` : "";
          const cmp = node.quantifier.op === "at_least" ? ">=" : node.quantifier.op === "at_most" ? "<=" : "=";
          return `(SELECT count(*) FROM ${table} ${childAlias} WHERE ${childAlias}.workspace_id = ${parentAlias}.workspace_id AND ${association}${whereClause}) ${cmp} ${push(node.quantifier.count)}`;
        }
        case "event": {
          if (governed) {
            checkColumn("events", "event_name");
            checkColumn("events", "profile_id");
            if (node.window.kind !== "all_time") checkColumn("events", "effective_at");
          }
          const names = expandEventNames(node.eventName, options.aliases);
          const winSql = compileWindow("e.effective_at", node.window);
          const propSql = (node.propertyFilters ?? [])
            .map((pf) => {
              if (isNestedPath(pf.key)) {
                const leaf = checkJsonPath(pf.key);
                return ` AND ${compilePathFilter("e.properties", pf, eventPropertyValueKind(graph, leaf, pf.value, pf.op))}`;
              }
              if (governed && graph.eventProperties?.[pf.key]?.valueType === "jsonb") throw new AudienceCompileError("Filtering whole Data Graph JSON fields is refused.");
              requireAccess(access, (use) => evaluateEventPropertyAccess(graph, pf.key, use));
              const kind = eventPropertyValueKind(graph, pf.key, pf.value, pf.op);
              const field = jsonField("e.properties", pf.key, kind);
              return ` AND ${compileAttrFilter(field.text, pf.op, pf.value, kind, true, field.raw)}`;
            })
            .join("");
          const measure = compileEventMeasure(node);
          return `(SELECT ${measure} FROM cdp_events e WHERE e.workspace_id = p.workspace_id AND e.profile_id = p.profile_id AND e.event_name = ANY(${push(names)}::text[]) AND ${winSql}${propSql}) ${node.quantifier.op} ${push(node.quantifier.value)}`;
        }
        case "list_ref": {
          if (parentAlias !== "p") throw new AudienceCompileError("List conditions apply to the parent profile only.");
          if (access.length > 1) throw new AudienceCompileError("Static list membership has no export-use classification.");
          if (governed) checkColumn(modelName, "profile_id");
          const member = `EXISTS (SELECT 1 FROM cdp_list_memberships m WHERE m.workspace_id = l.workspace_id AND m.list_id = l.list_id AND m.profile_id = p.profile_id)`;
          // A list that does not exist matches nobody either way, so a deleted list cannot silently widen an audience.
          return `EXISTS (SELECT 1 FROM cdp_lists l WHERE l.workspace_id = p.workspace_id AND l.list_id = ${push(node.listId)}::uuid AND ${node.member ? "" : "NOT "}${member})`;
        }
        case "object": {
          if (parentAlias !== "p") throw new AudienceCompileError("Custom-object conditions apply to the parent profile only.");
          if (access.some(isExternalUse)) throw new AudienceCompileError("Custom-object records have no export-use classification.");
          if (governed) checkColumn(modelName, "profile_id");
          const slug = push(node.slug);
          const where = (node.where ?? [])
            .map((filter) => {
              checkJsonPath(filter.key);
              return ` AND ${compilePathFilter("orec.attributes", filter, valueKindForColumn(undefined, filter.value, filter.op))}`;
            })
            .join("");
          const record = `EXISTS (SELECT 1 FROM cdp_custom_object_records orec WHERE orec.workspace_id = otype.workspace_id AND orec.object_type_id = otype.object_type_id AND orec.profile_id = p.profile_id${where})`;
          // An object type that does not exist matches nobody either way, like a missing list.
          return `EXISTS (SELECT 1 FROM cdp_custom_object_types otype WHERE otype.workspace_id = p.workspace_id AND otype.slug = ${slug} AND ${node.exists ? "" : "NOT "}${record})`;
        }
        case "completed_sequence": {
          if (governed) {
            for (const field of ["event_name", "profile_id", "effective_at", "event_id"]) checkColumn("events", field);
          }
          if (node.steps.length > this.capabilities.maxFunnelSteps) {
            throw new AudienceCompileError(`postgres_bounded supports at most ${this.capabilities.maxFunnelSteps} sequence steps (got ${node.steps.length}); enable ClickHouse for up to 20 steps.`);
          }
          if (node.steps[0]?.negated) {
            throw new AudienceCompileError("completed_sequence step 0 must be a positive anchor event.");
          }
          const winSql = compileWindow("e0.effective_at", node.window);
          const firstNames = expandEventNames(node.steps[0]!.eventName, options.aliases);
          const convSec = push(node.conversionWindowSec);
          const asOfStepCap = node.window.kind === "last_days" ? ` AND __ALIAS__.effective_at <= ${push(nowIso)}::timestamptz` : "";

          const compileSteps = (idx: number, prevPosAlias: string, priorPosAliases: readonly string[]): string => {
            if (idx >= node.steps.length) return "TRUE";
            const step = node.steps[idx]!;
            const alias = `e${idx}`;
            const stepNames = expandEventNames(step.eventName, options.aliases);
            const cap = asOfStepCap ? asOfStepCap.replace("__ALIAS__", alias) : "";
            const baseCond = `${alias}.workspace_id = p.workspace_id AND ${alias}.profile_id = p.profile_id AND ${alias}.event_name = ANY(${push(stepNames)}::text[]) AND ${alias}.effective_at >= ${prevPosAlias}.effective_at AND ${alias}.effective_at <= e0.effective_at + (${convSec}::int * interval '1 second')${cap}`;
            if (step.negated) {
              const negSql = `NOT EXISTS (SELECT 1 FROM cdp_events ${alias} WHERE ${baseCond})`;
              const rest = compileSteps(idx + 1, prevPosAlias, priorPosAliases);
              return rest === "TRUE" ? negSql : `${negSql} AND ${rest}`;
            }
            const distinctIds = priorPosAliases.map((a) => ` AND ${alias}.event_id <> ${a}.event_id`).join("");
            const rest = compileSteps(idx + 1, alias, [...priorPosAliases, alias]);
            const tail = rest === "TRUE" ? "" : ` AND (${rest})`;
            return `EXISTS (SELECT 1 FROM cdp_events ${alias} WHERE ${baseCond}${distinctIds}${tail})`;
          };

          const chainSql = compileSteps(1, "e0", ["e0"]);
          return `EXISTS (SELECT 1 FROM cdp_events e0 WHERE e0.workspace_id = p.workspace_id AND e0.profile_id = p.profile_id AND e0.event_name = ANY(${push(firstNames)}::text[]) AND ${winSql} AND (${chainSql}))`;
        }
        case "audience_ref": {
          if (access.length > 1) throw new AudienceCompileError("Cached audience membership has no export-use classification.");
          const id = options.audienceMemberships ? node.audienceId.toLowerCase() : node.audienceId;
          if (options.audienceMemberships === "published") refsOut.add(id);
          const expr = `COALESCE((p.audiences_cache ->> ${push(id)})::boolean, false)`;
          return node.member ? `${expr} = true` : `${expr} = false`;
        }
        case "consent": {
          const nowParam = getNowParam();
          const consentTable = options.reconcileConsentWithdrawals ? "cdp_effective_consent" : "cdp_consent_ledger";
          const cteKey = `${consentTable}\0${node.channel}\0${node.purpose ?? ""}`;
          let cteAlias = consentCtes.get(cteKey);
          if (!cteAlias) {
            cteAlias = `_cdp_consent_${consentCtes.size + 1}`;
            const channelParam = push(node.channel);
            const purposeSql = node.purpose ? ` AND c.purpose = ${push(node.purpose)}` : "";
            const profileScopeSql = targetParam ? ` AND c.profile_id = ${targetParam}::uuid` : "";
            // On a messaging channel a cookie consent row that is not a grant is ignored, so it cannot hide an explicit row (same rule as recipient lookup).
            const messaging = MESSAGING_CONSENT_CHANNELS.has(node.channel);
            const messagingRowSql = messaging ? ` AND (c.source <> '${COOKIE_CONSENT_SOURCE}' OR c.status = 'subscribed')` : "";
            consentCtes.set(cteKey, cteAlias);
            consentCteSqls.push(
              `${cteAlias} AS (SELECT DISTINCT ON (c.profile_id, c.channel, c.purpose) c.profile_id, c.channel, c.purpose, c.status, c.effective_at${messaging ? ", c.source" : ""} FROM ${consentTable} c WHERE c.workspace_id = ${wsParam}::uuid${profileScopeSql} AND c.channel = ${channelParam}${purposeSql} AND c.effective_at <= ${nowParam}::timestamptz${messagingRowSql} ORDER BY c.profile_id, c.channel, c.purpose, c.effective_at DESC)`,
            );
          }
          let withdrawalGuard = "";
          if (options.reconcileConsentWithdrawals && node.status === "subscribed") {
            needsWithdrawals = true;
            if (node.purpose === "analytics" || (node.purpose === undefined && node.channel === "analytics")) {
              withdrawalGuard = ` AND (_pw.max_analytics_withdrawal_at IS NULL OR _pw.max_analytics_withdrawal_at <= latest.effective_at)`;
            } else if (node.purpose !== undefined) {
              withdrawalGuard = ` AND (_pw.max_marketing_withdrawal_at IS NULL OR _pw.max_marketing_withdrawal_at < latest.effective_at)`;
            } else {
              withdrawalGuard = ` AND ((latest.purpose = 'analytics' AND (_pw.max_analytics_withdrawal_at IS NULL OR _pw.max_analytics_withdrawal_at <= latest.effective_at)) OR (latest.purpose <> 'analytics' AND (_pw.max_marketing_withdrawal_at IS NULL OR _pw.max_marketing_withdrawal_at < latest.effective_at)))`;
            }
            // A web cookie withdrawal ends only a messaging grant that cookie consent wrote; an explicit opt-in stands until an explicit unsubscribe.
            if (MESSAGING_CONSENT_CHANNELS.has(node.channel)) withdrawalGuard = ` AND (latest.source <> '${COOKIE_CONSENT_SOURCE}' OR (TRUE${withdrawalGuard}))`;
          }
          return `EXISTS (SELECT 1 FROM ${cteAlias} latest WHERE latest.profile_id = p.profile_id AND latest.status = ${push(node.status)}${withdrawalGuard})`;
        }
      }
    };

    const refsGuardSql = (refs: ReadonlySet<string>): string | null => {
      if (refs.size === 0) return null;
      return `(EXISTS (SELECT 1 FROM cdp_data_graphs g WHERE g.workspace_id = ${wsParam}::uuid AND g.audiences_ready) AND (SELECT count(*) FROM cdp_audiences a WHERE a.workspace_id = ${wsParam}::uuid AND a.graph_usable AND a.audience_id::text = ANY(${push([...refs])}::text[])) = ${push(refs.size)})`;
    };

    const buildWithAndJoin = () => {
      const ctes: string[] = [];
      if (needsWithdrawals) {
        const nowParam = getNowParam();
        const pkFilter = targetParam ? ` AND p_pk.profile_id = ${targetParam}::uuid` : "";
        const ciFilter = targetParam ? ` AND ci.profile_id = ${targetParam}::uuid` : "";
        ctes.push(
          `_cdp_profile_withdrawals AS (SELECT pk.profile_id, max(cw.effective_at) FILTER (WHERE cw.scope IN ('denied', 'unknown', 'analytics')) AS max_marketing_withdrawal_at, max(cw.effective_at) FILTER (WHERE cw.scope IN ('denied', 'unknown')) AS max_analytics_withdrawal_at FROM (SELECT p_pk.profile_id, 'uid:' || lower(p_pk.profile_id::text) AS person_key FROM cdp_profiles p_pk WHERE p_pk.workspace_id = ${wsParam}::uuid${pkFilter} UNION ALL SELECT ci.profile_id, CASE ci.id_type WHEN 'email_hash' THEN 'em:' || ci.id_value_norm WHEN 'phone_hash' THEN 'ph:' || ci.id_value_norm WHEN 'instance_id' THEN 'iid:' || ci.id_value_norm ELSE 'uid:' || ci.id_value_norm END AS person_key FROM cdp_identities ci WHERE ci.workspace_id = ${wsParam}::uuid${ciFilter}) pk JOIN consent_withdrawal_times cw ON cw.workspace_id = ${wsParam}::uuid AND cw.person_key = pk.person_key AND cw.effective_at <= ${nowParam}::timestamptz AND cw.scope IN ('denied', 'unknown', 'analytics') GROUP BY pk.profile_id)`,
        );
      }
      ctes.push(...consentCteSqls);
      const withPrefix = ctes.length > 0 ? `WITH ${ctes.join(", ")} ` : "";
      const joinClause = needsWithdrawals ? " LEFT JOIN _cdp_profile_withdrawals _pw ON _pw.profile_id = p.profile_id" : "";
      return { withPrefix, joinClause };
    };

    return {
      validated,
      rootModel,
      access,
      params,
      guardrails,
      push,
      wsParam,
      targetParam,
      requiredRefs,
      compileNode,
      refsGuardSql,
      buildWithAndJoin,
    };
  }

  compileAudience(ir: AudienceIR, graph: SchemaGraph, options: CompileAudienceOptions = {}): CompiledSql {
    const ctx = this.buildContext(ir, graph, options);
    const { validated, rootModel, access, params, guardrails, push, wsParam, targetParam, requiredRefs, compileNode, buildWithAndJoin } = ctx;

    const predicates: string[] = [
      `p.workspace_id = ${wsParam}::uuid`,
      ...(targetParam ? [`p.profile_id = ${targetParam}::uuid`] : []),
      `p.suppressed_at IS NULL`,
      `(${compileNode(validated.root, rootModel)})`,
    ];

    for (const exclId of options.excludeAudienceIds ?? []) {
      if (access.length > 1) throw new AudienceCompileError("Cached audience membership has no export-use classification.");
      const id = options.audienceMemberships ? exclId.toLowerCase() : exclId;
      if (options.audienceMemberships === "published") requiredRefs.add(id);
      predicates.push(`COALESCE((p.audiences_cache ->> ${push(id)})::boolean, false) = false`);
    }
    if (requiredRefs.size > 0) {
      predicates.push(`EXISTS (SELECT 1 FROM cdp_data_graphs g WHERE g.workspace_id = ${wsParam}::uuid AND g.audiences_ready)`);
      predicates.push(`(SELECT count(*) FROM cdp_audiences a WHERE a.workspace_id = ${wsParam}::uuid AND a.graph_usable AND a.audience_id::text = ANY(${push([...requiredRefs])}::text[])) = ${push(requiredRefs.size)}`);
    }

    // Native deterministic salted holdout (unsigned 32-bit big-endian prefix of SHA-256 % 10,000 — bit-identical across JS, Postgres 18, and ClickHouse).
    if (options.holdout) {
      if (options.holdout.pct <= 0) {
        if (options.holdout.arm === "holdout") predicates.push("FALSE");
      } else {
        const saltParam = push(options.holdout.salt);
        const threshold = Math.round(options.holdout.pct * 100);
        const bucketExpr = `(('x00000000' || substr(encode(sha256(convert_to(${saltParam} || ':' || p.profile_id::text, 'UTF8')), 'hex'), 1, 8))::bit(64)::bigint % 10000)`;
        predicates.push(options.holdout.arm === "holdout" ? `${bucketExpr} < ${push(threshold)}` : `${bucketExpr} >= ${push(threshold)}`);
      }
    }

    const { withPrefix, joinClause } = buildWithAndJoin();
    const orderSql = options.omitOrderBy || targetParam ? "" : " ORDER BY p.profile_id ASC";
    const sql = `${withPrefix}SELECT p.profile_id FROM cdp_profiles p${joinClause} WHERE ${predicates.join(" AND ")}${orderSql}`;
    return {
      dialect: "postgres",
      tier: this.capabilities.tier,
      sql,
      params,
      portabilityTier: classifyPortabilityTier(validated),
      guardrails,
    };
  }

  /** Evaluates the root audience predicate and every top-level clause for one profile in ONE point-lookup SQL query. */
  compileAudienceExplain(
    ir: AudienceIR,
    graph: SchemaGraph,
    targetProfileId: string,
    options: Omit<CompileAudienceOptions, "excludeAudienceIds" | "holdout" | "targetProfileId" | "omitOrderBy"> = {},
  ): CompiledExplainSql {
    if (typeof targetProfileId !== "string" || !targetProfileId.trim()) {
      throw new AudienceCompileError("targetProfileId must be a non-empty UUID.");
    }
    const rawOpts = options as CompileAudienceOptions;
    if ((rawOpts.excludeAudienceIds?.length ?? 0) > 0 || rawOpts.holdout !== undefined) {
      throw new AudienceCompileError("compileAudienceExplain does not support excludeAudienceIds or holdout.");
    }
    const ctx = this.buildContext(ir, graph, { ...options, targetProfileId });
    const { validated, rootModel, params, wsParam, targetParam, compileNode, refsGuardSql, buildWithAndJoin } = ctx;
    const root = validated.root;
    const topClauses: readonly AudienceCondition[] = root.kind === "group" ? root.children : [root];

    const lateralCols: string[] = [];
    const clauseChecks: string[] = [];
    const rootRefs = new Set<string>();
    for (let i = 0; i < topClauses.length; i++) {
      const clauseRefs = new Set<string>();
      const expr = compileNode(topClauses[i]!, rootModel, "p", clauseRefs);
      for (const r of clauseRefs) rootRefs.add(r);
      lateralCols.push(`(${expr}) AS c${i}`);
      const guard = refsGuardSql(clauseRefs);
      clauseChecks.push(guard ? `(_cl.c${i} AND ${guard}) IS TRUE` : `(_cl.c${i}) IS TRUE`);
    }

    let rootExpr: string;
    if (root.kind === "group") {
      const joiner = root.op === "and" ? " AND " : " OR ";
      const inner = topClauses.map((_, i) => `(_cl.c${i})`).join(joiner);
      rootExpr = root.negated ? `NOT (${inner})` : inner;
    } else {
      rootExpr = "_cl.c0";
    }
    const rootGuard = refsGuardSql(rootRefs);
    const rootCheck = rootGuard ? `((${rootExpr}) AND ${rootGuard}) IS TRUE` : `(${rootExpr}) IS TRUE`;

    const { withPrefix, joinClause } = buildWithAndJoin();
    const sql = `${withPrefix}SELECT ${rootCheck} AS root_matched, ARRAY[${clauseChecks.join(", ")}] AS clause_matches FROM cdp_profiles p${joinClause} CROSS JOIN LATERAL (SELECT ${lateralCols.join(", ")}) _cl WHERE p.workspace_id = ${wsParam}::uuid AND p.profile_id = ${targetParam}::uuid AND p.suppressed_at IS NULL LIMIT 1`;
    return { sql, params };
  }
}

export class ClickHouseWarehouseDriver implements WarehouseDriver {
  readonly kind = "clickhouse" as const;
  readonly capabilities = CLICKHOUSE_CAPABILITIES;

  compileAudience(ir: AudienceIR, graph: SchemaGraph, options: CompileAudienceOptions = {}): CompiledSql {
    assertAudienceIrBounds(ir);
    assertCompileOptions(options);
    const validated = AudienceIRSchema.parse(ir);
    const rootModel = audienceParentModel(graph, validated.parentModel);
    assertSupportedParentModel(graph, rootModel);
    const context = options.context ?? "analytics";
    const governed = isGovernedDataGraph(graph);
    const access = audienceAccess(context, governed);
    const checkColumn = (model: string, column: string) => requireAccess(access, (use) => evaluateColumnAccess(graph, model, column, use));
    const nowIso = options.nowIso ?? new Date().toISOString();
    const params: unknown[] = [];
    const push = (val: unknown): string => {
      params.push(val);
      return `{p${params.length}:String}`;
    };

    const wsParam = push(validated.workspaceId);

    const compileChValueFilter = (
      raw: string,
      existsExpr: string,
      op: FilterOp,
      value: unknown,
      kind: FilterValueKind,
      nullableGuard: boolean,
      containsExpr?: string,
    ): string => {
      if (!isPortableFilterOp(op)) throw new AudienceCompileError(`Operator "${op}" requires the PostgreSQL driver.`);
      if (op === "exists") return existsExpr;
      if (op === "not_exists") return `NOT (${existsExpr})`;
      if (op === "in" || op === "not_in") {
        const vals = Array.isArray(value) ? value : [value];
        if (vals.length === 0) return op === "in" ? "0" : "1";
      }
      const lhs = kind === "timestamp" && nullableGuard ? `parseDateTime64BestEffort(${raw}, 3)` : raw;
      const rhsLiteral = (v: unknown, label: string): string => {
        if (kind === "boolean") return assertBooleanLiteral(v, label) === 1 ? "true" : "false";
        if (kind === "number") return String(assertNumericLiteral(v, label));
        if (kind === "timestamp") return `parseDateTime64BestEffort(${push(String(v ?? ""))}, 3)`;
        return push(String(v ?? ""));
      };
      const assertOrderable = (label: string): void => {
        if (kind === "boolean") throw new AudienceCompileError(`Ordered operator "${label}" is not supported for boolean values.`);
      };
      let cmp: string;
      switch (op) {
        case "eq":
          cmp = `${lhs} = ${rhsLiteral(value, "eq")}`;
          break;
        case "neq":
          cmp = `${lhs} != ${rhsLiteral(value, "neq")}`;
          break;
        case "gt":
          assertOrderable("gt");
          cmp = `${lhs} > ${rhsLiteral(value, "gt")}`;
          break;
        case "gte":
          assertOrderable("gte");
          cmp = `${lhs} >= ${rhsLiteral(value, "gte")}`;
          break;
        case "lt":
          assertOrderable("lt");
          cmp = `${lhs} < ${rhsLiteral(value, "lt")}`;
          break;
        case "lte":
          assertOrderable("lte");
          cmp = `${lhs} <= ${rhsLiteral(value, "lte")}`;
          break;
        case "contains":
          cmp = `positionCaseInsensitive(${containsExpr ?? `toString(${raw})`}, ${push(String(value ?? ""))}) > 0`;
          break;
        case "in": {
          const vals = Array.isArray(value) ? value : [value];
          cmp = `${lhs} IN (${vals.map((v) => rhsLiteral(v, "in")).join(", ")})`;
          break;
        }
        case "not_in": {
          const vals = Array.isArray(value) ? value : [value];
          cmp = `${lhs} NOT IN (${vals.map((v) => rhsLiteral(v, "not_in")).join(", ")})`;
          break;
        }
      }
      // Return SQL NULL (Nullable(UInt8)) for absent/JSON-null keys so 3-valued logic matches Postgres even inside NOT (...).
      return nullableGuard ? `if(${existsExpr}, toNullable(${cmp}), CAST(NULL, 'Nullable(UInt8)'))` : cmp;
    };

    const compileChJsonFilter = (jsonCol: string, key: string, op: FilterOp, value: unknown, kind: FilterValueKind): string => {
      const keyParam = push(key);
      const jsonType = `JSONType(${jsonCol}, ${keyParam})`;
      const matchingType = kind === "number" ? "IN ('Int64', 'UInt64', 'Float64')" : kind === "boolean" ? "= 'Bool'" : "= 'String'";
      const existsExpr = `(JSONHas(${jsonCol}, ${keyParam}) AND ${jsonType} ${governed ? matchingType : "!= 'Null'"})`;
      if (op === "exists" || op === "not_exists") {
        return compileChValueFilter("", existsExpr, op, value, kind, false);
      }
      const raw =
        kind === "boolean"
          ? `JSONExtract(${jsonCol}, ${keyParam}, 'Nullable(Bool)')`
          : kind === "number"
            ? `JSONExtract(${jsonCol}, ${keyParam}, 'Nullable(Float64)')`
            : `JSONExtract(${jsonCol}, ${keyParam}, 'Nullable(String)')`;
      const containsExpr =
        kind === "boolean"
          ? `if(JSONExtract(${jsonCol}, ${keyParam}, 'Nullable(Bool)'), 'true', 'false')`
          : kind === "number"
            ? `trimBoth(JSONExtractRaw(${jsonCol}, ${keyParam}), '"')`
            : `JSONExtract(${jsonCol}, ${keyParam}, 'Nullable(String)')`;
      return compileChValueFilter(raw, existsExpr, op, value, kind, true, containsExpr);
    };

    const compileWindow = (col: string, window: TimeWindow, extendEndSec = 0): string => {
      if (window.kind === "all_time") return "1";
      if (window.kind === "between") {
        const endExpr =
          extendEndSec > 0
            ? `parseDateTime64BestEffort(${push(window.endIso)}, 3) + INTERVAL ${extendEndSec} SECOND`
            : `parseDateTime64BestEffort(${push(window.endIso)}, 3)`;
        return `${col} >= parseDateTime64BestEffort(${push(window.startIso)}, 3) AND ${col} <= ${endExpr}`;
      }
      const nowExpr = `parseDateTime64BestEffort(${push(nowIso)}, 3)`;
      return `${col} >= ${nowExpr} - INTERVAL ${window.days} DAY AND ${col} <= ${nowExpr}`;
    };

    let relCounter = 0;
    const compileNode = (node: AudienceCondition, modelName: string, parentAlias = "p"): string => {
      switch (node.kind) {
        case "group": {
          const joiner = node.op === "and" ? " AND " : " OR ";
          const inner = node.children.map((c) => `(${compileNode(c, modelName, parentAlias)})`).join(joiner);
          return node.negated ? `NOT (${inner})` : inner;
        }
        case "property": {
          const col = assertSafeIdent(node.property, "property");
          if (col === "properties" && (modelName === "events" || graph.models[modelName]?.tableName === "cdp_events")) {
            throw new AudienceCompileError(`Filtering whole ${modelName}.properties is refused; use an event condition with per-key propertyFilters so privacy classification is enforced.`);
          }
          checkColumn(modelName, col);
          const colMeta = graph.models[modelName]?.columns[col];
          if (governed && colMeta?.valueType === "jsonb") throw new AudienceCompileError("Filtering whole Data Graph JSON fields is refused.");
          const kind = valueKindForColumn(colMeta, node.value);
          if (parentAlias === "p") {
            if (isPhysicalParentColumn(graph, modelName, col)) {
              const phys = `toString(p.${col})`;
              return compileChValueFilter(phys, `(p.${col} IS NOT NULL AND toString(p.${col}) != '')`, node.op, node.value, "string", false);
            }
            return compileChJsonFilter("p.attributes", col, node.op, node.value, kind);
          }
          return compileChValueFilter(`${parentAlias}.${col}`, `${parentAlias}.${col} IS NOT NULL`, node.op, node.value, kind, false);
        }
        case "trait": {
          const trait = assertSafeIdent(node.trait, "trait");
          if (governed && (parentAlias !== "p" || (graph.traits?.[trait] ?? graph.models[modelName]?.columns[trait])?.valueType === "jsonb")) {
            throw new AudienceCompileError("Trait filters require a scalar trait on the Data Graph parent model.");
          }
          requireAccess(access, (use) => evaluateTraitAccess(graph, modelName, trait, use));
          const kind = traitValueKind(graph, modelName, trait, node.value, node.op);
          return compileChJsonFilter("p.traits_cache", trait, node.op, node.value, kind);
        }
        case "relation": {
          const relName = assertSafeIdent(node.relation, "relation");
          const parent = graph.models[modelName];
          const rel = parent?.relations?.find((r) => r.name === relName);
          if (!rel) throw new AudienceCompileError(`Unknown relation "${relName}" on model "${modelName}".`);
          const target = graph.models[rel.targetModel];
          if (!target) throw new AudienceCompileError(`Unknown target model "${rel.targetModel}".`);
          if (governed) {
            if (dataGraphModelSchema(target) !== "public" || rel.through ||
              (parentAlias === "p" && !isPhysicalParentColumn(graph, modelName, rel.parentKey))) {
              throw new AudienceCompileError("This Data Graph relation requires the PostgreSQL driver.");
            }
            checkColumn(modelName, rel.parentKey);
            checkColumn(rel.targetModel, rel.foreignKey);
          }
          const table = assertSafeIdent(target.tableName, "table");
          const fk = assertSafeIdent(rel.foreignKey, "fk");
          const pk = assertSafeIdent(rel.parentKey, "pk");
          const childAlias = `r${++relCounter}`;
          const whereClause = node.where ? ` AND (${compileNode(node.where, rel.targetModel, childAlias)})` : "";
          const cmp = node.quantifier.op === "at_least" ? ">=" : node.quantifier.op === "at_most" ? "<=" : "=";
          return `(SELECT count() FROM ${table} ${childAlias} FINAL WHERE ${childAlias}.workspace_id = ${parentAlias}.workspace_id AND ${childAlias}.${fk} = ${parentAlias}.${pk}${whereClause}) ${cmp} ${node.quantifier.count}`;
        }
        case "event": {
          if (governed) {
            checkColumn("events", "event_name");
            checkColumn("events", "profile_id");
            if (node.window.kind !== "all_time") checkColumn("events", "effective_at");
          }
          if ((node.aggregate ?? "count") !== "count") throw new AudienceCompileError("Event aggregates other than count require the PostgreSQL driver.");
          const names = expandEventNames(node.eventName, options.aliases);
          const inList = names.map((n) => push(n)).join(", ");
          const winSql = compileWindow("e.effective_at", node.window);
          const propSql = (node.propertyFilters ?? [])
            .map((pf) => {
              if (isNestedPath(pf.key)) throw new AudienceCompileError("Nested event property paths require the PostgreSQL driver.");
              if (governed && graph.eventProperties?.[pf.key]?.valueType === "jsonb") throw new AudienceCompileError("Filtering whole Data Graph JSON fields is refused.");
              requireAccess(access, (use) => evaluateEventPropertyAccess(graph, pf.key, use));
              return ` AND ${compileChJsonFilter("e.properties", pf.key, pf.op, pf.value, eventPropertyValueKind(graph, pf.key, pf.value, pf.op))}`;
            })
            .join("");
          return `(SELECT count() FROM cdp_events e FINAL WHERE e.workspace_id = p.workspace_id AND e.profile_id = p.profile_id AND e.event_name IN (${inList}) AND ${winSql}${propSql}) ${node.quantifier.op} ${node.quantifier.value}`;
        }
        case "completed_sequence": {
          if (governed) {
            for (const field of ["event_name", "profile_id", "effective_at", "event_id"]) checkColumn("events", field);
          }
          if (node.steps[0]?.negated) {
            throw new AudienceCompileError("completed_sequence step 0 must be a positive anchor event.");
          }
          const convSec = node.conversionWindowSec;
          const windowMs = convSec * 1000;
          const scanWinSql = compileWindow("e.effective_at", node.window, convSec);
          const anchorWinSql = compileWindow("e.effective_at", node.window);
          const posSteps = node.steps.filter((s) => !s.negated);
          const funnelConds = posSteps.map(
            (s) => `e.event_name IN (${expandEventNames(s.eventName, options.aliases).map((n) => push(n)).join(", ")})`,
          );
          const stepCols = node.steps.map((s, idx) => {
            const stepInList = expandEventNames(s.eventName, options.aliases).map((n) => push(n)).join(", ");
            const cond = idx === 0 ? `e.event_name IN (${stepInList}) AND ${anchorWinSql}` : `e.event_name IN (${stepInList})`;
            return `groupArrayIf((e.event_id, toInt64(toUnixTimestamp64Milli(e.effective_at))), ${cond}) AS s${idx}`;
          });

          const compileChChain = (idx: number, prevPosVar: string, priorPosVars: readonly string[]): string | null => {
            if (idx >= node.steps.length) return null;
            const step = node.steps[idx]!;
            const v = `e${idx}`;
            const timeCond = `${v}.2 >= ${prevPosVar}.2 AND ${v}.2 <= e0.2 + ${windowMs}`;
            if (step.negated) {
              const negExpr = `NOT arrayExists(${v} -> ${timeCond}, s${idx})`;
              const rest = compileChChain(idx + 1, prevPosVar, priorPosVars);
              return rest === null ? negExpr : `(${negExpr} AND ${rest})`;
            }
            const distinctIds = priorPosVars.map((p) => `${v}.1 != ${p}.1`).join(" AND ");
            const rest = compileChChain(idx + 1, v, [...priorPosVars, v]);
            const body = rest === null ? `${timeCond} AND ${distinctIds}` : `(${timeCond} AND ${distinctIds} AND ${rest})`;
            return `arrayExists(${v} -> ${body}, s${idx})`;
          };

          const tailExpr = compileChChain(1, "e0", ["e0"]);
          const exactChain = tailExpr === null ? "notEmpty(s0)" : `arrayExists(e0 -> ${tailExpr}, s0)`;
          return `p.profile_id IN (SELECT profile_id FROM (SELECT e.profile_id AS profile_id, ${stepCols.join(", ")} FROM cdp_events e FINAL WHERE e.workspace_id = ${wsParam} AND ${scanWinSql} GROUP BY e.profile_id HAVING windowFunnel(${windowMs})(toUInt64(toUnixTimestamp64Milli(e.effective_at)), ${funnelConds.join(", ")}) >= ${posSteps.length}) WHERE ${exactChain})`;
        }
        case "audience_ref": {
          if (options.audienceMemberships) throw new AudienceCompileError("Workspace audience dependencies require the PostgreSQL driver.");
          if (access.length > 1) throw new AudienceCompileError("Cached audience membership has no export-use classification.");
          const expr = `JSONExtractBool(p.audiences_cache, ${push(node.audienceId)})`;
          return node.member ? `${expr} = 1` : `${expr} = 0`;
        }
        case "list_ref":
        case "object":
          throw new AudienceCompileError("Static list and custom-object conditions require the PostgreSQL driver.");
        case "consent": {
          const purposeSql = node.purpose ? ` AND c.purpose = ${push(node.purpose)}` : "";
          return `p.profile_id IN (SELECT c.profile_id FROM cdp_consent_ledger c WHERE c.workspace_id = ${wsParam} AND c.channel = ${push(node.channel)}${purposeSql} AND c.effective_at <= parseDateTime64BestEffort(${push(nowIso)}, 3) GROUP BY c.profile_id, c.purpose HAVING argMax(c.status, c.effective_at) = ${push(node.status)})`;
        }
      }
    };

    const predicates: string[] = [
      `p.workspace_id = ${wsParam}`,
      `p.suppressed_at IS NULL`,
      `(${compileNode(validated.root, rootModel)})`,
    ];
    for (const exclId of options.excludeAudienceIds ?? []) {
      if (options.audienceMemberships) throw new AudienceCompileError("Workspace audience dependencies require the PostgreSQL driver.");
      if (access.length > 1) throw new AudienceCompileError("Cached audience membership has no export-use classification.");
      predicates.push(`JSONExtractBool(p.audiences_cache, ${push(exclId)}) = 0`);
    }
    if (options.holdout) {
      if (options.holdout.pct <= 0) {
        if (options.holdout.arm === "holdout") predicates.push("0");
      } else {
        const saltParam = push(options.holdout.salt);
        const threshold = Math.round(options.holdout.pct * 100);
        // Unsigned 32-bit big-endian prefix of SHA-256 % 10,000 — bit-identical across JS, Postgres 18, and ClickHouse.
        const bucketExpr = `(reinterpretAsUInt32(reverse(substring(SHA256(concat(${saltParam}, ':', toString(p.profile_id))), 1, 4))) % 10000)`;
        predicates.push(options.holdout.arm === "holdout" ? `${bucketExpr} < ${threshold}` : `${bucketExpr} >= ${threshold}`);
      }
    }

    const sql = `SELECT p.profile_id FROM cdp_profiles p FINAL WHERE ${predicates.join(" AND ")} ORDER BY p.profile_id ASC`;
    return {
      dialect: "clickhouse",
      tier: this.capabilities.tier,
      sql,
      params,
      portabilityTier: classifyPortabilityTier(validated),
      guardrails: [],
    };
  }
}
