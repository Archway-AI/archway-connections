-- A claimed test action is uncertain until the loopback receiver accepts it.
-- The endpoint owns the claim, including across retries and server restarts.
CREATE TABLE cdp_klaviyo_test_jobs (
  workspace_id uuid NOT NULL,
  endpoint_id uuid NOT NULL,
  revision text NOT NULL,
  action text NOT NULL CHECK (action IN ('subscribe','unsubscribe')),
  accepted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (workspace_id, endpoint_id),
  FOREIGN KEY (workspace_id, endpoint_id)
    REFERENCES cdp_channel_endpoints(workspace_id, endpoint_id) ON DELETE CASCADE
);
ALTER TABLE cdp_klaviyo_test_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE cdp_klaviyo_test_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY archway_workspace_isolation ON cdp_klaviyo_test_jobs FOR ALL
  USING (workspace_id = NULLIF(current_setting('archway.workspace_id', true), '')::uuid OR current_setting('archway.system_scope', true) = '1')
  WITH CHECK (workspace_id = NULLIF(current_setting('archway.workspace_id', true), '')::uuid OR current_setting('archway.system_scope', true) = '1');
