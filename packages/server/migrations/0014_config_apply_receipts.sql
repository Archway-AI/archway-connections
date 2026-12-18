CREATE TABLE IF NOT EXISTS "config_apply_receipts" (
	"workspace_id" uuid NOT NULL REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action,
	"idempotency_key" text NOT NULL,
	"request_fingerprint" text NOT NULL,
	"plan_hash" text NOT NULL,
	"previous_revision" text NOT NULL,
	"revision" text NOT NULL,
	"receipt_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "config_apply_receipts_workspace_id_idempotency_key_pk" PRIMARY KEY("workspace_id","idempotency_key")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "config_apply_receipts_created_ix" ON "config_apply_receipts" USING btree ("workspace_id","created_at" DESC);
