// Canonical AudienceIR (audience-ir/1) and Dual-Engine WarehouseDriver (Postgres 18 default + optional ClickHouse native).
import { z } from "zod";
import {
  evaluateColumnAccess,
  evaluateEventPropertyAccess,
  evaluateTraitAccess,
} from "./privacy-firewall.ts";
import type { ColumnAccessContext, SchemaGraph } from "./privacy-firewall.ts";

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

export const FilterOpSchema = z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains", "exists", "not_exists"]);
export type FilterOp = z.infer<typeof FilterOpSchema>;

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
    } else if (kind === "event" || kind === "completed_sequence") {
      subqueries += 1;
      if (subqueries > MAX_AUDIENCE_SUBQUERIES) {
        throw new AudienceCompileError(`AudienceIR subquery count exceeds maximum of ${MAX_AUDIENCE_SUBQUERIES}.`);
      }
      if (kind === "event" && Array.isArray(rec.propertyFilters)) {
        for (const pf of rec.propertyFilters) {
          if (pf && typeof pf === "object") {
            const pfRec = pf as Record<string, unknown>;
            if ((pfRec.op === "in" || pfRec.op === "not_in") && Array.isArray(pfRec.value) && pfRec.value.length > MAX_AUDIENCE_IN_VALUES) {
              throw new AudienceCompileError(`AudienceIR event property "${String(pfRec.op)}" list exceeds maximum of ${MAX_AUDIENCE_IN_VALUES} values.`);
            }
          }
        }
      }
    }
  }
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
      readonly quantifier: { readonly op: ">=" | ">" | "=" | "<=" | "<" | "!="; readonly value: number };
      readonly window: TimeWindow;
      readonly propertyFilters?: readonly { readonly key: string; readonly op: FilterOp; readonly value?: unknown }[];
    }
  | {
      readonly kind: "completed_sequence";
      readonly steps: readonly { readonly eventName: string; readonly negated?: boolean }[];
      readonly conversionWindowSec: number;
      readonly window: TimeWindow;
    }
  | { readonly kind: "audience_ref"; readonly audienceId: string; readonly member: boolean }
  | { readonly kind: "consent"; readonly channel: "email" | "sms" | "push" | "in_app" | "ads" | "analytics"; readonly purpose?: string; readonly status: string };

const PropertyFilterSchema = z.object({
  key: z.string().regex(SAFE_IDENT),
  op: FilterOpSchema,
  value: z.unknown().optional(),
});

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
    }),
    z.object({
      kind: z.literal("trait"),
      trait: z.string().regex(SAFE_IDENT),
      op: FilterOpSchema,
      value: z.unknown().optional(),
    }),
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
        value: z.number().int().min(0).max(1000000),
      }),
      window: TimeWindowSchema,
      propertyFilters: z.array(PropertyFilterSchema).max(20).optional(),
    }),
    z.object({
      kind: z.literal("completed_sequence"),
      steps: z.array(z.object({ eventName: z.string().regex(SAFE_IDENT), negated: z.boolean().optional() })).min(2).max(20),
      conversionWindowSec: z.number().int().min(1).max(31_536_000),
      window: TimeWindowSchema,
    }),
    z.object({
      kind: z.literal("audience_ref"),
      audienceId: z.string().min(1).max(128),
      member: z.boolean(),
    }),
    z.object({
      kind: z.literal("consent"),
      channel: z.enum(["email", "sms", "push", "in_app", "ads", "analytics"]),
      purpose: z.string().min(1).max(64).optional(),
      status: z.string().min(1).max(64),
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
      if (!SHOPIFY_CORE_PROPS.has(node.property)) coreOnly = false;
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
  /** Reconcile router `consent_withdrawals` alongside `cdp_consent_ledger` (enabled inside Connections server). */
  readonly reconcileConsentWithdrawals?: boolean;
}

export interface CompiledSql {
  readonly dialect: "postgres" | "clickhouse";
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

function expandEventNames(name: string, aliases?: AliasSnapshot): string[] {
  const map = aliases?.eventAliases;
  const extra = map && Object.hasOwn(map, name) ? (map[name] ?? []) : [];
  return [...new Set([name, ...extra])];
}

function checkPrivacy(graph: SchemaGraph, model: string, column: string, context: ColumnAccessContext): void {
  const verdict = evaluateColumnAccess(graph, model, column, context);
  if (!verdict.allowed) {
    throw new AudienceCompileError(verdict.reason ?? `Privacy firewall refused ${model}.${column} in ${context}`);
  }
}

function checkTraitPrivacy(graph: SchemaGraph, model: string, trait: string, context: ColumnAccessContext): void {
  const verdict = evaluateTraitAccess(graph, model, trait, context);
  if (!verdict.allowed) {
    throw new AudienceCompileError(verdict.reason ?? `Privacy firewall refused trait ${trait} in ${context}`);
  }
}

function checkEventPropertyPrivacy(graph: SchemaGraph, propertyKey: string, context: ColumnAccessContext): void {
  const verdict = evaluateEventPropertyAccess(graph, propertyKey, context);
  if (!verdict.allowed) {
    throw new AudienceCompileError(verdict.reason ?? `Privacy firewall refused event property ${propertyKey} in ${context}`);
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

function valueKindForColumn(meta: { readonly valueType: string } | undefined, value: unknown): FilterValueKind {
  if (meta?.valueType === "boolean") return "boolean";
  if (meta?.valueType === "timestamp") return "timestamp";
  if (meta?.valueType === "integer" || meta?.valueType === "number") return "number";
  if (meta?.valueType === "string" || meta?.valueType === "uuid") return "string";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  return "string";
}

function traitValueKind(graph: SchemaGraph, modelName: string, trait: string, value: unknown): FilterValueKind {
  const meta =
    (graph.traits && Object.hasOwn(graph.traits, trait) ? graph.traits[trait] : undefined) ??
    graph.models[modelName]?.columns[trait];
  return valueKindForColumn(meta, value);
}

function eventPropertyValueKind(graph: SchemaGraph, key: string, value: unknown): FilterValueKind {
  const meta = graph.eventProperties && Object.hasOwn(graph.eventProperties, key) ? graph.eventProperties[key] : undefined;
  return valueKindForColumn(meta, value);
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

  compileAudience(ir: AudienceIR, graph: SchemaGraph, options: CompileAudienceOptions = {}): CompiledSql {
    assertAudienceIrBounds(ir);
    assertCompileOptions(options);
    const validated = AudienceIRSchema.parse(ir);
    assertSupportedParentModel(graph, validated.parentModel);
    const context = options.context ?? "analytics";
    const nowIso = options.nowIso ?? new Date().toISOString();
    const params: unknown[] = [];
    const guardrails: string[] = [];
    const push = (val: unknown): string => {
      params.push(val);
      return `$${params.length}`;
    };

    const wsParam = push(validated.workspaceId);

    const compileAttrFilter = (expr: string, op: FilterOp, value: unknown, kind: FilterValueKind, isJsonText: boolean): string => {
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
      }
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
          checkPrivacy(graph, modelName, col, context);
          const colMeta = graph.models[modelName]?.columns[col];
          const kind = valueKindForColumn(colMeta, node.value);
          if (parentAlias === "p" && modelName === validated.parentModel) {
            if (isPhysicalParentColumn(graph, modelName, col)) {
              const physExpr = node.op === "exists" || node.op === "not_exists" ? `p.${col}` : `p.${col}::text`;
              return compileAttrFilter(physExpr, node.op, node.value, "string", false);
            }
            return compileAttrFilter(`p.attributes ->> ${push(col)}`, node.op, node.value, kind, true);
          }
          return compileAttrFilter(`${parentAlias}.${col}`, node.op, node.value, kind, false);
        }
        case "trait": {
          const trait = assertSafeIdent(node.trait, "trait");
          checkTraitPrivacy(graph, modelName, trait, context);
          const kind = traitValueKind(graph, modelName, trait, node.value);
          return compileAttrFilter(`p.traits_cache ->> ${push(trait)}`, node.op, node.value, kind, true);
        }
        case "relation": {
          const relName = assertSafeIdent(node.relation, "relation");
          const parent = graph.models[modelName];
          const rel = parent?.relations?.find((r) => r.name === relName);
          if (!rel) throw new AudienceCompileError(`Unknown relation "${relName}" on model "${modelName}".`);
          const target = graph.models[rel.targetModel];
          if (!target) throw new AudienceCompileError(`Unknown target model "${rel.targetModel}".`);
          const table = assertSafeIdent(target.tableName, "table");
          const fk = assertSafeIdent(rel.foreignKey, "foreignKey");
          const pk = assertSafeIdent(rel.parentKey, "parentKey");
          const childAlias = `r${++relCounter}`;
          const whereClause = node.where ? ` AND (${compileNode(node.where, rel.targetModel, childAlias)})` : "";
          const cmp = node.quantifier.op === "at_least" ? ">=" : node.quantifier.op === "at_most" ? "<=" : "=";
          return `(SELECT count(*) FROM ${table} ${childAlias} WHERE ${childAlias}.workspace_id = ${parentAlias}.workspace_id AND ${childAlias}.${fk} = ${parentAlias}.${pk}${whereClause}) ${cmp} ${push(node.quantifier.count)}`;
        }
        case "event": {
          const names = expandEventNames(node.eventName, options.aliases);
          const winSql = compileWindow("e.effective_at", node.window);
          const propSql = (node.propertyFilters ?? [])
            .map((pf) => {
              checkEventPropertyPrivacy(graph, pf.key, context);
              const kind = eventPropertyValueKind(graph, pf.key, pf.value);
              return ` AND ${compileAttrFilter(`e.properties ->> ${push(pf.key)}`, pf.op, pf.value, kind, true)}`;
            })
            .join("");
          return `(SELECT count(*) FROM cdp_events e WHERE e.workspace_id = p.workspace_id AND e.profile_id = p.profile_id AND e.event_name = ANY(${push(names)}::text[]) AND ${winSql}${propSql}) ${node.quantifier.op} ${push(node.quantifier.value)}`;
        }
        case "completed_sequence": {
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

          // Recursively nest positive steps so each previous step alias stays in lexical scope (supports 2..5 steps cleanly)
          // and enforce distinct event_id across every positive step so `[purchase, purchase]` requires two distinct events.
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
          const expr = `COALESCE((p.audiences_cache ->> ${push(node.audienceId)})::boolean, false)`;
          return node.member ? `${expr} = true` : `${expr} = false`;
        }
        case "consent": {
          const purposeSql = node.purpose ? ` AND c.purpose = ${push(node.purpose)}` : "";
          const nowParam = push(nowIso);
          let withdrawalGuard = "";
          if (options.reconcileConsentWithdrawals && node.status === "subscribed") {
            let scopePredicate: string;
            if (node.purpose === "analytics" || (node.purpose === undefined && node.channel === "analytics")) {
              const analyticsScopes = push(["denied", "unknown"]);
              scopePredicate = `cw.effective_at > latest.effective_at AND cw.scope = ANY(${analyticsScopes}::text[])`;
            } else if (node.purpose !== undefined) {
              const marketingScopes = push(["denied", "unknown", "analytics"]);
              scopePredicate = `cw.effective_at >= latest.effective_at AND cw.scope = ANY(${marketingScopes}::text[])`;
            } else {
              const analyticsScopes = push(["denied", "unknown"]);
              const marketingScopes = push(["denied", "unknown", "analytics"]);
              scopePredicate = `((latest.purpose = 'analytics' AND cw.effective_at > latest.effective_at AND cw.scope = ANY(${analyticsScopes}::text[])) OR (latest.purpose <> 'analytics' AND cw.effective_at >= latest.effective_at AND cw.scope = ANY(${marketingScopes}::text[])))`;
            }
            withdrawalGuard = ` AND NOT EXISTS (SELECT 1 FROM consent_withdrawals cw WHERE cw.workspace_id = p.workspace_id AND cw.effective_at <= ${nowParam}::timestamptz AND ${scopePredicate} AND (cw.person_key = 'uid:' || lower(p.profile_id::text) OR EXISTS (SELECT 1 FROM cdp_identities ci WHERE ci.workspace_id = p.workspace_id AND ci.profile_id = p.profile_id AND cw.person_key = CASE ci.id_type WHEN 'email_hash' THEN 'em:' || ci.id_value_norm WHEN 'phone_hash' THEN 'ph:' || ci.id_value_norm WHEN 'instance_id' THEN 'iid:' || ci.id_value_norm ELSE 'uid:' || ci.id_value_norm END)))`;
          }
          return `EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (channel, purpose) channel, purpose, status, effective_at FROM cdp_consent_ledger c WHERE c.workspace_id = p.workspace_id AND c.profile_id = p.profile_id AND c.channel = ${push(node.channel)}${purposeSql} AND c.effective_at <= ${nowParam}::timestamptz ORDER BY channel, purpose, effective_at DESC) latest WHERE latest.status = ${push(node.status)}${withdrawalGuard})`;
        }
      }
    };

    const predicates: string[] = [
      `p.workspace_id = ${wsParam}::uuid`,
      `p.suppressed_at IS NULL`,
      `(${compileNode(validated.root, validated.parentModel)})`,
    ];

    // Priority List mutual exclusion.
    for (const exclId of options.excludeAudienceIds ?? []) {
      predicates.push(`COALESCE((p.audiences_cache ->> ${push(exclId)})::boolean, false) = false`);
    }

    // Native deterministic salted holdout (unsigned 32-bit big-endian prefix of SHA-256 % 10,000 — bit-identical across JS, Postgres 18, and ClickHouse).
    if (options.holdout) {
      if (options.holdout.pct <= 0) {
        if (options.holdout.arm === "holdout") predicates.push("FALSE");
      } else {
        const saltParam = push(options.holdout.salt);
        const threshold = Math.round(options.holdout.pct * 100); // out of 10,000
        const bucketExpr = `(('x00000000' || substr(encode(sha256(convert_to(${saltParam} || ':' || p.profile_id::text, 'UTF8')), 'hex'), 1, 8))::bit(64)::bigint % 10000)`;
        predicates.push(options.holdout.arm === "holdout" ? `${bucketExpr} < ${push(threshold)}` : `${bucketExpr} >= ${push(threshold)}`);
      }
    }

    const sql = `SELECT p.profile_id FROM cdp_profiles p WHERE ${predicates.join(" AND ")} ORDER BY p.profile_id ASC`;
    return {
      dialect: "postgres",
      tier: this.capabilities.tier,
      sql,
      params,
      portabilityTier: classifyPortabilityTier(validated),
      guardrails,
    };
  }
}

export class ClickHouseWarehouseDriver implements WarehouseDriver {
  readonly kind = "clickhouse" as const;
  readonly capabilities = CLICKHOUSE_CAPABILITIES;

  compileAudience(ir: AudienceIR, graph: SchemaGraph, options: CompileAudienceOptions = {}): CompiledSql {
    assertAudienceIrBounds(ir);
    assertCompileOptions(options);
    const validated = AudienceIRSchema.parse(ir);
    assertSupportedParentModel(graph, validated.parentModel);
    const context = options.context ?? "analytics";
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
      const existsExpr = `(JSONHas(${jsonCol}, ${keyParam}) AND JSONType(${jsonCol}, ${keyParam}) != 'Null')`;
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
          checkPrivacy(graph, modelName, col, context);
          const colMeta = graph.models[modelName]?.columns[col];
          const kind = valueKindForColumn(colMeta, node.value);
          if (parentAlias === "p" && modelName === validated.parentModel) {
            if (isPhysicalParentColumn(graph, modelName, col)) {
              const phys = `toString(p.${col})`;
              return compileChValueFilter(phys, `(p.${col} IS NOT NULL AND toString(p.${col}) != '')`, node.op, node.value, "string", false);
            }
            return compileChJsonFilter("p.attributes", col, node.op, node.value, kind);
          }
          // Related model columns are physical columns on enclosing relation alias `parentAlias`.
          return compileChValueFilter(`${parentAlias}.${col}`, `${parentAlias}.${col} IS NOT NULL`, node.op, node.value, kind, false);
        }
        case "trait": {
          const trait = assertSafeIdent(node.trait, "trait");
          checkTraitPrivacy(graph, modelName, trait, context);
          const kind = traitValueKind(graph, modelName, trait, node.value);
          return compileChJsonFilter("p.traits_cache", trait, node.op, node.value, kind);
        }
        case "relation": {
          const relName = assertSafeIdent(node.relation, "relation");
          const parent = graph.models[modelName];
          const rel = parent?.relations?.find((r) => r.name === relName);
          if (!rel) throw new AudienceCompileError(`Unknown relation "${relName}" on model "${modelName}".`);
          const target = graph.models[rel.targetModel];
          if (!target) throw new AudienceCompileError(`Unknown target model "${rel.targetModel}".`);
          const table = assertSafeIdent(target.tableName, "table");
          const fk = assertSafeIdent(rel.foreignKey, "fk");
          const pk = assertSafeIdent(rel.parentKey, "pk");
          const childAlias = `r${++relCounter}`;
          const whereClause = node.where ? ` AND (${compileNode(node.where, rel.targetModel, childAlias)})` : "";
          const cmp = node.quantifier.op === "at_least" ? ">=" : node.quantifier.op === "at_most" ? "<=" : "=";
          return `(SELECT count() FROM ${table} ${childAlias} FINAL WHERE ${childAlias}.workspace_id = ${parentAlias}.workspace_id AND ${childAlias}.${fk} = ${parentAlias}.${pk}${whereClause}) ${cmp} ${node.quantifier.count}`;
        }
        case "event": {
          const names = expandEventNames(node.eventName, options.aliases);
          const inList = names.map((n) => push(n)).join(", ");
          const winSql = compileWindow("e.effective_at", node.window);
          const propSql = (node.propertyFilters ?? [])
            .map((pf) => {
              checkEventPropertyPrivacy(graph, pf.key, context);
              return ` AND ${compileChJsonFilter("e.properties", pf.key, pf.op, pf.value, eventPropertyValueKind(graph, pf.key, pf.value))}`;
            })
            .join("");
          // Correlated scalar count preserves zero-count profiles (e.g. `= 0`, `< 1`, `<= 0`, `!= 1`).
          return `(SELECT count() FROM cdp_events e FINAL WHERE e.workspace_id = p.workspace_id AND e.profile_id = p.profile_id AND e.event_name IN (${inList}) AND ${winSql}${propSql}) ${node.quantifier.op} ${node.quantifier.value}`;
        }
        case "completed_sequence": {
          if (node.steps[0]?.negated) {
            throw new AudienceCompileError("completed_sequence step 0 must be a positive anchor event.");
          }
          // Single-scan ClickHouse query: scans through windowEnd + conversionWindowSec, pre-filters with native
          // windowFunnel(), hoists per-step (event_id, ts_ms) arrays (anchor step constrained to original time window),
          // and evaluates an exact nested candidate-chain lambda binding positive steps (distinct event_ids) and
          // positional negations to the SAME in-window anchor `e0`. Zero correlated subqueries.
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
          const expr = `JSONExtractBool(p.audiences_cache, ${push(node.audienceId)})`;
          return node.member ? `${expr} = 1` : `${expr} = 0`;
        }
        case "consent": {
          const purposeSql = node.purpose ? ` AND c.purpose = ${push(node.purpose)}` : "";
          // Group by (profile_id, purpose) so per-purpose consent matches Postgres DISTINCT ON (channel, purpose), strictly at effective_at <= nowIso.
          return `p.profile_id IN (SELECT c.profile_id FROM cdp_consent_ledger c WHERE c.workspace_id = ${wsParam} AND c.channel = ${push(node.channel)}${purposeSql} AND c.effective_at <= parseDateTime64BestEffort(${push(nowIso)}, 3) GROUP BY c.profile_id, c.purpose HAVING argMax(c.status, c.effective_at) = ${push(node.status)})`;
        }
      }
    };

    const predicates: string[] = [
      `p.workspace_id = ${wsParam}`,
      `p.suppressed_at IS NULL`,
      `(${compileNode(validated.root, validated.parentModel)})`,
    ];
    for (const exclId of options.excludeAudienceIds ?? []) {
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
