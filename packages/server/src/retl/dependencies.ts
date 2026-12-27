import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { DbTx } from "../db/client.ts";
import type { retlSyncs } from "../db/schema.ts";

type BlockReason = "upstream_failed" | "upstream_disabled" | "upstream_running" | "upstream_pending" | "upstream_due";

export class RetlBlocked extends Error {
  readonly detail: { sync_id: string; depends_on_sync_id: string; reason: BlockReason };

  constructor(syncId: string, parentId: string, reason: BlockReason) {
    super(reason);
    this.detail = { sync_id: syncId, depends_on_sync_id: parentId, reason };
  }
}

// A parent due for refresh cannot satisfy the next interval with its previous result.
// Keep this predicate in both candidate selection and the fenced claim.
export function dependencyBlock(now: Date) {
  return sql<BlockReason | null>`CASE WHEN retl_syncs.depends_on_sync_id IS NOT NULL THEN (
    WITH RECURSIVE chain AS (
      SELECT id, depends_on_sync_id, enabled, running_token, last_run_status, last_run_at, updated_at, schedule_minutes
        FROM retl_syncs parent
       WHERE parent.workspace_id = retl_syncs.workspace_id AND parent.id = retl_syncs.depends_on_sync_id
      UNION
      SELECT parent.id, parent.depends_on_sync_id, parent.enabled, parent.running_token, parent.last_run_status,
             parent.last_run_at, parent.updated_at, parent.schedule_minutes
        FROM retl_syncs parent JOIN chain ON parent.id = chain.depends_on_sync_id
       WHERE parent.workspace_id = retl_syncs.workspace_id
    )
    SELECT CASE
      WHEN bool_or(last_run_status = 'error') THEN 'upstream_failed'
      WHEN bool_or(NOT enabled) THEN 'upstream_disabled'
      WHEN bool_or(running_token IS NOT NULL) THEN 'upstream_running'
      WHEN count(*) = 0 OR bool_or(last_run_status IS DISTINCT FROM 'ok' OR last_run_at IS NULL OR last_run_at < updated_at) THEN 'upstream_pending'
      WHEN bool_or(last_run_at + schedule_minutes * interval '1 minute' <= ${now.toISOString()}::timestamptz) THEN 'upstream_due'
    END FROM chain
  ) END`;
}

export function dependencyConflict(): never {
  throw new HTTPException(409, { res: Response.json({ error: "invalid_retl_dependency" }, { status: 409 }) });
}

// Serialize graph edits so two concurrent, individually valid links cannot create a cycle.
export async function lockDependencies(db: Pick<DbTx, "execute">, workspaceId: string) {
  await db.execute(sql`SELECT id FROM workspaces WHERE id = ${workspaceId}::uuid FOR NO KEY UPDATE`);
}

export async function checkDependency(tx: DbTx, workspaceId: string, id: string | null, parentId: string | null) {
  await lockDependencies(tx, workspaceId);
  if (!parentId) return;
  const { rows } = await tx.execute<{ eligible: boolean }>(sql`
    WITH RECURSIVE chain AS (
      SELECT r.id, r.depends_on_sync_id FROM retl_syncs r
        JOIN sources s ON s.id = r.source_id AND s.workspace_id = r.workspace_id
       WHERE r.workspace_id = ${workspaceId}::uuid AND r.id = ${parentId}::uuid AND s.environment = 'production'
      UNION
      SELECT r.id, r.depends_on_sync_id FROM retl_syncs r JOIN chain ON r.id = chain.depends_on_sync_id
       WHERE r.workspace_id = ${workspaceId}::uuid
    )
    SELECT count(*) > 0 AND bool_and(id IS DISTINCT FROM ${id}::uuid) AS eligible FROM chain`);
  if (!rows[0]?.eligible) dependencyConflict();
}

// Lock before editing the sync or its source. A disable can revoke a busy lease,
// so an old driver cannot renew it or stamp a later edit as successful.
export async function guardRetlEdit(
  tx: Pick<DbTx, "execute">, workspaceId: string, id: string, enabled: boolean | undefined, now: Date,
) {
  const instant = now.toISOString();
  type Settings = Pick<typeof retlSyncs.$inferSelect, "driver" | "querySql" | "syncMode" | "removedEventName">;
  const { rows: [current] } = await tx.execute<Settings>(sql`
    SELECT driver, query_sql AS "querySql", sync_mode AS "syncMode", removed_event_name AS "removedEventName"
    FROM retl_syncs WHERE workspace_id = ${workspaceId}::uuid AND id = ${id}::uuid
      AND (${enabled === false} OR running_token IS NULL OR running_until <= ${instant}::timestamptz)
    FOR UPDATE`);
  if (!current) {
    throw new HTTPException(409, { res: Response.json({ error: "retl_busy_or_changed" }, { status: 409 }) });
  }
  const edit = {
    runningToken: null, runningUntil: null,
    // Separate edits from successful attempts even when the app clock has not ticked.
    updatedAt: sql`greatest(${instant}::timestamptz, last_run_at + interval '1 microsecond')`,
  };
  return { current, edit };
}
