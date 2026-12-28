-- Drain dual-writing outer transactions before installing these definers.
-- Keep both 0047 readers throughout the Step 5 rollback window.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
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
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
BEGIN
  IF pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '')) <> ''
     OR pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.system_scope', true), '')) <> '' THEN
    RAISE EXCEPTION 'incompatible legacy RLS scope' USING ERRCODE = '22023';
  END IF;
  IF p_ref IS NULL THEN
    RETURN;
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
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
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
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
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
BEGIN
  IF pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '')) <> ''
     OR pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.system_scope', true), '')) <> '' THEN
    RAISE EXCEPTION 'incompatible legacy RLS scope' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  BEGIN
    RETURN QUERY
      SELECT w.id, w.slug, w.name, w.shop_domain, w.created_at
      FROM public.workspaces w
      WHERE p_ids IS NULL OR w.id = ANY(p_ids);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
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
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
BEGIN
  IF pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '')) <> ''
     OR pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.system_scope', true), '')) <> '' THEN
    RAISE EXCEPTION 'incompatible legacy RLS scope' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  BEGIN
    RETURN QUERY
      INSERT INTO public.workspaces (slug, name, shop_domain)
      VALUES (p_slug, p_name, p_shop_domain)
      ON CONFLICT DO NOTHING
      RETURNING workspaces.id, workspaces.slug, workspaces.name, workspaces.shop_domain, workspaces.created_at;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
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
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
BEGIN
  IF pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '')) <> ''
     OR pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.system_scope', true), '')) <> '' THEN
    RAISE EXCEPTION 'incompatible legacy RLS scope' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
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
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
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
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
BEGIN
  IF pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '')) <> ''
     OR pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.system_scope', true), '')) <> '' THEN
    RAISE EXCEPTION 'incompatible legacy RLS scope' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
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
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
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
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
BEGIN
  IF pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '')) <> ''
     OR pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.system_scope', true), '')) <> '' THEN
    RAISE EXCEPTION 'incompatible legacy RLS scope' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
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
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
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
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
BEGIN
  IF pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '')) <> ''
     OR pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.system_scope', true), '')) <> '' THEN
    RAISE EXCEPTION 'incompatible legacy RLS scope' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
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
        PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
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
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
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
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
BEGIN
  IF pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '')) <> ''
     OR pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.system_scope', true), '')) <> '' THEN
    RAISE EXCEPTION 'incompatible legacy RLS scope' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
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
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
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
  prev_app_sys text := COALESCE(pg_catalog.current_setting('app.system_scope', true), '');
BEGIN
  IF pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.workspace_id', true), '')) <> ''
     OR pg_catalog.btrim(COALESCE(pg_catalog.current_setting('archway.system_scope', true), '')) <> '' THEN
    RAISE EXCEPTION 'incompatible legacy RLS scope' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('app.workspace_id', '', true);
  PERFORM pg_catalog.set_config('app.system_scope', '1', true);
  BEGIN
    SELECT s.workspace_id
    INTO v_ws
    FROM public.shopify_shops s
    WHERE s.shop_id = p_shop_id
    LIMIT 1;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
    PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('app.workspace_id', prev_app_ws, true);
  PERFORM pg_catalog.set_config('app.system_scope', prev_app_sys, true);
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
