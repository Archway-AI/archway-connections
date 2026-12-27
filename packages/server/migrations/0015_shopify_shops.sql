CREATE TABLE IF NOT EXISTS "shopify_shops" (
	"shop_id" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL UNIQUE REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	"source_id" uuid NOT NULL REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action,
	"installation_generation" bigint NOT NULL CHECK ("installation_generation" > 0),
	"erasing_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "shopify_erasures" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"shop_id" text NOT NULL,
	"shop_workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"payload_sealed" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"run_after" timestamp with time zone NOT NULL,
	"leased_until" timestamp with time zone,
	"first_pass_at" timestamp with time zone,
	"scope_sealed" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "shopify_order_bodies" (
	"sha256" text PRIMARY KEY NOT NULL,
	"shop_id" text NOT NULL,
	"shop_workspace_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shopify_order_bodies_created_ix" ON "shopify_order_bodies" USING btree ("created_at");
