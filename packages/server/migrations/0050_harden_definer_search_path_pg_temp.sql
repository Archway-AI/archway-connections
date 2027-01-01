SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- Pin pg_temp last in search_path on all nine SECURITY DEFINER pre-auth lookup
-- functions so temporary objects can never shadow pg_catalog during definer calls.
ALTER FUNCTION public.archway_create_workspace(text, text, text)
  SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.archway_list_workspaces(uuid[])
  SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.archway_lookup_engine_source_by_shop(text)
  SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.archway_lookup_link_domain_config(text, text)
  SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.archway_lookup_shopify_shop_workspace(text)
  SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.archway_lookup_short_link(text, text, text, timestamptz)
  SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.archway_lookup_source_by_id(uuid, text)
  SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.archway_lookup_source_by_key_hash(text, boolean)
  SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.archway_lookup_workspace(text)
  SET search_path = pg_catalog, pg_temp;
