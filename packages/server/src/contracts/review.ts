import { sql } from "drizzle-orm";
import { currentRlsScope, runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import type { CorrectionKey, TrackingPlan } from "./enforce.ts";

// Legacy violations have no reliable revision to reconcile. Keep them in history only.
const open = sql`action_taken = 'quarantined' AND plan_version IS NOT NULL AND resolved_at IS NULL`;

export async function resolveCorrections(
  tx: Deps,
  source: { workspaceId: string; id: string },
  plan: TrackingPlan | undefined,
  items: readonly { event: unknown; correction?: CorrectionKey }[],
  results: readonly { status: string }[],
  now: Date,
) {
  if (!plan) return;
  const accepted = items.flatMap(({ correction }, i) => correction && results[i]?.status === "accepted" ? [correction] : []);
  if (!accepted.length) return;
  await tx.db.execute(sql`
    UPDATE tracking_plan_violations SET resolved_at = ${now}
    WHERE workspace_id = ${source.workspaceId} AND source_id = ${source.id}
      AND plan_id = ${plan.id} AND plan_version = ${plan.version} AND occurred_at <= ${now}
      AND ${open} AND (event_id, event_name) IN (
        SELECT * FROM unnest(${sql.param(accepted.map(x => x.eventId))}::text[], ${sql.param(accepted.map(x => x.eventName))}::text[])
      )`);
}

export async function reviewQuarantine(deps: Deps, workspaceId: string, limit: number) {
  const run = async () => {
    const { rows } = await deps.db.execute(sql`
      WITH pending AS (
        SELECT id, source_id, plan_id, plan_version, event_id, event_name, rule_code, action_taken, sample_path, occurred_at
        FROM tracking_plan_violations WHERE workspace_id = ${workspaceId} AND ${open}
      )
      SELECT count(DISTINCT (source_id, plan_id, plan_version, event_id, event_name))::int AS open_events,
        coalesce((SELECT jsonb_agg(page ORDER BY occurred_at DESC, id DESC)
          FROM (SELECT * FROM pending ORDER BY occurred_at DESC, id DESC LIMIT ${limit}) page), '[]'::jsonb) AS violations
      FROM pending`);
    return rows[0]!;
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

// One claim per open source and revision. A retry of the same invalid event adds
// diagnostics, but it doesn't open a second incident while a claimed row is pending.
// A claim with no expiry is acknowledged. Each of the 100 webhook sends can
// take ten seconds. Allow 20 minutes for the batch before reclaiming a lost worker.
export async function claimQuarantines(deps: Deps, now: Date) {
  const until = new Date(now.getTime() + 20 * 60_000);
  return deps.db.transaction(async tx => {
    // A retry can append rows between two workers' snapshots. Claim with a
    // fresh snapshot after winning the lock. Never hold it during a webhook.
    const lock = await tx.execute<{ acquired: boolean }>(sql`
      SELECT pg_try_advisory_xact_lock(hashtextextended('connections:quarantine:claim', 0)) AS acquired`);
    if (!lock.rows[0]?.acquired) return [];
    const { rows } = await tx.execute<{
      workspace_id: string; source_id: string; plan_id: string; plan_version: number; claim: string; events: number;
    }>(sql`
      WITH incidents AS MATERIALIZED (
        SELECT workspace_id, source_id, plan_id, plan_version, uuidv7() AS claim
        FROM tracking_plan_violations WHERE ${open}
        GROUP BY workspace_id, source_id, plan_id, plan_version
        HAVING bool_and(alert_claim IS NULL OR (alert_claim_until IS NOT NULL AND alert_claim_until <= ${now}))
        ORDER BY min(occurred_at), source_id, plan_id, plan_version LIMIT 100
      ), claimed AS (
        UPDATE tracking_plan_violations v SET alert_claim = i.claim, alert_claim_until = ${until} FROM incidents i
        WHERE v.workspace_id = i.workspace_id AND v.source_id = i.source_id
          AND v.plan_id = i.plan_id AND v.plan_version = i.plan_version AND (v.alert_claim IS NULL OR v.alert_claim_until <= ${now})
          AND v.resolved_at IS NULL AND v.action_taken = 'quarantined'
        RETURNING i.*, v.event_id, v.event_name
      )
      SELECT workspace_id, source_id, plan_id, plan_version, claim,
        count(DISTINCT (event_id, event_name))::int AS events
      FROM claimed GROUP BY workspace_id, source_id, plan_id, plan_version, claim`);
    return rows;
  });
}
