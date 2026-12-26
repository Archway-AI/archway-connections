// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from "node:util";
import {
  DATA_GRAPH_IDENTIFIER,
  dataGraphModelSchema,
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
  evaluateColumnAccess,
  evaluateEventPropertyAccess,
  evaluateTraitAccess,
  SCORE_KEYS,
} from "@archwayai/connections-cdp";
import type { ColumnAccessContext, SchemaColumn, SchemaGraph, SchemaModel, SchemaRelation } from "@archwayai/connections-cdp";
import { EventName } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { currentRlsScope, runWithWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { inTransaction, nowOf } from "../deps.ts";
import type { Deps } from "../deps.ts";
import { invalidateTraitAudiences } from "./audience-plan.ts";
import { loadDataGraph, materializerLockKey } from "./data-graph.ts";
import { invalidateProfileDecisionCache } from "./decision-api.ts";

const windows = { "7d": 7, "30d": 30, "90d": 90, "365d": 365, lifetime: null };
const comparisons = { eq: sql`=`, neq: sql`<>`, gt: sql`>`, gte: sql`>=`, lt: sql`<`, lte: sql`<=` };
const scalar = z.union([z.string().max(1024).refine((value) => !value.includes("\0")), z.number(), z.boolean()]);
const identifier = z.string().regex(DATA_GRAPH_IDENTIFIER).refine((key) => !["__proto__", "constructor", "prototype"].includes(key));
const propertyPath = z.string().max(74).refine((path) => identifier.safeParse(path.replace(/^properties\./, "")).success);
const filter = z.strictObject({
  field: propertyPath,
  op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "exists", "not_exists"]),
  value: scalar.optional(),
});
export const TraitDefinitionSchema = z.strictObject({
  key: identifier,
  name: z.string().trim().min(1).max(128).refine((value) => !value.includes("\0")),
  source_kind: z.enum(["events", "data_graph"]),
  event_name: EventName.nullish(),
  entity_name: identifier.nullish(),
  property_path: propertyPath.nullish(),
  aggregation: z.enum(["count", "sum", "avg", "min", "max", "first", "last", "most_frequent", "exists"]),
  window: z.enum(["7d", "30d", "90d", "365d", "lifetime"]),
  filter_json: z.strictObject({ conditions: z.array(filter).max(20).optional() }).default({}),
  enabled: z.boolean().default(true),
});
const StoredTraitDefinitionSchema = z.object(TraitDefinitionSchema.shape);
const positiveYear = (timestamp: string) => !timestamp.startsWith("0000-");
const utcTimestamp = z.iso.datetime().refine(positiveYear);
const filterTimestamp = z.iso.datetime({ offset: true }).refine((timestamp) =>
  positiveYear(timestamp) && /(?:Z|[+-](?:0[0-9]|1[0-5]):[0-5][0-9])$/.test(timestamp));
const ComputeOptionsSchema = z.strictObject({
  asOf: utcTimestamp.optional(),
  profileIds: z.array(z.guid().toLowerCase()).min(1).max(1000).transform(ids => [...new Set(ids)]).optional(),
});
const reservedKeys = new Set([
  ...Object.keys(DEFAULT_COMMERCE_SCHEMA_GRAPH.traits ?? {}),
  ...Object.keys(DEFAULT_COMMERCE_SCHEMA_GRAPH.models.customers!.columns),
  ...SCORE_KEYS,
]);

type TraitDefinition = z.output<typeof TraitDefinitionSchema>;
type TraitRow = TraitDefinition & { id: string; updated_at: Date };
type GraphSnapshot = Awaited<ReturnType<typeof loadDataGraph>>;
type ValueType = SchemaColumn["valueType"];
type Field = { type: ValueType; expression: SQL };
type RelationPath = readonly SchemaRelation[];

export class TraitDefinitionError extends Error {}

function getField(fields: SchemaModel["columns"] | undefined, key: string) {
  return fields && Object.hasOwn(fields, key) ? fields[key] : undefined;
}

function isNumber(type: ValueType) {
  return type === "integer" || type === "number";
}

const pgTypes = {
  boolean: sql`boolean`, integer: sql`numeric`, number: sql`numeric`, string: sql`text`,
  timestamp: sql`timestamptz`, uuid: sql`uuid`, jsonb: sql`jsonb`,
};

function jsonScalar(json: SQL, key: string, type: ValueType): SQL {
  const raw = sql`(${json} -> ${key}::text)`;
  const text = sql`(${json} ->> ${key}::text)`;
  if (isNumber(type)) {
    const number = sql`CASE WHEN jsonb_typeof(${raw}) = 'number' THEN ${text}::numeric END`;
    return type === "number" ? number : sql`CASE WHEN (${number}) = trunc(${number}) THEN (${number}) END`;
  }
  if (type === "boolean") return sql`CASE WHEN jsonb_typeof(${raw}) = 'boolean' THEN ${text}::boolean END`;
  if (type === "uuid") return sql`CASE WHEN pg_input_is_valid(${text}, 'uuid') THEN ${text}::uuid END`;
  if (type === "timestamp") {
    // Canonical timestamps have an explicit offset. Relative PostgreSQL timestamps are unsuitable input.
    return sql`CASE WHEN ${text} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
      AND pg_input_is_valid(${text}, 'timestamptz') THEN ${text}::timestamptz END`;
  }
  return sql`(CASE WHEN jsonb_typeof(${raw}) = 'string' THEN ${text} END) COLLATE "C"`;
}

function modelTable(model: SchemaModel): SQL {
  const namespace = dataGraphModelSchema(model);
  if (!namespace) throw new TraitDefinitionError("The related model has no supported PostgreSQL storage.");
  return sql`${sql.identifier(namespace)}.${sql.identifier(model.tableName)}`;
}

function onlyRelationPath(graph: SchemaGraph, target: string): RelationPath {
  const memo = new Map<string, RelationPath[]>();
  function pathsFrom(model: string): RelationPath[] {
    if (model === target) return [[]];
    const cached = memo.get(model);
    if (cached) return cached;
    const found: RelationPath[] = [];
    for (const relation of graph.models[model]?.relations ?? []) {
      for (const rest of pathsFrom(relation.targetModel)) {
        found.push([relation, ...rest]);
        if (found.length === 2) break;
      }
      if (found.length === 2) break;
    }
    memo.set(model, found);
    return found;
  }
  const paths = pathsFrom(graph.parentModel);
  if (paths.length !== 1) throw new TraitDefinitionError("The related entity must have one path from the profile model.");
  return paths[0]!;
}

function buildFilter(field: Field, predicate: z.output<typeof filter>): SQL {
  const { op, value } = predicate;
  if (op === "exists" || op === "not_exists") {
    if (value !== undefined) throw new TraitDefinitionError("Existence filters take no value.");
    return op === "exists" ? sql`(${field.expression}) IS NOT NULL` : sql`(${field.expression}) IS NULL`;
  }
  const valid =
    field.type === "number" ? typeof value === "number" :
    field.type === "integer" ? typeof value === "number" && Number.isSafeInteger(value) :
    field.type === "boolean" ? typeof value === "boolean" :
    field.type === "timestamp" ? filterTimestamp.safeParse(value).success :
    field.type === "uuid" ? z.guid().safeParse(value).success : typeof value === "string";
  if (!valid || (field.type === "boolean" && op !== "eq" && op !== "neq")) {
    throw new TraitDefinitionError("The filter operator or value does not match the field type.");
  }
  return sql`(${field.expression}) ${comparisons[op]} ${value}::${pgTypes[field.type]}`;
}

export function buildSource(snapshot: GraphSnapshot, def: TraitDefinition, cutoff: string) {
  const { graph, isDefault } = snapshot;
  const parent = graph.models[graph.parentModel]!;
  if (reservedKeys.has(def.key) || getField(parent.columns, def.key)) {
    throw new TraitDefinitionError("The computed trait key is reserved.");
  }
  if (!isDefault && !getField(graph.traits, def.key)) {
    throw new TraitDefinitionError("Declare the resulting trait in the workspace Data Graph.");
  }
  const internalUses = ["segmentation", "personalization"] as const;
  const contexts: ColumnAccessContext[] = [...internalUses];
  if (!isDefault) {
    const allowed = (use: ColumnAccessContext) => evaluateTraitAccess(graph, graph.parentModel, def.key, use).allowed;
    if (!internalUses.every(allowed)) throw new TraitDefinitionError("The result requires segmentation and personalization access.");
    for (const use of ["external_destination", "warehouse_export"] as const) {
      if (allowed(use)) contexts.push(use);
    }
  }

  function column(model: SchemaModel, alias: SQL, key: string): Field {
    const field = getField(model.columns, key);
    if (!field || field.valueType === "jsonb" ||
        contexts.some((use) => !evaluateColumnAccess(graph, model.name, key, use).allowed)) {
      throw new TraitDefinitionError("A source field is missing, is not scalar, or lacks the result's Data Graph permissions.");
    }
    if (model.kind === "parent" && key !== model.primaryKey) {
      return { type: field.valueType, expression: jsonScalar(sql`${alias}.attributes`, key, field.valueType) };
    }
    const raw = sql`${alias}.${sql.identifier(key)}`;
    const expression = isNumber(field.valueType)
      ? sql`CASE WHEN ${raw}::text NOT IN ('NaN', 'Infinity', '-Infinity') THEN ${raw}::numeric END`
      : field.valueType === "string" ? sql`${raw}::text COLLATE "C"` : raw;
    return { type: field.valueType, expression };
  }

  const joins: SQL[] = [];
  const predicates: SQL[] = [];
  const p = sql`p`;
  let alias: SQL;
  let model: SchemaModel;
  let fieldOf: (field: string) => Field;
  let time: Field | undefined;
  if (def.source_kind === "events") {
    if (!def.event_name || def.entity_name) {
      throw new TraitDefinitionError("An event trait requires an event name.");
    }
    if (!graph.models.events || dataGraphModelSchema(graph.models.events) !== "public") {
      throw new TraitDefinitionError("The Data Graph has no canonical event model.");
    }
    model = graph.models.events;
    alias = sql`e`;
    const subject = column(model, alias, "profile_id");
    const eventName = column(model, alias, "event_name");
    time = column(model, alias, "effective_at");
    joins.push(sql`JOIN public.cdp_events e ON e.workspace_id = p.workspace_id AND ${subject.expression} = p.profile_id`);
    predicates.push(sql`${eventName.expression} = ${def.event_name}`);
    fieldOf = (path) => {
      const key = path.replace(/^properties\./, "");
      const field = getField(graph.eventProperties, key);
      if (!field || field.valueType === "jsonb" || contexts.some((use) => !evaluateEventPropertyAccess(graph, key, use).allowed)) {
        throw new TraitDefinitionError("An event property is missing, is not scalar, or lacks the result's Data Graph permissions.");
      }
      return { type: field.valueType, expression: jsonScalar(sql`e.properties`, key, field.valueType) };
    };
  } else {
    if (!def.entity_name || def.event_name || !Object.hasOwn(graph.models, def.entity_name)) {
      throw new TraitDefinitionError("A Data Graph trait requires a registered related entity.");
    }
    const target = graph.models[def.entity_name]!;
    if (target.kind === "parent" || target.kind === "event") {
      throw new TraitDefinitionError("The entity must be a related or general model.");
    }
    model = parent;
    alias = p;
    for (const [index, relation] of onlyRelationPath(graph, target.name).entries()) {
      const next = graph.models[relation.targetModel]!;
      const child = sql`${sql.identifier(`r${index}`)}`;
      const sourceKey = column(model, alias, relation.parentKey);
      const targetKey = column(next, child, relation.foreignKey);
      if (relation.through) {
        const through = graph.models[relation.through.model]!;
        const junction = sql`${sql.identifier(`j${index}`)}`;
        const source = column(through, junction, relation.through.sourceKey);
        const destination = column(through, junction, relation.through.targetKey);
        joins.push(sql`JOIN ${modelTable(through)} ${junction} ON ${junction}.workspace_id = p.workspace_id
          AND ${source.expression} = ${sourceKey.expression}
          JOIN ${modelTable(next)} ${child} ON ${child}.workspace_id = p.workspace_id
          AND ${targetKey.expression} = ${destination.expression}`);
      } else {
        joins.push(sql`JOIN ${modelTable(next)} ${child} ON ${child}.workspace_id = p.workspace_id
          AND ${targetKey.expression} = ${sourceKey.expression}`);
      }
      model = next;
      alias = child;
    }
    fieldOf = (field) => column(model, alias, field);
    const timeKey = ["effective_at", "created_at"].find((key) => getField(model.columns, key)?.valueType === "timestamp");
    if (timeKey) time = fieldOf(timeKey);
  }

  const { aggregation } = def;
  const days = windows[def.window];
  if (time) {
    predicates.push(sql`${time.expression} <= ${cutoff}::timestamptz`);
    if (days !== null) predicates.push(sql`${time.expression} >= ${cutoff}::timestamptz - make_interval(hours => ${days * 24})`);
  } else if (days !== null || aggregation === "first" || aggregation === "last") {
    throw new TraitDefinitionError("Rolling windows and first/last require an effective_at or created_at timestamp.");
  }

  const property = def.property_path ? fieldOf(def.property_path) : undefined;
  if (!property && aggregation !== "count" && aggregation !== "exists") {
    throw new TraitDefinitionError("The aggregation requires a scalar property.");
  }
  if ((aggregation === "sum" || aggregation === "avg") && (!property || !isNumber(property.type))) {
    throw new TraitDefinitionError("Sum and average require a numeric property.");
  }
  if ((aggregation === "min" || aggregation === "max") && property && ["uuid", "boolean"].includes(property.type)) {
    throw new TraitDefinitionError("Minimum and maximum require a numeric, text, or timestamp property.");
  }
  const resultType = aggregation === "exists" ? "boolean" : aggregation === "count" ? "integer"
    : aggregation === "avg" ? "number" : property?.type;
  if (!isDefault) {
    const declaredType = getField(graph.traits, def.key)!.valueType;
    if (declaredType !== resultType && !(declaredType === "number" && resultType === "integer")) {
      throw new TraitDefinitionError("The aggregate type does not match the declared trait type.");
    }
  }
  for (const condition of def.filter_json.conditions ?? []) {
    predicates.push(buildFilter(fieldOf(condition.field), condition));
  }

  const id = column(model, alias, model.primaryKey);
  predicates.push(sql`(${id.expression}) IS NOT NULL`);
  return sql`SELECT ${def.source_kind === "data_graph" ? sql`DISTINCT` : sql.empty()}
      p.profile_id, ${id.expression} AS source_id, ${time?.expression ?? sql`NULL::timestamptz`} AS observed_at,
      ${property?.expression ?? sql`true`} AS value
    FROM eligible p ${sql.join(joins, sql` `)}
    WHERE ${sql.join(predicates, sql` AND `)}`;
}

const aggregateByGroup = {
  count: sql`to_jsonb(count(r.value))`, exists: sql`to_jsonb(count(r.value) > 0)`,
  sum: sql`to_jsonb(sum(r.value))`, avg: sql`to_jsonb(avg(r.value))`,
  min: sql`to_jsonb(min(r.value))`, max: sql`to_jsonb(max(r.value))`,
};

function aggregate(aggregation: TraitDefinition["aggregation"]): SQL {
  switch (aggregation) {
    case "first":
    case "last": {
      const direction = aggregation === "first" ? sql`ASC` : sql`DESC`;
      return sql`SELECT DISTINCT ON (profile_id) profile_id, to_jsonb(value) AS value_json
        FROM source_rows WHERE value IS NOT NULL
        ORDER BY profile_id, observed_at ${direction}, source_id ${direction}, value ${direction}`;
    }
    case "most_frequent":
      return sql`SELECT DISTINCT ON (profile_id) profile_id, to_jsonb(value) AS value_json
        FROM source_rows WHERE value IS NOT NULL
        GROUP BY profile_id, value ORDER BY profile_id, count(*) DESC, value ASC`;
    default:
      return sql`SELECT p.profile_id, ${aggregateByGroup[aggregation]} AS value_json
        FROM eligible p LEFT JOIN source_rows r USING (profile_id) GROUP BY p.profile_id`;
  }
}

async function persistTrait(
  db: Db, workspaceId: string, def: TraitDefinition, source: SQL, cutoff: string, computedAt: string,
  profileIds?: string[],
) {
  // Apply the same selection to stale values, including profiles no longer eligible.
  const selected = profileIds ? sql`AND profile_id = ANY(${sql.param(profileIds)}::uuid[])` : sql.empty();
  const result = await db.execute<{ count: number }>(sql`
    WITH eligible AS MATERIALIZED (
      SELECT p.profile_id, p.workspace_id, p.attributes
      FROM cdp_profiles p
      WHERE p.workspace_id = ${workspaceId}::uuid AND p.suppressed_at IS NULL AND p.created_at <= ${cutoff}::timestamptz ${selected}
      ORDER BY p.profile_id
      FOR NO KEY UPDATE OF p
    ), source_rows AS (
      ${source}
    ), computed AS MATERIALIZED (
      ${aggregate(def.aggregation)}
    ), results AS MATERIALIZED (
      SELECT profile_id, value_json FROM computed WHERE value_json IS NOT NULL
    ), upserted AS (
      INSERT INTO cdp_profile_computed_traits (workspace_id, profile_id, trait_key, value_json, computed_at)
      SELECT ${workspaceId}::uuid, profile_id, ${def.key}, value_json, ${computedAt}::timestamptz FROM results
      ON CONFLICT (workspace_id, profile_id, trait_key) DO UPDATE
        SET value_json = excluded.value_json, computed_at = excluded.computed_at
      RETURNING profile_id, value_json
    ), pruned AS (
      DELETE FROM cdp_profile_computed_traits t
      WHERE t.workspace_id = ${workspaceId}::uuid AND t.trait_key = ${def.key} ${selected}
        AND NOT EXISTS (SELECT 1 FROM results r WHERE r.profile_id = t.profile_id)
    ), cache_values AS (
      SELECT profile_id, value_json FROM upserted
      UNION ALL
      SELECT p.profile_id, NULL::jsonb FROM cdp_profiles p
      WHERE p.workspace_id = ${workspaceId}::uuid AND p.traits_cache ? ${def.key} ${selected}
        AND NOT EXISTS (SELECT 1 FROM results r WHERE r.profile_id = p.profile_id)
    ), cached AS (
      UPDATE cdp_profiles p
      SET traits_cache = CASE WHEN v.value_json IS NULL THEN p.traits_cache - ${def.key}::text
        ELSE p.traits_cache || jsonb_build_object(${def.key}::text, v.value_json) END
      FROM cache_values v
      WHERE p.workspace_id = ${workspaceId}::uuid AND p.profile_id = v.profile_id
    )
    SELECT count(*)::int AS count FROM upserted
  `);
  return result.rows[0]!.count;
}

async function setTraitReady(db: Db, workspaceId: string, key: string, ready: boolean) {
  await db.execute(sql`
    INSERT INTO cdp_managed_trait_keys (workspace_id, key, ready) VALUES (${workspaceId}::uuid, ${key}, ${ready})
    ON CONFLICT (workspace_id, key) DO UPDATE SET ready = excluded.ready
    WHERE cdp_managed_trait_keys.ready IS DISTINCT FROM excluded.ready
  `);
}

export async function invalidateTrait(db: Db, workspaceId: string, key: string, now: string) {
  const run = async () => {
    await setTraitReady(db, workspaceId, key, false);
    await db.execute(sql`
      WITH deleted AS (
        DELETE FROM cdp_profile_computed_traits WHERE workspace_id = ${workspaceId}::uuid AND trait_key = ${key}
      )
      UPDATE cdp_profiles
      SET traits_cache = traits_cache - ${key}::text
      WHERE workspace_id = ${workspaceId}::uuid AND traits_cache ? ${key}
    `);
    await invalidateTraitAudiences(db, workspaceId, key, now);
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

const traitColumns = sql`id, key, name, source_kind, event_name, entity_name, property_path, aggregation, "window", filter_json, enabled, updated_at`;

async function withTraitLock<T>(deps: Deps, workspaceId: string, work: (db: Db) => Promise<T>) {
  const result = await runWithWorkspaceScope(workspaceId, () => inTransaction(deps, async ({ db }) => {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(workspaceId)}, 0))`);
    await db.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
    return work(db);
  }));
  // Changing a trait can revoke direct and dependent memberships in the same transaction.
  invalidateProfileDecisionCache(workspaceId, { settle: false });
  return result;
}

export async function upsertTrait(
  deps: Deps,
  workspaceId: string,
  def: TraitDefinition,
  options: { readonly allowDisabledUncompiled?: boolean } = {},
) {
  return withTraitLock(deps, workspaceId, async (db) => {
    const now = nowOf(deps).toISOString();
    if (def.enabled || !options.allowDisabledUncompiled) {
      buildSource(await loadDataGraph(db, workspaceId, false), def, now);
    }
    const existing = await db.execute<TraitRow>(sql`
      SELECT ${traitColumns} FROM cdp_computed_traits WHERE workspace_id = ${workspaceId}::uuid AND key = ${def.key}
    `);
    const saved = await db.execute<TraitRow>(sql`
      INSERT INTO cdp_computed_traits (workspace_id, key, name, source_kind, event_name, entity_name, property_path,
        aggregation, "window", filter_json, enabled)
      VALUES (${workspaceId}::uuid, ${def.key}, ${def.name}, ${def.source_kind}, ${def.event_name ?? null},
        ${def.entity_name ?? null}, ${def.property_path ?? null}, ${def.aggregation}, ${def.window},
        ${JSON.stringify(def.filter_json)}::jsonb, ${def.enabled})
      ON CONFLICT (workspace_id, key) DO UPDATE SET name = excluded.name, source_kind = excluded.source_kind,
        event_name = excluded.event_name, entity_name = excluded.entity_name, property_path = excluded.property_path,
        aggregation = excluded.aggregation, "window" = excluded."window", filter_json = excluded.filter_json,
        enabled = excluded.enabled, updated_at = now()
      RETURNING ${traitColumns}
    `);
    const previous = existing.rows[0];
    const trait = saved.rows[0]!;
    if (!previous ||
      previous.source_kind !== trait.source_kind || previous.entity_name !== trait.entity_name ||
      previous.event_name !== trait.event_name || previous.property_path !== trait.property_path ||
      previous.aggregation !== trait.aggregation || previous.window !== trait.window || previous.enabled !== trait.enabled ||
      !isDeepStrictEqual(previous.filter_json, trait.filter_json)
    ) {
      await invalidateTrait(db, workspaceId, def.key, now);
    }
    return trait;
  });
}

async function computeTraits(deps: Deps, workspaceId: string, options: z.output<typeof ComputeOptionsSchema>) {
  const { asOf, profileIds } = options;
  return withTraitLock(deps, workspaceId, async (db) => {
    const computedAt = nowOf(deps).toISOString();
    const cutoff = asOf ?? computedAt;
    const snapshot = await loadDataGraph(db, workspaceId, false);
    const defs = await db.execute<TraitRow & { ready: boolean | null }>(sql`
      SELECT ${traitColumns}, ready FROM cdp_computed_traits
      LEFT JOIN cdp_managed_trait_keys USING (workspace_id, key)
      WHERE workspace_id = ${workspaceId}::uuid ORDER BY key
    `);
    let persisted = 0;
    const skipped: string[] = [];
    const requiresFullRefresh: string[] = [];
    for (const row of defs.rows) {
      if (!row.enabled) continue;
      const parsed = StoredTraitDefinitionSchema.safeParse(row);
      let source: SQL;
      try {
        if (!parsed.success) throw new TraitDefinitionError("The stored definition is invalid.");
        source = buildSource(snapshot, parsed.data, cutoff);
      } catch (err) {
        if (!(err instanceof TraitDefinitionError)) throw err;
        if (!reservedKeys.has(row.key)) await invalidateTrait(db, workspaceId, row.key, computedAt);
        skipped.push(row.key);
        continue;
      }
      if (profileIds && !row.ready) {
        skipped.push(row.key);
        requiresFullRefresh.push(row.key);
        continue;
      }
      persisted += await persistTrait(db, workspaceId, row, source, cutoff, computedAt, profileIds);
      if (!profileIds) await setTraitReady(db, workspaceId, row.key, true);
    }
    const result = { computed_at: computedAt, as_of: cutoff, persisted, skipped };
    return profileIds ? { ...result, requires_full_refresh: requiresFullRefresh } : result;
  });
}

export function mountTraitRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
): void {
  admin.get("/workspaces/:ws/cdp/traits", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const traits = await deps.db.execute<TraitRow>(sql`
      SELECT ${traitColumns} FROM cdp_computed_traits WHERE workspace_id = ${w.id}::uuid ORDER BY key
    `);
    return c.json({ traits: traits.rows });
  });

  admin.post("/workspaces/:ws/cdp/traits", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const parsed = TraitDefinitionSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_trait_definition" }, 400);
    try {
      return c.json({ trait: await upsertTrait(deps, w.id, parsed.data) });
    } catch (err) {
      if (err instanceof TraitDefinitionError) return c.json({ error: "invalid_trait_definition", detail: err.message }, 400);
      throw err;
    }
  });

  admin.delete("/workspaces/:ws/cdp/traits/:key", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const key = c.req.param("key");
    if (!identifier.safeParse(key).success || reservedKeys.has(key)) return c.json({ error: "invalid_trait_key" }, 400);
    const deleted = await withTraitLock(deps, w.id, async (db) => {
      const result = await db.execute<{ key: string }>(sql`
        DELETE FROM cdp_computed_traits WHERE workspace_id = ${w.id}::uuid AND key = ${key} RETURNING key
      `);
      if (!result.rows.length) return false;
      await invalidateTrait(db, w.id, key, nowOf(deps).toISOString());
      return true;
    });
    return deleted ? c.json({ deleted: true }) : c.json({ error: "not_found" }, 404);
  });

  admin.post("/workspaces/:ws/cdp/traits/compute", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const raw = await c.req.text();
    let json: unknown;
    try {
      json = raw.length ? JSON.parse(raw) : {};
    } catch {
      return c.json({ error: "invalid_trait_compute_options" }, 400);
    }
    const parsed = ComputeOptionsSchema.safeParse(json);
    if (!parsed.success) return c.json({ error: "invalid_trait_compute_options" }, 400);
    return c.json(await computeTraits(deps, w.id, parsed.data));
  });
}
