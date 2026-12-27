import { JourneyGraphSchema } from "@archwayai/connections-cdp";
import { evaluateProfileFrequencyCap } from "./frequency-cap-runtime.ts";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/client.ts";

export const ReviewBinding = z.strictObject({
  profile_id: z.string().uuid(),
  version_id: z.string().uuid(),
  queue_id: z.string().uuid(),
  node_id: z.string().min(1).max(255),
  channel: z.enum(["email", "sms", "push"]),
});

// Queue IDs are minted by Campaigns. The worker records them only after parking this step.
// A delayed acknowledgement must never advance a later review on the same run.
export async function matchesJourneyReview(
  db: Pick<Db, "execute">, workspaceId: string, journeyId: string, runId: string,
  review: z.infer<typeof ReviewBinding>,
) {
  const sendId = `run:${workspaceId}:${runId}:${review.queue_id}`;
  const matches = await db.execute(sql`
    SELECT 1 FROM journey_runs r
    JOIN journey_run_steps s ON s.workspace_id = r.workspace_id AND s.run_id = r.run_id
      AND s.node_id = r.current_node_id
    WHERE r.workspace_id = ${workspaceId}::uuid AND r.journey_id = ${journeyId}::uuid AND r.run_id = ${runId}::uuid
      AND r.profile_id = ${review.profile_id}::uuid AND r.journey_version_id = ${review.version_id}::uuid
      AND r.current_node_id = ${review.node_id} AND r.status = 'awaiting_review'
      AND s.outcome = 'held_for_review' AND s.detail->>'channel' = ${review.channel}
      AND s.detail->>'send_id' = ${sendId}
    LIMIT 1`);
  return matches.rows.length === 1;
}

export async function reviewSendAllowed(
  db: Db, workspaceId: string, journeyId: string, review: z.infer<typeof ReviewBinding>, at: Date,
) {
  const result = await db.execute<{ graph_json: unknown }>(sql`
    SELECT v.graph_json FROM journey_versions v
    JOIN journeys j ON v.workspace_id = j.workspace_id AND v.journey_id = j.journey_id
    JOIN journey_node_status n ON n.workspace_id = j.workspace_id AND n.journey_id = j.journey_id
    WHERE v.workspace_id = ${workspaceId}::uuid AND v.journey_id = ${journeyId}::uuid
      AND v.version_id = ${review.version_id}::uuid AND j.status = 'active'
      AND n.node_id = ${review.node_id} AND n.status IN ('manual', 'live')`);
  const graph = JourneyGraphSchema.safeParse(result.rows[0]?.graph_json);
  if (!graph.success) return false;
  const node = graph.data.nodes.find(n => n.id === review.node_id);
  if (node?.type !== "send_message" || node.channel !== review.channel) return false;
  const cap = await evaluateProfileFrequencyCap(db, {
    workspaceId, profileId: review.profile_id, channel: review.channel, transactional: Boolean(node.transactional), at,
  });
  return cap.verdict.allowed;
}
