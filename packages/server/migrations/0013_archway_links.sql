-- Core Archway Links schema: owned iOS Universal Links (AASA), Android App Links (assetlinks.json),
-- branded short links, QR codes, and App-Store-compliant deterministic deferred deep links.
-- Zero CDP table dependencies so routing-only Connections installs (CDP=0) stay 100% CDP-free.

CREATE TABLE "link_domain_configs" (
  "workspace_id" uuid PRIMARY KEY NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "custom_domain" text UNIQUE,
  "brand_name" text NOT NULL DEFAULT 'Archway',
  "apple_team_id" text,
  "apple_bundle_ids" text[] NOT NULL DEFAULT '{}'::text[],
  "apple_app_clip_ids" text[] NOT NULL DEFAULT '{}'::text[],
  "apple_paths" text[] NOT NULL DEFAULT ARRAY['/l/*', '/go/*']::text[],
  "ios_app_store_url" text,
  "android_package_name" text,
  "android_sha256_fingerprints" text[] NOT NULL DEFAULT '{}'::text[],
  "default_fallback_url" text,
  "domain_verified_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "short_links" (
  "id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "code" text NOT NULL UNIQUE,
  "target_url" text NOT NULL,
  "app_route" text,
  "ios_fallback_url" text,
  "android_fallback_url" text,
  "campaign_id" text,
  "utm_params" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "click_count" bigint NOT NULL DEFAULT 0,
  "expires_at" timestamp with time zone,
  "disabled_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX "short_links_workspace_created_ix" ON "short_links" USING btree ("workspace_id", "created_at" DESC);
--> statement-breakpoint
CREATE TABLE "deferred_link_intents" (
  "id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "link_id" uuid NOT NULL REFERENCES "short_links"("id") ON DELETE cascade,
  "token_hash" text NOT NULL UNIQUE,
  "mechanism" text NOT NULL CHECK ("mechanism" IN ('play_install_referrer', 'ios_paste_control', 'app_clip', 'cdp_identity_stitch')),
  "profile_id" uuid,
  "target_url" text NOT NULL,
  "app_route" text,
  "campaign_id" text,
  "utm_params" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX "deferred_link_intents_ws_profile_ix" ON "deferred_link_intents" USING btree ("workspace_id", "profile_id") WHERE "profile_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "deferred_link_intents_expires_ix" ON "deferred_link_intents" USING btree ("expires_at");
