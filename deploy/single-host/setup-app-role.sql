-- Least-privilege PostgreSQL 18 runtime & worker roles for Archway Connections.
--
-- Purpose:
--   Separate schema ownership/migrations (owner role) from:
--     1. `connections_runtime` (`NOSUPERUSER NOBYPASSRLS`): ordinary workspace-scoped HTTP API
--        traffic. Bind `app.workspace_id` with `app.system_scope = '0'` locally.
--        Starting with migration 0049, both scope readers use only canonical keys.
--        EXPLICITLY DENIED cross-workspace system scope (`public.archway_is_system_scope()` returns
--        `false` even if `connections_runtime` executes `SET LOCAL app.system_scope = '1'`).
--        Pre-auth lookups run strictly through narrow `SECURITY DEFINER` lookup functions.
--     2. `connections_worker` (`NOSUPERUSER NOBYPASSRLS`): background delivery, retention,
--        cohort, rETL, erasure, and JourneyEngine worker processes. Fails closed when unscoped
--        and is explicitly authorized for `public.archway_is_system_scope()` when opting in
--        transaction-locally via `app.system_scope = '1'`.
--
-- Run as a provisioning superuser after the owner applies migrations. PostgreSQL 18
-- requires superuser rights to reassert NOSUPERUSER on existing roles.
--   psql -v ON_ERROR_STOP=1 -d connections -f deploy/single-host/setup-app-role.sql
--
-- Password setup (never commit passwords into SQL or git):
--   After running this script, set strong generated passwords interactively in psql:
--     \password connections_runtime
--     \password connections_worker
--   or authenticate over Unix socket peer / client TLS certificates.

DO $$
DECLARE
  rec record;
  invoker_role text := current_user;
  db_owner text;
  priv_role text;
  target_role text;
  fn_sig text;
  preauth_functions text[] := ARRAY[
    'public.archway_lookup_workspace(text)',
    'public.archway_list_workspaces(uuid[])',
    'public.archway_create_workspace(text,text,text)',
    'public.archway_lookup_source_by_key_hash(text,boolean)',
    'public.archway_lookup_engine_source_by_shop(text)',
    'public.archway_lookup_source_by_id(uuid,text)',
    'public.archway_lookup_link_domain_config(text,text)',
    'public.archway_lookup_short_link(text,text,text,timestamptz)',
    'public.archway_lookup_shopify_shop_workspace(text)'
  ];
  admin_functions text[] := ARRAY[
    'public.archway_apply_workspace_rls()',
    'public.archway_force_workspace_rls()',
    'public.archway_apply_table_comments()'
  ];
BEGIN
  SELECT pg_get_userbyid(datdba) INTO db_owner FROM pg_database WHERE datname = current_database();

  -- 1. Create or harden BOTH least-privilege NOBYPASSRLS login roles.
  FOREACH target_role IN ARRAY ARRAY['connections_runtime', 'connections_worker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = target_role) THEN
      EXECUTE format(
        'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS',
        target_role
      );
    ELSE
      EXECUTE format(
        'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS',
        target_role
      );
    END IF;
  END LOOP;

  -- PUBLIC receives TEMP by default; removing only the login grants is insufficient.
  EXECUTE format(
    'REVOKE TEMP ON DATABASE %I FROM PUBLIC, connections_runtime, connections_worker',
    current_database()
  );

  -- Strictly prohibit privilege escalation between the ordinary API role and the worker role.
  IF pg_has_role('connections_runtime', 'connections_worker', 'MEMBER') THEN
    REVOKE connections_worker FROM connections_runtime;
  END IF;
  IF pg_has_role('connections_worker', 'connections_runtime', 'MEMBER') THEN
    REVOKE connections_runtime FROM connections_worker;
  END IF;

  FOREACH target_role IN ARRAY ARRAY['connections_runtime', 'connections_worker'] LOOP
    -- 2. Database and schema access (USAGE only; never CREATE or DDL).
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), target_role);
    EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', target_role);
    EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', target_role);

    -- 3. Minimal DML (SELECT, INSERT, UPDATE, DELETE; never TRUNCATE) on application base tables only.
    --    Explicitly exclude migration bookkeeping tables (`cdp_schema_migrations`, `drizzle.*`).
    FOR rec IN
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public'
        AND tablename <> 'cdp_schema_migrations'
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', rec.tablename, target_role);
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I',
        rec.tablename,
        target_role
      );
    END LOOP;

    IF to_regclass('public.cdp_schema_migrations') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.cdp_schema_migrations FROM %I', target_role);
    END IF;

    -- 4. Read access on public views (configured with security_invoker = true).
    FOR rec IN
      SELECT viewname
      FROM pg_views
      WHERE schemaname = 'public'
    LOOP
      -- Table defaults also apply to views created after an earlier setup run.
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', rec.viewname, target_role);
      EXECUTE format('GRANT SELECT ON public.%I TO %I', rec.viewname, target_role);
    END LOOP;

    IF to_regprocedure('public.attribution_reach(uuid,text[])') IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.attribution_reach(uuid, text[]) TO %I', target_role);
    END IF;

    -- RLS context helpers (SECURITY INVOKER).
    IF to_regprocedure('public.archway_workspace_id()') IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.archway_workspace_id() TO %I', target_role);
    END IF;
    IF to_regprocedure('public.archway_is_system_scope()') IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.archway_is_system_scope() TO %I', target_role);
    END IF;

    -- Narrow SECURITY DEFINER pre-auth lookup functions (never granted to PUBLIC).
    FOREACH fn_sig IN ARRAY preauth_functions LOOP
      IF to_regprocedure(fn_sig) IS NOT NULL THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', fn_sig, target_role);
      END IF;
    END LOOP;

    -- 5. Minimal sequence access required by IDENTITY / BIGSERIAL inserts.
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', target_role);

    -- 6. Optional CDP related-entity schema (`cdp_related`) when CDP is enabled.
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cdp_related') THEN
      EXECUTE format('GRANT USAGE ON SCHEMA cdp_related TO %I', target_role);
      EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA cdp_related TO %I', target_role);
    END IF;

    -- 7. Never grant migration or RLS/comment administration helpers to runtime or worker roles.
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') THEN
      EXECUTE format('REVOKE ALL ON SCHEMA drizzle FROM %I', target_role);
    END IF;

    FOREACH fn_sig IN ARRAY admin_functions LOOP
      IF to_regprocedure(fn_sig) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', fn_sig, target_role);
      END IF;
    END LOOP;

    -- 8. Default privileges for future tables/sequences created by the migration owner role
    --    (resolved via pg_database.datdba so running this script as `postgres` still grants
    --    default privileges for future tables created by the database owner role, e.g. `connections`).
    FOREACH priv_role IN ARRAY ARRAY[db_owner, invoker_role] LOOP
      CONTINUE WHEN priv_role IS NULL;
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
        priv_role,
        target_role
      );
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I',
        priv_role,
        target_role
      );
      IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cdp_related') THEN
        EXECUTE format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA cdp_related GRANT SELECT ON TABLES TO %I',
          priv_role,
          target_role
        );
      END IF;
      EXIT WHEN db_owner = invoker_role;
    END LOOP;
  END LOOP;
END;
$$;
