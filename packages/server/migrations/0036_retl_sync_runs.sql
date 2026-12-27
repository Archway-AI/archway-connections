CREATE TABLE retl_sync_runs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  position bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  workspace_id uuid NOT NULL,
  sync_id uuid NOT NULL,
  lease_token uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('reading','applying','completed','failed','cancelled','expired')),
  trigger text NOT NULL CHECK (trigger IN ('manual','scheduled')),
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  summary jsonb,
  CONSTRAINT retl_sync_runs_sync_fk FOREIGN KEY (workspace_id, sync_id)
    REFERENCES retl_syncs(workspace_id, id) ON DELETE CASCADE,
  CHECK ((status IN ('reading','applying')) = (finished_at IS NULL)),
  CHECK ((status = 'completed') = (summary IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX retl_sync_runs_history_ix ON retl_sync_runs(workspace_id, sync_id, position);
--> statement-breakpoint
CREATE UNIQUE INDEX retl_sync_runs_open_ix ON retl_sync_runs(workspace_id, sync_id) WHERE finished_at IS NULL;
--> statement-breakpoint
ALTER TABLE retl_sync_runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE retl_sync_runs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY archway_workspace_isolation ON retl_sync_runs FOR ALL
  USING (workspace_id = NULLIF(current_setting('archway.workspace_id', true), '')::uuid OR current_setting('archway.system_scope', true) = '1')
  WITH CHECK (workspace_id = NULLIF(current_setting('archway.workspace_id', true), '')::uuid OR current_setting('archway.system_scope', true) = '1');
