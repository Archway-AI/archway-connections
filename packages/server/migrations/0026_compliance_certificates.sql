-- Erasure certificates: an append-only, hash-chained ledger per workspace. Each row proves one erasure receipt with hashes only, never raw personal data.
-- See docs/compliance-certificates.md and packages/server/src/compliance/erasure-certificate.ts.
CREATE TABLE IF NOT EXISTS "compliance_erasure_certificates" (
  "id" uuid PRIMARY KEY DEFAULT uuidv7(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "erasure_receipt_id" uuid NOT NULL REFERENCES "erasure_receipts"("id") ON DELETE cascade,
  "seq" bigint NOT NULL CHECK ("seq" > 0),
  "prev_chain_hash" text NOT NULL CHECK ("prev_chain_hash" ~ '^[0-9a-f]{64}$'),
  "certificate_hash" text NOT NULL CHECK ("certificate_hash" ~ '^[0-9a-f]{64}$'),
  "signature_hmac" text NOT NULL CHECK ("signature_hmac" ~ '^[0-9a-f]{64}$'),
  "certificate_json" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "compliance_erasure_certificates_seq_ux" UNIQUE ("workspace_id", "seq"),
  CONSTRAINT "compliance_erasure_certificates_receipt_ux" UNIQUE ("workspace_id", "erasure_receipt_id")
);
--> statement-breakpoint
-- A certificate is never rewritten. Deletion stays possible: erasing a whole workspace (or its receipts) removes its ledger with it.
CREATE OR REPLACE FUNCTION "compliance_certificates_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'compliance_erasure_certificates is append-only';
END
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "compliance_erasure_certificates_no_update" ON "compliance_erasure_certificates";
--> statement-breakpoint
CREATE TRIGGER "compliance_erasure_certificates_no_update" BEFORE UPDATE ON "compliance_erasure_certificates"
  FOR EACH ROW EXECUTE FUNCTION "compliance_certificates_append_only"();
--> statement-breakpoint
-- One row per downstream target of a certificate: vendors (Klaviyo, HubSpot), cross-wedge webhooks, and the erasure's own sinks (ClickHouse, warehouses).
-- target_ref names a configured target, never a person. error holds a scrubbed one-line reason, never a response body.
CREATE TABLE IF NOT EXISTS "compliance_erasure_fanout" (
  "id" uuid PRIMARY KEY DEFAULT uuidv7(),
  "certificate_id" uuid NOT NULL REFERENCES "compliance_erasure_certificates"("id") ON DELETE cascade,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "target_kind" text NOT NULL CHECK ("target_kind" IN ('klaviyo', 'hubspot', 'webhook', 'clickhouse', 'warehouse')),
  "target_ref" text NOT NULL CHECK (char_length("target_ref") BETWEEN 1 AND 200),
  "status" text NOT NULL CHECK ("status" IN ('pending', 'accepted', 'completed', 'failed', 'skipped')),
  "idempotency_key" text NOT NULL,
  "http_status" integer,
  "error" text CHECK (char_length("error") <= 200),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "compliance_erasure_fanout_target_ux" UNIQUE ("certificate_id", "target_kind", "target_ref")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "compliance_erasure_fanout_workspace_ix" ON "compliance_erasure_fanout" USING btree ("workspace_id", "updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "compliance_erasure_certificates_created_ix" ON "compliance_erasure_certificates" USING btree ("workspace_id", "created_at");
--> statement-breakpoint
-- Step 2 PG18 Row Level Security (ENABLE + FORCE, matching 0025_enable_force_rls.sql) for both compliance tables.
ALTER TABLE public."compliance_erasure_certificates" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public."compliance_erasure_certificates" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS archway_workspace_isolation ON public."compliance_erasure_certificates";
--> statement-breakpoint
CREATE POLICY archway_workspace_isolation ON public."compliance_erasure_certificates"
  FOR ALL
  USING (
    workspace_id::text = current_setting('archway.workspace_id', true)
    OR current_setting('archway.system_scope', true) = '1'
  )
  WITH CHECK (
    workspace_id::text = current_setting('archway.workspace_id', true)
    OR current_setting('archway.system_scope', true) = '1'
  );
--> statement-breakpoint
ALTER TABLE public."compliance_erasure_fanout" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public."compliance_erasure_fanout" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS archway_workspace_isolation ON public."compliance_erasure_fanout";
--> statement-breakpoint
CREATE POLICY archway_workspace_isolation ON public."compliance_erasure_fanout"
  FOR ALL
  USING (
    workspace_id::text = current_setting('archway.workspace_id', true)
    OR current_setting('archway.system_scope', true) = '1'
  )
  WITH CHECK (
    workspace_id::text = current_setting('archway.workspace_id', true)
    OR current_setting('archway.system_scope', true) = '1'
  );
--> statement-breakpoint
-- Extend Step 2 opt-in FORCE RLS helper to cover every RLS-enabled public table, including compliance_erasure_certificates and compliance_erasure_fanout.
CREATE OR REPLACE FUNCTION public.archway_force_workspace_rls()
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  tbl text;
BEGIN
  FOR tbl IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relrowsecurity = true
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.archway_force_workspace_rls() FROM PUBLIC;
--> statement-breakpoint
-- Backfill durable dry_run provenance on upgraded databases before delivery_log retention prunes legacy dry_run rows.
UPDATE "deliveries" d
SET "last_error_class" = 'dry_run'
WHERE d."status" = 'delivered'
  AND d."last_error_class" IS NULL
  AND EXISTS (
    SELECT 1 FROM "delivery_log" l
    WHERE l."delivery_id" = d."id" AND l."outcome" = 'dry_run'
      AND NOT EXISTS (
        SELECT 1 FROM "delivery_log" l2
        WHERE l2."delivery_id" = d."id" AND l2."outcome" = 'delivered' AND l2."id" > l."id"
      )
  );
