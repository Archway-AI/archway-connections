ALTER TABLE retl_syncs ADD COLUMN depends_on_sync_id uuid,
  ADD CONSTRAINT retl_syncs_workspace_id_ux UNIQUE (workspace_id, id),
  ADD CONSTRAINT retl_syncs_no_self_check CHECK (depends_on_sync_id <> id);
--> statement-breakpoint
-- Config pruning can remove both ends of an edge in either order in one transaction.
ALTER TABLE retl_syncs ADD CONSTRAINT retl_syncs_dependency_fk
  FOREIGN KEY (workspace_id, depends_on_sync_id) REFERENCES retl_syncs (workspace_id, id)
  DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
CREATE INDEX retl_syncs_dependency_ix ON retl_syncs (workspace_id, depends_on_sync_id)
  WHERE depends_on_sync_id IS NOT NULL;
