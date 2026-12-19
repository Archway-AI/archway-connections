import { createHash, randomUUID } from "node:crypto";
import { assertAudienceIrBounds, AudienceIRSchema } from "@archwayai/connections-cdp";
import {
  CONNECTIONS_CONFIG_SCHEMA_VERSION,
  validateConnectionsAsset,
  type ConnectionsAsset,
  type ConnectionsWorkspaceConfig,
} from "@archwayai/connections-sdk";
import { sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { applyCdpAssets, rewriteAudienceIrRefs, trimmedCdpName, validateWorkspaceConfigForServer, type ConfigAuditActor } from "../config-as-code.ts";
import { inTransaction, nowOf, type Deps } from "../deps.ts";
import { canonicalJson } from "../retl/runner.ts";
import { errorFacts } from "../safe-error.ts";
import { topoSortAudiences, type SavedAudienceRow } from "./audience-plan.ts";
import { materializerLockKey } from "./data-graph.ts";

const NAME_PREFIX = "name:";
const resources = {
  segments: "archway.segment/1",
  lists: "archway.list/1",
  journeys: "archway.journey/1",
} as const;
type Resource = keyof typeof resources;
type Cdp = NonNullable<ConnectionsWorkspaceConfig["cdp"]>;
type Lookup = { id: string } | { name: string };

const envelope = z.strictObject({
  asset: z.unknown(),
  digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  expected_revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  dry_run: z.boolean().default(false),
});

function refuse(status: 400 | 409, error: string): never {
  throw new HTTPException(status, { res: Response.json({ error }, { status }) });
}

function portable(asset: ConnectionsAsset) {
  const checked = validateConnectionsAsset(asset);
  if (!checked.valid) refuse(409, "asset_not_portable");
  return { asset: checked.normalized, digest: checked.digest };
}

function unique<T>(rows: T[]) {
  if (rows.length > 1) refuse(409, "ambiguous_asset_name");
  return rows[0];
}

async function journeyDestinations(
  tx: Deps, ws: string, graph: Record<string, unknown>, direction: "export" | "import",
) {
  const nodes = graph.nodes;
  const bindings: [string, string][] = [];
  if (!Array.isArray(nodes)) return { graph, bindings };
  const keys: string[] = nodes.filter(n => n?.type === "send_to_destination").map(n => n.destinationId);
  if (!keys.length) return { graph, bindings };
  const lookup = direction === "export"
    ? sql`id::text = ANY(${sql.param(keys)}::text[])`
    : sql`name = ANY(${sql.param(keys.map(key => key.slice(NAME_PREFIX.length)))}::text[]) ORDER BY id FOR SHARE`;
  const { rows } = await tx.db.execute<{ id: string; name: string }>(sql`
    SELECT id, name FROM destinations WHERE workspace_id = ${ws} AND ${lookup}
  `);
  const refs = new Map(rows.map(({ id, name }) =>
    direction === "export" ? [id, `${NAME_PREFIX}${name}`] as const : [`${NAME_PREFIX}${name}`, id] as const));
  const resolved = nodes.map(node => {
    if (node?.type !== "send_to_destination") return node;
    const destinationId = refs.get(node.destinationId);
    if (!destinationId) refuse(direction === "export" ? 409 : 400, "unresolved_destination_reference");
    bindings.push([node.destinationId, destinationId]);
    return { ...node, destinationId };
  });
  return { graph: { ...graph, nodes: resolved }, bindings };
}

type StoredAsset = {
  id: string;
  revision: string;
  file: ReturnType<typeof portable> | null;
};

function revisionOf(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

async function readAsset(tx: Deps, ws: string, resource: Resource, key: Lookup): Promise<StoredAsset | undefined> {
  const lock = "name" in key ? sql`FOR UPDATE` : sql``;
  async function snapshot(row: { id: string }, exportFile: () => Promise<StoredAsset["file"]>): Promise<StoredAsset> {
    let file;
    try {
      file = await exportFile();
    } catch (err) {
      // A deleted dependency blocks export but must not prevent an in-place repair.
      if ("id" in key || !(err instanceof HTTPException) || err.status !== 409) throw err;
      file = null;
    }
    return { id: row.id, revision: revisionOf([ws, resource, row, file?.digest]), file };
  }

  if (resource === "lists") {
    const rows = await tx.db.execute<{ id: string; name: string; description: string | null }>(sql`
      SELECT list_id AS id, name, description FROM cdp_lists WHERE workspace_id = ${ws}
      AND ${"id" in key ? sql`list_id = ${key.id}` : sql`name = ${key.name}`} ${lock}
    `);
    const row = unique(rows.rows);
    if (!row) return;
    return snapshot(row, async () => portable({
      schemaVersion: "archway.list/1", list: { name: row.name, description: row.description },
    }));
  }

  if (resource === "journeys") {
    const rows = await tx.db.execute<{
      id: string; name: string; status: string; active_version_id: string | null; graph: Record<string, unknown> | null;
    }>(sql`
      SELECT j.journey_id AS id, j.name, j.status, j.active_version_id,
        (SELECT v.graph_json FROM journey_versions v
         WHERE v.workspace_id = j.workspace_id AND v.journey_id = j.journey_id
         ORDER BY v.version_num DESC LIMIT 1) AS graph
      FROM journeys j WHERE j.workspace_id = ${ws}
      AND ${"id" in key ? sql`j.journey_id = ${key.id}` : sql`${trimmedCdpName} = ${key.name}`} ${lock}
    `);
    const row = unique(rows.rows);
    if (!row) return;
    if ("name" in key && row.status !== "draft" && !row.active_version_id) refuse(409, "missing_active_version");
    return snapshot(row, async () => {
      if (!row.graph) return null;
      const { graph } = await journeyDestinations(tx, ws, row.graph, "export");
      return portable({ schemaVersion: "archway.journey/1", journey: { name: row.name, graph } });
    });
  }

  const rows = await tx.db.execute<{
    id: string; name: string; ir: Record<string, unknown>; holdoutPct: number; holdoutSalt: string | null;
  }>(sql`
    SELECT audience_id AS id, name, ir_json AS ir, holdout_pct AS "holdoutPct", holdout_salt AS "holdoutSalt"
    FROM cdp_audiences WHERE workspace_id = ${ws}
    AND ${"id" in key ? sql`audience_id = ${key.id}` : sql`${trimmedCdpName} = ${key.name}`} ${lock}
  `);
  const row = unique(rows.rows);
  if (!row) return;
  return snapshot(row, async () => {
    const { name, holdoutPct, holdoutSalt } = row;
    const refs = await tx.db.execute<{ audience_id: string; name: string }>(sql`
      SELECT audience_id, name FROM cdp_audiences WHERE workspace_id = ${ws}
    `);
    const names = new Map(refs.rows.map(ref => [ref.audience_id, ref.name.trim()]));
    const ir = rewriteAudienceIrRefs(row.ir, ref => {
      const target = names.get(ref.toLowerCase());
      if (!target) refuse(409, "unresolved_segment_reference");
      return `${NAME_PREFIX}${target}`;
    });
    return portable({ schemaVersion: "archway.segment/1", segment: { name, holdoutPct, holdoutSalt, ir } });
  });
}

function bindSegment(ws: string, segment: Cdp["audiences"][number], rows: readonly SavedAudienceRow[]) {
  // The workspace materializer lock protects the validation snapshot through apply.
  const bindings: [string, string][] = [];
  const ids = new Map(rows.map(row => [row.name.trim(), row.audience_id]));
  const bound = rewriteAudienceIrRefs(segment.ir, ref => {
    const name = ref.slice(NAME_PREFIX.length);
    const id = ids.get(name);
    if (!ref.startsWith(NAME_PREFIX) || !id || name !== name.trim()) refuse(400, "invalid_segment_reference");
    bindings.push([ref, id]);
    return id;
  });
  if (!bindings.length) return { ir: bound, bindings };
  const audienceId = ids.get(segment.name) ?? randomUUID();
  const ir = AudienceIRSchema.parse({ ...bound, workspaceId: ws });
  const proposed = [{ audienceId, name: segment.name, ir }];
  for (const row of rows) {
    if (row.audience_id === audienceId) continue;
    assertAudienceIrBounds(row.ir_json);
    const parsed = AudienceIRSchema.safeParse(row.ir_json);
    if (parsed.success) proposed.push({ audienceId: row.audience_id, name: row.name, ir: parsed.data });
  }
  if (!topoSortAudiences(proposed).some(row => row.audienceId === audienceId)) refuse(400, "invalid_segment_dependency");
  return { ir: bound, bindings };
}

function definition(asset: ConnectionsAsset) {
  switch (asset.schemaVersion) {
    case "archway.list/1":
      return { name: asset.list.name, section: "lists", cdp: { lists: [asset.list] } };
    case "archway.segment/1":
      return { name: asset.segment.name, section: "audiences", cdp: { audiences: [asset.segment] } };
    case "archway.journey/1":
      return { name: asset.journey.name, section: "journeys", cdp: { journeys: [asset.journey] } };
  }
}

function effectiveDigest(resource: Resource, cdp: Cdp) {
  switch (resource) {
    case "lists": return portable({ schemaVersion: "archway.list/1", list: cdp.lists![0]! }).digest;
    case "segments": return portable({ schemaVersion: "archway.segment/1", segment: cdp.audiences[0]! }).digest;
    case "journeys": return portable({ schemaVersion: "archway.journey/1", journey: cdp.journeys[0]! }).digest;
  }
}

async function importAsset(
  deps: Deps, ws: string, resource: Resource, asset: ConnectionsAsset, dryRun: boolean, expectedRevision?: string, auditActor?: ConfigAuditActor,
) {
  const { name, section, cdp } = definition(asset);
  return inTransaction(deps, async tx => {
    const materializerLock = sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(ws)}, 0))`;
    // Segment binding needs the validation snapshot under lock. Journeys lock destinations first, like workspace apply.
    if (resource !== "journeys") await tx.db.execute(materializerLock);
    const checked = await validateWorkspaceConfigForServer(tx, { schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION, cdp }, ws);
    if (!checked.ok || !checked.normalized.cdp) refuse(400, "invalid_asset_definition");
    const desired = checked.normalized.cdp;
    const digest = effectiveDigest(resource, desired);
    // The file digest stays portable. The revision pins the exact local IDs written below.
    let bindings: [string, string][] = [];
    const segment = desired.audiences[0];
    const journey = desired.journeys[0];
    if (segment) {
      const bound = bindSegment(ws, segment, checked.cdpSnapshot?.audiences ?? []);
      segment.ir = bound.ir;
      bindings = bound.bindings;
    } else if (journey) {
      const bound = await journeyDestinations(tx, ws, journey.graph, "import");
      await tx.db.execute(materializerLock);
      journey.graph = bound.graph;
      bindings = bound.bindings;
    }
    const existing = await readAsset(tx, ws, resource, { name });
    const action = !existing ? "create" : existing.file?.digest === digest ? "unchanged" : "update";
    const targetRevision = existing?.revision ?? revisionOf([ws, resource, name, null]);
    const revision = bindings.length ? revisionOf([targetRevision, bindings]) : targetRevision;
    if (expectedRevision && expectedRevision !== revision && action !== "unchanged") refuse(409, "asset_revision_conflict");
    const result = { id: existing?.id ?? null, action, digest, revision, applied: !dryRun, dry_run: dryRun };
    if (dryRun || action === "unchanged") return result;

    await applyCdpAssets(tx, ws, desired, {
      createOnly: action === "create",
      actionByKey: new Map([[`cdp.${section}:${name}`, action]]),
      appliedCounts: { cdpAudiences: 0, cdpJourneys: 0, cdpLists: 0 },
      warnings: [],
      nowIso: nowOf(tx).toISOString(),
      ...(auditActor ? { auditActor } : {}),
    });
    const saved = await readAsset(tx, ws, resource, { name });
    if (!saved || saved.file?.digest !== digest) refuse(409, "asset_apply_conflict");
    return { ...result, id: saved.id };
  });
}

export function mountAdminCdpAssetRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  getAuditActor?: (c: Context) => ConfigAuditActor | undefined,
) {
  for (const resource of Object.keys(resources) as Resource[]) {
    const path = `/workspaces/:ws/cdp/${resource}` as const;
    admin.get(`${path}/:id/export`, async c => {
      const w = await workspaceOf(c.req.param("ws"));
      if (!w) return c.json({ error: "not_found" }, 404);
      const id = z.guid().safeParse(c.req.param("id"));
      if (!id.success) return c.json({ error: "invalid_id" }, 400);
      const row = await readAsset(deps, w.id, resource, { id: id.data });
      if (!row) return c.json({ error: "not_found" }, 404);
      if (!row.file) return c.json({ error: "missing_journey_version" }, 409);
      return c.json(row.file);
    });

    admin.post(`${path}/import`, async c => {
      const w = await workspaceOf(c.req.param("ws"));
      if (!w) return c.json({ error: "not_found" }, 404);
      const raw: unknown = await c.req.json().catch(() => null);
      const body = envelope.safeParse(raw && typeof raw === "object" && "schemaVersion" in raw ? { asset: raw } : raw);
      if (!body.success) return c.json({ error: "invalid_body" }, 400);
      const checked = validateConnectionsAsset(body.data.asset);
      if (!checked.valid || checked.normalized.schemaVersion !== resources[resource]) {
        return c.json({ error: "invalid_asset" }, 400);
      }
      if (body.data.digest && body.data.digest !== checked.digest) return c.json({ error: "digest_mismatch" }, 409);
      try {
        return c.json(await importAsset(deps, w.id, resource, checked.normalized, body.data.dry_run, body.data.expected_revision, getAuditActor?.(c)));
      } catch (err) {
        const facts = errorFacts(err);
        if ((facts.code ?? facts.cause_code) === "23505") return c.json({ error: "asset_apply_conflict" }, 409);
        throw err;
      }
    });
  }
}
