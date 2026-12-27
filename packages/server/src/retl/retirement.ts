import { and, eq, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { ConnectionsAdminPrincipal } from "../console-oidc.ts";
import { destinations, retlSyncRetirements as receipts, retlSyncs, sources } from "../db/schema.ts";
import { inTransaction, nowOf, type Deps } from "../deps.ts";
import { governAdminMutation } from "../governance/routes.ts";
import { sha256Hex } from "../secrets.ts";
import { lockDependencies } from "./dependencies.ts";
import { isKlaviyoProfileSync, syncRevision } from "./klaviyo.ts";
import { actorOf, fail, inspectProfile } from "./review-target.ts";
import { canonicalJson, testWarehouseRoute } from "./runner.ts";

const confirmation = z.strictObject({ revision: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true) });
type Target = { workspaceId: string; syncId: string; actorHash: string };
type Impact = { checkpoint_rows: number; runs: number; drafts: number; triggers: number };
type Snapshot = Impact & {
  checkpoint_hash: string; run_hash: string; draft_hash: string; trigger_hash: string;
  dependent: boolean; shared_source: boolean; pending: boolean | null; queued: boolean | null; unsettled: boolean;
  source_hash: string; name_conflict: boolean;
};

// Fingerprint records inside Postgres. A changed checkpoint with the same row count
// still needs another review. Order the hashes so no identifier leaves the database.
const fingerprint = sql`encode(sha256(coalesce(string_agg(
  sha256(convert_to(to_jsonb(r)::text, 'UTF8')), ''::bytea ORDER BY r.sort_key
), ''::bytea)), 'hex')`;

async function snapshot(deps: Deps, { workspaceId, syncId }: Target, sourceId: string, destinationId: string | null, lock: boolean) {
  const history = sql`workspace_id = ${workspaceId}::uuid AND sync_id = ${syncId}::uuid`;
  const protect = lock ? sql`FOR UPDATE` : sql``;
  const retiredName = `retl:deleted:${syncId}`;
  const { rows } = await deps.db.execute<Snapshot>(sql`
    SELECT checkpoints.*, runs.*, drafts.*, triggers.*,
      (SELECT encode(sha256(convert_to(to_jsonb(s)::text, 'UTF8')), 'hex')
       FROM sources s WHERE s.workspace_id = ${workspaceId}::uuid AND s.id = ${sourceId}::uuid) AS source_hash,
      (EXISTS (SELECT 1 FROM sources WHERE workspace_id = ${workspaceId}::uuid AND name = ${retiredName})
       OR EXISTS (SELECT 1 FROM destinations WHERE workspace_id = ${workspaceId}::uuid AND name = ${retiredName})) AS name_conflict,
      EXISTS (SELECT 1 FROM retl_syncs WHERE workspace_id = ${workspaceId}::uuid AND depends_on_sync_id = ${syncId}::uuid) AS dependent,
      EXISTS (SELECT 1 FROM retl_syncs WHERE workspace_id = ${workspaceId}::uuid AND source_id = ${sourceId}::uuid AND id <> ${syncId}::uuid) AS shared_source,
      EXISTS (SELECT 1 FROM deliveries WHERE workspace_id = ${workspaceId}::uuid AND destination_id = ${destinationId}::uuid
              AND status IN ('pending', 'in_flight', 'maybe_delivered')) AS unsettled
    FROM (SELECT count(*)::int AS checkpoint_rows, ${fingerprint} AS checkpoint_hash
          FROM (SELECT *, row_key AS sort_key FROM retl_sync_state WHERE sync_id = ${syncId}::uuid ${protect}) r) checkpoints
    CROSS JOIN (SELECT count(*)::int AS runs, ${fingerprint} AS run_hash
                FROM (SELECT *, position AS sort_key FROM retl_sync_runs WHERE ${history} ${protect}) r) runs
    CROSS JOIN (SELECT count(*)::int AS drafts, ${fingerprint} AS draft_hash, bool_or(status = 'pending') AS pending
                FROM (SELECT *, position AS sort_key FROM retl_sync_drafts WHERE ${history} ${protect}) r) drafts
    CROSS JOIN (SELECT count(*)::int AS triggers, ${fingerprint} AS trigger_hash, bool_or(run_id IS NULL AND NOT stale) AS queued
                FROM (SELECT *, position AS sort_key FROM retl_sync_triggers WHERE ${history} ${protect}) r) triggers`);
  return rows[0]!;
}

async function review(deps: Deps, target: Target, phase: "review" | "preview" | "delete") {
  const lock = phase === "delete";
  const { workspaceId, syncId, actorHash } = target;
  const { current, routes, state } = await inspectProfile(deps, workspaceId, syncId, lock);
  const { sync } = current;
  if (current.environment !== "test" || current.kind !== "reverse_etl" || !isKlaviyoProfileSync(sync)) {
    if (phase !== "review") fail(409, "sync_changed_or_unavailable");
    fail(404, "not_found");
  }
  const direct = testWarehouseRoute(routes.routes, sync);
  // A paused destination can still name this source in exported configuration.
  const otherBinding = routes.routes.some(route => route.id !== direct?.id &&
    route.eventFilter.source_ids?.some(id => id.toLowerCase() === sync.sourceId));
  const snapshotData = await snapshot(deps, target, sync.sourceId, direct?.id ?? null, lock);
  const blockers: string[] = [];
  if (sync.enabled) blockers.push("pause_required");
  if (state.busy || sync.runningToken) blockers.push("active_run");
  if (snapshotData.unsettled) blockers.push("unsettled_deliveries");
  if (snapshotData.dependent) blockers.push("dependent_syncs");
  if (snapshotData.pending) blockers.push("pending_drafts");
  if (snapshotData.queued) blockers.push("queued_runs");
  if (!routes.isolated || !direct || otherBinding || current.disabled || current.consent !== "unknown" ||
      snapshotData.shared_source || snapshotData.name_conflict) {
    blockers.push("route_changed");
  }
  const { checkpoint_rows, runs, drafts, triggers } = snapshotData;
  const revision = sha256Hex(canonicalJson(["retire-sync-v1", actorHash, current, direct, snapshotData, blockers]));
  const result = {
    sync_id: syncId, sync_revision: syncRevision(sync), revision, can_delete: !blockers.length, blockers,
    impact: { checkpoint_rows, runs, drafts, triggers },
  };
  return { result, sourceId: sync.sourceId, direct };
}

function receipt(syncId: string, revision: string, impact: Impact) {
  return { deleted: true, sync_id: syncId, revision, impact };
}

// Serialize receipt lookup with retirement, including two confirmations arriving together.
// Do not hold a transaction open across an external governance decision.
async function retire(deps: Deps, target: Target, revision: string, phase: "preview" | "delete") {
  const { workspaceId, syncId, actorHash } = target;
  return inTransaction(deps, async tx => {
    await lockDependencies(tx.db, workspaceId);
    const [prior] = await tx.db.select().from(receipts)
      .where(and(eq(receipts.workspaceId, workspaceId), eq(receipts.syncId, syncId)));
    if (prior) {
      if (prior.actorHash !== actorHash || prior.revision !== revision) fail(409, "deletion_conflict");
      return receipt(syncId, revision, {
        checkpoint_rows: prior.checkpointRows, runs: prior.runs, drafts: prior.drafts, triggers: prior.triggers,
      });
    }
    const { result, sourceId, direct } = await review(tx, target, phase);
    if (!result.can_delete || !direct || result.revision !== revision) fail(409, "sync_changed_or_unavailable");
    if (phase === "preview") return result;
    const now = nowOf(tx);
    const name = `retl:deleted:${syncId}`;
    await tx.db.update(destinations).set({ name, updatedAt: now }).where(eq(destinations.id, direct.id));
    await tx.db.update(sources).set({ name, disabledAt: now }).where(eq(sources.id, sourceId));
    await tx.db.delete(retlSyncs).where(and(eq(retlSyncs.workspaceId, workspaceId), eq(retlSyncs.id, syncId)));
    const { checkpoint_rows, runs, drafts, triggers } = result.impact;
    await tx.db.insert(receipts).values({
      ...target, sourceId, destinationId: direct.id, revision, checkpointRows: checkpoint_rows, runs, drafts, triggers, deletedAt: now,
    });
    return receipt(syncId, revision, result.impact);
  });
}

export function registerRetlRetirementRoutes(
  admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  principals: WeakMap<Request, ConnectionsAdminPrincipal>,
) {
  const path = "/workspaces/:ws/retl/syncs/:id/retirement";
  const context = async (c: Context): Promise<Target> => {
    c.header("cache-control", "no-store");
    const workspace = await workspaceOf(c.req.param("ws")!);
    if (!workspace) fail(404, "not_found");
    const actor = actorOf(principals.get(c.req.raw), workspace.id);
    if (!actor.operator || !actor.hash) fail(403, "forbidden");
    const id = z.uuid().toLowerCase().safeParse(c.req.param("id"));
    if (!id.success) fail(404, "not_found");
    if (new URL(c.req.url).searchParams.size) fail(400, "invalid_query");
    return { workspaceId: workspace.id, syncId: id.data, actorHash: actor.hash };
  };
  admin.get(path, async c => {
    const target = await context(c);
    return c.json((await review(deps, target, "review")).result);
  });
  admin.delete(path, async c => {
    const target = await context(c);
    const parsed = confirmation.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) fail(400, "invalid_body");
    const { revision } = parsed.data;
    const preview = await retire(deps, target, revision, "preview");
    if ("deleted" in preview) return c.json(preview);
    return governAdminMutation(c, deps, {
      workspaceId: target.workspaceId, actionType: "connections.config.apply", riskTier: "high",
      summary: "Delete a paused test warehouse sync and its checkpoint and history",
      impactPreview: { operation: "delete_sync", test_mode: true, sync_id: target.syncId, ...preview.impact },
      idempotencyKey: "delete-sync-" + revision,
      configReview: {
        expected_revision: "sha256:" + preview.sync_revision, plan_hash: "sha256:" + revision,
        request_sha256: sha256Hex(canonicalJson([target, parsed.data])),
      },
    }, async () => c.json(await retire(deps, target, revision, "delete")));
  });
}
