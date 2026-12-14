CREATE TABLE "erasure_receipts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"reference" text,
	"key_hashes" text[] NOT NULL,
	"status" text NOT NULL,
	"events_deleted" integer DEFAULT 0 NOT NULL,
	"deliveries_cancelled" integer DEFAULT 0 NOT NULL,
	"in_flight_cancelled" integer DEFAULT 0 NOT NULL,
	"sinks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "erasure_receipts" ADD CONSTRAINT "erasure_receipts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "erasure_receipts_workspace_ix" ON "erasure_receipts" USING btree ("workspace_id","requested_at");--> statement-breakpoint
CREATE INDEX "deliveries_prune_ix" ON "deliveries" USING btree ("updated_at") WHERE status not in ('pending', 'in_flight');--> statement-breakpoint
CREATE INDEX "events_received_ix" ON "events" USING btree ("received_at");