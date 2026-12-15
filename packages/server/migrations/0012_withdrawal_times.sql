-- The router's strictest scope and latest cutoff still govern replay. Live
-- decisions need each actual scope and time when those differ. Keep this
-- sparse history on the same row so it shares locking and erasure.
ALTER TABLE consent_withdrawals ADD COLUMN live_withdrawals jsonb NOT NULL DEFAULT '[]';
--> statement-breakpoint
-- Recover overlapping decisions when pre-upgrade events still exist. If
-- evidence for the latest cutoff is missing, retain the router's denial.
UPDATE consent_withdrawals w
SET live_withdrawals = (
  WITH retained AS (
    SELECT e.consent_scope AS scope, max(e.occurred_at) AS effective_at
    FROM events e
    WHERE e.workspace_id = w.workspace_id AND e.person_keys @> ARRAY[w.person_key]
      AND e.consent_stated AND e.consent_scope <> 'marketing' AND e.occurred_at <= w.effective_at
    GROUP BY e.consent_scope, greatest(e.occurred_at, w.updated_at)
  )
  SELECT jsonb_agg(history) FROM (
    SELECT * FROM retained
    UNION ALL SELECT w.scope, w.effective_at
      WHERE NOT EXISTS (SELECT 1 FROM retained WHERE effective_at = w.effective_at)
  ) history
)
WHERE w.effective_at > w.updated_at;
--> statement-breakpoint
CREATE VIEW consent_withdrawal_times AS
  SELECT workspace_id, person_key, scope, effective_at FROM consent_withdrawals
  WHERE live_withdrawals = '[]'::jsonb
  UNION ALL
  SELECT w.workspace_id, w.person_key, d.scope, d.effective_at
  FROM consent_withdrawals w
  CROSS JOIN LATERAL jsonb_to_recordset(w.live_withdrawals) AS d(scope text, effective_at timestamptz)
  WHERE w.live_withdrawals <> '[]'::jsonb;
