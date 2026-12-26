ALTER TABLE tracking_plan_violations
  ADD COLUMN plan_version integer,
  ADD COLUMN resolved_at timestamptz,
  ADD COLUMN alert_claim uuid,
  ADD COLUMN alert_claim_until timestamptz;
--> statement-breakpoint
CREATE INDEX tracking_plan_review_ix
  ON tracking_plan_violations (workspace_id, source_id, plan_id, plan_version, event_id, event_name)
  WHERE action_taken = 'quarantined' AND plan_version IS NOT NULL AND resolved_at IS NULL;
