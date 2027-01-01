-- Membership can be unpublished while rules rebuild. That is not a withdrawal.
-- Keep one eligibility policy for publication and revalidation. Preserve the
-- seven-argument contract for materialization and existing callers.
CREATE OR REPLACE FUNCTION cdp_sync_candidates(ws uuid, audience uuid, as_of timestamptz,
  allow_email boolean, allow_phone boolean, external_field text, sid uuid, recheck_only boolean)
RETURNS TABLE (profile_id uuid, member jsonb, digest text, in_audience boolean) LANGUAGE sql STABLE AS $$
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
  ), eligible AS (
    SELECT p.profile_id, coalesce(p.audiences_cache->>audience::text='true',false) AS in_audience, jsonb_strip_nulls(jsonb_build_object(
      'email_hash', CASE WHEN allow_email AND permission.email_ok THEN email.address_hash END,
      'phone_hash', CASE WHEN allow_phone AND permission.phone_ok THEN phone.address_hash END,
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
            OR (c.channel IN ('email','ads') AND c.endpoint_id=email.endpoint_id)
            OR (c.channel IN ('sms','ads') AND c.endpoint_id=phone.endpoint_id))
        ORDER BY c.channel,c.purpose,c.effective_at DESC,(c.status='subscribed'),c.status
      ) latest
    ) END AS consent_state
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
    -- Sending an identifier to a cohort destination is ad activation, so it keeps the router's cookie cutoff.
    CROSS JOIN LATERAL (
      SELECT
        max(c.effective_at) FILTER (WHERE c.status='subscribed' AND c.channel IN ('email','ads')
          AND (c.endpoint_id IS NULL OR c.endpoint_id=email.endpoint_id)) AS email_at,
        max(c.effective_at) FILTER (WHERE c.status='subscribed' AND c.channel IN ('sms','ads')
          AND (c.endpoint_id IS NULL OR c.endpoint_id=phone.endpoint_id)) AS phone_at,
        max(c.effective_at) FILTER (WHERE c.status<>'subscribed' AND c.channel IN ('email','ads')
          AND (c.endpoint_id IS NULL OR c.endpoint_id=email.endpoint_id)) AS email_denied_at,
        max(c.effective_at) FILTER (WHERE c.status<>'subscribed' AND c.channel IN ('sms','ads')
          AND (c.endpoint_id IS NULL OR c.endpoint_id=phone.endpoint_id)) AS phone_denied_at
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

CREATE OR REPLACE FUNCTION cdp_sync_candidates(ws uuid, audience uuid, as_of timestamptz,
  allow_email boolean, allow_phone boolean, external_field text, sid uuid)
RETURNS TABLE (profile_id uuid, member jsonb, digest text, in_audience boolean) LANGUAGE sql STABLE AS $$
  SELECT * FROM cdp_sync_candidates(ws,audience,as_of,allow_email,allow_phone,external_field,sid,false)
$$;

CREATE OR REPLACE FUNCTION cdp_recheck_member(ws uuid, pid uuid, at_time timestamptz)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE s cdp_audience_syncs%ROWTYPE;
BEGIN
  PERFORM 1 FROM cdp_profiles WHERE workspace_id=ws AND profile_id=pid FOR NO KEY UPDATE;
  FOR s IN SELECT * FROM cdp_audience_syncs WHERE workspace_id=ws ORDER BY id FOR UPDATE LOOP
    IF NOT EXISTS (
      SELECT 1 FROM cdp_sync_members m
      JOIN cdp_sync_candidates(ws,s.audience_id,at_time,
        (s.config_json->>'allow_email')::boolean,(s.config_json->>'allow_phone')::boolean,
        s.config_json->>'external_id_field',s.id,true) c USING(profile_id)
      WHERE m.workspace_id=ws AND m.sync_id=s.id AND m.profile_id=pid
        AND c.in_audience AND c.digest=m.payload_digest
    ) THEN
      PERFORM cdp_remove_members(ws,s.id,ARRAY[pid],true,at_time);
    END IF;
  END LOOP;
END $$;
