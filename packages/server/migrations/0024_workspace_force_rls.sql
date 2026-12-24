-- PostgreSQL 18 tenant isolation hardening: two-step zero-downtime Row Level Security
-- rollout across all workspace-scoped core and optional CDP tables, plus
-- security_invoker = true on security-sensitive views so NOBYPASSRLS runtime roles
-- cannot bypass RLS.
--
-- Two-step zero-downtime rollout:
--   1. `public.archway_apply_workspace_rls()` (invoked automatically by this migration
--      and by `runCdpMigrations()`) applies `ENABLE ROW LEVEL SECURITY`, installs all
--      fail-closed `USING` / `WITH CHECK` policies, and sets `security_invoker = true`
--      on views — WITHOUT `FORCE ROW LEVEL SECURITY`. Non-owner `NOBYPASSRLS` runtime
--      roles (`connections_runtime`) are immediately fail-closed and workspace-isolated
--      while existing table-owner routes keep running without downtime.
--   2. `public.archway_force_workspace_rls()` (opt-in, NOT invoked automatically here)
--      applies `FORCE ROW LEVEL SECURITY` across all core and optional CDP tables once
--      every runtime route and worker uses `withWorkspaceScope` / `withSystemScope`.
--
-- Fail-closed semantics:
--   - Unset or empty `archway.workspace_id` (and `archway.system_scope` <> '1') yields
--     0 rows on SELECT/UPDATE/DELETE and rejects INSERT with SQLSTATE 42501.
--   - Setting `SELECT set_config('archway.workspace_id', '<workspace-uuid>', true)`
--     inside a transaction scopes all reads and writes to that workspace only.
--   - Setting `SELECT set_config('archway.system_scope', '1', true)` inside a transaction
--     authorizes cross-workspace system operations (background workers, migrations).
--
-- Additive and idempotent: safe to apply on core-only installs, core+CDP installs,
-- and later CDP upgrades (runCdpMigrations invokes public.archway_apply_workspace_rls()).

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
    'cdp_sync_members'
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

  -- 2. Tables with a direct `workspace_id` column (core + optional CDP).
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
    'cdp_split_event_grants'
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
