import { isDeepStrictEqual } from "node:util";
import {
  AudienceCompileError,
  dataGraphModelSchema,
  DataGraphSchema,
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
  SCORE_KEYS,
} from "@archwayai/connections-cdp";
import type { SchemaColumn, SchemaGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { currentRlsScope, runWithWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";

type DataGraphRow = { version: number; graph_json: unknown };

// The built-in graph can be saved verbatim. Only upgrade exact copies of the
// previous default, so a merchant-defined graph never gains an undeclared field.
const previousDefault = structuredClone(DEFAULT_COMMERCE_SCHEMA_GRAPH);
Reflect.deleteProperty(previousDefault.models.customers!.columns, "preferred_language");
Reflect.deleteProperty(previousDefault.models.customers!.columns, "language");

export function validateDataGraph(raw: unknown) {
  if (isDeepStrictEqual(raw, DEFAULT_COMMERCE_SCHEMA_GRAPH) || isDeepStrictEqual(raw, previousDefault)) {
    return { success: true as const, graph: DEFAULT_COMMERCE_SCHEMA_GRAPH, isDefault: true };
  }
  const parsed = DataGraphSchema.safeParse(raw);
  return parsed.success
    ? { success: true as const, graph: parsed.data, isDefault: false }
    : { success: false as const, issues: parsed.error.issues };
}

export function readDataGraphRow(row: DataGraphRow | undefined): { graph: SchemaGraph; version: number; isDefault: boolean } {
  if (!row) return { graph: DEFAULT_COMMERCE_SCHEMA_GRAPH, version: 0, isDefault: true };
  const validated = validateDataGraph(row.graph_json);
  if (!validated.success) throw new AudienceCompileError("Stored Data Graph is invalid.");
  return { graph: validated.graph, version: row.version, isDefault: validated.isDefault };
}

type ManagedTrait = {
  key: string; ready: boolean; source_kind: string | null; entity_name: string | null;
  aggregation: string | null; property_path: string | null;
};

function derivedGraph(snapshot: ReturnType<typeof readDataGraphRow>, managed: ManagedTrait[]) {
  const { graph } = snapshot;
  const traits: Record<string, SchemaColumn> = { ...graph.traits };
  if (!snapshot.isDefault) {
    const parentFields = graph.models[graph.parentModel]?.columns ?? {};
    for (const { key: name, ready } of managed) {
      if (ready) continue;
      const field = Object.hasOwn(traits, name) ? traits[name]
        : Object.hasOwn(parentFields, name) ? parentFields[name] : undefined;
      if (field) traits[name] = { ...field, privacy: "blocked" };
    }
    return { ...snapshot, graph: { ...graph, traits } };
  }

  for (const name of SCORE_KEYS) {
    const valueType = name === "rfm_segment" || name === "engagement_status" ? "string"
      : name === "send_time_distribution" ? "jsonb" : "number";
    traits[name] = { name, valueType, privacy: "sync_blocked" };
  }
  for (const { key: name, ready, aggregation, source_kind, entity_name, property_path } of managed) {
    if (!ready || !aggregation) continue;
    const fields = source_kind === "events" ? graph.eventProperties : graph.models[entity_name ?? ""]?.columns;
    const property = property_path?.split(".").at(-1);
    const valueType = aggregation === "exists" ? "boolean" : ["count", "sum", "avg"].includes(aggregation)
      ? "number" : property && fields?.[property]?.valueType;
    if (valueType) traits[name] = { name, valueType, privacy: "sync_blocked" };
  }
  return { ...snapshot, graph: { ...graph, traits } };
}

type DataGraphBundleRow = {
  graph_row: DataGraphRow | null;
  managed: ManagedTrait[] | null;
};

const DATA_GRAPH_BUNDLE_SQL = `
  SELECT w.workspace_id,
    (SELECT jsonb_build_object('version', version, 'graph_json', graph_json)
     FROM cdp_data_graphs WHERE workspace_id = w.workspace_id LIMIT 1) AS graph_row,
    coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'key', m.key,
        'ready', coalesce(m.ready AND d.enabled, false),
        'source_kind', d.source_kind,
        'entity_name', d.entity_name,
        'aggregation', d.aggregation,
        'property_path', d.property_path
      ))
      FROM cdp_managed_trait_keys m
      LEFT JOIN cdp_computed_traits d USING (workspace_id, key)
      WHERE m.workspace_id = w.workspace_id
    ), '[]'::jsonb) AS managed
  FROM unnest($1::uuid[]) AS w(workspace_id)`;

type GraphClient = { query: <T>(text: string, values?: readonly unknown[]) => Promise<{ rows: T[] }> };

export async function loadDataGraphBundles(client: GraphClient, workspaceIds: string[]) {
  const result = await client.query<DataGraphBundleRow & { workspace_id: string }>(DATA_GRAPH_BUNDLE_SQL, [workspaceIds]);
  return result.rows;
}

export function readDataGraphBundle(row: DataGraphBundleRow | undefined) {
  return derivedGraph(readDataGraphRow(row?.graph_row ?? undefined), row?.managed ?? []);
}

export async function loadDataGraph(db: Db, workspaceId: string, includeDerived = true) {
  const run = async () => {
    if (!includeDerived) {
      const result = await db.execute<DataGraphRow>(sql`
        SELECT version, graph_json FROM cdp_data_graphs WHERE workspace_id = ${workspaceId}::uuid
      `);
      return readDataGraphRow(result.rows[0]);
    }
    const result = await db.execute<DataGraphBundleRow>(sql`
      SELECT
        (SELECT jsonb_build_object('version', version, 'graph_json', graph_json)
         FROM cdp_data_graphs WHERE workspace_id = ${workspaceId}::uuid LIMIT 1) AS graph_row,
        coalesce((
          SELECT jsonb_agg(jsonb_build_object(
            'key', m.key,
            'ready', coalesce(m.ready AND d.enabled, false),
            'source_kind', d.source_kind,
            'entity_name', d.entity_name,
            'aggregation', d.aggregation,
            'property_path', d.property_path
          ))
          FROM cdp_managed_trait_keys m
          LEFT JOIN cdp_computed_traits d USING (workspace_id, key)
          WHERE m.workspace_id = ${workspaceId}::uuid
        ), '[]'::jsonb) AS managed
    `);
    return readDataGraphBundle(result.rows[0]);
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

export async function loadDataGraphSnapshot(client: GraphClient, workspaceId: string) {
  const rows = await loadDataGraphBundles(client, [workspaceId]);
  return readDataGraphBundle(rows[0]);
}

export function materializerLockKey(workspaceId: string): string {
  return `cdp:materialize:${workspaceId.toLowerCase()}`;
}

const catalogTypes = {
  string: ["text", "varchar", "bpchar"],
  number: ["numeric", "float4", "float8", "int2", "int4", "int8"],
  integer: ["int2", "int4", "int8"],
  boolean: ["bool"],
  timestamp: ["timestamp", "timestamptz"],
  jsonb: ["jsonb"],
  uuid: ["uuid"],
};

/** Resolve workspace-scoped relations against the trusted PostgreSQL namespaces and actual column types. */
export async function validateDataGraphStorage(db: Db, graph: SchemaGraph): Promise<boolean> {
  const models = Object.values(graph.models).filter((model) => model.kind !== "parent");
  if (models.length === 0) return true;
  const result = await db.execute<{ schema_name: string; table_name: string; column_name: string; type_name: string }>(sql`
    SELECT n.nspname AS schema_name, c.relname AS table_name, a.attname AS column_name, t.typname AS type_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace
    WHERE n.nspname IN ('public', 'cdp_related') AND tn.nspname = 'pg_catalog'
      AND c.relkind IN ('r', 'p', 'v', 'm') AND a.attnum > 0 AND NOT a.attisdropped
      AND c.relname = ANY(${sql.param(models.map((model) => model.tableName))}::text[])
  `);
  const actual = new Map(result.rows.map((r) => [`${r.schema_name}.${r.table_name}.${r.column_name}`, r.type_name]));
  return models.every((model) => {
    const namespace = dataGraphModelSchema(model);
    const table = `${namespace}.${model.tableName}`;
    return namespace !== undefined && actual.get(`${table}.workspace_id`) === "uuid" &&
      Object.entries(model.columns).every(([column, field]) => catalogTypes[field.valueType].includes(actual.get(`${table}.${column}`) ?? ""));
  });
}
