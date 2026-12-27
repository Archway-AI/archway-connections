import type pg from "pg";
import { planWorkspaceAudiences, type SavedAudienceRow } from "./audience-plan.ts";
import { loadDataGraphSnapshot, materializerLockKey } from "./data-graph.ts";

export class MetricHistoryBusy extends Error {}

/**
 * A historical event must change segment membership without sending a delayed welcome on the next materialization.
 * Evaluate just the affected profiles twice, using the same compiled definitions and clock. Apply only membership
 * changes caused by this insert, in dependency order. Leave unrelated pending transitions for the normal evaluator.
 */
export async function projectMetricHistory(
  client: Pick<pg.PoolClient, "query">,
  workspaceId: string,
  nowIso: string,
  history: readonly { profileId: string; createdProfile: boolean }[],
  insert: () => Promise<void>,
): Promise<void> {
  // As in realtime evaluation, never wait for the materializer while holding profile locks.
  const lock = await client.query<{ acquired: boolean }>(
    "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired", [materializerLockKey(workspaceId)]);
  if (!lock.rows[0]?.acquired) throw new MetricHistoryBusy();
  const rebuilding = await client.query(
    "SELECT 1 FROM cdp_data_graphs WHERE workspace_id=$1 AND NOT audiences_ready", [workspaceId]);
  if (rebuilding.rowCount) throw new MetricHistoryBusy();
  const saved = await client.query<SavedAudienceRow & { graph_usable: boolean }>(
    "SELECT audience_id, name, ir_json, graph_usable FROM cdp_audiences WHERE workspace_id=$1 ORDER BY created_at", [workspaceId]);
  if (!saved.rowCount) return insert();
  if (saved.rows.some(row => !row.graph_usable)) throw new MetricHistoryBusy();
  const { graph } = await loadDataGraphSnapshot(client, workspaceId);
  const planned = planWorkspaceAudiences(saved.rows, graph, workspaceId, nowIso);
  const profileIds = [...new Set(history.map(entry => entry.profileId))];
  const created = new Set(history.filter(entry => entry.createdProfile).map(entry => entry.profileId));
  const existing = profileIds.filter(id => !created.has(id));
  const comparisons = [];
  for (const { audienceId, compiled } of planned) {
    // An unsupported definition may depend on a changed event. Skipping it could send later.
    if (!compiled) throw new MetricHistoryBusy();
    const matching = async (ids: string[]) => {
      if (!ids.length) return new Set<string>();
      const result = await client.query<{ profile_id: string }>(
        `SELECT profile_id FROM (${compiled.sql}) audience WHERE profile_id = ANY($${compiled.params.length + 1}::uuid[])`,
        [...compiled.params, ids]);
      return new Set(result.rows.map(row => row.profile_id));
    };
    comparisons.push({ audienceId, matching, before: await matching(existing) });
  }
  await insert();
  for (const { audienceId, matching, before } of comparisons) {
    const after = await matching(profileIds);
    const changed = profileIds.filter(id => before.has(id) !== after.has(id));
    if (!changed.length) continue;
    await client.query(`
      UPDATE cdp_profiles p SET
        audiences_cache = coalesce(p.audiences_cache, '{}'::jsonb) || jsonb_build_object($2::text, v.member),
        updated_at = $3::timestamptz
      FROM unnest($4::uuid[], $5::boolean[]) AS v(profile_id, member)
      WHERE p.workspace_id = $1 AND p.profile_id = v.profile_id`,
    [workspaceId, audienceId, nowIso, changed, changed.map(id => after.has(id))]);
  }
}
