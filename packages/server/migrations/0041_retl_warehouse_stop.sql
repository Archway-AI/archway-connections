ALTER TABLE retl_sync_runs ADD COLUMN warehouse_stop text
  CONSTRAINT retl_sync_runs_warehouse_stop_check CHECK (
    warehouse_stop IS NULL OR (status = 'cancelled' AND warehouse_stop IN ('stopped', 'finished'))
  );
