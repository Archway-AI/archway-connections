import { z } from "zod";
import {
  assertAudienceIrBounds, AudienceCompileError, AudienceIRSchema, classifyPortabilityTier, isPortableFilterOp, MAX_EXCLUDE_AUDIENCE_IDS,
} from "./audience-ir.ts";
import type { AudienceCondition, CompileAudienceOptions, FilterOp, WarehouseCapabilities } from "./audience-ir.ts";
import { audienceParentModel, DATA_GRAPH_IDENTIFIER } from "./data-graph.ts";
import { evaluateColumnAccess, evaluateEventPropertyAccess, evaluateTraitAccess } from "./privacy-firewall.ts";
import type { ColumnAccessContext, SchemaColumn, SchemaGraph, SchemaModel } from "./privacy-firewall.ts";

export const EXTERNAL_WAREHOUSE_KINDS = ["bigquery", "snowflake", "databricks"] as const;
export type ExternalWarehouseKind = typeof EXTERNAL_WAREHOUSE_KINDS[number];

/** Every dialect `compileWarehouseAudience` emits. Redshift is compiled natively, not rewritten from Snowflake. */
export const WAREHOUSE_AUDIENCE_DIALECTS = [...EXTERNAL_WAREHOUSE_KINDS, "redshift"] as const;
export type WarehouseAudienceDialect = typeof WAREHOUSE_AUDIENCE_DIALECTS[number];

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
  /** (workspace_id, audience_id, profile_id, status) in the same namespace. Required by `excludeAudienceIds`. */
  readonly audienceMembershipsTable?: string;
  /** (workspace_id, profile_id, channel, purpose, status, source, effective_at). Required by `consent` conditions. */
  readonly consentLedgerTable?: string;
  /** (workspace_id, profile_id, scope, effective_at). Required by `consent` conditions and `reconcileConsentWithdrawals`. */
  readonly consentWithdrawalsTable?: string;
}

/** Exclusion and consent tables a driver binds beside the Data Graph tables. An unset table keeps its options fail-closed. */
export type WarehouseAudienceTables = Omit<WarehouseBinding, "namespace">;

export type WarehouseAudienceOptions = Pick<
  CompileAudienceOptions,
  "context" | "nowIso" | "aliases" | "holdout" | "excludeAudienceIds" | "audienceMemberships" | "reconcileConsentWithdrawals"
>;

const HOLDOUT_BUCKET_COUNT = 10_000;

type DialectSql = {
  readonly quote: (identifier: string) => string;
  readonly marker: (name: string) => string;
  readonly table: (namespace: string, schema: string, table: string) => string;
  readonly timestamp: (marker: string) => string;
  readonly contains: (column: string, needle: string) => string;
  /** Unsigned 32-bit big-endian prefix of SHA-256(salt || ':' || id) mod 10,000: the same bucket as Postgres, ClickHouse and JS. */
  readonly bucket: (salt: string, id: string) => string;
};

const backtick = (identifier: string) => `\`${identifier}\``;
const doubleQuote = (identifier: string) => `"${identifier}"`;
const named = (prefix: string) => (name: string) => `${prefix}${name}`;
const dotted = (quote: (identifier: string) => string) => (...parts: string[]) => parts.map(quote).join(".");

const DIALECTS: Readonly<Record<WarehouseAudienceDialect, DialectSql>> = {
  bigquery: {
    quote: backtick, marker: named("@"), table: (...parts) => backtick(parts.join(".")),
    timestamp: (marker) => `CAST(${marker} AS TIMESTAMP)`,
    contains: (column, needle) => `STRPOS(LOWER(${column}), LOWER(${needle})) > 0`,
    bucket: (salt, id) => `MOD(CAST(CONCAT('0x', SUBSTR(TO_HEX(SHA256(CONCAT(${salt}, ':', CAST(${id} AS STRING)))), 1, 8)) AS INT64), 10000)`,
  },
  snowflake: {
    // Named here, then rewritten to positional `?` in SQL order once the statement is complete.
    quote: doubleQuote, marker: named(":"), table: dotted(doubleQuote),
    timestamp: (marker) => `TO_TIMESTAMP_TZ(${marker})`,
    contains: (column, needle) => `POSITION(LOWER(${needle}), LOWER(${column})) > 0`,
    bucket: (salt, id) => `MOD(TO_NUMBER(SUBSTR(SHA2(CONCAT(${salt}, ':', CAST(${id} AS VARCHAR)), 256), 1, 8), 'XXXXXXXX'), 10000)`,
  },
  databricks: {
    quote: backtick, marker: named(":"), table: dotted(backtick),
    timestamp: (marker) => `CAST(${marker} AS TIMESTAMP)`,
    contains: (column, needle) => `INSTR(LOWER(${column}), LOWER(${needle})) > 0`,
    // CONV returns a string; the BIGINT cast keeps MOD numeric under ANSI mode.
    bucket: (salt, id) => `MOD(CAST(CONV(SUBSTR(SHA2(CONCAT(${salt}, ':', CAST(${id} AS STRING)), 256), 1, 8), 16, 10) AS BIGINT), 10000)`,
  },
  redshift: {
    quote: doubleQuote, marker: named(":"), table: dotted(doubleQuote),
    timestamp: (marker) => `CAST(${marker} AS TIMESTAMPTZ)`,
    contains: (column, needle) => `STRPOS(LOWER(${column}), LOWER(${needle})) > 0`,
    // Redshift CONCAT takes exactly two arguments.
    bucket: (salt, id) => `MOD(STRTOL(SUBSTRING(SHA2(CONCAT(${salt}, CONCAT(':', CAST(${id} AS VARCHAR))), 256), 1, 8), 16), 10000)`,
  },
};

const COMPARISONS = { eq: "=", neq: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;
const NAMESPACE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const GCP_PROJECT_IDENTIFIER = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const AUDIENCE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const timestampSchema = z.iso.datetime({ offset: true });

/** The ledger `source` of web cookie consent rows. Keep in step with audience-ir.ts and the server's consent-channels.ts. */
const COOKIE_CONSENT_SOURCE = "v1_consent";
const MESSAGING_CONSENT_CHANNELS: ReadonlySet<string> = new Set(["email", "sms", "push", "whatsapp"]);
const GRANTED = "subscribed";

type ParsedOptions = {
  readonly excludeAudienceIds: readonly string[];
  readonly holdout?: { readonly bps: number; readonly salt: string; readonly arm: "treatment" | "holdout" };
  readonly memberStatuses: readonly string[];
  readonly reconcileConsentWithdrawals: boolean;
};

function parseOptions(options: WarehouseAudienceOptions): ParsedOptions {
  const { excludeAudienceIds = [], holdout, audienceMemberships, reconcileConsentWithdrawals } = options;
  if (!Array.isArray(excludeAudienceIds) || excludeAudienceIds.length > MAX_EXCLUDE_AUDIENCE_IDS) {
    throw new AudienceCompileError(`excludeAudienceIds exceeds maximum of ${MAX_EXCLUDE_AUDIENCE_IDS}.`);
  }
  if (audienceMemberships !== undefined && audienceMemberships !== "published" && audienceMemberships !== "rebuilding") {
    throw new AudienceCompileError("audienceMemberships must be \"published\" or \"rebuilding\".");
  }
  if (reconcileConsentWithdrawals !== undefined && typeof reconcileConsentWithdrawals !== "boolean") {
    throw new AudienceCompileError("reconcileConsentWithdrawals must be a boolean.");
  }
  const ids = excludeAudienceIds.map((id: unknown) => {
    if (typeof id !== "string" || !AUDIENCE_ID.test(id)) throw new AudienceCompileError("excludeAudienceIds holds an invalid audience id.");
    return audienceMemberships ? id.toLowerCase() : id;
  });
  let parsedHoldout: ParsedOptions["holdout"];
  if (holdout !== undefined) {
    const { pct, salt, arm } = holdout;
    if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw new AudienceCompileError("holdout.pct must be a finite number between 0 and 100.");
    }
    if (typeof salt !== "string" || salt.length === 0 || salt.length > 128) {
      throw new AudienceCompileError("holdout.salt must be a non-empty string up to 128 characters.");
    }
    if (arm !== "treatment" && arm !== "holdout") throw new AudienceCompileError("holdout.arm must be \"treatment\" or \"holdout\".");
    parsedHoldout = { bps: Math.round(pct * 100), salt, arm };
  }
  return {
    excludeAudienceIds: [...new Set(ids)],
    ...(parsedHoldout ? { holdout: parsedHoldout } : {}),
    // While dependencies rebuild, a profile in either the published or the staged membership stays excluded.
    memberStatuses: audienceMemberships === "rebuilding" ? ["member", "rebuilding"] : ["member"],
    reconcileConsentWithdrawals: reconcileConsentWithdrawals === true,
  };
}

function allowedModel(graph: SchemaGraph, modelName: string): SchemaModel {
  const model = Object.hasOwn(graph.models, modelName) ? graph.models[modelName] : undefined;
  if (!model) throw new AudienceCompileError("Model is not registered in the Data Graph.");
  return model;
}

export function compileWarehouseAudience<K extends WarehouseAudienceDialect>(
  kind: K, raw: unknown, graph: SchemaGraph, binding: WarehouseBinding, options: WarehouseAudienceOptions = {},
) {
  if (!WAREHOUSE_AUDIENCE_DIALECTS.includes(kind)) throw new AudienceCompileError("Unsupported warehouse audience dialect.");
  const dialect = DIALECTS[kind];
  assertAudienceIrBounds(raw);
  const parsed = AudienceIRSchema.safeParse(raw);
  if (!parsed.success) throw new AudienceCompileError("Invalid Warehouse AudienceIR.");
  const ir = parsed.data;
  if (!UUID.test(ir.workspaceId)) throw new AudienceCompileError("Warehouse audience requires a workspace UUID.");
  const extras = parseOptions(options);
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
  for (const name of [binding.audienceMembershipsTable, binding.consentLedgerTable, binding.consentWithdrawalsTable]) {
    if (name !== undefined && (typeof name !== "string" || !DATA_GRAPH_IDENTIFIER.test(name))) {
      throw new AudienceCompileError("Invalid warehouse table binding.");
    }
  }

  const context = options.context ?? "segmentation";
  const uses: ColumnAccessContext[] = ["segmentation", "warehouse_export"];
  if (!uses.includes(context)) uses.push(context);

  const graphIdentifier = (identifier: string) => {
    if (!DATA_GRAPH_IDENTIFIER.test(identifier)) throw new AudienceCompileError("Invalid Data Graph identifier.");
    return dialect.quote(identifier);
  };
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
  const col = (alias: string, name: string) => `${alias}.${graphIdentifier(name)}`;
  const tableName = (name: string) => {
    graphIdentifier(name);
    return dialect.table(namespace, schema, name);
  };
  const table = (model: SchemaModel) => tableName(model.tableName);

  const parameters: WarehouseParameter[] = [];
  const bind = (value: WarehouseParameter["value"], type: WarehouseParameter["type"]) => {
    if (parameters.length >= 1024) throw new AudienceCompileError("Warehouse audience exceeds the parameter limit.");
    const name = `p${parameters.length + 1}`;
    parameters.push({ name, type, value });
    return dialect.marker(name);
  };
  const timestamp = (value: unknown) => {
    if (!timestampSchema.safeParse(value).success) throw new AudienceCompileError("Expected an ISO timestamp.");
    return dialect.timestamp(bind(value as string, "string"));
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
      return dialect.contains(expression, literal(value, type));
    }
    return `${expression} ${COMPARISONS[op]} ${literal(value, type)}`;
  };
  const sameWorkspace = (source: string, target: string) => `${col(source, "workspace_id")} = ${col(target, "workspace_id")}`;
  const workspace = bind(ir.workspaceId, "string");
  const nowIso = options.nowIso ?? new Date().toISOString();
  let aliases = 0;
  const nextAlias = () => `r${++aliases}`;

  type Scope = { alias: string; joins: string[] };

  /** LEFT JOINs one row per member key of `columns` aggregates; returns the joined alias. Workspace-scoped on both sides. */
  const joinGrouped = (
    scope: Scope, child: Scope, query: {
      from: string;
      groupKey: string;
      parentKey: string;
      columns: readonly (readonly [name: string, expression: string])[];
      where: readonly string[];
    },
  ): string => {
    const aggregate = nextAlias();
    const tenant = col(child.alias, "workspace_id");
    const memberKey = graphIdentifier("member_key");
    const selected = query.columns.map(([name, expression]) => `, ${expression} AS ${graphIdentifier(name)}`).join("");
    const result = `SELECT ${tenant}, ${query.groupKey} AS ${memberKey}${selected}` +
      ` FROM ${query.from}${child.joins.join("")} WHERE ${[`${tenant} = ${workspace}`, ...query.where].join(" AND ")}` +
      ` GROUP BY ${tenant}, ${query.groupKey}`;
    scope.joins.push(` LEFT JOIN (${result}) ${aggregate} ON ${sameWorkspace(aggregate, scope.alias)} AND ${aggregate}.${memberKey} = ${query.parentKey}`);
    return aggregate;
  };

  const joinAggregate = (
    scope: Scope, child: Scope, query: { from: string; groupKey: string; parentKey: string; count: string; where: readonly string[] },
  ): string => {
    const aggregate = joinGrouped(scope, child, {
      from: query.from, groupKey: query.groupKey, parentKey: col(scope.alias, query.parentKey),
      columns: [["matching_rows", query.count]], where: query.where,
    });
    return `COALESCE(${col(aggregate, "matching_rows")}, 0)`;
  };

  const boundTable = (name: string | undefined, message: string) => {
    if (name === undefined) throw new AudienceCompileError(message);
    return tableName(name);
  };

  /**
   * Latest withdrawal per profile up to `now`. `analytics_withdrawn_at` counts full withdrawals (denied, unknown);
   * `marketing_withdrawn_at` also counts a downgrade to analytics-only consent.
   */
  const joinWithdrawals = (scope: Scope, profileKey: string, now: string): string => {
    const withdrawals = boundTable(binding.consentWithdrawalsTable, "Consent withdrawal reconciliation requires a consentWithdrawalsTable binding.");
    const w = nextAlias();
    const scopeColumn = col(w, "scope");
    const at = col(w, "effective_at");
    return joinGrouped(scope, { alias: w, joins: [] }, {
      from: `${withdrawals} ${w}`, groupKey: col(w, "profile_id"), parentKey: profileKey,
      columns: [
        ["marketing_withdrawn_at", `MAX(CASE WHEN ${scopeColumn} IN ('denied', 'unknown', 'analytics') THEN ${at} END)`],
        ["analytics_withdrawn_at", `MAX(CASE WHEN ${scopeColumn} IN ('denied', 'unknown') THEN ${at} END)`],
      ],
      where: [`${at} <= ${now}`, `${scopeColumn} IN ('denied', 'unknown', 'analytics')`],
    });
  };

  const consent = (node: Extract<AudienceCondition, { kind: "consent" }>, scope: Scope): string => {
    const unbound = "Consent conditions are not supported in warehouse mode without consentLedgerTable and consentWithdrawalsTable bindings.";
    if (binding.consentWithdrawalsTable === undefined) throw new AudienceCompileError(unbound);
    const ledger = boundTable(binding.consentLedgerTable, unbound);
    const now = timestamp(nowIso);
    const c = nextAlias();
    const latest: Scope = { alias: nextAlias(), joins: [] };
    const messaging = MESSAGING_CONSENT_CHANNELS.has(node.channel);
    const restrictions = [
      `${col(c, "workspace_id")} = ${workspace}`, `${col(c, "channel")} = ${bind(node.channel, "string")}`,
      ...(node.purpose === undefined ? [] : [`${col(c, "purpose")} = ${bind(node.purpose, "string")}`]),
      `${col(c, "effective_at")} <= ${now}`,
      // On a messaging channel a cookie row that is not a grant cannot hide an explicit row (same rule as Postgres).
      ...(messaging ? [`(${col(c, "source")} <> '${COOKIE_CONSENT_SOURCE}' OR ${col(c, "status")} = '${GRANTED}')`] : []),
    ];
    const kept = ["workspace_id", "profile_id", "purpose", "status", "source", "effective_at"].map((name) => col(c, name)).join(", ");
    const ranked = `SELECT ${kept}, ROW_NUMBER() OVER (PARTITION BY ${col(c, "workspace_id")}, ${col(c, "profile_id")}, ${col(c, "purpose")}` +
      ` ORDER BY ${col(c, "effective_at")} DESC) AS ${graphIdentifier("consent_rank")} FROM ${ledger} ${c} WHERE ${restrictions.join(" AND ")}`;
    const where = [`${col(latest.alias, "consent_rank")} = 1`, `${col(latest.alias, "status")} = ${bind(node.status, "string")}`];
    if (node.status === GRANTED) {
      const w = joinWithdrawals(latest, col(latest.alias, "profile_id"), now);
      const grantedAt = col(latest.alias, "effective_at");
      const analytics = `(${col(w, "analytics_withdrawn_at")} IS NULL OR ${col(w, "analytics_withdrawn_at")} <= ${grantedAt})`;
      const marketing = `(${col(w, "marketing_withdrawn_at")} IS NULL OR ${col(w, "marketing_withdrawn_at")} < ${grantedAt})`;
      const purpose = col(latest.alias, "purpose");
      let guard = node.purpose === "analytics" || (node.purpose === undefined && node.channel === "analytics") ? analytics
        : node.purpose !== undefined ? marketing
          : `((${purpose} = 'analytics' AND ${analytics}) OR (COALESCE(${purpose}, '') <> 'analytics' AND ${marketing}))`;
      // A cookie withdrawal ends only a messaging grant that cookie consent wrote; an explicit opt-in stands.
      if (messaging) guard = `(${col(latest.alias, "source")} <> '${COOKIE_CONSENT_SOURCE}' OR ${guard})`;
      where.push(guard);
    }
    const matches = joinAggregate(scope, latest, {
      from: `(${ranked}) ${latest.alias}`, groupKey: col(latest.alias, "profile_id"), parentKey: parent.primaryKey,
      count: "COUNT(*)", where,
    });
    return `${matches} > 0`;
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
        const eventAliases = options.aliases?.eventAliases;
        const names = [node.eventName, ...(eventAliases && Object.hasOwn(eventAliases, node.eventName) ? eventAliases[node.eventName] ?? [] : [])];
        const naming = `${col(eventAlias, "event_name")} IN (${[...new Set(names)].map((name) => literal(name, "string")).join(", ")})`;
        const restrictions = [naming];
        if (node.window.kind !== "all_time") {
          field("events", "effective_at");
          const end = node.window.kind === "between" ? node.window.endIso : nowIso;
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
      case "consent": {
        if (modelName !== parentName) throw new AudienceCompileError("Warehouse consent requires the parent model.");
        return consent(node, scope);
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
  const predicates = [`${col("p", "workspace_id")} = ${workspace}`, `${profile} IS NOT NULL`, `(${visit(ir.root, parentName, parentScope)})`];
  const guardrails = ["warehouse workspace binding", "Data Graph identifier and privacy validation", "provider parameter bindings"];

  if (extras.excludeAudienceIds.length > 0) {
    const memberships = boundTable(binding.audienceMembershipsTable, "excludeAudienceIds requires an audienceMembershipsTable binding.");
    const ex = nextAlias();
    const ids = extras.excludeAudienceIds.map((id) => bind(id, "string")).join(", ");
    const statuses = extras.memberStatuses.map((status) => `'${status}'`).join(", ");
    predicates.push(`NOT EXISTS (SELECT 1 FROM ${memberships} ${ex} WHERE ${sameWorkspace(ex, "p")} AND ${col(ex, "profile_id")} = ${profile}` +
      ` AND ${col(ex, "audience_id")} IN (${ids}) AND ${col(ex, "status")} IN (${statuses}))`);
    guardrails.push("audience exclusion anti-join");
  }

  if (extras.reconcileConsentWithdrawals) {
    const now = timestamp(nowIso);
    const w = joinWithdrawals(parentScope, profile, now);
    const withdrawn = col(w, "analytics_withdrawn_at");
    if (binding.consentLedgerTable === undefined) {
      predicates.push(`${withdrawn} IS NULL`);
    } else {
      const g = nextAlias();
      const granted = joinGrouped(parentScope, { alias: g, joins: [] }, {
        from: `${tableName(binding.consentLedgerTable)} ${g}`, groupKey: col(g, "profile_id"), parentKey: profile,
        columns: [["granted_at", `MAX(${col(g, "effective_at")})`]],
        where: [`${col(g, "effective_at")} <= ${now}`, `${col(g, "status")} = '${GRANTED}'`],
      });
      predicates.push(`(${withdrawn} IS NULL OR ${col(granted, "granted_at")} > ${withdrawn})`);
    }
    guardrails.push("consent withdrawal reconciliation");
  }

  if (extras.holdout) {
    const { bps, salt, arm } = extras.holdout;
    const holdAll = bps >= HOLDOUT_BUCKET_COUNT;
    if (bps <= 0 || holdAll) {
      predicates.push((arm === "holdout") === holdAll ? "1 = 1" : "1 = 0");
    } else {
      const bucket = dialect.bucket(bind(salt, "string"), profile);
      predicates.push(`${bucket} ${arm === "holdout" ? "<" : ">="} ${bind(bps, "integer")}`);
    }
    guardrails.push("deterministic SHA-256 holdout");
  }

  let sql = `SELECT DISTINCT ${profile} AS ${graphIdentifier("profile_id")} FROM ${table(parent)} p${parentScope.joins.join("")}` +
    ` WHERE ${predicates.join(" AND ")}`;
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
    guardrails,
  };
}
