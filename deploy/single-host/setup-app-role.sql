-- Least-privilege PostgreSQL 18 runtime role for Archway Connections.
--
-- Purpose:
--   Separate schema ownership/migrations (owner role) from application runtime
--   traffic (`connections_runtime` with NOBYPASSRLS). Because migration 0024
--   enables Row Level Security on all workspace-scoped tables (with optional
--   `public.archway_force_workspace_rls()` to enforce RLS on the table owner
--   once all routes are scoped), `connections_runtime` fails closed unless a
--   transaction sets `archway.workspace_id` or `archway.system_scope = '1'`.
--
-- Usage (run as the database owner or a superuser after applying migrations):
--   psql -v ON_ERROR_STOP=1 -d connections -f deploy/single-host/setup-app-role.sql
--
-- Password setup (never commit passwords into SQL or git):
--   After running this script, set a strong generated password interactively in psql:
--     \password connections_runtime
--   or authenticate over Unix socket peer / client TLS certificates.

DO $$
DECLARE
  rec record;
  invoker_role text := current_user;
  db_owner text;
  priv_role text;
BEGIN
  SELECT pg_get_userbyid(datdba) INTO db_owner FROM pg_database WHERE datname = current_database();

  -- 1. Create or harden the least-privilege NOBYPASSRLS runtime role.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connections_runtime') THEN
    CREATE ROLE connections_runtime
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION
      NOBYPASSRLS;
  ELSE
    ALTER ROLE connections_runtime WITH
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION
      NOBYPASSRLS;
  END IF;

  -- 2. Database and schema access (USAGE only; never CREATE or DDL).
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO connections_runtime', current_database());
  GRANT USAGE ON SCHEMA public TO connections_runtime;
  REVOKE CREATE ON SCHEMA public FROM connections_runtime;

  -- 3. Minimal DML (SELECT, INSERT, UPDATE, DELETE) on application base tables only.
  --    Explicitly exclude migration bookkeeping tables (`cdp_schema_migrations`, `drizzle.*`).
  FOR rec IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename <> 'cdp_schema_migrations'
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM connections_runtime', rec.tablename);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO connections_runtime',
      rec.tablename
    );
  END LOOP;

  IF to_regclass('public.cdp_schema_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.cdp_schema_migrations FROM connections_runtime;
  END IF;

  -- 4. Read access on public views (configured with security_invoker = true by migration 0024).
  FOR rec IN
    SELECT viewname
    FROM pg_views
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('GRANT SELECT ON public.%I TO connections_runtime', rec.viewname);
  END LOOP;

  IF to_regprocedure('public.attribution_reach(uuid,text[])') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.attribution_reach(uuid, text[]) TO connections_runtime;
  END IF;

  -- 5. Minimal sequence access required by IDENTITY / BIGSERIAL inserts.
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO connections_runtime;

  -- 6. Optional CDP related-entity schema (`cdp_related`) when CDP is enabled.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cdp_related') THEN
    GRANT USAGE ON SCHEMA cdp_related TO connections_runtime;
    GRANT SELECT ON ALL TABLES IN SCHEMA cdp_related TO connections_runtime;
  END IF;

  -- 7. Never grant migration or RLS administration helpers to the runtime role.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') THEN
    REVOKE ALL ON SCHEMA drizzle FROM connections_runtime;
  END IF;

  IF to_regprocedure('public.archway_apply_workspace_rls()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.archway_apply_workspace_rls() FROM connections_runtime;
  END IF;

  IF to_regprocedure('public.archway_force_workspace_rls()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.archway_force_workspace_rls() FROM connections_runtime;
  END IF;

  IF to_regprocedure('public.archway_apply_table_comments()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.archway_apply_table_comments() FROM connections_runtime;
  END IF;

  -- 8. Default privileges for future tables/sequences created by the migration owner role
  --    (resolved via pg_database.datdba so running this script as `postgres` still grants
  --    default privileges for future tables created by the database owner role, e.g. `connections`).
  FOREACH priv_role IN ARRAY ARRAY[db_owner, invoker_role] LOOP
    CONTINUE WHEN priv_role IS NULL;
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO connections_runtime',
      priv_role
    );
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO connections_runtime',
      priv_role
    );
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cdp_related') THEN
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA cdp_related GRANT SELECT ON TABLES TO connections_runtime',
        priv_role
      );
    END IF;
    EXIT WHEN db_owner = invoker_role;
  END LOOP;
END;
$$;
