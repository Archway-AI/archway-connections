import { randomUUID } from "node:crypto";

export async function seedJourney({ db, workspaceId }) {
  const journey = randomUUID();
  await db.pool.query("INSERT INTO journeys (workspace_id, journey_id, name, status) VALUES ($1,$2,'Welcome trial','active')", [workspaceId, journey]);

  async function publish(versionNum) {
    const version = randomUUID();
    const graph = { journeyId: journey, versionId: version, versionNum, entryNodeId: "split", nodes: [
      { id: "split", type: "random_split", salt: "trial", arms: [
        { key: "variant", weightPct: 50, isHoldout: false, next: null },
        { key: "control", weightPct: 50, isHoldout: true, next: null },
      ] },
    ] };
    await db.pool.query(`INSERT INTO journey_versions (workspace_id, version_id, journey_id, version_num, graph_json, actor_kind, actor_id, published_at)
      VALUES ($1,$2,$3,$4,$5,'admin_api','fixture',now()-interval '45 days')`, [workspaceId, version, journey, versionNum, graph]);
    return version;
  }

  async function assign(version, { holdout, suppressed = false, days = 40 }) {
    const profile = randomUUID();
    const run = randomUUID();
    await db.pool.query(`INSERT INTO cdp_profiles (workspace_id,profile_id,created_at,suppressed_at)
      VALUES ($1,$2,now()-interval '50 days',CASE WHEN $3 THEN now() END)`, [workspaceId, profile, suppressed]);
    await db.pool.query(`INSERT INTO journey_runs (workspace_id,run_id,journey_id,journey_version_id,profile_id,entry_seq,current_node_id,status,created_at)
      VALUES ($1,$2,$3,$4,$5,1,'done','completed',now()-make_interval(days => $6))`, [workspaceId, run, journey, version, profile, days]);
    await db.pool.query(`INSERT INTO journey_run_steps (workspace_id,run_id,node_id,outcome,detail,executed_at)
      VALUES ($1,$2,'split','random_split',$3,now()-make_interval(days => $4))`,
    [workspaceId, run, { arm: holdout ? "control" : "variant", is_holdout: holdout, bucket: 1 }, days]);
    return profile;
  }

  return { journey, publish, assign };
}
