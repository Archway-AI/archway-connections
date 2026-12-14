CREATE TABLE IF NOT EXISTS "engine_rejections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"topic" text NOT NULL,
	"code" text NOT NULL,
	"error" text NOT NULL,
	"order_id" text,
	"refund_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "engine_rejections" ADD CONSTRAINT "engine_rejections_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "engine_rejections" ADD CONSTRAINT "engine_rejections_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "engine_rejections_workspace_order_ix" ON "engine_rejections" USING btree ("workspace_id","order_id","created_at");
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN IF NOT EXISTS "consent_stated" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
UPDATE "events" e
SET "consent_stated" = true
FROM "sources" s
WHERE e."source_id" = s."id"
	AND e."consent_stated" = false
	AND (
		e."consent_scope" <> s."default_consent_scope"
		OR (e."payload" -> 'consent' ->> 'policy_revision') IS NOT NULL
		OR (e."payload" -> 'consent' ->> 'analytics_storage') IS NOT NULL
		OR (e."payload" -> 'consent' ->> 'ad_storage') IS NOT NULL
		OR (e."payload" -> 'consent' ->> 'ad_user_data') IS NOT NULL
		OR (e."payload" -> 'consent' ->> 'ad_personalization') IS NOT NULL
		OR (e."payload" -> 'consent' -> 'gpc') IS NOT NULL
	);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "events_workspace_order_id_ix" ON "events" USING btree ("workspace_id", ((payload -> 'properties' ->> 'order_id')));
