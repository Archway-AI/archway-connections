ALTER TABLE "events" ADD COLUMN IF NOT EXISTS "checkout_ref" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN IF NOT EXISTS "customer_ref" text;
