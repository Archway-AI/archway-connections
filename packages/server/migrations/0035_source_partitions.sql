-- Keyed by source, not by consumer process. Never persist the queued payload here.
CREATE UNIQUE INDEX IF NOT EXISTS sources_workspace_id_ux ON sources(workspace_id, id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS source_partitions (
  workspace_id uuid NOT NULL,
  source_id uuid NOT NULL,
  partition_key text NOT NULL,
  cursor jsonb NOT NULL,
  unit_limit bigint NOT NULL CHECK (unit_limit BETWEEN 0 AND 9007199254740991),
  units bigint NOT NULL DEFAULT 0 CHECK (units BETWEEN 0 AND unit_limit),
  duplicates bigint NOT NULL DEFAULT 0 CHECK (duplicates BETWEEN 0 AND 9007199254740991),
  stopped_at text CHECK (stopped_at IN ('poison', 'blocked', 'gap')),
  PRIMARY KEY (workspace_id, source_id, partition_key),
  FOREIGN KEY (workspace_id, source_id) REFERENCES sources(workspace_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE source_partitions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE source_partitions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS archway_workspace_isolation ON source_partitions;
--> statement-breakpoint
CREATE POLICY archway_workspace_isolation ON source_partitions FOR ALL
  USING (workspace_id::text = current_setting('archway.workspace_id', true) OR current_setting('archway.system_scope', true) = '1')
  WITH CHECK (workspace_id::text = current_setting('archway.workspace_id', true) OR current_setting('archway.system_scope', true) = '1');
