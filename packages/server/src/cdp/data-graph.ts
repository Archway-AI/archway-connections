import { isDeepStrictEqual } from "node:util";
import {
  AudienceCompileError,
  dataGraphModelSchema,
  DataGraphSchema,
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
} from "@archwayai/connections-cdp";
import type { SchemaGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";

type DataGraphRow = { version: number; graph_json: unknown };

export function validateDataGraph(raw: unknown) {
  if (isDeepStrictEqual(raw, DEFAULT_COMMERCE_SCHEMA_GRAPH)) {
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

export async function loadDataGraph(db: Db, workspaceId: string) {
  const result = await db.execute<DataGraphRow>(sql`
    SELECT version, graph_json FROM cdp_data_graphs WHERE workspace_id = ${workspaceId}::uuid
  `);
  return readDataGraphRow(result.rows[0]);
}

export async function loadDataGraphSnapshot(
  client: { query: <T>(text: string, values?: readonly unknown[]) => Promise<{ rows: T[] }> },
  workspaceId: string,
) {
  const result = await client.query<DataGraphRow>("SELECT version, graph_json FROM cdp_data_graphs WHERE workspace_id = $1::uuid", [workspaceId]);
  return readDataGraphRow(result.rows[0]);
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
