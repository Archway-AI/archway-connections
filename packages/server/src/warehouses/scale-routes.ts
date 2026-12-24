import { AudienceCompileError, DEFAULT_COMMERCE_SCHEMA_GRAPH, EXTERNAL_WAREHOUSE_KINDS } from "@archwayai/connections-cdp";
import type { ExternalWarehouseKind } from "@archwayai/connections-cdp";
import { MissingCredentials } from "@archwayai/connections-sdk";
import { ConsentScope } from "@archwayai/connections-spec";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { loadDataGraph } from "../cdp/data-graph.ts";
import { runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { ObjectActionError, runObjectActions } from "../retl/object-actions.ts";
import { unseal } from "../secrets.ts";
import { MAX_WAREHOUSE_ROWS, WarehouseSafeError } from "./common.ts";
import { WarehouseConnectionRefSchema } from "./connections.ts";
import { warehouseDriver } from "./drivers.ts";
import { DEFAULT_DIFF_PAGE_SIZE, IN_WAREHOUSE_DIALECTS, pagedDeltasSql, planInWarehouseDiff, SYNC_KEY } from "./in-warehouse-diff.ts";
import { RedshiftWarehouseDriver, redshiftConnectionAad } from "./redshift.ts";
import type { RedshiftWarehouseConfig } from "./redshift.ts";
import { planWarehouseMaterialization, previewWarehouseMaterialization } from "./warehouse-materialize.ts";
import type { AudienceMemberQuery } from "./warehouse-materialize.ts";

const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/);
const namespace = z.array(z.string().min(1).max(63)).min(1).max(2);
const pageSize = z.number().int().min(1).max(MAX_WAREHOUSE_ROWS);

const PlanSchema = z.strictObject({
  sync_id: z.string().regex(SYNC_KEY),
  dialect: z.enum(IN_WAREHOUSE_DIALECTS),
  state_namespace: namespace,
  model_sql: z.string().min(1).max(16_384),
  primary_key_column: identifier,
  hash_columns: z.array(identifier).max(256).default([]),
  consent_column: identifier.optional(),
  default_consent_scope: ConsentScope.default("unknown"),
  sync_mode: z.enum(["upsert", "insert_only", "diff"]).default("upsert"),
  page_size: pageSize.default(DEFAULT_DIFF_PAGE_SIZE),
});

const SCALE_DRIVERS = [...EXTERNAL_WAREHOUSE_KINDS, "redshift"] as const;
type ScaleDriver = typeof SCALE_DRIVERS[number];

const MaterializeSchema = z.strictObject({
  connection_ref: WarehouseConnectionRefSchema,
  driver: z.enum(SCALE_DRIVERS),
  audience_id: z.string().regex(SYNC_KEY),
  ir: z.unknown(),
  holdout: z.strictObject({ bps: z.number().int().min(0).max(10_000), salt: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }),
  page_size: pageSize.default(10_000),
  max_pages: z.number().int().min(1).max(100).default(10),
  cursor: z.string().max(512).optional(),
  /** When given, the response also carries the stateful materialization plan for review. */
  state_namespace: namespace.optional(),
});

const ObjectPreviewSchema = z.strictObject({
  spec: z.unknown(),
  rows: z.array(z.record(z.string().max(128), z.unknown())).max(200),
});

/** Opens a sealed warehouse connection, Redshift included. Same envelope and AAD as `connections.ts`. */
async function openScaleWarehouse(deps: Deps, workspaceId: string, kind: ScaleDriver, ref: string) {
  if (!z.uuid().safeParse(workspaceId).success) throw new WarehouseSafeError("invalid warehouse connection identity");
  const aad = kind === "redshift"
    ? redshiftConnectionAad(workspaceId, ref)
    : JSON.stringify(["warehouse-connection", workspaceId.toLowerCase(), kind, ref]);
  let config: unknown;
  try {
    const credentials = await deps.credentials.get({
      workspaceId, destinationId: workspaceId, type: `retl_${kind}`, ref, keys: ["sealed_credentials"],
    });
    const sealed = credentials.sealed_credentials;
    if (!sealed?.startsWith("v2.") || sealed.length > 65_536) throw new Error("invalid envelope");
    config = JSON.parse(unseal(sealed, deps.secretKey, { previousSecretKeys: deps.previousSecretKeys, aad }));
  } catch {
    throw new MissingCredentials(["sealed_credentials"], "warehouse credential is unavailable");
  }
  const runtime = { fetch: deps.fetch, now: () => nowOf(deps), loopbackOrigin: deps.warehouseLoopbackOrigin };
  return kind === "redshift"
    ? new RedshiftWarehouseDriver(config as RedshiftWarehouseConfig, runtime)
    : warehouseDriver(kind as ExternalWarehouseKind, config, runtime);
}

function failure(c: Context, error: unknown) {
  if (error instanceof MissingCredentials) return c.json({ error: "missing_credentials" }, 424);
  if (error instanceof AudienceCompileError) return c.json({ error: "compile_refused", detail: error.message }, 400);
  if (error instanceof ObjectActionError) {
    return error.code === "privacy_blocked"
      ? c.json({ error: "privacy_blocked", violations: error.violations }, 422)
      : c.json({ error: error.code, detail: error.message }, 400);
  }
  if (error instanceof WarehouseSafeError) {
    return c.json({ error: "warehouse_error", detail: error.message }, error.code === "upstream" ? 502 : 400);
  }
  throw error;
}

export function mountWarehouseScaleRoutes(
  admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
): void {
  const limit = bodyLimit({ maxSize: 256 * 1024 });

  admin.post("/workspaces/:ws/retl/in-warehouse-plan", limit, async (c) => {
    const workspace = await workspaceOf(c.req.param("ws"));
    if (!workspace) return c.json({ error: "not_found" }, 404);
    const input = PlanSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_body" }, 400);
    const body = input.data;
    try {
      const plan = planInWarehouseDiff({
        syncId: body.sync_id, dialect: body.dialect, stateNamespace: body.state_namespace, modelSql: body.model_sql,
        primaryKeyColumn: body.primary_key_column, hashColumns: body.hash_columns, defaultConsentScope: body.default_consent_scope,
        syncMode: body.sync_mode, ...(body.consent_column ? { consentColumn: body.consent_column } : {}),
      });
      return c.json({ plan, first_page_sql: pagedDeltasSql(plan, "", body.page_size), page_size: body.page_size });
    } catch (error) {
      return failure(c, error);
    }
  });

  admin.post("/workspaces/:ws/retl/object-actions/preview", limit, async (c) => {
    const workspace = await workspaceOf(c.req.param("ws"));
    if (!workspace) return c.json({ error: "not_found" }, 404);
    const input = ObjectPreviewSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_body" }, 400);
    try {
      // Without the CDP there is no workspace Data Graph; the default classifications still apply, fail-closed.
      const graph = deps.cdpEnabled === true ? (await runWithWorkspaceScope(workspace.id, () => loadDataGraph(deps.db, workspace.id))).graph : DEFAULT_COMMERCE_SCHEMA_GRAPH;
      return c.json(await runObjectActions({ spec: input.data.spec, graph, rows: input.data.rows, dryRun: true }));
    } catch (error) {
      return failure(c, error);
    }
  });

  if (deps.cdpEnabled !== true) return;
  admin.post("/workspaces/:ws/cdp/audiences/warehouse-materialize", limit, async (c) => {
    const workspace = await workspaceOf(c.req.param("ws"));
    if (!workspace) return c.json({ error: "not_found" }, 404);
    const input = MaterializeSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_body" }, 400);
    const body = input.data;
    try {
      const { graph } = await runWithWorkspaceScope(workspace.id, () => loadDataGraph(deps.db, workspace.id));
      const driver = await openScaleWarehouse(deps, workspace.id, body.driver, body.connection_ref);
      const ir = body.ir && typeof body.ir === "object" ? { ...body.ir, workspaceId: workspace.id } : body.ir;
      const compiled = driver.compileAudience(ir as never, graph, { nowIso: nowOf(deps).toISOString() });
      const members: AudienceMemberQuery = { dialect: body.driver, sql: compiled.sql, parameters: compiled.parameters };
      const preview = await previewWarehouseMaterialization(
        (query, maxRows) => driver.query(query, { maxRows }), members, body.holdout,
        { pageSize: body.page_size, maxPages: body.max_pages, ...(body.cursor === undefined ? {} : { cursor: body.cursor }) },
      );
      const plan = body.state_namespace
        ? planWarehouseMaterialization({ audienceId: body.audience_id, members, holdout: body.holdout, stateNamespace: body.state_namespace })
        : undefined;
      return c.json({
        audience_id: body.audience_id, driver: body.driver, holdout_bps: body.holdout.bps, ...preview,
        ...(plan ? { plan: {
          create_state_table_sql: plan.createStateTableSql, stage_members_sql: plan.stageMembersSql,
          delta_sql: plan.deltaSql, commit_state_sql: plan.commitStateSql,
        } } : {}),
      });
    } catch (error) {
      return failure(c, error);
    }
  });
}
