-- CDP parity with archway-campaigns. Applied by runCdpMigrations after 0014_cdp_lists.sql.
-- 0018 is left free for the core PG18 RLS migration.
-- Each section belongs to one workstream. Keep DDL idempotent (IF NOT EXISTS / DROP ... IF EXISTS).

-- ===== Section: consent, endpoints and profiles =====
-- A web cookie/tracking withdrawal governs the ads and analytics channels. In the consent state a sync
-- compares, an explicit messaging row (any source but 'v1_consent') stands on its own: only an explicit
-- unsubscribe or suppression on that channel changes it. A withdrawal still ends a grant that cookie
-- consent wrote ('v1_consent'). The channel list matches packages/server/src/cdp/consent-channels.ts.
CREATE OR REPLACE FUNCTION cdp_sync_candidates(ws uuid, audience uuid, as_of timestamptz,
  allow_email boolean, allow_phone boolean, external_field text, sid uuid)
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
    WHERE p.workspace_id=ws AND p.suppressed_at IS NULL AND (
        p.audiences_cache->>audience::text='true' OR EXISTS (
          SELECT 1 FROM cdp_sync_members m WHERE m.workspace_id=ws AND m.sync_id=sid AND m.profile_id=p.profile_id))
      AND (permission.email_ok OR permission.phone_ok)
      AND NOT EXISTS (SELECT 1 FROM cdp_data_graphs g WHERE g.workspace_id=ws AND NOT g.audiences_ready)
  )
  SELECT e.profile_id,e.member,encode(sha256(convert_to(e.member::text || coalesce(e.consent_state,''),'UTF8')),'hex'),e.in_audience
    FROM eligible e WHERE e.member <> '{}'::jsonb
$$;

-- WhatsApp is a messaging channel of its own. Every existing row passed the narrower check, so NOT VALID skips the scan.
ALTER TABLE cdp_consent_ledger DROP CONSTRAINT IF EXISTS cdp_consent_ledger_channel_check;
ALTER TABLE cdp_consent_ledger ADD CONSTRAINT cdp_consent_ledger_channel_check
  CHECK (channel IN ('email', 'sms', 'whatsapp', 'push', 'in_app', 'ads', 'analytics')) NOT VALID;
ALTER TABLE cdp_channel_endpoints DROP CONSTRAINT IF EXISTS cdp_channel_endpoints_channel_check;
ALTER TABLE cdp_channel_endpoints ADD CONSTRAINT cdp_channel_endpoints_channel_check
  CHECK (channel IN ('email', 'sms', 'whatsapp', 'push_apns', 'push_fcm', 'push_web', 'in_app_web', 'in_app_mobile')) NOT VALID;


-- ===== Section: catalog and custom objects =====
-- Product catalog. A product's price_minor is its lowest active variant price, kept by the upsert route.
-- commerce_products is the table behind the default Data Graph's "catalog" model (product_id, title, price_minor).
CREATE TABLE IF NOT EXISTS commerce_products (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  product_id   TEXT NOT NULL CHECK (length(product_id) BETWEEN 1 AND 256),
  title        TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  description  TEXT CHECK (length(description) BETWEEN 1 AND 10000),
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'draft', 'archived')),
  vendor       TEXT CHECK (length(vendor) BETWEEN 1 AND 200),
  categories   JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(categories) = 'array'),
  image_url    TEXT CHECK (length(image_url) BETWEEN 1 AND 2048),
  product_url  TEXT CHECK (length(product_url) BETWEEN 1 AND 2048),
  price_minor  BIGINT CHECK (price_minor >= 0),
  currency     TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, product_id)
);

-- inventory_qty NULL means inventory is not tracked; a negative value is an oversold variant.
CREATE TABLE IF NOT EXISTS commerce_product_variants (
  workspace_id     UUID NOT NULL,
  variant_id       TEXT NOT NULL CHECK (length(variant_id) BETWEEN 1 AND 256),
  product_id       TEXT NOT NULL,
  sku              TEXT CHECK (length(sku) BETWEEN 1 AND 256),
  title            TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'draft', 'archived')),
  price_minor      BIGINT NOT NULL CHECK (price_minor >= 0),
  compare_at_minor BIGINT CHECK (compare_at_minor >= 0),
  currency         TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  inventory_qty    INTEGER,
  image_url        TEXT CHECK (length(image_url) BETWEEN 1 AND 2048),
  product_url      TEXT CHECK (length(product_url) BETWEEN 1 AND 2048),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, variant_id),
  FOREIGN KEY (workspace_id, product_id) REFERENCES commerce_products (workspace_id, product_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS commerce_product_variants_product_ix
  ON commerce_product_variants (workspace_id, product_id);
CREATE INDEX IF NOT EXISTS commerce_product_variants_sku_ix
  ON commerce_product_variants (workspace_id, sku) WHERE sku IS NOT NULL;

-- Merchant custom objects. fields maps a field name to {"type": string|number|integer|boolean|date|datetime, "required": bool};
-- the records route checks attributes against it and stores a date as YYYY-MM-DD and a datetime as a UTC ISO timestamp.
CREATE TABLE IF NOT EXISTS cdp_custom_object_types (
  workspace_id   UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  object_type_id UUID NOT NULL DEFAULT uuidv7(),
  slug           TEXT NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{0,62}$'),
  name           TEXT NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 200),
  fields         JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(fields) = 'object'),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, object_type_id),
  UNIQUE (workspace_id, slug)
);

-- A record linked to a profile is deleted with it (erasure), and moves to the survivor on merge (idr.ts moveMemberships).
CREATE TABLE IF NOT EXISTS cdp_custom_object_records (
  workspace_id   UUID NOT NULL,
  object_type_id UUID NOT NULL,
  record_id      TEXT NOT NULL CHECK (length(record_id) BETWEEN 1 AND 256),
  profile_id     UUID,
  attributes     JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attributes) = 'object'),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, object_type_id, record_id),
  FOREIGN KEY (workspace_id, object_type_id) REFERENCES cdp_custom_object_types (workspace_id, object_type_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, profile_id) REFERENCES cdp_profiles (workspace_id, profile_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS cdp_custom_object_records_profile_ix
  ON cdp_custom_object_records (workspace_id, profile_id, object_type_id) WHERE profile_id IS NOT NULL;



-- ===== Section: journey runtime =====
-- An enrollment that must happen once per occurrence (a date trigger's day) carries an enrollment_key. entry_seq counts a
-- profile's entries per (journey, correlation key) and lets a journey with re-entry enroll the same profile again.
ALTER TABLE journey_runs ADD COLUMN IF NOT EXISTS enrollment_key text;
CREATE UNIQUE INDEX IF NOT EXISTS journey_runs_enrollment_key_ux
  ON journey_runs (workspace_id, journey_id, profile_id, enrollment_key) WHERE enrollment_key IS NOT NULL;



-- ===== End =====
SELECT 1;
