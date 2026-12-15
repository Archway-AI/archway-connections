-- Optional companion to the always-on tracking migration. Applied by runCdpMigrations only.
CREATE TABLE IF NOT EXISTS cdp_data_graphs (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  graph_json jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL DEFAULT 'admin'
);

CREATE TABLE IF NOT EXISTS cdp_idr_policies (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  strict_auth boolean NOT NULL DEFAULT false,
  max_instance_ids integer NOT NULL DEFAULT 50 CHECK (max_instance_ids BETWEEN 1 AND 10000),
  max_email_hashes integer NOT NULL DEFAULT 10 CHECK (max_email_hashes BETWEEN 1 AND 10000),
  max_phone_hashes integer NOT NULL DEFAULT 10 CHECK (max_phone_hashes BETWEEN 1 AND 10000),
  denylist_values jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(denylist_values) = 'array'),
  enable_account_graph boolean NOT NULL DEFAULT true,
  enable_household_graph boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cdp_identity_edges (
  edge_id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  graph_type text NOT NULL CHECK (graph_type IN ('person','account','household')),
  profile_id uuid NOT NULL,
  id_type text NOT NULL,
  id_value_norm text NOT NULL,
  source_event_id text,
  linked_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_reason text,
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS cdp_identity_edges_active_ix
  ON cdp_identity_edges(workspace_id, graph_type, id_type, id_value_norm) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS cdp_identity_edges_profile_ix ON cdp_identity_edges(workspace_id, graph_type, profile_id);

CREATE TABLE IF NOT EXISTS cdp_idr_conflicts (
  conflict_id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  graph_type text NOT NULL CHECK (graph_type IN ('person','account','household')),
  reason text NOT NULL CHECK (reason IN ('cardinality_cap','strict_auth_collision','denylisted_identifier')),
  id_type text NOT NULL,
  id_value_hash text NOT NULL,
  existing_profile_id uuid,
  incoming_event_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cdp_idr_conflicts_recent_ix ON cdp_idr_conflicts(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cdp_profile_splits (
  audit_id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_profile_id uuid NOT NULL,
  split_profile_id uuid NOT NULL,
  revoked_edge_ids uuid[] NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cdp_profile_splits_source_ix ON cdp_profile_splits(workspace_id,source_profile_id);

CREATE INDEX IF NOT EXISTS cdp_profile_splits_target_ix ON cdp_profile_splits(workspace_id,split_profile_id);

-- Consent is append-only. Even scheduled or endpoint-specific grants on an ambiguous
-- source require fresh authorization after a split. Invalidations follow the original
-- consent ID across a later merge and disappear when that consent is erased.
CREATE TABLE IF NOT EXISTS cdp_split_grants (
  consent_id uuid PRIMARY KEY REFERENCES cdp_consent_ledger(consent_id) ON DELETE CASCADE,
  audit_id uuid NOT NULL
);
CREATE OR REPLACE VIEW cdp_effective_consent AS
  SELECT l.workspace_id, l.profile_id, l.endpoint_id, l.channel, l.purpose, l.source, l.effective_at,
         l.status
    FROM cdp_consent_ledger l
    WHERE NOT EXISTS (SELECT 1 FROM cdp_split_grants g WHERE g.consent_id = l.consent_id);

-- Invalidation of a raw grant must outlive either owner's ledger, but never
-- outlive the raw event. Adopt invalidations from pre-journal installations.
CREATE TABLE IF NOT EXISTS cdp_split_event_grants (
  event_row_id uuid PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE
);
INSERT INTO cdp_split_event_grants (event_row_id)
  SELECT e.id FROM cdp_split_grants g JOIN cdp_consent_ledger l USING (consent_id)
    JOIN events e ON e.workspace_id = l.workspace_id AND e.event_id = l.evidence->>'event_id'
  WHERE l.source = 'v1_consent' AND e.event_name = 'consent_updated' AND e.consent_stated
    AND e.consent_scope IN ('marketing', 'analytics')
  ON CONFLICT DO NOTHING;

-- Preserve negative transitions, including analytics-only marketing downgrades.
CREATE OR REPLACE VIEW cdp_consent_transitions AS
  SELECT e.workspace_id, e.person_keys, e.occurred_at, e.consent_scope,
         e.event_name = 'consent_updated' AND NOT EXISTS (
           SELECT 1 FROM cdp_split_event_grants g WHERE g.event_row_id = e.id
         ) AS can_grant
    FROM events e WHERE e.consent_stated;

-- Raw events expire independently and their IDs are unique per source. Keep only
-- the erasure digests of the event that actually won the projection.
ALTER TABLE cdp_events ADD COLUMN IF NOT EXISTS erasure_hashes text[];
CREATE INDEX IF NOT EXISTS cdp_events_erasure_ix ON cdp_events USING gin(erasure_hashes)
  WHERE erasure_hashes IS NOT NULL;

CREATE TABLE IF NOT EXISTS cdp_accounts (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL DEFAULT uuidv7(),
  external_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,account_id),
  UNIQUE(workspace_id,external_id)
);
CREATE TABLE IF NOT EXISTS cdp_account_memberships (
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,account_id,profile_id),
  FOREIGN KEY(workspace_id,account_id) REFERENCES cdp_accounts(workspace_id,account_id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,profile_id) REFERENCES cdp_profiles(workspace_id,profile_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cdp_account_memberships_person_ix ON cdp_account_memberships(workspace_id,profile_id);
CREATE TABLE IF NOT EXISTS cdp_households (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  household_id uuid NOT NULL DEFAULT uuidv7(),
  external_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,household_id),
  UNIQUE(workspace_id,external_id)
);
CREATE TABLE IF NOT EXISTS cdp_household_memberships (
  workspace_id uuid NOT NULL,
  household_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,household_id,profile_id),
  FOREIGN KEY(workspace_id,household_id) REFERENCES cdp_households(workspace_id,household_id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,profile_id) REFERENCES cdp_profiles(workspace_id,profile_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cdp_household_memberships_person_ix ON cdp_household_memberships(workspace_id,profile_id);

CREATE SCHEMA IF NOT EXISTS cdp_related;
CREATE OR REPLACE VIEW cdp_related.account AS
  SELECT m.workspace_id, m.profile_id, m.account_id, a.external_id
  FROM cdp_account_memberships m JOIN cdp_accounts a USING (workspace_id, account_id)
  LEFT JOIN cdp_idr_policies p ON p.workspace_id = m.workspace_id WHERE coalesce(p.enable_account_graph, true);
CREATE OR REPLACE VIEW cdp_related.household AS
  SELECT m.workspace_id, m.profile_id, m.household_id, h.external_id
  FROM cdp_household_memberships m JOIN cdp_households h USING (workspace_id, household_id)
  JOIN cdp_idr_policies p ON p.workspace_id = m.workspace_id AND p.enable_household_graph;

-- Identity ownership has several writers (including bulk inserts, admin profiles and merges).
-- Audit the actual owner transition in the same statement. Refreshes of last_seen_at do not add links.
CREATE OR REPLACE FUNCTION cdp_record_person_edge() RETURNS trigger LANGUAGE plpgsql AS $edge$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.profile_id = NEW.profile_id THEN RETURN NEW; END IF;
    UPDATE cdp_identity_edges SET revoked_at = now(), revoked_reason = 'ownership_changed'
      WHERE workspace_id = OLD.workspace_id AND graph_type = 'person' AND profile_id = OLD.profile_id
        AND id_type = OLD.id_type AND id_value_norm = OLD.id_value_norm AND revoked_at IS NULL;
  END IF;
  INSERT INTO cdp_identity_edges(workspace_id, graph_type, profile_id, id_type, id_value_norm, source_event_id, linked_at)
    VALUES (NEW.workspace_id, 'person', NEW.profile_id, NEW.id_type, NEW.id_value_norm,
            NEW.source_event_id, CASE WHEN TG_OP = 'INSERT' THEN NEW.first_seen_at ELSE now() END);
  RETURN NEW;
END;
$edge$;
-- Pre-journal installations committed this trigger and the backfill in the same transaction.
DO $install$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = 'cdp_identities'::regclass AND tgname = 'cdp_person_edge'
  ) THEN
    ALTER TABLE cdp_identities ADD COLUMN IF NOT EXISTS source_event_id text;
    CREATE TRIGGER cdp_person_edge
      AFTER INSERT OR UPDATE OF profile_id ON cdp_identities
      FOR EACH ROW EXECUTE FUNCTION cdp_record_person_edge();
    INSERT INTO cdp_identity_edges(workspace_id, graph_type, profile_id, id_type, id_value_norm, source_event_id, linked_at)
      SELECT workspace_id, 'person', profile_id, id_type, id_value_norm, source_event_id, first_seen_at
      FROM cdp_identities ON CONFLICT (workspace_id,graph_type,id_type,id_value_norm) WHERE revoked_at IS NULL DO NOTHING;
  END IF;
END;
$install$;

ALTER TABLE cdp_profiles ADD COLUMN IF NOT EXISTS previous_audiences_cache jsonb;
ALTER TABLE cdp_audiences ADD COLUMN IF NOT EXISTS graph_usable boolean NOT NULL DEFAULT true;
ALTER TABLE cdp_data_graphs ADD COLUMN IF NOT EXISTS audiences_ready boolean NOT NULL DEFAULT true;
