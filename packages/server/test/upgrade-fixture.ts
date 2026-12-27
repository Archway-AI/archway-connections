import type { createTestDb } from "./helpers.ts";

// Both historical CDP fixtures rewind their journal past migrations 0032
// through 0040. Restore the corresponding core tables in the empty test DB too.
export async function rewindConnectionsTables(t: Awaited<ReturnType<typeof createTestDb>>) {
  await t.pool.query(`DROP TABLE retl_sync_retirements, retl_sync_triggers, retl_sync_drafts, retl_sync_runs`);
  await t.pool.query(`ALTER TABLE events DROP COLUMN pruned_delivery_destinations`);
  await t.pool.query(`ALTER TABLE tracking_plan_violations
    DROP COLUMN alert_claim_until, DROP COLUMN alert_claim, DROP COLUMN resolved_at, DROP COLUMN plan_version`);
  await t.pool.query(`ALTER TABLE retl_syncs DROP CONSTRAINT retl_syncs_dependency_fk,
    DROP CONSTRAINT retl_syncs_workspace_id_ux, DROP COLUMN depends_on_sync_id`);
}
