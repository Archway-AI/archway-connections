CREATE TABLE retl_sync_drafts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  position bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  workspace_id uuid NOT NULL,
  sync_id uuid NOT NULL,
  author_hash text NOT NULL,
  base_version text NOT NULL,
  before_schedule_minutes integer,
  proposed_schedule_minutes integer,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewer_hash text,
  reviewed_version text,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CONSTRAINT retl_sync_drafts_sync_fk FOREIGN KEY (workspace_id, sync_id)
    REFERENCES retl_syncs(workspace_id, id) ON DELETE CASCADE,
  CHECK (before_schedule_minutes IS DISTINCT FROM proposed_schedule_minutes),
  CHECK (proposed_schedule_minutes BETWEEN 1 AND 10080),
  CHECK (author_hash <> reviewer_hash),
  CHECK ((status = 'pending') = (reviewer_hash IS NULL)),
  CHECK ((status = 'pending') = (reviewed_version IS NULL)),
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK (status <> 'approved' OR reviewed_version = base_version)
);
--> statement-breakpoint
CREATE UNIQUE INDEX retl_sync_drafts_pending_ix ON retl_sync_drafts(workspace_id, sync_id) WHERE status = 'pending';
--> statement-breakpoint
CREATE UNIQUE INDEX retl_sync_drafts_inbox_ix ON retl_sync_drafts(workspace_id, position);
--> statement-breakpoint
CREATE UNIQUE INDEX retl_sync_drafts_history_ix ON retl_sync_drafts(workspace_id, sync_id, position);
--> statement-breakpoint
ALTER TABLE retl_sync_drafts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE retl_sync_drafts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY archway_workspace_isolation ON retl_sync_drafts FOR ALL
  USING (workspace_id = NULLIF(current_setting('archway.workspace_id', true), '')::uuid OR current_setting('archway.system_scope', true) = '1')
  WITH CHECK (workspace_id = NULLIF(current_setting('archway.workspace_id', true), '')::uuid OR current_setting('archway.system_scope', true) = '1');
