import { z } from "zod";
import {
  assertAudienceIrBounds, AudienceCompileError, AudienceIRSchema, classifyPortabilityTier, isPortableFilterOp,
} from "./audience-ir.ts";
import type { AudienceCondition, CompileAudienceOptions, FilterOp, WarehouseCapabilities } from "./audience-ir.ts";
import { audienceParentModel, DATA_GRAPH_IDENTIFIER } from "./data-graph.ts";
import { evaluateColumnAccess, evaluateEventPropertyAccess, evaluateTraitAccess } from "./privacy-firewall.ts";
import type { ColumnAccessContext, SchemaColumn, SchemaGraph, SchemaModel } from "./privacy-firewall.ts";

export const EXTERNAL_WAREHOUSE_KINDS = ["bigquery", "snowflake", "databricks"] as const;
export type ExternalWarehouseKind = typeof EXTERNAL_WAREHOUSE_KINDS[number];

export const EXTERNAL_WAREHOUSE_CAPABILITIES: WarehouseCapabilities = Object.freeze({
  tier: "external_warehouse", inWarehouseCdc: false, incrementalMaterializedViews: false,
  nativeWindowFunnel: false, nativeRetention: false, nativeSequenceMatch: false,
  maxScanDays: null, maxFunnelSteps: 0, maxGroupByLimit: 0,
});

export type WarehouseParameter = {
  readonly name: string;
  readonly type: "string" | "integer" | "number" | "boolean";
  readonly value: string | number | boolean;
};

export interface WarehouseQuery {
  readonly sql: string;
  readonly parameters?: readonly WarehouseParameter[];
}

export interface WarehouseBinding {
  /** Project/dataset, database/schema, or catalog/schema. Tables and columns come from the Data Graph. */
  readonly namespace: readonly [string, string];
}

export type WarehouseAudienceOptions = Pick<CompileAudienceOptions, "context" | "nowIso" | "aliases">;

const COMPARISONS = { eq: "=", neq: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;
const NAMESPACE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const GCP_PROJECT_IDENTIFIER = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const timestampSchema = z.iso.datetime({ offset: true });

function quote(kind: ExternalWarehouseKind, identifier: string): string {
  return kind === "snowflake" ? `"${identifier}"` : `\`${identifier}\``;
}

function graphIdentifier(kind: ExternalWarehouseKind, identifier: string): string {
  if (!DATA_GRAPH_IDENTIFIER.test(identifier)) throw new AudienceCompileError("Invalid Data Graph identifier.");
  return quote(kind, identifier);
}

function allowedModel(graph: SchemaGraph, modelName: string): SchemaModel {
  const model = Object.hasOwn(graph.models, modelName) ? graph.models[modelName] : undefined;
  if (!model) throw new AudienceCompileError("Model is not registered in the Data Graph.");
  return model;
}

export function compileWarehouseAudience(
  kind: ExternalWarehouseKind, raw: unknown, graph: SchemaGraph, binding: WarehouseBinding, options: WarehouseAudienceOptions = {},
) {
  assertAudienceIrBounds(raw);
  const parsed = AudienceIRSchema.safeParse(raw);
  if (!parsed.success) throw new AudienceCompileError("Invalid Warehouse AudienceIR.");
  const ir = parsed.data;
  if (!UUID.test(ir.workspaceId)) throw new AudienceCompileError("Warehouse audience requires a workspace UUID.");
  const parentName = audienceParentModel(graph, ir.parentModel);
  const parent = allowedModel(graph, parentName);
  if (parent.kind !== "parent" || parentName !== graph.parentModel) {
    throw new AudienceCompileError("Warehouse audience requires the Data Graph parent model.");
  }
  const [namespace, schema] = binding.namespace;
  if ((!NAMESPACE_IDENTIFIER.test(namespace) && !(kind === "bigquery" && GCP_PROJECT_IDENTIFIER.test(namespace))) ||
      !NAMESPACE_IDENTIFIER.test(schema)) {
    throw new AudienceCompileError("Invalid warehouse namespace identifier.");
  }

  const context = options.context ?? "segmentation";
  const uses: ColumnAccessContext[] = ["segmentation", "warehouse_export"];
  if (!uses.includes(context)) uses.push(context);

  const field = (modelName: string, name: string) => {
    const model = allowedModel(graph, modelName);
    const column = Object.hasOwn(model.columns, name) ? model.columns[name] : undefined;
    if (!column || column.valueType === "jsonb") {
      throw new AudienceCompileError("A scalar column must be registered in the Data Graph.");
    }
    for (const use of uses) {
      const verdict = evaluateColumnAccess(graph, modelName, name, use);
      if (!verdict.allowed) throw new AudienceCompileError(verdict.reason ?? "Warehouse column blocked by its privacy classification.");
    }
    return column;
  };
  const col = (alias: string, name: string) => `${alias}.${graphIdentifier(kind, name)}`;
  const table = (model: SchemaModel) => {
    graphIdentifier(kind, model.tableName);
    if (kind === "bigquery") return quote(kind, `${namespace}.${schema}.${model.tableName}`);
    return [namespace, schema, model.tableName].map((part) => quote(kind, part)).join(".");
  };

  const parameters: WarehouseParameter[] = [];
  const bind = (value: WarehouseParameter["value"], type: WarehouseParameter["type"]) => {
    if (parameters.length >= 1024) throw new AudienceCompileError("Warehouse audience exceeds the parameter limit.");
    const name = `p${parameters.length + 1}`;
    parameters.push({ name, type, value });
    return `${kind === "bigquery" ? "@" : ":"}${name}`;
  };
  const timestamp = (value: unknown) => {
    if (!timestampSchema.safeParse(value).success) throw new AudienceCompileError("Expected an ISO timestamp.");
    const marker = bind(value as string, "string");
    return kind === "snowflake" ? `TO_TIMESTAMP_TZ(${marker})` : `CAST(${marker} AS TIMESTAMP)`;
  };
  const literal = (value: unknown, type: SchemaColumn["valueType"]): string => {
    if (type === "string" || type === "uuid") {
      if (typeof value !== "string" || value.length > 4096 || (type === "uuid" && !UUID.test(value))) {
        throw new AudienceCompileError(`Expected a warehouse ${type} literal.`);
      }
      return bind(value, "string");
    }
    if (type === "timestamp") return timestamp(value);
    if (type === "number" && typeof value === "number" && Number.isFinite(value)) return bind(value, "number");
    if (type === "integer" && typeof value === "number" && Number.isSafeInteger(value)) return bind(value, "integer");
    if (type === "boolean" && typeof value === "boolean") return bind(value, "boolean");
    throw new AudienceCompileError(`Expected a warehouse ${type} literal.`);
  };
  const filter = (expression: string, op: FilterOp, value: unknown, type: SchemaColumn["valueType"]) => {
    if (!isPortableFilterOp(op)) throw new AudienceCompileError(`Operator "${op}" is not supported in warehouse mode.`);
    if (op === "exists" || op === "not_exists") return `${expression} IS ${op === "exists" ? "NOT " : ""}NULL`;
    if (op === "in" || op === "not_in") {
      if (!Array.isArray(value) || value.length === 0) throw new AudienceCompileError("Expected a nonempty warehouse value list.");
      const list = value.map((item) => literal(item, type)).join(", ");
      return `${expression}${op === "not_in" ? " NOT" : ""} IN (${list})`;
    }
    if (op === "contains") {
      if (type !== "string") throw new AudienceCompileError("Contains requires a string column.");
      const marker = literal(value, type);
      if (kind === "snowflake") return `POSITION(LOWER(${marker}), LOWER(${expression})) > 0`;
      const fn = kind === "bigquery" ? "STRPOS" : "INSTR";
      return `${fn}(LOWER(${expression}), LOWER(${marker})) > 0`;
    }
    return `${expression} ${COMPARISONS[op]} ${literal(value, type)}`;
  };
  const sameWorkspace = (source: string, target: string) => `${col(source, "workspace_id")} = ${col(target, "workspace_id")}`;
  const workspace = bind(ir.workspaceId, "string");
  let aliases = 0;
  const nextAlias = () => `r${++aliases}`;

  type Scope = { alias: string; joins: string[] };

  const joinAggregate = (
    scope: Scope, child: Scope, query: {
      from: string;
      groupKey: string;
      parentKey: string;
      count: string;
      where: readonly string[];
    },
  ): string => {
    const aggregate = nextAlias();
    const tenant = col(child.alias, "workspace_id");
    const groupKey = graphIdentifier(kind, "member_key");
    const count = graphIdentifier(kind, "matching_rows");
    const result = `SELECT ${tenant}, ${query.groupKey} AS ${groupKey}, ${query.count} AS ${count}` +
      ` FROM ${query.from}${child.joins.join("")} WHERE ${[`${tenant} = ${workspace}`, ...query.where].join(" AND ")}` +
      ` GROUP BY ${tenant}, ${query.groupKey}`;
    scope.joins.push(` LEFT JOIN (${result}) ${aggregate} ON ${sameWorkspace(aggregate, scope.alias)} AND ${aggregate}.${groupKey} = ${col(scope.alias, query.parentKey)}`);
    return `COALESCE(${aggregate}.${count}, 0)`;
  };

  const visit = (node: AudienceCondition, modelName: string, scope: Scope): string => {
    const { alias } = scope;
    switch (node.kind) {
      case "group": {
        const joined = node.children.map((child) => `(${visit(child, modelName, scope)})`).join(node.op === "and" ? " AND " : " OR ");
        return node.negated ? `NOT (${joined})` : joined;
      }
      case "property": {
        const column = field(modelName, node.property);
        return filter(col(alias, node.property), node.op, node.value, column.valueType);
      }
      case "trait": {
        if (modelName !== parentName) throw new AudienceCompileError("Warehouse traits require the parent model.");
        const model = allowedModel(graph, modelName);
        const trait = graph.traits && Object.hasOwn(graph.traits, node.trait) ? graph.traits[node.trait] : undefined;
        const direct = Object.hasOwn(model.columns, node.trait) ? model.columns[node.trait] : undefined;
        if (!trait && !direct) throw new AudienceCompileError("Warehouse trait is not registered in the Data Graph.");
        if (direct) field(modelName, node.trait);
        for (const use of uses) {
          const verdict = evaluateTraitAccess(graph, modelName, node.trait, use);
          if (!verdict.allowed) throw new AudienceCompileError(verdict.reason ?? "Warehouse trait blocked by its privacy classification.");
        }
        const type = (trait ?? direct)!.valueType;
        if (type === "jsonb" || (trait && direct && trait.valueType !== direct.valueType)) {
          throw new AudienceCompileError("Warehouse traits require a consistent scalar type.");
        }
        return filter(col(alias, node.trait), node.op, node.value, type);
      }
      case "relation": {
        const relation = allowedModel(graph, modelName).relations?.find((candidate) => candidate.name === node.relation);
        if (!relation) throw new AudienceCompileError("Warehouse relation is not registered in the Data Graph.");
        const targetName = relation.targetModel;
        const target = allowedModel(graph, targetName);
        field(modelName, relation.parentKey);
        field(targetName, relation.foreignKey);
        const child: Scope = { alias: nextAlias(), joins: [] };
        let from = `${table(target)} ${child.alias}`;
        let groupKey = col(child.alias, relation.foreignKey);
        let count = "COUNT(*)";
        if (relation.cardinality === "many_to_many") {
          const through = relation.through;
          if (!through) throw new AudienceCompileError("Warehouse relation is missing a Data Graph junction.");
          field(through.model, through.targetKey);
          field(through.model, through.sourceKey);
          field(targetName, target.primaryKey);
          const junction = nextAlias();
          from += ` JOIN ${table(allowedModel(graph, through.model))} ${junction} ON ${sameWorkspace(child.alias, junction)} AND ${col(child.alias, relation.foreignKey)} = ${col(junction, through.targetKey)}`;
          groupKey = col(junction, through.sourceKey);
          count = `COUNT(DISTINCT ${col(child.alias, target.primaryKey)})`;
        }
        const where = node.where ? [`(${visit(node.where, targetName, child)})`] : [];
        const matches = joinAggregate(scope, child, { from, groupKey, parentKey: relation.parentKey, count, where });
        const comparison = node.quantifier.op === "at_least" ? ">=" : node.quantifier.op === "at_most" ? "<=" : "=";
        return `${matches} ${comparison} ${bind(node.quantifier.count, "integer")}`;
      }
      case "event": {
        if (modelName !== parentName) throw new AudienceCompileError("Warehouse events require the parent model.");
        if ((node.aggregate ?? "count") !== "count") throw new AudienceCompileError("Warehouse events support only count.");
        const event = allowedModel(graph, "events");
        field("events", "profile_id");
        field("events", "event_name");
        const eventAlias = nextAlias();
        const aliases = options.aliases?.eventAliases;
        const names = [node.eventName, ...(aliases && Object.hasOwn(aliases, node.eventName) ? aliases[node.eventName] ?? [] : [])];
        const naming = `${col(eventAlias, "event_name")} IN (${[...new Set(names)].map((name) => literal(name, "string")).join(", ")})`;
        const restrictions = [naming];
        if (node.window.kind !== "all_time") {
          field("events", "effective_at");
          const end = node.window.kind === "between" ? node.window.endIso : options.nowIso ?? new Date().toISOString();
          const endTime = Date.parse(end);
          if (!Number.isFinite(endTime)) throw new AudienceCompileError("Invalid warehouse event window.");
          const start = node.window.kind === "between" ? node.window.startIso : new Date(endTime - node.window.days * 86_400_000).toISOString();
          if (Date.parse(start) > endTime) throw new AudienceCompileError("Invalid warehouse event window.");
          restrictions.push(`${col(eventAlias, "effective_at")} BETWEEN ${timestamp(start)} AND ${timestamp(end)}`);
        }
        for (const predicate of node.propertyFilters ?? []) {
          const properties = graph.eventProperties;
          const column = properties && Object.hasOwn(properties, predicate.key) ? properties[predicate.key] : undefined;
          if (!column || column.valueType === "jsonb") throw new AudienceCompileError("A scalar event property must be registered in the Data Graph.");
          for (const use of uses) {
            const verdict = evaluateEventPropertyAccess(graph, predicate.key, use);
            if (!verdict.allowed) throw new AudienceCompileError(verdict.reason ?? "Warehouse event property blocked by its privacy classification.");
          }
          restrictions.push(filter(col(eventAlias, predicate.key), predicate.op, predicate.value, column.valueType));
        }
        const matches = joinAggregate(scope, { alias: eventAlias, joins: [] }, {
          from: `${table(event)} ${eventAlias}`, groupKey: col(eventAlias, "profile_id"), parentKey: parent.primaryKey,
          count: "COUNT(*)", where: restrictions,
        });
        return `${matches} ${node.quantifier.op} ${bind(node.quantifier.value, "integer")}`;
      }
      default:
        throw new AudienceCompileError(`Audience condition "${node.kind}" is not supported in warehouse mode.`);
    }
  };

  const identity = field(parentName, parent.primaryKey);
  if (identity.valueType !== "uuid" && identity.valueType !== "string") {
    throw new AudienceCompileError("Warehouse audience requires an opaque textual identity.");
  }
  const profile = col("p", parent.primaryKey);
  const parentScope: Scope = { alias: "p", joins: [] };
  const filterSql = visit(ir.root, parentName, parentScope);
  let sql = `SELECT DISTINCT ${profile} AS ${graphIdentifier(kind, "profile_id")} FROM ${table(parent)} p${parentScope.joins.join("")}` +
    ` WHERE ${col("p", "workspace_id")} = ${workspace} AND ${profile} IS NOT NULL AND (${filterSql})`;
  let ordered = parameters;
  // SQL API v2 uses positional bindings. Resolve in SQL order after flattening joined scopes.
  if (kind === "snowflake") {
    ordered = [];
    sql = sql.replace(/:p([1-9][0-9]*)\b/g, (_marker, index: string) => {
      ordered.push({ ...parameters[Number(index) - 1]!, name: `p${ordered.length + 1}` });
      return "?";
    });
    if (ordered.length > 1024) throw new AudienceCompileError("Warehouse audience exceeds the parameter limit.");
  }
  return {
    dialect: kind,
    tier: EXTERNAL_WAREHOUSE_CAPABILITIES.tier,
    sql,
    parameters: ordered,
    params: ordered.map(({ value }) => value),
    portabilityTier: classifyPortabilityTier(ir),
    guardrails: ["warehouse workspace binding", "Data Graph identifier and privacy validation", "provider parameter bindings"],
  };
}
