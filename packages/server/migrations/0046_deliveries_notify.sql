CREATE OR REPLACE FUNCTION archway_notify_deliveries_enqueued() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('archway_connections_deliveries', '');
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS trg_deliveries_notify_enqueued ON deliveries;
--> statement-breakpoint
CREATE TRIGGER trg_deliveries_notify_enqueued
  AFTER INSERT ON deliveries
  FOR EACH STATEMENT
  EXECUTE FUNCTION archway_notify_deliveries_enqueued();
