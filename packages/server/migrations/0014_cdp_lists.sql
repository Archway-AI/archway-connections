ALTER TABLE cdp_lists ADD CONSTRAINT cdp_lists_workspace_fk
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;
