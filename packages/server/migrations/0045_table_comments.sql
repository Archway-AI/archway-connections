-- Catalog descriptions (COMMENT ON TABLE) for all core Connections tables and optional CDP tables.
--
-- Defined as an idempotent helper invoked by this core migration and again by `runCdpMigrations()`
-- whenever optional CDP tables are created later, so fresh core->CDP installs and upgraded
-- core+CDP installs end up with identical catalog comments.
CREATE OR REPLACE FUNCTION public.archway_apply_table_comments()
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  item record;
BEGIN
  FOR item IN
    SELECT *
    FROM (VALUES
      -- Core routing, workspace, and delivery runtime tables
      ('workspaces', 'Root multi-tenant workspace boundary; every workspace-scoped table enforces FORCE RLS against workspaces.id.'),
      ('sources', 'Event ingestion sources (HTTP write keys, signed engine/webhook secrets, reverse ETL, and connectors) with default consent scopes.'),
      ('destinations', 'Configured downstream destination adapters, event filters, consent categories, credential refs, and concurrency/rate limits.'),
      ('events', 'Canonical consent-gated events accepted per (source_id, event_id); system of record for delivery, retries, and replay.'),
      ('deliveries', 'Per-destination delivery queue claimed via FOR UPDATE SKIP LOCKED with leases, retry schedules, and optional per-person ordering.'),
      ('delivery_log', 'PII-safe, secret-free audit log of destination delivery attempts and redacted HTTP outcomes.'),
      ('rate_buckets', 'Shared token-bucket rate limiter state per destination across worker processes.'),
      ('source_rate_windows', 'Fixed one-minute public ingest rate-limit counters shared across API processes per source.'),
      ('destination_runtime', 'Shared circuit breaker, probe lease, and Retry-After pause state per destination across worker processes.'),
      ('alert_state', 'Per-destination operational alert cooldown timestamps shared across workers.'),
      ('source_partitions', 'Durable partition cursors, unit budgets, and stop markers per (workspace_id, source_id, partition_key).'),
      -- Always-on privacy, consent, compliance, and attribution tables
      ('erasure_receipts', 'Hash-only audit receipts proving per-person erasure execution, cancelled deliveries, and sink outcomes without storing PII.'),
      ('consent_withdrawals', 'Latest effective consent withdrawal cutoff per (workspace_id, person_key) enforced during routing, late arrivals, and replays.'),
      ('privacy_erasure_tombstones', 'Always-on hashed person tombstones preventing erased identities from resurrecting via late events or backfills.'),
      ('privacy_erasure_pending_sinks', 'Crash-safe sealed queue of pending downstream warehouse and sink deletions for active erasure requests.'),
      ('compliance_erasure_certificates', 'Append-only hash-chained, HMAC-signed compliance certificates proving per-receipt erasure without raw PII.'),
      ('compliance_erasure_fanout', 'Per-target downstream erasure fan-out status (vendors, cross-wedge webhooks, ClickHouse, and warehouses) for a certificate.'),
      ('order_attribution', 'Consent-gated paid-order attribution facts separated from raw order events and queried via order_attribution_readable.'),
      ('attribution_refusals', 'Dated and permanent consent refusals or system closure markers hiding order attribution facts or click IDs.'),
      ('attribution_links', 'Daily graph edges linking order/checkout anchors to person or visitor hashes for attribution refusal traversal.'),
      -- Reverse ETL tables
      ('retl_syncs', 'Reverse ETL SQL sync definitions, schedules, dependency graph, and run-lease state.'),
      ('retl_sync_state', 'Per-row SHA-256 diff checkpoints and non-PII opaque identity state for Reverse ETL syncs.'),
      ('retl_sync_runs', 'Historical and in-flight execution ledger for Reverse ETL runs, including cancellation and warehouse stop receipts.'),
      ('retl_sync_drafts', 'Staged schedule, column-mapping, and SQL query change proposals awaiting review for Reverse ETL syncs.'),
      ('retl_sync_triggers', 'Manual incremental, full-resync, and CDC-reset trigger requests queued for Reverse ETL syncs.'),
      ('retl_sync_retirements', 'Durable retirement receipts retained after a Reverse ETL sync and its checkpoints are deleted.'),
      -- Governance, links, creators, config-as-code, and Shopify bridge tables
      ('engine_rejections', 'PII-safe record of signed engine webhooks acknowledged and rejected before routing.'),
      ('tracking_plans', 'Versioned event contract schemas and enforcement modes (observe, quarantine, drop) per workspace.'),
      ('tracking_plan_violations', 'Recorded contract violations and quarantine review state for events failing an active tracking plan.'),
      ('tracking_plan_windows', 'Per-minute event counts tracked per (workspace_id, source_id, event_name) for tracking-plan volume monitoring.'),
      ('link_domain_configs', 'Workspace custom short-link domains, Apple Universal Links (AASA), and Android App Links (assetlinks.json) configuration.'),
      ('short_links', 'Branded short links with Universal/App Link routes, fallback URLs, UTM parameters, and click counters.'),
      ('deferred_link_intents', 'Single-use deterministic deferred deep-link intents storing SHA-256 token hashes only.'),
      ('config_apply_receipts', 'Durable idempotency receipts for transactional archway.connections.config.v1 configuration applies.'),
      ('shopify_shops', 'Provisioned Shopify shop bindings, installation generations, web pixel sources, and erasure locks.'),
      ('shopify_erasures', 'Durable Shopify customer and shop redaction jobs keyed by shop_workspace_id so they outlive workspace deletion until completed.'),
      ('shopify_order_bodies', 'SHA-256 order-body ownership index mapping signed Shopify webhooks to their originating shop workspace.'),
      ('creators', 'Workspace creator directory keyed by caller handle for discount-code attribution.'),
      ('creator_codes', 'Time-bounded historical assignments of discount codes to creators.'),
      -- Optional CDP, JourneyEngine, In-App / Bell Inbox, and Lists tables
      ('cdp_schema_migrations', 'Applied optional CDP migration names tracked by runCdpMigrations; excluded from runtime role grants.'),
      ('cdp_profiles', 'Canonical CDP person profiles with attributes, computed traits cache, audience cache, and suppression state.'),
      ('cdp_identities', 'Normalized identity handles linking external, customer, email, phone, and device IDs to CDP profiles.'),
      ('cdp_profile_merges', 'Audit log of profile merge operations mapping absorbed profiles to surviving canonical profiles.'),
      ('cdp_channel_endpoints', 'Reachable messaging endpoints (email, SMS, push, in-app) and hashed addresses per CDP profile.'),
      ('cdp_consent_ledger', 'Append-only channel and purpose consent ledger entries with effective timestamps and opt-in evidence.'),
      ('cdp_audiences', 'Saved Audience IR definitions and materialization metadata per workspace.'),
      ('cdp_holdout_logs', 'Deterministic experiment and journey holdout assignment logs for lift measurement.'),
      ('journeys', 'Lifecycle journey orchestration definitions per workspace.'),
      ('journey_versions', 'Immutable published journey graph snapshots referenced by active journey_runs.'),
      ('journey_node_status', 'Per-node execution metrics and status rollups for journey versions.'),
      ('journey_runs', 'Active and completed per-profile journey enrollments with idempotent enrollment keys and wait timers.'),
      ('journey_exit_subscriptions', 'Active exit-trigger subscriptions evaluated on incoming events for running journeys.'),
      ('journey_run_steps', 'Ordered step execution history, branch decisions, and random-split outcomes per journey run.'),
      ('in_app_campaigns', 'In-app and bell-inbox campaign definitions and targeting rules.'),
      ('in_app_messages', 'Materialized per-profile in-app/inbox messages with delivery, read, and dismissal state.'),
      ('cdp_events', 'Normalized CDP event stream projections indexed for profile timelines, traits, and journey triggers.'),
      ('commerce_orders', 'Canonical commerce order summaries synced into CDP for LTV traits, audiences, and post-purchase journeys.'),
      ('commerce_products', 'Synced commerce product catalog metadata for CDP merchandising and campaign parity.'),
      ('commerce_product_variants', 'Product variant SKUs, pricing, and inventory metadata linked to commerce_products.'),
      ('cdp_cohort_outbox', 'Consent-checked audience sync delivery outbox with urgent withdrawal prioritization and sealed payloads.'),
      ('cdp_lists', 'Static and managed audience lists per workspace.'),
      ('cdp_list_memberships', 'Profile membership records belonging to cdp_lists.'),
      ('cdp_data_graphs', 'Composable CDP workspace schema graph definitions governing allowed fields, sensitivity, and destination uses.'),
      ('cdp_idr_policies', 'Identity resolution policies (strict auth, identifier cardinality caps, denylists, and account/household graph flags).'),
      ('cdp_identity_edges', 'Active and revoked identity graph edges supporting deterministic resolution and non-destructive profile splits.'),
      ('cdp_idr_conflicts', 'Recorded identity resolution conflicts (cardinality cap, strict-auth collision, or denylisted identifier).'),
      ('cdp_profile_splits', 'Audit log of profile split operations recording source/split profile IDs and revoked identity edges.'),
      ('cdp_split_grants', 'Consent ledger entries invalidated by a profile split so shared-device grants are excluded from effective consent.'),
      ('cdp_split_event_grants', 'Raw event rows invalidated by a profile split so historical cookie grants cannot reactivate split profiles.'),
      ('cdp_accounts', 'B2B account entities resolved by the optional CDP account identity graph.'),
      ('cdp_account_memberships', 'Person-to-account membership edges exposed via cdp_related.account.'),
      ('cdp_households', 'Household entities resolved by the optional CDP household identity graph.'),
      ('cdp_household_memberships', 'Person-to-household membership edges exposed via cdp_related.household.'),
      ('cdp_managed_trait_keys', 'Registry of system- and user-managed computed trait keys per workspace.'),
      ('cdp_computed_traits', 'Definitions of event- and warehouse-derived computed profile traits.'),
      ('cdp_profile_computed_traits', 'Materialized computed trait values per (workspace_id, profile_id, trait_key).'),
      ('cdp_audience_syncs', 'External cohort destination sync configurations, schedules, and sealed credentials.'),
      ('cdp_sync_members', 'Last-delivered cohort membership state per (sync_id, profile_id) used to compute incremental add/remove diffs.'),
      ('cdp_custom_object_types', 'Workspace-defined custom object schemas and bounded feed definitions for CDP personalization.'),
      ('cdp_custom_object_records', 'Custom object records optionally linked to CDP profiles under workspace RLS.'),
      ('cdp_frequency_cap_policies', 'Workspace-level messaging frequency cap rules enforced across journey and campaign sends.'),
      ('cdp_frequency_sends', 'Per-profile messaging send ledger checked against cdp_frequency_cap_policies before delivery.'),
      ('cdp_klaviyo_test_jobs', 'Claimed Klaviyo loopback test subscribe/unsubscribe jobs tracked per channel endpoint.')
    ) AS t(table_name, table_comment)
  LOOP
    IF pg_catalog.to_regclass(pg_catalog.format('public.%I', item.table_name)) IS NOT NULL THEN
      EXECUTE pg_catalog.format('COMMENT ON TABLE public.%I IS %L', item.table_name, item.table_comment);
    END IF;
  END LOOP;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_apply_table_comments() FROM PUBLIC;
--> statement-breakpoint
SELECT public.archway_apply_table_comments();
