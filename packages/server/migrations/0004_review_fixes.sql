CREATE TABLE "consent_withdrawals" (
	"workspace_id" uuid NOT NULL,
	"person_key" text NOT NULL,
	"scope" text NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consent_withdrawals_workspace_id_person_key_pk" PRIMARY KEY("workspace_id","person_key")
);
--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "send_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "destinations" ADD COLUMN "paused_reason" text;--> statement-breakpoint
ALTER TABLE "destinations" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "erasure_receipts" ADD COLUMN "stopped_before_send" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "consent_withdrawals" ADD CONSTRAINT "consent_withdrawals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "consent_withdrawals_effective_ix" ON "consent_withdrawals" USING btree ("effective_at");