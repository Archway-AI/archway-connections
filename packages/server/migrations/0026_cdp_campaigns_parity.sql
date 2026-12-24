-- CDP parity with archway-campaigns, plus Step 2 FORCE ROW LEVEL SECURITY for the tables it adds.
--
-- This file runs from two places, and both must stay safe:
--   1. The core Drizzle journal, after 0025_enable_force_rls. A core-only database has no CDP tables, so every CDP
--      section below sits in one DO block that does nothing until cdp_profiles exists. On a database that already
--      has CDP (an upgrade from 0025), the block creates the new tables here.
--   2. runCdpMigrations, after 0014_cdp_lists.sql. On a fresh install the core journal runs first, before the CDP
--      tables exist, so this is where the CDP sections first apply.
-- Every statement is idempotent (IF NOT EXISTS / DROP ... IF EXISTS / CREATE OR REPLACE), so the second run is a no-op.
--
-- The file ends by redefining public.archway_apply_workspace_rls() and public.archway_force_workspace_rls() with
-- every table 0024 lists plus the four tenant tables below, and calling both. Either path therefore leaves
-- ENABLE + FORCE ROW LEVEL SECURITY and the archway_workspace_isolation policy on every core, CDP and W0-D table.

DO $cdp_parity$
BEGIN
IF to_regclass('public.cdp_profiles') IS NOT NULL THEN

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



END IF;
END
$cdp_parity$;
--> statement-breakpoint

-- ===== Section: Step 2 FORCE ROW LEVEL SECURITY for the W0-D tables =====
-- Same bodies as 0024, with the W0-D tenant tables added to both lists. Every table is looked up with to_regclass,
-- so the functions stay safe on core-only installs and pick the CDP tables up when runCdpMigrations calls them again.
CREATE OR REPLACE FUNCTION public.archway_apply_workspace_rls()
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  tbl text;
  vw text;
  direct_workspace_tables text[] := ARRAY[
    -- Core routing, privacy, governance, links, config, and Shopify bridge tables
    'sources',
    'destinations',
    'events',
    'deliveries',
    'delivery_log',
    'erasure_receipts',
    'consent_withdrawals',
    'retl_syncs',
    'engine_rejections',
    'privacy_erasure_tombstones',
    'privacy_erasure_pending_sinks',
    'tracking_plans',
    'tracking_plan_violations',
    'tracking_plan_windows',
    'link_domain_configs',
    'short_links',
    'deferred_link_intents',
    'config_apply_receipts',
    'shopify_shops',
    'order_attribution',
    'attribution_refusals',
    'attribution_links',
    -- Optional CDP, JourneyEngine, In-App / Bell Inbox, and Lists tables
    'cdp_profiles',
    'cdp_identities',
    'cdp_profile_merges',
    'cdp_channel_endpoints',
    'cdp_consent_ledger',
    'cdp_audiences',
    'cdp_holdout_logs',
    'journeys',
    'journey_versions',
    'journey_node_status',
    'journey_runs',
    'journey_exit_subscriptions',
    'journey_run_steps',
    'in_app_campaigns',
    'in_app_messages',
    'cdp_events',
    'commerce_orders',
    'cdp_cohort_outbox',
    'cdp_lists',
    'cdp_list_memberships',
    'cdp_data_graphs',
    'cdp_idr_policies',
    'cdp_identity_edges',
    'cdp_idr_conflicts',
    'cdp_profile_splits',
    'cdp_accounts',
    'cdp_account_memberships',
    'cdp_households',
    'cdp_household_memberships',
    'cdp_managed_trait_keys',
    'cdp_computed_traits',
    'cdp_profile_computed_traits',
    'cdp_audience_syncs',
    'cdp_sync_members',
    -- W0-D CDP Campaigns parity: product catalog and merchant custom objects
    'commerce_products',
    'commerce_product_variants',
    'cdp_custom_object_types',
    'cdp_custom_object_records'
  ];
  shop_workspace_tables text[] := ARRAY[
    'shopify_erasures',
    'shopify_order_bodies'
  ];
  destination_child_tables text[] := ARRAY[
    'rate_buckets',
    'destination_runtime'
  ];
  invoker_views text[] := ARRAY[
    'public.consent_withdrawal_times',
    'public.order_attribution_readable',
    'public.cdp_effective_consent',
    'public.cdp_consent_transitions',
    'cdp_related.account',
    'cdp_related.household'
  ];
BEGIN
  -- 1. Root tenant table (`workspaces.id`).
  IF to_regclass('public.workspaces') IS NOT NULL THEN
    ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.workspaces;
    CREATE POLICY archway_workspace_isolation ON public.workspaces
      FOR ALL
      USING (
        id::text = current_setting('archway.workspace_id', true)
        OR current_setting('archway.system_scope', true) = '1'
      )
      WITH CHECK (
        id::text = current_setting('archway.workspace_id', true)
        OR current_setting('archway.system_scope', true) = '1'
      );
  END IF;

  -- 2. Tables with a direct `workspace_id` column (core + optional CDP + W0-D).
  FOREACH tbl IN ARRAY direct_workspace_tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS archway_workspace_isolation ON public.%I', tbl);
      EXECUTE format(
        'CREATE POLICY archway_workspace_isolation ON public.%I FOR ALL '
        || 'USING (workspace_id::text = current_setting(''archway.workspace_id'', true) OR current_setting(''archway.system_scope'', true) = ''1'') '
        || 'WITH CHECK (workspace_id::text = current_setting(''archway.workspace_id'', true) OR current_setting(''archway.system_scope'', true) = ''1'')',
        tbl
      );
    END IF;
  END LOOP;

  -- 3. Tables scoped via `shop_workspace_id` (Shopify redaction queue and order body ownership).
  FOREACH tbl IN ARRAY shop_workspace_tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS archway_workspace_isolation ON public.%I', tbl);
      EXECUTE format(
        'CREATE POLICY archway_workspace_isolation ON public.%I FOR ALL '
        || 'USING (shop_workspace_id::text = current_setting(''archway.workspace_id'', true) OR current_setting(''archway.system_scope'', true) = ''1'') '
        || 'WITH CHECK (shop_workspace_id::text = current_setting(''archway.workspace_id'', true) OR current_setting(''archway.system_scope'', true) = ''1'')',
        tbl
      );
    END IF;
  END LOOP;

  -- 4. Child tables referencing `public.destinations(id)` without a direct `workspace_id` column.
  FOREACH tbl IN ARRAY destination_child_tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS archway_workspace_isolation ON public.%I', tbl);
      EXECUTE format(
        'CREATE POLICY archway_workspace_isolation ON public.%I FOR ALL '
        || 'USING (current_setting(''archway.system_scope'', true) = ''1'' OR EXISTS (SELECT 1 FROM public.destinations d WHERE d.id = %I.destination_id AND d.workspace_id::text = current_setting(''archway.workspace_id'', true))) '
        || 'WITH CHECK (current_setting(''archway.system_scope'', true) = ''1'' OR EXISTS (SELECT 1 FROM public.destinations d WHERE d.id = %I.destination_id AND d.workspace_id::text = current_setting(''archway.workspace_id'', true)))',
        tbl, tbl, tbl
      );
    END IF;
  END LOOP;

  -- 5. Child table referencing `public.sources(id)` (`source_rate_windows`).
  IF to_regclass('public.source_rate_windows') IS NOT NULL THEN
    ALTER TABLE public.source_rate_windows ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.source_rate_windows;
    CREATE POLICY archway_workspace_isolation ON public.source_rate_windows
      FOR ALL
      USING (
        current_setting('archway.system_scope', true) = '1'
        OR EXISTS (
          SELECT 1 FROM public.sources s
          WHERE s.id = source_rate_windows.source_id
            AND s.workspace_id::text = current_setting('archway.workspace_id', true)
        )
      )
      WITH CHECK (
        current_setting('archway.system_scope', true) = '1'
        OR EXISTS (
          SELECT 1 FROM public.sources s
          WHERE s.id = source_rate_windows.source_id
            AND s.workspace_id::text = current_setting('archway.workspace_id', true)
        )
      );
  END IF;

  -- 6. Child table referencing `public.retl_syncs(id)` (`retl_sync_state`).
  IF to_regclass('public.retl_sync_state') IS NOT NULL THEN
    ALTER TABLE public.retl_sync_state ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.retl_sync_state;
    CREATE POLICY archway_workspace_isolation ON public.retl_sync_state
      FOR ALL
      USING (
        current_setting('archway.system_scope', true) = '1'
        OR EXISTS (
          SELECT 1 FROM public.retl_syncs r
          WHERE r.id = retl_sync_state.sync_id
            AND r.workspace_id::text = current_setting('archway.workspace_id', true)
        )
      )
      WITH CHECK (
        current_setting('archway.system_scope', true) = '1'
        OR EXISTS (
          SELECT 1 FROM public.retl_syncs r
          WHERE r.id = retl_sync_state.sync_id
            AND r.workspace_id::text = current_setting('archway.workspace_id', true)
        )
      );
  END IF;

  -- 7. Operational alert cooldown state (`alert_state`, keyed by `<kind>:<destination_id>`).
  IF to_regclass('public.alert_state') IS NOT NULL THEN
    ALTER TABLE public.alert_state ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.alert_state;
    CREATE POLICY archway_workspace_isolation ON public.alert_state
      FOR ALL
      USING (
        current_setting('archway.system_scope', true) = '1'
        OR EXISTS (
          SELECT 1 FROM public.destinations d
          WHERE alert_state.key IN ('breaker:' || d.id::text, 'dead:' || d.id::text, 'lag:' || d.id::text)
            AND d.workspace_id::text = current_setting('archway.workspace_id', true)
        )
      )
      WITH CHECK (
        current_setting('archway.system_scope', true) = '1'
        OR EXISTS (
          SELECT 1 FROM public.destinations d
          WHERE alert_state.key IN ('breaker:' || d.id::text, 'dead:' || d.id::text, 'lag:' || d.id::text)
            AND d.workspace_id::text = current_setting('archway.workspace_id', true)
        )
      );
  END IF;

  -- 8. Optional CDP child tables referencing `public.cdp_consent_ledger` and `public.events`.
  IF to_regclass('public.cdp_split_grants') IS NOT NULL THEN
    ALTER TABLE public.cdp_split_grants ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.cdp_split_grants;
    CREATE POLICY archway_workspace_isolation ON public.cdp_split_grants
      FOR ALL
      USING (
        current_setting('archway.system_scope', true) = '1'
        OR EXISTS (
          SELECT 1 FROM public.cdp_consent_ledger l
          WHERE l.consent_id = cdp_split_grants.consent_id
            AND l.workspace_id::text = current_setting('archway.workspace_id', true)
        )
      )
      WITH CHECK (
        current_setting('archway.system_scope', true) = '1'
        OR EXISTS (
          SELECT 1 FROM public.cdp_consent_ledger l
          WHERE l.consent_id = cdp_split_grants.consent_id
            AND l.workspace_id::text = current_setting('archway.workspace_id', true)
        )
      );
  END IF;

  IF to_regclass('public.cdp_split_event_grants') IS NOT NULL THEN
    ALTER TABLE public.cdp_split_event_grants ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.cdp_split_event_grants;
    CREATE POLICY archway_workspace_isolation ON public.cdp_split_event_grants
      FOR ALL
      USING (
        current_setting('archway.system_scope', true) = '1'
        OR EXISTS (
          SELECT 1 FROM public.events e
          WHERE e.id = cdp_split_event_grants.event_row_id
            AND e.workspace_id::text = current_setting('archway.workspace_id', true)
        )
      )
      WITH CHECK (
        current_setting('archway.system_scope', true) = '1'
        OR EXISTS (
          SELECT 1 FROM public.events e
          WHERE e.id = cdp_split_event_grants.event_row_id
            AND e.workspace_id::text = current_setting('archway.workspace_id', true)
        )
      );
  END IF;

  -- 9. Ensure views evaluate RLS as the invoking runtime role rather than the view owner.
  FOREACH vw IN ARRAY invoker_views LOOP
    IF to_regclass(vw) IS NOT NULL THEN
      EXECUTE format('ALTER VIEW %s SET (security_invoker = true)', vw);
    END IF;
  END LOOP;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_apply_workspace_rls() FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_force_workspace_rls()
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  tbl text;
  all_workspace_tables text[] := ARRAY[
    -- Root tenant table
    'workspaces',
    -- Core routing, privacy, governance, links, config, and Shopify bridge tables
    'sources',
    'destinations',
    'events',
    'deliveries',
    'delivery_log',
    'erasure_receipts',
    'consent_withdrawals',
    'retl_syncs',
    'engine_rejections',
    'privacy_erasure_tombstones',
    'privacy_erasure_pending_sinks',
    'tracking_plans',
    'tracking_plan_violations',
    'tracking_plan_windows',
    'link_domain_configs',
    'short_links',
    'deferred_link_intents',
    'config_apply_receipts',
    'shopify_shops',
    'shopify_erasures',
    'shopify_order_bodies',
    'order_attribution',
    'attribution_refusals',
    'attribution_links',
    'rate_buckets',
    'destination_runtime',
    'source_rate_windows',
    'retl_sync_state',
    'alert_state',
    -- Optional CDP, JourneyEngine, In-App / Bell Inbox, Lists, and split grant tables
    'cdp_profiles',
    'cdp_identities',
    'cdp_profile_merges',
    'cdp_channel_endpoints',
    'cdp_consent_ledger',
    'cdp_audiences',
    'cdp_holdout_logs',
    'journeys',
    'journey_versions',
    'journey_node_status',
    'journey_runs',
    'journey_exit_subscriptions',
    'journey_run_steps',
    'in_app_campaigns',
    'in_app_messages',
    'cdp_events',
    'commerce_orders',
    'cdp_cohort_outbox',
    'cdp_lists',
    'cdp_list_memberships',
    'cdp_data_graphs',
    'cdp_idr_policies',
    'cdp_identity_edges',
    'cdp_idr_conflicts',
    'cdp_profile_splits',
    'cdp_accounts',
    'cdp_account_memberships',
    'cdp_households',
    'cdp_household_memberships',
    'cdp_managed_trait_keys',
    'cdp_computed_traits',
    'cdp_profile_computed_traits',
    'cdp_audience_syncs',
    'cdp_sync_members',
    'cdp_split_grants',
    'cdp_split_event_grants',
    -- W0-D CDP Campaigns parity: product catalog and merchant custom objects
    'commerce_products',
    'commerce_product_variants',
    'cdp_custom_object_types',
    'cdp_custom_object_records'
  ];
BEGIN
  FOREACH tbl IN ARRAY all_workspace_tables LOOP
    IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    END IF;
  END LOOP;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_force_workspace_rls() FROM PUBLIC;
--> statement-breakpoint
SELECT public.archway_apply_workspace_rls();
--> statement-breakpoint
SELECT public.archway_force_workspace_rls();
