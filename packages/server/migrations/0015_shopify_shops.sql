CREATE TABLE IF NOT EXISTS "shopify_shops" (
	"shop_id" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL UNIQUE REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	"source_id" uuid NOT NULL REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
