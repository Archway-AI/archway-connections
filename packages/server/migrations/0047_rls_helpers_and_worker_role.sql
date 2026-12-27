-- PostgreSQL 18 Wave 2B RLS Hardening:
--   1. Conflict-rejecting dual-GUC helpers `public.archway_workspace_id()` and
--      `public.archway_is_system_scope()` (`STABLE SECURITY INVOKER PARALLEL RESTRICTED`,
--      `SET search_path = pg_catalog`).
--   2. Database-role authorization for `public.archway_is_system_scope()`: ONLY superusers,
--      `BYPASSRLS` roles, members of `connections_worker`, or the database/table owner may
--      activate system scope. Ordinary `connections_runtime` connections are DENIED even if
--      they execute `SET LOCAL app.system_scope = '1'`.
--   3. Narrow `SECURITY DEFINER` pre-auth lookup helpers (`SET search_path = pg_catalog` with
--      exception-safe save/restore of all caller GUCs) so HTTP API routes run cleanly as
--      `connections_runtime` without broad cross-tenant privileges and migrate cleanly under
--      non-superuser table-owner roles.
--   4. Upgraded `public.archway_apply_workspace_rls()` using `(SELECT public.archway_workspace_id())`
--      and `(SELECT public.archway_is_system_scope())` across all core and optional CDP tables,
--      re-invoked here alongside `public.archway_force_workspace_rls()`.
--
-- Forward-only & idempotent: safe on core-only installs, core+CDP installs, and deferred CDP upgrades.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'connections_worker') THEN
    CREATE ROLE connections_worker
      NOLOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION
      NOBYPASSRLS;
  END IF;
EXCEPTION
  -- Non-superuser migrators without CREATEROLE cannot create cluster roles; `deploy/single-host/setup-app-role.sql`
  -- provisions `connections_worker` with LOGIN and grants separately, and `archway_is_system_scope()` guards its
  -- membership check against `pg_catalog.pg_roles`.
  WHEN insufficient_privilege OR duplicate_object OR unique_violation THEN
    NULL;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_workspace_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog
AS $$
DECLARE
  v_app text := pg_catalog.btrim(COALESCE(pg_catalog.current_setting('app.workspace_id', true), ''));
  v_legacy text := pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.workspace_id', true), ''));
  u_app uuid;
  u_legacy uuid;
BEGIN
  IF v_app <> '' THEN
    u_app := v_app::uuid;
  END IF;
  IF v_legacy <> '' THEN
    u_legacy := v_legacy::uuid;
  END IF;
  IF u_app IS NOT NULL AND u_legacy IS NOT NULL AND u_app <> u_legacy THEN
    RAISE EXCEPTION 'conflicting workspace scope GUCs (app.workspace_id vs archway.workspace_id)'
      USING ERRCODE = '22023';
  END IF;
  RETURN COALESCE(u_app, u_legacy);
END;
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.archway_workspace_id() TO PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_is_system_scope()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog
AS $$
DECLARE
  v_app text := pg_catalog.btrim(COALESCE(pg_catalog.current_setting('app.system_scope', true), ''));
  v_legacy text := pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.system_scope', true), ''));
  b_app boolean;
  b_legacy boolean;
  requested boolean := false;
  authorized boolean := false;
BEGIN
  IF v_app <> '' THEN
    IF v_app = '1' THEN
      b_app := true;
    ELSIF v_app = '0' THEN
      b_app := false;
    ELSE
      RAISE EXCEPTION 'invalid app.system_scope value'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  IF v_legacy <> '' THEN
    IF v_legacy = '1' THEN
      b_legacy := true;
    ELSIF v_legacy = '0' THEN
      b_legacy := false;
    ELSE
      RAISE EXCEPTION 'invalid archway.system_scope value'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  IF b_app IS NOT NULL AND b_legacy IS NOT NULL AND b_app <> b_legacy THEN
    RAISE EXCEPTION 'conflicting system scope GUCs (app.system_scope vs archway.system_scope)'
      USING ERRCODE = '22023';
  END IF;

  requested := COALESCE(b_app, b_legacy, false);
  IF NOT requested THEN
    RETURN false;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = current_user
      AND (
        r.rolsuper
        OR r.rolbypassrls
        OR (
          EXISTS (SELECT 1 FROM pg_catalog.pg_roles w WHERE w.rolname = 'connections_worker')
          AND pg_catalog.pg_has_role(current_user, 'connections_worker', 'MEMBER')
        )
        OR EXISTS (
          SELECT 1
          FROM pg_catalog.pg_database d
          WHERE d.datname = current_database()
            AND d.datdba = r.oid
        )
        OR EXISTS (
          SELECT 1
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relkind IN ('r', 'p')
            AND c.relowner = r.oid
        )
      )
  ) INTO authorized;

  RETURN authorized;
END;
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.archway_is_system_scope() TO PUBLIC;
--> statement-breakpoint
-- Narrow pre-auth lookup helpers for `connections_runtime` (never granted to PUBLIC).
-- Each function runs as its owner (`SECURITY DEFINER`, `SET search_path = pg_catalog`) and
-- saves/restores all four scope GUCs around its single parameterized query (including on error),
-- so caller transaction GUCs are never leaked and non-superuser migrators can install them cleanly.
CREATE OR REPLACE FUNCTION public.archway_lookup_workspace(p_ref text)
RETURNS TABLE (
  id uuid,
  slug text,
  name text,
  shop_domain text,
  created_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_ref text;
  prev_app_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  prev_legacy_ws text := COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '');
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
  prev_legacy_sys text := COALESCE(pg_catalog.current_setting('archway.system_scope', true), '');
BEGIN
  IF p_ref IS NULL THEN
    RETURN;
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('archway.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  PERFORM pg_catalog.set_config('archway.system_scope', '1', true);
  BEGIN
    IF p_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v_ref := pg_catalog.lower(p_ref);
      RETURN QUERY
        SELECT w.id, w.slug, w.name, w.shop_domain, w.created_at
        FROM public.workspaces w
        WHERE w.id = v_ref::uuid OR w.slug = v_ref
        LIMIT 2;
    ELSIF p_ref ~ '^[a-z0-9][a-z0-9-]{1,62}$' THEN
      RETURN QUERY
        SELECT w.id, w.slug, w.name, w.shop_domain, w.created_at
        FROM public.workspaces w
        WHERE w.slug = p_ref
        LIMIT 2;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
  PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_lookup_workspace(text) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_list_workspaces(p_ids uuid[] DEFAULT NULL)
RETURNS TABLE (
  id uuid,
  slug text,
  name text,
  shop_domain text,
  created_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  prev_app_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  prev_legacy_ws text := COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '');
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
  prev_legacy_sys text := COALESCE(pg_catalog.current_setting('archway.system_scope', true), '');
BEGIN
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('archway.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  PERFORM pg_catalog.set_config('archway.system_scope', '1', true);
  BEGIN
    RETURN QUERY
      SELECT w.id, w.slug, w.name, w.shop_domain, w.created_at
      FROM public.workspaces w
      WHERE p_ids IS NULL OR w.id = ANY(p_ids);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
  PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_list_workspaces(uuid[]) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_create_workspace(
  p_slug text,
  p_name text,
  p_shop_domain text DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  slug text,
  name text,
  shop_domain text,
  created_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  prev_app_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  prev_legacy_ws text := COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '');
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
  prev_legacy_sys text := COALESCE(pg_catalog.current_setting('archway.system_scope', true), '');
BEGIN
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('archway.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  PERFORM pg_catalog.set_config('archway.system_scope', '1', true);
  BEGIN
    RETURN QUERY
      INSERT INTO public.workspaces (slug, name, shop_domain)
      VALUES (p_slug, p_name, p_shop_domain)
      ON CONFLICT DO NOTHING
      RETURNING workspaces.id, workspaces.slug, workspaces.name, workspaces.shop_domain, workspaces.created_at;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
  PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_create_workspace(text, text, text) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_lookup_source_by_key_hash(
  p_key_hash text,
  p_include_active_plan boolean DEFAULT false
)
RETURNS TABLE (
  id uuid,
  workspace_id uuid,
  kind text,
  name text,
  key_prefix text,
  key_hash text,
  hmac_secret_sealed text,
  default_consent_scope text,
  environment text,
  rate_limit_per_minute integer,
  disabled_at timestamptz,
  created_at timestamptz,
  plan_id uuid,
  plan_version integer,
  plan_mode text,
  plan_rules jsonb
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  prev_app_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  prev_legacy_ws text := COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '');
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
  prev_legacy_sys text := COALESCE(pg_catalog.current_setting('archway.system_scope', true), '');
BEGIN
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('archway.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  PERFORM pg_catalog.set_config('archway.system_scope', '1', true);
  BEGIN
    RETURN QUERY
      SELECT
        s.id,
        s.workspace_id,
        s.kind,
        s.name,
        s.key_prefix,
        s.key_hash,
        s.hmac_secret_sealed,
        s.default_consent_scope,
        s.environment,
        s.rate_limit_per_minute,
        s.disabled_at,
        s.created_at,
        tp.id AS plan_id,
        tp.version AS plan_version,
        tp.enforcement_mode AS plan_mode,
        tp.rules_json AS plan_rules
      FROM public.sources s
      LEFT JOIN public.tracking_plans tp
        ON p_include_active_plan
       AND tp.workspace_id = s.workspace_id
       AND tp.status = 'active'
      WHERE s.key_hash = p_key_hash
        AND s.disabled_at IS NULL
      LIMIT 1;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
  PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_lookup_source_by_key_hash(text, boolean) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_lookup_engine_source_by_shop(p_shop_domain text)
RETURNS TABLE (
  id uuid,
  workspace_id uuid,
  kind text,
  name text,
  key_prefix text,
  key_hash text,
  hmac_secret_sealed text,
  default_consent_scope text,
  environment text,
  rate_limit_per_minute integer,
  disabled_at timestamptz,
  created_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  prev_app_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  prev_legacy_ws text := COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '');
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
  prev_legacy_sys text := COALESCE(pg_catalog.current_setting('archway.system_scope', true), '');
BEGIN
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('archway.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  PERFORM pg_catalog.set_config('archway.system_scope', '1', true);
  BEGIN
    RETURN QUERY
      SELECT
        s.id,
        s.workspace_id,
        s.kind,
        s.name,
        s.key_prefix,
        s.key_hash,
        s.hmac_secret_sealed,
        s.default_consent_scope,
        s.environment,
        s.rate_limit_per_minute,
        s.disabled_at,
        s.created_at
      FROM public.sources s
      INNER JOIN public.workspaces w ON w.id = s.workspace_id
      WHERE w.shop_domain = pg_catalog.lower(p_shop_domain)
        AND s.kind = 'engine'
        AND s.disabled_at IS NULL
        AND s.hmac_secret_sealed IS NOT NULL
      LIMIT 1;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
  PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_lookup_engine_source_by_shop(text) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_lookup_source_by_id(
  p_source_id uuid,
  p_kind text DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  workspace_id uuid,
  kind text,
  name text,
  key_prefix text,
  key_hash text,
  hmac_secret_sealed text,
  default_consent_scope text,
  environment text,
  rate_limit_per_minute integer,
  disabled_at timestamptz,
  created_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  prev_app_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  prev_legacy_ws text := COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '');
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
  prev_legacy_sys text := COALESCE(pg_catalog.current_setting('archway.system_scope', true), '');
BEGIN
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('archway.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  PERFORM pg_catalog.set_config('archway.system_scope', '1', true);
  BEGIN
    RETURN QUERY
      SELECT
        s.id,
        s.workspace_id,
        s.kind,
        s.name,
        s.key_prefix,
        s.key_hash,
        s.hmac_secret_sealed,
        s.default_consent_scope,
        s.environment,
        s.rate_limit_per_minute,
        s.disabled_at,
        s.created_at
      FROM public.sources s
      WHERE s.id = p_source_id
        AND (p_kind IS NULL OR s.kind = p_kind)
        AND s.disabled_at IS NULL
      LIMIT 1;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
  PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_lookup_source_by_id(uuid, text) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_lookup_link_domain_config(
  p_custom_domain text DEFAULT NULL,
  p_workspace_slug text DEFAULT NULL
)
RETURNS TABLE (
  workspace_id uuid,
  custom_domain text,
  brand_name text,
  apple_team_id text,
  apple_bundle_ids text[],
  apple_app_clip_ids text[],
  apple_paths text[],
  ios_app_store_url text,
  android_package_name text,
  android_sha256_fingerprints text[],
  default_fallback_url text,
  domain_verified_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  prev_app_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  prev_legacy_ws text := COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '');
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
  prev_legacy_sys text := COALESCE(pg_catalog.current_setting('archway.system_scope', true), '');
BEGIN
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('archway.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  PERFORM pg_catalog.set_config('archway.system_scope', '1', true);
  BEGIN
    IF p_custom_domain IS NOT NULL AND p_custom_domain <> '' THEN
      RETURN QUERY
        SELECT
          c.workspace_id, c.custom_domain, c.brand_name, c.apple_team_id,
          c.apple_bundle_ids, c.apple_app_clip_ids, c.apple_paths,
          c.ios_app_store_url, c.android_package_name, c.android_sha256_fingerprints,
          c.default_fallback_url, c.domain_verified_at, c.created_at, c.updated_at
        FROM public.link_domain_configs c
        WHERE c.custom_domain = p_custom_domain
          AND c.domain_verified_at IS NOT NULL
        LIMIT 1;
      IF FOUND THEN
        PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
        PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
        PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
        PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
        RETURN;
      END IF;
    END IF;

    IF p_workspace_slug IS NOT NULL AND p_workspace_slug ~ '^[a-z0-9][a-z0-9-]{1,62}$' THEN
      RETURN QUERY
        SELECT
          c.workspace_id, c.custom_domain, c.brand_name, c.apple_team_id,
          c.apple_bundle_ids, c.apple_app_clip_ids, c.apple_paths,
          c.ios_app_store_url, c.android_package_name, c.android_sha256_fingerprints,
          c.default_fallback_url, c.domain_verified_at, c.created_at, c.updated_at
        FROM public.link_domain_configs c
        INNER JOIN public.workspaces w ON w.id = c.workspace_id
        WHERE w.slug = p_workspace_slug
        LIMIT 1;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
  PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_lookup_link_domain_config(text, text) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_lookup_short_link(
  p_code text,
  p_host text DEFAULT NULL,
  p_shared_host text DEFAULT NULL,
  p_now timestamptz DEFAULT now()
)
RETURNS TABLE (
  link_id uuid,
  link_workspace_id uuid,
  link_code text,
  link_target_url text,
  link_app_route text,
  link_ios_fallback_url text,
  link_android_fallback_url text,
  link_campaign_id text,
  link_utm_params jsonb,
  link_metadata jsonb,
  link_click_count bigint,
  link_expires_at timestamptz,
  link_disabled_at timestamptz,
  link_created_at timestamptz,
  link_updated_at timestamptz,
  cfg_workspace_id uuid,
  cfg_custom_domain text,
  cfg_brand_name text,
  cfg_apple_team_id text,
  cfg_apple_bundle_ids text[],
  cfg_apple_app_clip_ids text[],
  cfg_apple_paths text[],
  cfg_ios_app_store_url text,
  cfg_android_package_name text,
  cfg_android_sha256_fingerprints text[],
  cfg_default_fallback_url text,
  cfg_domain_verified_at timestamptz,
  cfg_created_at timestamptz,
  cfg_updated_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  prev_app_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  prev_legacy_ws text := COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '');
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
  prev_legacy_sys text := COALESCE(pg_catalog.current_setting('archway.system_scope', true), '');
BEGIN
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('archway.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  PERFORM pg_catalog.set_config('archway.system_scope', '1', true);
  BEGIN
    RETURN QUERY
      SELECT
        l.id, l.workspace_id, l.code, l.target_url, l.app_route,
        l.ios_fallback_url, l.android_fallback_url, l.campaign_id,
        l.utm_params, l.metadata, l.click_count, l.expires_at,
        l.disabled_at, l.created_at, l.updated_at,
        c.workspace_id, c.custom_domain, c.brand_name, c.apple_team_id,
        c.apple_bundle_ids, c.apple_app_clip_ids, c.apple_paths,
        c.ios_app_store_url, c.android_package_name, c.android_sha256_fingerprints,
        c.default_fallback_url, c.domain_verified_at, c.created_at, c.updated_at
      FROM public.short_links l
      LEFT JOIN public.link_domain_configs c ON c.workspace_id = l.workspace_id
      WHERE l.code = p_code
        AND l.disabled_at IS NULL
        AND (l.expires_at IS NULL OR l.expires_at > p_now)
        AND (
          p_host IS NULL
          OR p_host = ''
          OR p_host = p_shared_host
          OR (c.custom_domain = p_host AND c.domain_verified_at IS NOT NULL)
          OR NOT EXISTS (
            SELECT 1
            FROM public.link_domain_configs d
            WHERE d.custom_domain = p_host
              AND d.domain_verified_at IS NOT NULL
          )
        )
      LIMIT 1;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
  PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_lookup_short_link(text, text, text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.archway_lookup_shopify_shop_workspace(p_shop_id text)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_ws uuid;
  prev_app_ws text := COALESCE(pg_catalog.current_setting('app.workspace_id', true), '');
  prev_legacy_ws text := COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '');
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
  prev_legacy_sys text := COALESCE(pg_catalog.current_setting('archway.system_scope', true), '');
BEGIN
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('archway.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  PERFORM pg_catalog.set_config('archway.system_scope', '1', true);
  BEGIN
    SELECT s.workspace_id
    INTO v_ws
    FROM public.shopify_shops s
    WHERE s.shop_id = p_shop_id
    LIMIT 1;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('archway.workspace_id', prev_legacy_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
  PERFORM pg_catalog.set_config('archway.system_scope', prev_legacy_sys, true);
  RETURN v_ws;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_lookup_shopify_shop_workspace(text) FROM PUBLIC;
--> statement-breakpoint
-- Grant narrow lookup helpers to existing runtime/worker roles automatically on upgrade.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['connections_runtime', 'connections_worker'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_lookup_workspace(text) TO %I', r);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_list_workspaces(uuid[]) TO %I', r);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_create_workspace(text, text, text) TO %I', r);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_lookup_source_by_key_hash(text, boolean) TO %I', r);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_lookup_engine_source_by_shop(text) TO %I', r);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_lookup_source_by_id(uuid, text) TO %I', r);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_lookup_link_domain_config(text, text) TO %I', r);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_lookup_short_link(text, text, text, timestamptz) TO %I', r);
      EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_lookup_shopify_shop_workspace(text) TO %I', r);
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
-- Canonical RLS policy installer using `(SELECT public.archway_workspace_id())` and
-- `(SELECT public.archway_is_system_scope())` across every workspace-scoped core and
-- optional CDP table. Re-invoked by `runCdpMigrations()` so deferred CDP upgrades never
-- regress to legacy `0027` raw `current_setting(...)` policies.
CREATE OR REPLACE FUNCTION public.archway_apply_workspace_rls()
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  tbl text;
  vw text;
  direct_workspace_tables text[] := ARRAY[
    -- Core routing, privacy, governance, links, config, attribution, creators, rETL, and Shopify bridge tables
    'sources',
    'destinations',
    'events',
    'deliveries',
    'delivery_log',
    'erasure_receipts',
    'consent_withdrawals',
    'retl_syncs',
    'retl_sync_runs',
    'retl_sync_drafts',
    'retl_sync_triggers',
    'retl_sync_retirements',
    'source_partitions',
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
    'compliance_erasure_certificates',
    'compliance_erasure_fanout',
    'creators',
    'creator_codes',
    -- Optional CDP, JourneyEngine, In-App / Bell Inbox, Lists, W0-D, Frequency Caps, and Klaviyo test jobs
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
    'commerce_products',
    'commerce_product_variants',
    'cdp_custom_object_types',
    'cdp_custom_object_records',
    'cdp_frequency_cap_policies',
    'cdp_frequency_sends',
    'cdp_klaviyo_test_jobs'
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
  IF pg_catalog.to_regclass('public.workspaces') IS NOT NULL THEN
    ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.workspaces;
    CREATE POLICY archway_workspace_isolation ON public.workspaces
      FOR ALL
      USING (
        id = (SELECT public.archway_workspace_id())
        OR (SELECT public.archway_is_system_scope())
      )
      WITH CHECK (
        id = (SELECT public.archway_workspace_id())
        OR (SELECT public.archway_is_system_scope())
      );
  END IF;

  -- 2. Tables with a direct `workspace_id` column (core + optional CDP + any newly added public table with workspace_id uuid).
  FOR tbl IN
    SELECT DISTINCT t.relname
    FROM (
      SELECT pg_catalog.unnest(direct_workspace_tables) AS relname
      UNION
      SELECT c.relname::text
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND a.attname = 'workspace_id'
        AND a.atttypid = 'pg_catalog.uuid'::regtype
    ) t
    ORDER BY t.relname
  LOOP
    IF pg_catalog.to_regclass(pg_catalog.format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE pg_catalog.format('DROP POLICY IF EXISTS archway_workspace_isolation ON public.%I', tbl);
      EXECUTE pg_catalog.format(
        'CREATE POLICY archway_workspace_isolation ON public.%I FOR ALL '
        || 'USING (workspace_id = (SELECT public.archway_workspace_id()) OR (SELECT public.archway_is_system_scope())) '
        || 'WITH CHECK (workspace_id = (SELECT public.archway_workspace_id()) OR (SELECT public.archway_is_system_scope()))',
        tbl
      );
    END IF;
  END LOOP;

  -- 3. Tables scoped via `shop_workspace_id` (Shopify redaction queue and order body ownership).
  FOREACH tbl IN ARRAY shop_workspace_tables LOOP
    IF pg_catalog.to_regclass(pg_catalog.format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE pg_catalog.format('DROP POLICY IF EXISTS archway_workspace_isolation ON public.%I', tbl);
      EXECUTE pg_catalog.format(
        'CREATE POLICY archway_workspace_isolation ON public.%I FOR ALL '
        || 'USING (shop_workspace_id = (SELECT public.archway_workspace_id()) OR (SELECT public.archway_is_system_scope())) '
        || 'WITH CHECK (shop_workspace_id = (SELECT public.archway_workspace_id()) OR (SELECT public.archway_is_system_scope()))',
        tbl
      );
    END IF;
  END LOOP;

  -- 4. Child tables referencing `public.destinations(id)` without a direct `workspace_id` column.
  FOREACH tbl IN ARRAY destination_child_tables LOOP
    IF pg_catalog.to_regclass(pg_catalog.format('public.%I', tbl)) IS NOT NULL THEN
      EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE pg_catalog.format('DROP POLICY IF EXISTS archway_workspace_isolation ON public.%I', tbl);
      EXECUTE pg_catalog.format(
        'CREATE POLICY archway_workspace_isolation ON public.%I FOR ALL '
        || 'USING ((SELECT public.archway_is_system_scope()) OR EXISTS (SELECT 1 FROM public.destinations d WHERE d.id = %I.destination_id AND d.workspace_id = (SELECT public.archway_workspace_id()))) '
        || 'WITH CHECK ((SELECT public.archway_is_system_scope()) OR EXISTS (SELECT 1 FROM public.destinations d WHERE d.id = %I.destination_id AND d.workspace_id = (SELECT public.archway_workspace_id())))',
        tbl, tbl, tbl
      );
    END IF;
  END LOOP;

  -- 5. Child table referencing `public.sources(id)` (`source_rate_windows`).
  IF pg_catalog.to_regclass('public.source_rate_windows') IS NOT NULL THEN
    ALTER TABLE public.source_rate_windows ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.source_rate_windows;
    CREATE POLICY archway_workspace_isolation ON public.source_rate_windows
      FOR ALL
      USING (
        (SELECT public.archway_is_system_scope())
        OR EXISTS (
          SELECT 1 FROM public.sources s
          WHERE s.id = source_rate_windows.source_id
            AND s.workspace_id = (SELECT public.archway_workspace_id())
        )
      )
      WITH CHECK (
        (SELECT public.archway_is_system_scope())
        OR EXISTS (
          SELECT 1 FROM public.sources s
          WHERE s.id = source_rate_windows.source_id
            AND s.workspace_id = (SELECT public.archway_workspace_id())
        )
      );
  END IF;

  -- 6. Child table referencing `public.retl_syncs(id)` (`retl_sync_state`).
  IF pg_catalog.to_regclass('public.retl_sync_state') IS NOT NULL THEN
    ALTER TABLE public.retl_sync_state ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.retl_sync_state;
    CREATE POLICY archway_workspace_isolation ON public.retl_sync_state
      FOR ALL
      USING (
        (SELECT public.archway_is_system_scope())
        OR EXISTS (
          SELECT 1 FROM public.retl_syncs r
          WHERE r.id = retl_sync_state.sync_id
            AND r.workspace_id = (SELECT public.archway_workspace_id())
        )
      )
      WITH CHECK (
        (SELECT public.archway_is_system_scope())
        OR EXISTS (
          SELECT 1 FROM public.retl_syncs r
          WHERE r.id = retl_sync_state.sync_id
            AND r.workspace_id = (SELECT public.archway_workspace_id())
        )
      );
  END IF;

  -- 7. Operational alert cooldown state (`alert_state`, keyed by `<kind>:<destination_id>`).
  IF pg_catalog.to_regclass('public.alert_state') IS NOT NULL THEN
    ALTER TABLE public.alert_state ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.alert_state;
    CREATE POLICY archway_workspace_isolation ON public.alert_state
      FOR ALL
      USING (
        (SELECT public.archway_is_system_scope())
        OR EXISTS (
          SELECT 1 FROM public.destinations d
          WHERE alert_state.key IN ('breaker:' || d.id::text, 'dead:' || d.id::text, 'lag:' || d.id::text)
            AND d.workspace_id = (SELECT public.archway_workspace_id())
        )
      )
      WITH CHECK (
        (SELECT public.archway_is_system_scope())
        OR EXISTS (
          SELECT 1 FROM public.destinations d
          WHERE alert_state.key IN ('breaker:' || d.id::text, 'dead:' || d.id::text, 'lag:' || d.id::text)
            AND d.workspace_id = (SELECT public.archway_workspace_id())
        )
      );
  END IF;

  -- 8. Optional CDP child tables referencing `public.cdp_consent_ledger` and `public.events`.
  IF pg_catalog.to_regclass('public.cdp_split_grants') IS NOT NULL THEN
    ALTER TABLE public.cdp_split_grants ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.cdp_split_grants;
    CREATE POLICY archway_workspace_isolation ON public.cdp_split_grants
      FOR ALL
      USING (
        (SELECT public.archway_is_system_scope())
        OR EXISTS (
          SELECT 1 FROM public.cdp_consent_ledger l
          WHERE l.consent_id = cdp_split_grants.consent_id
            AND l.workspace_id = (SELECT public.archway_workspace_id())
        )
      )
      WITH CHECK (
        (SELECT public.archway_is_system_scope())
        OR EXISTS (
          SELECT 1 FROM public.cdp_consent_ledger l
          WHERE l.consent_id = cdp_split_grants.consent_id
            AND l.workspace_id = (SELECT public.archway_workspace_id())
        )
      );
  END IF;

  IF pg_catalog.to_regclass('public.cdp_split_event_grants') IS NOT NULL THEN
    ALTER TABLE public.cdp_split_event_grants ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS archway_workspace_isolation ON public.cdp_split_event_grants;
    CREATE POLICY archway_workspace_isolation ON public.cdp_split_event_grants
      FOR ALL
      USING (
        (SELECT public.archway_is_system_scope())
        OR EXISTS (
          SELECT 1 FROM public.events e
          WHERE e.id = cdp_split_event_grants.event_row_id
            AND e.workspace_id = (SELECT public.archway_workspace_id())
        )
      )
      WITH CHECK (
        (SELECT public.archway_is_system_scope())
        OR EXISTS (
          SELECT 1 FROM public.events e
          WHERE e.id = cdp_split_event_grants.event_row_id
            AND e.workspace_id = (SELECT public.archway_workspace_id())
        )
      );
  END IF;

  -- 9. Ensure views evaluate RLS as the invoking runtime role rather than the view owner.
  FOREACH vw IN ARRAY invoker_views LOOP
    IF pg_catalog.to_regclass(vw) IS NOT NULL THEN
      EXECUTE pg_catalog.format('ALTER VIEW %s SET (security_invoker = true)', vw);
    END IF;
  END LOOP;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_apply_workspace_rls() FROM PUBLIC;
--> statement-breakpoint
SELECT public.archway_apply_workspace_rls();
--> statement-breakpoint
SELECT public.archway_force_workspace_rls();
