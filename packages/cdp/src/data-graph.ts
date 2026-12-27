import { z } from "zod";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH } from "./privacy-firewall.ts";
import type { SchemaGraph, SchemaModel } from "./privacy-firewall.ts";

export const DATA_GRAPH_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
export const DATA_GRAPH_USES = ["segmentation", "personalization", "warehouse_export", "external_destination"] as const;
export const DATA_GRAPH_SENSITIVITIES = ["public", "internal", "pii", "secret"] as const;

const PERSON_MODEL_NAMES = new Set(["customers", "person", "users"]);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_RELATIONS = /^(?:pg_|cdp_|privacy_|workspaces$|events$|sources$|destinations$|journeys$|journey_|in_app_|consent_|tracking_plan)/;
const identifier = z.string().regex(DATA_GRAPH_IDENTIFIER).refine((key) => !RESERVED_KEYS.has(key));
const valueType = z.enum(["string", "number", "integer", "boolean", "timestamp", "jsonb", "uuid"]);
const allowedUses = z.array(z.enum(DATA_GRAPH_USES)).max(DATA_GRAPH_USES.length).refine((uses) => new Set(uses).size === uses.length);

const fieldSchema = z.strictObject({
  name: identifier,
  valueType,
  privacy: z.enum(["approved", "redacted", "sync_only", "sync_blocked", "blocked"]).optional(),
  sensitivity: z.enum(DATA_GRAPH_SENSITIVITIES),
  allowed_uses: allowedUses.optional(),
  allowedUses: allowedUses.optional(),
  description: z.string().max(1000).optional(),
}).transform(({ allowedUses: camel, allowed_uses: snake, ...field }, ctx) => {
  const uses = snake ?? camel;
  if (!uses || (snake && camel)) {
    ctx.addIssue({ code: "custom", message: "Provide one allowed_uses list for each field." });
    return z.NEVER;
  }
  return { ...field, allowed_uses: uses };
});

const fields = z.record(identifier, fieldSchema).refine((entries) => Object.keys(entries).length <= 128);
const cardinalities = {
  "1:1": "one_to_one", "1:N": "one_to_many", "N:1": "many_to_one", "N:M": "many_to_many",
  one_to_one: "one_to_one", one_to_many: "one_to_many", many_to_one: "many_to_one", many_to_many: "many_to_many",
} as const;

const modelSchema = z.strictObject({
  name: identifier,
  kind: z.enum(["parent", "related", "event", "general"]),
  tableName: identifier,
  primaryKey: identifier,
  isGeneralModel: z.boolean().optional(),
  columns: fields,
  relations: z.array(z.strictObject({
    name: identifier, targetModel: identifier, foreignKey: identifier, parentKey: identifier,
    cardinality: z.enum(Object.keys(cardinalities) as (keyof typeof cardinalities)[]).transform((cardinality) => cardinalities[cardinality]),
    through: z.strictObject({ model: identifier, sourceKey: identifier, targetKey: identifier }).optional(),
  })).max(16).optional(),
});

/** Builtin models expose only the existing graph's columns. Operator-provisioned models live in cdp_related. */
export function dataGraphModelSchema(model: SchemaModel): "public" | "cdp_related" | undefined {
  if (model.name === "events" && model.tableName !== "cdp_events") return undefined;
  if (model.tableName === "cdp_profiles") {
    return model.kind === "parent" && PERSON_MODEL_NAMES.has(model.name) && model.primaryKey === "profile_id" ? "public" : undefined;
  }
  for (const name of ["orders", "events", "catalog"]) {
    const builtin = DEFAULT_COMMERCE_SCHEMA_GRAPH.models[name]!;
    if (model.tableName === builtin.tableName) {
      return model.name === name && model.kind === builtin.kind && model.primaryKey === builtin.primaryKey &&
        Object.entries(model.columns).every(([key, field]) => Object.hasOwn(builtin.columns, key) && field.valueType === builtin.columns[key]!.valueType)
        ? "public" : undefined;
    }
  }
  return model.kind !== "parent" && model.kind !== "event" && !RESERVED_RELATIONS.test(model.tableName) ? "cdp_related" : undefined;
}

export function isGovernedDataGraph(graph: SchemaGraph): boolean {
  return graph.models[graph.parentModel]?.columns.profile_id?.sensitivity !== undefined;
}

export function audienceParentModel(graph: SchemaGraph, name: string): string {
  return PERSON_MODEL_NAMES.has(name) && PERSON_MODEL_NAMES.has(graph.parentModel) ? graph.parentModel : name;
}

const matchingJoinKey = (model: SchemaModel, key: string, other: SchemaModel | undefined, otherKey: string) => {
  const type = Object.hasOwn(model.columns, key) ? model.columns[key]?.valueType : undefined;
  return Boolean(type && type !== "jsonb" && other && Object.hasOwn(other.columns, otherKey) && other.columns[otherKey]?.valueType === type);
};

export const DataGraphSchema = z.strictObject({
  parentModel: identifier,
  models: z.record(identifier, modelSchema).refine((models) => Object.keys(models).length <= 32),
  traits: fields.optional(),
  eventProperties: fields.optional(),
}).superRefine((graph, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const models = new Map(Object.entries(graph.models));
  if (models.get(graph.parentModel)?.kind !== "parent") issue(["parentModel"], "A person model is required as the graph root.");

  const checkFieldNames = (entries: z.output<typeof fields>, path: string[]) => {
    for (const [key, field] of Object.entries(entries)) {
      if (key !== field.name) issue([...path, key], "Field name must match its record key.");
    }
  };
  checkFieldNames(graph.traits ?? {}, ["traits"]);
  checkFieldNames(graph.eventProperties ?? {}, ["eventProperties"]);

  const tables = new Set<string>();
  for (const [key, model] of models) {
    const path = ["models", key];
    if (model.name !== key || (model.kind === "parent" && key !== graph.parentModel) || !dataGraphModelSchema(model)) {
      issue(path, "Invalid model name, kind, or storage table.");
    }
    if (tables.has(model.tableName)) issue([...path, "tableName"], "Each storage table must have a single model and privacy policy.");
    tables.add(model.tableName);
    if (!Object.hasOwn(model.columns, model.primaryKey) || model.columns[model.primaryKey]?.valueType === "jsonb" ||
      (model.kind === "parent" && model.columns.profile_id?.valueType !== "uuid")) {
      issue([...path, "primaryKey"], "Primary key must reference a scalar field with a compatible type.");
    }
    checkFieldNames(model.columns, [...path, "columns"]);
    const seen = new Set<string>();
    model.relations?.forEach((relation, index) => {
      const edgePath = [...path, "relations", index];
      const target = models.get(relation.targetModel);
      if (seen.has(relation.name) || !target || target.kind === "parent") {
        issue(edgePath, "Duplicate relation name or invalid target model.");
      }
      seen.add(relation.name);
      const through = relation.through;
      if (relation.cardinality === "many_to_many" && through) {
        const junction = models.get(through.model);
        if (!junction || junction.kind !== "related" ||
          !matchingJoinKey(model, relation.parentKey, junction, through.sourceKey) ||
          !target || !matchingJoinKey(target, relation.foreignKey, junction, through.targetKey)) {
          issue(edgePath, "Many-to-many relations require compatible source and target junction keys.");
        }
      } else if (relation.cardinality === "many_to_many" || through || !matchingJoinKey(model, relation.parentKey, target, relation.foreignKey)) {
        issue(edgePath, "Relation must reference compatible fields and use a junction only for many-to-many joins.");
      }
    });
  }

  const active = new Set<string>();
  const heights = new Map<string, number>();
  const height = (key: string): number => {
    if (active.has(key)) return Infinity;
    if (heights.has(key)) return heights.get(key)!;
    active.add(key);
    let max = 0;
    for (const edge of models.get(key)?.relations ?? []) {
      max = Math.max(max, 1 + height(edge.targetModel));
      if (edge.through) max = Math.max(max, 1 + height(edge.through.model));
    }
    active.delete(key);
    heights.set(key, max);
    return max;
  };
  if ([...models.keys()].some((key) => height(key) > 8)) issue(["models"], "Relations must be acyclic and at most 8 hops deep.");
});
