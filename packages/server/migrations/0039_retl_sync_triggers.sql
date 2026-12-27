CREATE UNIQUE INDEX retl_sync_runs_target_ix ON retl_sync_runs(workspace_id, sync_id, id);
--> statement-breakpoint
CREATE TABLE retl_sync_triggers (
  workspace_id uuid NOT NULL,
  request_id uuid NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  sync_id uuid NOT NULL,
  author_hash text NOT NULL,
  revision text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('incremental', 'full_resync', 'reset_cdc')),
  run_id uuid,
  stale boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, request_id),
  CONSTRAINT retl_sync_triggers_sync_fk FOREIGN KEY (workspace_id, sync_id)
    REFERENCES retl_syncs(workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT retl_sync_triggers_run_fk FOREIGN KEY (workspace_id, sync_id, run_id)
    REFERENCES retl_sync_runs(workspace_id, sync_id, id) ON DELETE CASCADE,
  CHECK (NOT stale OR run_id IS NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX retl_sync_triggers_pending_ix ON retl_sync_triggers(workspace_id, sync_id) WHERE run_id IS NULL AND NOT stale;
--> statement-breakpoint
CREATE UNIQUE INDEX retl_sync_triggers_history_ix ON retl_sync_triggers(workspace_id, sync_id, position);
--> statement-breakpoint
ALTER TABLE retl_sync_triggers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE retl_sync_triggers FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY archway_workspace_isolation ON retl_sync_triggers FOR ALL
  USING (workspace_id = NULLIF(current_setting('archway.workspace_id', true), '')::uuid OR current_setting('archway.system_scope', true) = '1')
  WITH CHECK (workspace_id = NULLIF(current_setting('archway.workspace_id', true), '')::uuid OR current_setting('archway.system_scope', true) = '1');
