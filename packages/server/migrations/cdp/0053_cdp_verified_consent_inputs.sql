-- Snapshot the keys used to evaluate consent, never the grants themselves.
-- A saved draft can change those keys before the published membership changes.
CREATE OR REPLACE FUNCTION cdp_sync_consent_inputs(ws uuid, audience uuid)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  WITH RECURSIVE definitions AS (
    SELECT a.audience_id,a.ir_json FROM cdp_audiences a WHERE a.workspace_id=ws AND a.audience_id=audience
    UNION
    SELECT a.audience_id,a.ir_json FROM definitions d
    CROSS JOIN LATERAL jsonb_path_query(d.ir_json, '$.root.** ? (@.kind == "audience_ref")') ref
    JOIN cdp_audiences a ON a.workspace_id=ws AND a.audience_id::text=lower(ref->>'audienceId')
  ), inputs AS MATERIALIZED (
    SELECT DISTINCT clause->>'channel' AS channel, clause->>'purpose' AS purpose FROM definitions d
    CROSS JOIN LATERAL jsonb_path_query(d.ir_json, '$.root.** ? (@.kind == "consent")') clause
    UNION
    SELECT 'email','marketing' FROM definitions d
    WHERE d.ir_json @? '$.root.** ? (@.kind == "trait" && @.trait == "email_subscribed")'
  )
  SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.channel,i.purpose), '[]'::jsonb)
  FROM inputs i
$$;

-- A prior digest cannot tell us which keys a superseded definition used.
-- Do not backfill from an unpublished graph. Those syncs keep the legacy
-- live comparison until their first successful publication.
UPDATE cdp_audience_syncs s
SET config_json = s.config_json || jsonb_build_object(
  'verified_consent_inputs', cdp_sync_consent_inputs(s.workspace_id,s.audience_id))
WHERE NOT (s.config_json ? 'verified_consent_inputs')
  -- No saved override means the default commerce graph is in effect.
  AND NOT EXISTS (SELECT 1 FROM cdp_data_graphs g
    WHERE g.workspace_id=s.workspace_id AND NOT g.audiences_ready);

CREATE OR REPLACE FUNCTION cdp_sync_candidates(ws uuid, audience uuid, as_of timestamptz,
  allow_email boolean, allow_phone boolean, external_field text, sid uuid, recheck_only boolean)
RETURNS TABLE (profile_id uuid, member jsonb, digest text, in_audience boolean) LANGUAGE sql STABLE AS $$
  WITH inputs AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset(coalesce(
      (SELECT s.config_json->'verified_consent_inputs' FROM cdp_audience_syncs s
       WHERE recheck_only AND s.workspace_id=ws AND s.id=sid AND s.audience_id=audience),
      cdp_sync_consent_inputs(ws,audience)
    )) AS i(channel text,purpose text)
  ), eligible AS (
    SELECT p.profile_id, coalesce(p.audiences_cache->>audience::text='true',false) AS in_audience, jsonb_strip_nulls(jsonb_build_object(
      'email_hash', CASE WHEN allow_email AND permission.email_ok THEN endpoints.email_hash END,
      'phone_hash', CASE WHEN allow_phone AND permission.phone_ok THEN endpoints.phone_hash END,
      'external_id', CASE WHEN external_field = 'profile_id' THEN p.profile_id::text
                          WHEN external_field IS NOT NULL THEN p.attributes ->> external_field END
    )) AS member, CASE WHEN EXISTS (SELECT 1 FROM inputs) THEN (
      SELECT jsonb_agg(latest ORDER BY latest.channel,latest.purpose)::text FROM (
        SELECT DISTINCT ON (c.channel,c.purpose) c.channel,c.purpose,
          CASE WHEN c.status='subscribed'
            AND (c.channel NOT IN ('email','sms','push','whatsapp') OR c.source='v1_consent') AND
            CASE WHEN c.purpose='analytics' THEN router.analytics_denied_at > c.effective_at
                 ELSE router.denied_at >= c.effective_at END
          THEN 'unsubscribed' ELSE c.status END AS status
        FROM cdp_effective_consent c
        WHERE c.workspace_id=ws AND c.profile_id=p.profile_id AND c.effective_at<=as_of
          AND EXISTS (SELECT 1 FROM inputs i WHERE i.channel=c.channel AND (i.purpose IS NULL OR i.purpose=c.purpose))
          AND (c.channel NOT IN ('email','sms','push','whatsapp') OR c.source<>'v1_consent' OR c.status='subscribed')
          AND (c.endpoint_id IS NULL
            OR (c.channel IN ('email','ads') AND c.endpoint_id=endpoints.email_id)
            OR (c.channel IN ('sms','ads') AND c.endpoint_id=endpoints.phone_id))
        ORDER BY c.channel,c.purpose,c.effective_at DESC,(c.status='subscribed'),c.status
      ) latest
    ) END AS consent_state
    FROM cdp_profiles p
    -- Fetch both channels by profile. After an import a per-channel lookup can
    -- scan the workspace once for every profile until statistics catch up.
    -- DISTINCT ON leaves at most one row per channel, so each pair comes
    -- from the same endpoint even when several share a timestamp.
    CROSS JOIN LATERAL (
      SELECT any_value(address_hash) FILTER (WHERE channel='email') AS email_hash,
             any_value(address_hash) FILTER (WHERE channel='sms') AS phone_hash,
             any_value(endpoint_id) FILTER (WHERE channel='email') AS email_id,
             any_value(endpoint_id) FILTER (WHERE channel='sms') AS phone_id
      FROM (
        SELECT DISTINCT ON (channel) channel,address_hash,endpoint_id
        FROM cdp_channel_endpoints
        WHERE workspace_id=ws AND profile_id=p.profile_id AND status='active'
        ORDER BY channel, last_seen_at DESC, endpoint_id
      ) latest
    ) endpoints
    -- Sending an identifier to a cohort destination is ad activation, so it keeps the router's cookie cutoff.
    CROSS JOIN LATERAL (
      SELECT
        max(c.effective_at) FILTER (WHERE c.status='subscribed' AND c.channel IN ('email','ads')
          AND (c.endpoint_id IS NULL OR c.endpoint_id=endpoints.email_id)) AS email_at,
        max(c.effective_at) FILTER (WHERE c.status='subscribed' AND c.channel IN ('sms','ads')
          AND (c.endpoint_id IS NULL OR c.endpoint_id=endpoints.phone_id)) AS phone_at,
        max(c.effective_at) FILTER (WHERE c.status<>'subscribed' AND c.channel IN ('email','ads')
          AND (c.endpoint_id IS NULL OR c.endpoint_id=endpoints.email_id)) AS email_denied_at,
        max(c.effective_at) FILTER (WHERE c.status<>'subscribed' AND c.channel IN ('sms','ads')
          AND (c.endpoint_id IS NULL OR c.endpoint_id=endpoints.phone_id)) AS phone_denied_at
      FROM cdp_effective_consent c
      WHERE c.workspace_id=ws AND c.profile_id=p.profile_id AND c.purpose='marketing' AND c.effective_at<=as_of
    ) grants
    CROSS JOIN LATERAL (
        SELECT max(w.effective_at) AS denied_at,
               max(w.effective_at) FILTER (WHERE w.scope IN ('denied','unknown')) AS analytics_denied_at
        FROM consent_withdrawal_times w WHERE w.workspace_id=ws AND w.scope <> 'marketing'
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
    CROSS JOIN LATERAL (
      SELECT grants.email_at > greatest('-infinity',grants.email_denied_at,router.denied_at) AS email_ok,
             grants.phone_at > greatest('-infinity',grants.phone_denied_at,router.denied_at) AS phone_ok
    ) permission
    WHERE p.workspace_id=ws AND p.suppressed_at IS NULL
      AND (permission.email_ok OR permission.phone_ok)
      -- Rechecks can only narrow a prior sync. New candidates always require a
      -- published graph. Both paths still evaluate live consent and endpoints.
      AND (recheck_only OR NOT EXISTS (
        SELECT 1 FROM cdp_data_graphs g WHERE g.workspace_id=ws AND NOT g.audiences_ready))
      AND ((NOT recheck_only AND p.audiences_cache->>audience::text='true') OR EXISTS (
        SELECT 1 FROM cdp_sync_members m WHERE m.workspace_id=ws AND m.sync_id=sid
          AND m.profile_id=p.profile_id AND (NOT recheck_only OR m.audience_id=audience)))
  )
  SELECT e.profile_id,e.member,encode(sha256(convert_to(e.member::text || coalesce(e.consent_state,''),'UTF8')),'hex'),e.in_audience
    FROM eligible e WHERE e.member <> '{}'::jsonb
$$;
