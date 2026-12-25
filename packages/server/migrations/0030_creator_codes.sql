-- Creators and the discount codes that credit them. The creator credit report (creators/credit-report.ts) reads these two tables and the verified purchase events.
-- A code assignment is history: moving a code ends one row and starts another. Nothing edits or removes a row, except to set its end. It credits an order whose time t
-- is inside [starts_at, ends_at). A row with ends_at = starts_at credits nothing: that is how a mistake is voided.
CREATE TABLE IF NOT EXISTS "creators" (
  "id" uuid PRIMARY KEY DEFAULT uuidv7(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "key" text NOT NULL,
  "name" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "creators_workspace_key_ux" UNIQUE ("workspace_id", "key"),
  CONSTRAINT "creators_workspace_id_ux" UNIQUE ("workspace_id", "id")
);
--> statement-breakpoint
-- The pair (workspace_id, creator_id) is the reference, so a code can never point at another workspace's creator. NO ACTION, never RESTRICT: it is checked at the
-- end of the statement, so deleting a workspace removes the rows of both tables in that one statement.
CREATE TABLE IF NOT EXISTS "creator_codes" (
  "id" uuid PRIMARY KEY DEFAULT uuidv7(),
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "creator_id" uuid NOT NULL,
  "code" text NOT NULL,
  "starts_at" timestamp with time zone NOT NULL,
  "ends_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "creator_codes_creator_fk" FOREIGN KEY ("workspace_id", "creator_id") REFERENCES "creators"("workspace_id", "id") ON DELETE no action,
  CONSTRAINT "creator_codes_window_ck" CHECK ("ends_at" IS NULL OR "ends_at" >= "starts_at")
);
--> statement-breakpoint
-- One open owner for each code, whatever its case.
CREATE UNIQUE INDEX IF NOT EXISTS "creator_codes_open_code_ux" ON "creator_codes" USING btree ("workspace_id", lower("code")) WHERE "ends_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "creator_codes_creator_ix" ON "creator_codes" USING btree ("workspace_id", "creator_id");
--> statement-breakpoint
ALTER TABLE public."creators" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public."creators" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS archway_workspace_isolation ON public."creators";
--> statement-breakpoint
CREATE POLICY archway_workspace_isolation ON public."creators"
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
ALTER TABLE public."creator_codes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public."creator_codes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS archway_workspace_isolation ON public."creator_codes";
--> statement-breakpoint
CREATE POLICY archway_workspace_isolation ON public."creator_codes"
  FOR ALL
  USING (
    workspace_id::text = current_setting('archway.workspace_id', true)
    OR current_setting('archway.system_scope', true) = '1'
  )
  WITH CHECK (
    workspace_id::text = current_setting('archway.workspace_id', true)
    OR current_setting('archway.system_scope', true) = '1'
  );
