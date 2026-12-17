import { assertAudienceIrBounds, AudienceCompileError, AudienceIRSchema, PostgresWarehouseDriver } from "@archwayai/connections-cdp";
import type { AudienceCondition, AudienceIR, CompiledSql, SchemaGraph } from "@archwayai/connections-cdp";

import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";

function collectAudienceRefs(node: AudienceCondition, out: Set<string>, traits?: Set<string>): void {
  if (node.kind === "trait") traits?.add(node.trait);
  if (node.kind === "audience_ref") {
    out.add(node.audienceId.toLowerCase());
    return;
  }
  if (node.kind === "group") {
    for (const child of node.children) collectAudienceRefs(child, out, traits);
  } else if (node.kind === "relation" && node.where) {
    collectAudienceRefs(node.where, out, traits);
  }
}

export type SavedAudienceRow = { audience_id: string; name: string; ir_json: unknown };

interface ParsedAudienceRow {
  readonly audienceId: string;
  readonly name: string;
  readonly ir: AudienceIR;
}

export function topoSortAudiences(rows: readonly ParsedAudienceRow[]): ParsedAudienceRow[] {
  const byId = new Map<string, ParsedAudienceRow>();
  const orderIdx = new Map<string, number>();
  rows.forEach((r, i) => {
    const id = r.audienceId.toLowerCase();
    byId.set(id, r);
    orderIdx.set(id, i);
  });

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [id] of byId) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const [id, row] of byId) {
    const refs = new Set<string>();
    collectAudienceRefs(row.ir.root, refs);
    for (const ref of refs) {
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      dependents.get(ref)?.push(id);
    }
  }

  const ready: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) ready.push(id);
  }
  ready.sort((a, b) => (orderIdx.get(a) ?? 0) - (orderIdx.get(b) ?? 0));

  const sorted: ParsedAudienceRow[] = [];
  while (ready.length > 0) {
    const cur = ready.shift()!;
    sorted.push(byId.get(cur)!);
    for (const dep of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(dep) ?? 1) - 1;
      inDegree.set(dep, nextDeg);
      if (nextDeg === 0) {
        ready.push(dep);
        ready.sort((a, b) => (orderIdx.get(a) ?? 0) - (orderIdx.get(b) ?? 0));
      }
    }
  }
  return sorted;
}

/** A refused, missing or cyclic dependency makes its entire dependent definition unavailable. */
export function planWorkspaceAudiences(
  rows: SavedAudienceRow[],
  graph: SchemaGraph,
  workspaceId: string,
  nowIso: string,
  context: "internal_personalization" | "external_sync" = "internal_personalization",
) {
  const driver = new PostgresWarehouseDriver();
  const compiledById = new Map<string, CompiledSql>();
  const parsedRows: ParsedAudienceRow[] = [];
  for (const row of rows) {
    try {
      assertAudienceIrBounds(row.ir_json);
      const parsed = AudienceIRSchema.safeParse(row.ir_json);
      if (!parsed.success) continue;
      const compiled = driver.compileAudience({ ...parsed.data, workspaceId }, graph, {
        context,
        nowIso,
        reconcileConsentWithdrawals: true,
        audienceMemberships: "rebuilding",
        omitOrderBy: true,
      });
      compiledById.set(row.audience_id, compiled);
      parsedRows.push({ audienceId: row.audience_id, name: row.name, ir: parsed.data });
    } catch (err) {
      if (!(err instanceof AudienceCompileError)) throw err;
    }
  }
  const ordered = topoSortAudiences(parsedRows);
  const planned = ordered.map(({ audienceId, name }) => ({ audienceId, name, compiled: compiledById.get(audienceId) }));
  const usable = new Set(ordered.map((row) => row.audienceId));
  for (const row of rows) {
    if (!usable.has(row.audience_id)) planned.push({ audienceId: row.audience_id, name: row.name, compiled: undefined });
  }
  return planned;
}

/** Called under the materializer lock. Never publish a cached membership computed from a superseded definition. */
export async function invalidateTraitAudiences(db: Db, workspaceId: string, key: string, now: string) {
  const rows = await db.execute<SavedAudienceRow>(sql`
    SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id=${workspaceId} AND graph_usable`);
  const impacted = new Set<string>();
  const dependents = new Map<string, Set<string>>();
  for (const row of rows.rows) {
    assertAudienceIrBounds(row.ir_json);
    const ir = AudienceIRSchema.parse(row.ir_json);
    const refs = new Set<string>();
    const traits = new Set<string>();
    collectAudienceRefs(ir.root, refs, traits);
    if (traits.has(key)) impacted.add(row.audience_id);
    for (const ref of refs) {
      const children = dependents.get(ref) ?? new Set<string>();
      children.add(row.audience_id);
      dependents.set(ref, children);
    }
  }
  // A Set iterator visits newly inserted descendants once, including across diamonds.
  for (const id of impacted) {
    for (const child of dependents.get(id) ?? []) impacted.add(child);
  }
  if (!impacted.size) return;
  const ids = sql.param([...impacted]);
  await db.execute(sql`UPDATE cdp_audiences SET graph_usable=false
    WHERE workspace_id=${workspaceId} AND audience_id=ANY(${ids}::uuid[])`);
  await db.execute(sql`UPDATE cdp_profiles SET
    previous_audiences_cache=coalesce(previous_audiences_cache,audiences_cache),
    audiences_cache=audiences_cache - ${ids}::text[]
    WHERE workspace_id=${workspaceId} AND audiences_cache ?| ${ids}::text[]`);
  const syncs = await db.execute<{ id: string }>(sql`SELECT id FROM cdp_audience_syncs
    WHERE workspace_id=${workspaceId} AND audience_id=ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`);
  for (const { id } of syncs.rows) {
    await db.execute(sql`SELECT cdp_remove_members(${workspaceId},${id},ARRAY(
      SELECT profile_id FROM cdp_sync_members WHERE workspace_id=${workspaceId} AND sync_id=${id}),true,${now})`);
  }
}
