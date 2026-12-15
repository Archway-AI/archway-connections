-- Trust belongs to the projected event and survives raw router retention.
-- Historical rows without source evidence remain unverified.
ALTER TABLE cdp_events ADD COLUMN source_trust integer NOT NULL DEFAULT 0;

-- Remember retired names without retaining deleted definitions or filters.
CREATE TABLE cdp_managed_trait_keys (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  key text NOT NULL, ready boolean NOT NULL DEFAULT false,
  PRIMARY KEY (workspace_id, key)
);

CREATE TABLE cdp_computed_traits (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  key text NOT NULL, name text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('events','data_graph')),
  event_name text, entity_name text, property_path text,
  aggregation text NOT NULL CHECK (aggregation IN ('count','sum','avg','min','max','first','last','most_frequent','exists')),
  "window" text NOT NULL CHECK ("window" IN ('7d','30d','90d','365d','lifetime')),
  filter_json jsonb NOT NULL DEFAULT '{}', enabled boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, key)
);
CREATE TABLE cdp_profile_computed_traits (
  workspace_id uuid NOT NULL, profile_id uuid NOT NULL, trait_key text NOT NULL,
  value_json jsonb NOT NULL, computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, profile_id, trait_key),
  FOREIGN KEY (workspace_id, profile_id) REFERENCES cdp_profiles(workspace_id, profile_id) ON DELETE CASCADE
);

CREATE TABLE cdp_audience_syncs (
  id uuid PRIMARY KEY DEFAULT uuidv7(), workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  audience_id uuid NOT NULL, destination_type text NOT NULL, name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true, config_json jsonb NOT NULL,
  sealed_credentials text NOT NULL, schedule_minutes integer NOT NULL DEFAULT 60 CHECK (schedule_minutes BETWEEN 1 AND 10080),
  last_synced_at timestamptz, last_generation bigint NOT NULL DEFAULT 0,
  UNIQUE (workspace_id, name), UNIQUE (workspace_id, id, audience_id),
  FOREIGN KEY (workspace_id, audience_id) REFERENCES cdp_audiences(workspace_id, audience_id)
);

-- The member snapshot must survive removal of the profile and its contact endpoints.
CREATE TABLE cdp_sync_members (
  workspace_id uuid NOT NULL, sync_id uuid NOT NULL, audience_id uuid NOT NULL, profile_id uuid NOT NULL,
  sealed_payload text NOT NULL, payload_digest text NOT NULL,
  PRIMARY KEY (workspace_id, sync_id, profile_id),
  FOREIGN KEY (workspace_id, sync_id, audience_id)
    REFERENCES cdp_audience_syncs(workspace_id, id, audience_id) ON DELETE CASCADE
);
CREATE INDEX cdp_sync_members_profile_ix ON cdp_sync_members(workspace_id, profile_id);

-- Existing router events retain their IDs and payloads. They have no sync_id and
-- only the original router drain may consume them.
ALTER TABLE cdp_cohort_outbox
  ADD COLUMN id uuid NOT NULL DEFAULT uuidv7() UNIQUE,
  ADD COLUMN sync_id uuid, ADD COLUMN audience_id uuid, ADD COLUMN profile_id uuid,
  ADD COLUMN generation bigint, ADD COLUMN action text CHECK (action IN ('add','remove')),
  ADD COLUMN idempotency_key text UNIQUE, ADD COLUMN priority text CHECK (priority IN ('normal','urgent')),
  ADD COLUMN status text CHECK (status IN ('pending','leased','delivered','dead_letter')),
  ADD COLUMN next_attempt_at timestamptz, ADD COLUMN last_error text, ADD COLUMN sealed_payload text,
  ADD COLUMN payload_digest text, ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD FOREIGN KEY (workspace_id, sync_id, audience_id)
    REFERENCES cdp_audience_syncs(workspace_id, id, audience_id) ON DELETE CASCADE,
  ADD CHECK (sync_id IS NULL OR (profile_id IS NOT NULL AND audience_id IS NOT NULL AND generation IS NOT NULL
    AND action IS NOT NULL AND priority IS NOT NULL AND status IS NOT NULL AND idempotency_key IS NOT NULL
    AND next_attempt_at IS NOT NULL AND payload_digest IS NOT NULL));
CREATE INDEX cdp_cohort_due_ix ON cdp_cohort_outbox(workspace_id, sync_id, priority DESC, next_attempt_at)
  WHERE status IN ('pending','leased');
CREATE INDEX cdp_cohort_order_ix ON cdp_cohort_outbox(workspace_id, sync_id, profile_id, generation)
  WHERE status IN ('pending','leased');

-- A sync row is the serialization point for sending, membership changes and revocations.
CREATE FUNCTION cdp_remove_members(ws uuid, sid uuid, ids uuid[], urgent boolean, at_time timestamptz)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE gen bigint;
BEGIN
  IF cardinality(ids) = 0 THEN RETURN; END IF;
  PERFORM 1 FROM cdp_audience_syncs WHERE workspace_id=ws AND id=sid FOR UPDATE;
  DELETE FROM cdp_cohort_outbox WHERE workspace_id=ws AND sync_id=sid AND profile_id=ANY(ids)
    AND action='add' AND status IN ('pending','leased');
  UPDATE cdp_cohort_outbox SET sealed_payload=NULL,updated_at=at_time
    WHERE workspace_id=ws AND sync_id=sid AND profile_id=ANY(ids) AND action='add' AND status='dead_letter' AND sealed_payload IS NOT NULL;
  IF urgent THEN
    UPDATE cdp_cohort_outbox SET priority='urgent', next_attempt_at=at_time, updated_at=at_time
      WHERE workspace_id=ws AND sync_id=sid AND profile_id=ANY(ids) AND action='remove' AND status='pending' AND priority='normal';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cdp_sync_members WHERE workspace_id=ws AND sync_id=sid AND profile_id=ANY(ids)) THEN RETURN; END IF;
  UPDATE cdp_audience_syncs SET last_generation=last_generation+1 WHERE workspace_id=ws AND id=sid
    RETURNING last_generation INTO gen;
  WITH removed AS (
    DELETE FROM cdp_sync_members WHERE workspace_id=ws AND sync_id=sid AND profile_id=ANY(ids) RETURNING *
  ), delta AS (
    SELECT *, concat_ws(':',ws,sid,audience_id,profile_id,gen,'remove') AS k FROM removed
  )
  INSERT INTO cdp_cohort_outbox(workspace_id, event_id, payload_json, sync_id, audience_id, profile_id,
    generation, action, idempotency_key, priority, status, next_attempt_at, sealed_payload, payload_digest, created_at, updated_at)
  SELECT ws, k, '{}', sid, audience_id, profile_id, gen, 'remove', k, CASE WHEN urgent THEN 'urgent' ELSE 'normal' END,
    'pending', at_time, sealed_payload, payload_digest, at_time, at_time FROM delta;
END $$;

CREATE FUNCTION cdp_revoke_members(ws uuid, ids uuid[], at_time timestamptz)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE sid uuid;
BEGIN
  IF cardinality(ids) = 0 THEN RETURN; END IF;
  PERFORM 1 FROM cdp_profiles WHERE workspace_id=ws AND profile_id=ANY(ids) ORDER BY profile_id FOR NO KEY UPDATE;
  FOR sid IN SELECT id FROM cdp_audience_syncs WHERE workspace_id=ws ORDER BY id FOR UPDATE LOOP
    PERFORM cdp_remove_members(ws,sid,ids,true,at_time);
  END LOOP;
END $$;

-- Use the same live view at materialization and at the send boundary. A new
-- withdrawal can take effect while an older cohort snapshot is still cached.
CREATE FUNCTION cdp_sync_candidates(ws uuid, audience uuid, as_of timestamptz,
  allow_email boolean, allow_phone boolean, external_field text, sid uuid)
RETURNS TABLE (profile_id uuid, member jsonb, digest text, in_audience boolean) LANGUAGE sql STABLE AS $$
  WITH eligible AS (
    SELECT p.profile_id, coalesce(p.audiences_cache->>audience::text='true',false) AS in_audience, jsonb_strip_nulls(jsonb_build_object(
      'email_hash', CASE WHEN allow_email AND grants.email_at>greatest(grants.denied_at,router.denied_at) THEN email.address_hash END,
      'phone_hash', CASE WHEN allow_phone AND grants.phone_at>greatest(grants.denied_at,router.denied_at) THEN phone.address_hash END,
      'external_id', CASE WHEN external_field = 'profile_id' THEN p.profile_id::text
                          WHEN external_field IS NOT NULL THEN p.attributes ->> external_field END
    )) AS member
    FROM cdp_profiles p
    LEFT JOIN LATERAL (
      SELECT address_hash,endpoint_id FROM cdp_channel_endpoints
      WHERE workspace_id=ws AND profile_id=p.profile_id AND channel='email' AND status='active'
      ORDER BY last_seen_at DESC, endpoint_id LIMIT 1
    ) email ON true
    LEFT JOIN LATERAL (
      SELECT address_hash,endpoint_id FROM cdp_channel_endpoints
      WHERE workspace_id=ws AND profile_id=p.profile_id AND channel='sms' AND status='active'
      ORDER BY last_seen_at DESC, endpoint_id LIMIT 1
    ) phone ON true
    CROSS JOIN LATERAL (
      SELECT
        max(c.effective_at) FILTER (WHERE c.status='subscribed' AND c.channel IN ('email','ads')
          AND (c.endpoint_id IS NULL OR c.endpoint_id=email.endpoint_id)) AS email_at,
        max(c.effective_at) FILTER (WHERE c.status='subscribed' AND c.channel IN ('sms','ads')
          AND (c.endpoint_id IS NULL OR c.endpoint_id=phone.endpoint_id)) AS phone_at,
        coalesce(max(c.effective_at) FILTER (WHERE c.status<>'subscribed'),'-infinity') AS denied_at
      FROM cdp_effective_consent c
      WHERE c.workspace_id=ws AND c.profile_id=p.profile_id AND c.purpose='marketing' AND c.effective_at<=as_of
    ) grants
    CROSS JOIN LATERAL (
        SELECT max(w.effective_at) AS denied_at FROM consent_withdrawals w WHERE w.workspace_id=ws AND w.scope <> 'marketing'
          AND w.effective_at <=as_of
          AND ((left(w.person_key,4)='uid:' AND lower(btrim(substr(w.person_key,5)))=p.profile_id::text) OR EXISTS (
            SELECT 1 FROM cdp_identities i WHERE i.workspace_id=ws AND i.profile_id=p.profile_id
              AND CASE i.id_type
                WHEN 'instance_id' THEN left(w.person_key,4)='iid:' AND btrim(substr(w.person_key,5))=i.id_value_norm
                WHEN 'email_hash' THEN w.person_key='em:'||i.id_value_norm
                WHEN 'phone_hash' THEN w.person_key='ph:'||i.id_value_norm
                ELSE left(w.person_key,4)='uid:' AND (btrim(substr(w.person_key,5))=i.id_value_norm OR
                  (i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    AND lower(btrim(substr(w.person_key,5)))=lower(i.id_value_norm)))
              END))
    ) router
    WHERE p.workspace_id=ws AND p.suppressed_at IS NULL AND (
        p.audiences_cache->>audience::text='true' OR EXISTS (
          SELECT 1 FROM cdp_sync_members m WHERE m.workspace_id=ws AND m.sync_id=sid AND m.profile_id=p.profile_id))
      AND greatest(grants.email_at,grants.phone_at)>greatest(grants.denied_at,router.denied_at)
      AND NOT EXISTS (SELECT 1 FROM cdp_data_graphs g WHERE g.workspace_id=ws AND NOT g.audiences_ready)
  )
  SELECT e.profile_id,e.member,encode(sha256(convert_to(e.member::text,'UTF8')),'hex'),e.in_audience
    FROM eligible e WHERE e.member <> '{}'::jsonb
$$;
