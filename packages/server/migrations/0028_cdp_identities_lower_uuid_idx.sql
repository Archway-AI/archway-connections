-- Mixed-case UUID customer and external ids are looked up case-insensitively under FORCE ROW LEVEL SECURITY.
-- PostgreSQL cannot push lower(id_value_norm) ahead of an RLS policy because lower() is not leakproof,
-- whereas equality under an ICU case-insensitive collation uses leakproof texteq and plans an Index Scan
-- even for NOBYPASSRLS runtime roles under FORCE RLS.
-- Also indexes journey_runs(workspace_id, profile_id) and journey_run_steps(workspace_id, run_id) for
-- low-latency Profile Decision API holdout lookups.
-- Operations notes:
--   1. Apply this migration before deploying application code that queries COLLATE public.archway_ci.
--   2. CREATE INDEX inside a transactional migration acquires a SHARE lock; on large production tables,
--      pre-create these indexes CONCURRENTLY before running migrations.
--   3. After major OS/ICU library upgrades, REINDEX INDEX CONCURRENTLY cdp_identities_lower_uuid_ix and
--      ALTER COLLATION public.archway_ci REFRESH VERSION if PostgreSQL warns of a collation version mismatch.
CREATE COLLATION IF NOT EXISTS public.archway_ci (
  provider = icu,
  locale = 'und-u-ks-level2',
  deterministic = false
);
--> statement-breakpoint
-- Core migrations run before the optional CDP tables exist, so indexes are created only when the tables exist.
-- runCdpMigrations calls archway_force_workspace_rls() after it creates the CDP tables, so that function creates
-- these indexes too for a database that installs CDP after this migration.
DO $$
BEGIN
  IF to_regclass('public.cdp_identities') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS cdp_identities_lower_uuid_ix
      ON public.cdp_identities (workspace_id, id_type, id_value_norm COLLATE public.archway_ci)
      WHERE id_type IN ('customer_id', 'external_id');
  END IF;
  IF to_regclass('public.journey_runs') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS journey_runs_workspace_profile_ix
      ON public.journey_runs (workspace_id, profile_id);
  END IF;
  IF to_regclass('public.journey_run_steps') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS journey_run_steps_workspace_run_split_ix
      ON public.journey_run_steps (workspace_id, run_id)
      WHERE outcome = 'random_split';
  END IF;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_force_workspace_rls()
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  tbl text;
BEGIN
  FOR tbl IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relrowsecurity = true
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;
  IF to_regclass('public.cdp_identities') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS cdp_identities_lower_uuid_ix
      ON public.cdp_identities (workspace_id, id_type, id_value_norm COLLATE public.archway_ci)
      WHERE id_type IN ('customer_id', 'external_id');
  END IF;
  IF to_regclass('public.journey_runs') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS journey_runs_workspace_profile_ix
      ON public.journey_runs (workspace_id, profile_id);
  END IF;
  IF to_regclass('public.journey_run_steps') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS journey_run_steps_workspace_run_split_ix
      ON public.journey_run_steps (workspace_id, run_id)
      WHERE outcome = 'random_split';
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_force_workspace_rls() FROM PUBLIC;
