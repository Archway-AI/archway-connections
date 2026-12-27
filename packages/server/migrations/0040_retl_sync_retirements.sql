CREATE TABLE retl_sync_retirements (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  sync_id uuid NOT NULL,
  source_id uuid NOT NULL,
  destination_id uuid NOT NULL,
  actor_hash text NOT NULL,
  revision text NOT NULL,
  checkpoint_rows integer NOT NULL CHECK (checkpoint_rows >= 0),
  runs integer NOT NULL CHECK (runs >= 0),
  drafts integer NOT NULL CHECK (drafts >= 0),
  triggers integer NOT NULL CHECK (triggers >= 0),
  deleted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, sync_id),
  UNIQUE (workspace_id, source_id),
  UNIQUE (workspace_id, destination_id)
);
--> statement-breakpoint
ALTER TABLE retl_sync_retirements ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE retl_sync_retirements FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY archway_workspace_isolation ON retl_sync_retirements FOR ALL
  USING (workspace_id = NULLIF(current_setting('archway.workspace_id', true), '')::uuid OR current_setting('archway.system_scope', true) = '1')
  WITH CHECK (workspace_id = NULLIF(current_setting('archway.workspace_id', true), '')::uuid OR current_setting('archway.system_scope', true) = '1');
