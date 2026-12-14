CREATE TABLE "destination_runtime" (
	"destination_id" uuid PRIMARY KEY NOT NULL,
	"breaker_state" text DEFAULT 'closed' NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"open_count" integer DEFAULT 0 NOT NULL,
	"open_until" timestamp with time zone,
	"probe_until" timestamp with time zone,
	"paused_until" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "deliveries_due_ix";--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "ordering_key" text;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "seq" bigint NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "deliveries_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "destinations" ADD COLUMN "max_concurrency" integer;--> statement-breakpoint
ALTER TABLE "destinations" ADD COLUMN "requests_per_second" double precision;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "person_keys" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "destination_runtime" ADD CONSTRAINT "destination_runtime_destination_id_destinations_id_fk" FOREIGN KEY ("destination_id") REFERENCES "public"."destinations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deliveries_claim_ix" ON "deliveries" USING btree ("destination_id","next_attempt_at","id") WHERE status in ('pending', 'in_flight');--> statement-breakpoint
CREATE INDEX "deliveries_inflight_ix" ON "deliveries" USING btree ("destination_id") WHERE status = 'in_flight';--> statement-breakpoint
CREATE INDEX "deliveries_dead_ix" ON "deliveries" USING btree ("destination_id") WHERE status = 'dead';--> statement-breakpoint
CREATE INDEX "deliveries_order_ix" ON "deliveries" USING btree ("destination_id","ordering_key","seq") WHERE ordering_key is not null and status in ('pending', 'in_flight');--> statement-breakpoint
CREATE INDEX "events_person_keys_gin" ON "events" USING gin ("person_keys");