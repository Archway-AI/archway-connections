CREATE TABLE "retl_sync_state" (
	"sync_id" uuid NOT NULL,
	"row_key" text NOT NULL,
	"row_hash" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"last_consent_scope" text DEFAULT 'unknown' NOT NULL,
	"last_identity" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "retl_sync_state_sync_id_row_key_pk" PRIMARY KEY("sync_id","row_key")
);
--> statement-breakpoint
CREATE TABLE "retl_syncs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"driver" text NOT NULL,
	"connection_ref" text NOT NULL,
	"query_sql" text NOT NULL,
	"primary_key_column" text NOT NULL,
	"event_name" text DEFAULT 'identify' NOT NULL,
	"event_type" text DEFAULT 'identify' NOT NULL,
	"sync_mode" text DEFAULT 'upsert' NOT NULL,
	"removed_event_name" text,
	"column_mapping" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"default_consent_scope" text DEFAULT 'unknown' NOT NULL,
	"schedule_minutes" integer,
	"running_token" uuid,
	"running_until" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_run_status" text,
	"last_run_error" text,
	"last_run_summary" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "retl_syncs_workspace_name_ux" UNIQUE("workspace_id","name")
);
--> statement-breakpoint
ALTER TABLE "retl_sync_state" ADD CONSTRAINT "retl_sync_state_sync_id_retl_syncs_id_fk" FOREIGN KEY ("sync_id") REFERENCES "public"."retl_syncs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retl_syncs" ADD CONSTRAINT "retl_syncs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retl_syncs" ADD CONSTRAINT "retl_syncs_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;