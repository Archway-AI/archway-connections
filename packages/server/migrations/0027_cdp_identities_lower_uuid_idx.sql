-- Mixed-case UUID customer and external ids are looked up case-insensitively under FORCE ROW LEVEL SECURITY.
-- PostgreSQL cannot push lower(id_value_norm) ahead of an RLS policy because lower() is not leakproof,
-- whereas equality under an ICU case-insensitive collation uses leakproof texteq and plans an Index Scan
-- even for NOBYPASSRLS runtime roles under FORCE RLS.
CREATE COLLATION IF NOT EXISTS public.archway_ci (
  provider = icu,
  locale = 'und-u-ks-level2',
  deterministic = false
);
--> statement-breakpoint
-- Core migrations run before the optional CDP tables exist, so the index is created only when cdp_identities is present.
-- runCdpMigrations calls archway_force_workspace_rls() after it creates the CDP tables, so that function creates the
-- index too, for a database that installs CDP after this migration.
DO $$
BEGIN
  IF to_regclass('public.cdp_identities') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS cdp_identities_lower_uuid_ix
      ON public.cdp_identities (workspace_id, id_type, id_value_norm COLLATE public.archway_ci)
      WHERE id_type IN ('customer_id', 'external_id');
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
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_force_workspace_rls() FROM PUBLIC;
