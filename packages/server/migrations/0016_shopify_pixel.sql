ALTER TABLE "shopify_shops" ADD COLUMN IF NOT EXISTS "pixel_source_id" uuid REFERENCES "public"."sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shopify_shops" ADD COLUMN IF NOT EXISTS "pixel_key_sealed" text;--> statement-breakpoint
ALTER TABLE "shopify_shops" ADD COLUMN IF NOT EXISTS "pixel_enabled_at" timestamp with time zone;
