ALTER TABLE retl_sync_drafts
  ADD COLUMN mapping_field text,
  ADD COLUMN before_column text,
  ADD COLUMN proposed_column text,
  DROP CONSTRAINT retl_sync_drafts_check,
  ADD CONSTRAINT retl_sync_drafts_change CHECK (
    CASE WHEN mapping_field IS NULL THEN
      before_column IS NULL AND proposed_column IS NULL
      AND before_schedule_minutes IS DISTINCT FROM proposed_schedule_minutes
    ELSE
      before_schedule_minutes IS NULL AND proposed_schedule_minutes IS NULL
      AND mapping_field IN ('first_name', 'last_name', 'city', 'region', 'postal_code', 'country')
      AND before_column IS DISTINCT FROM proposed_column
      AND (before_column IS NULL OR (before_column ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'
        AND lower(before_column) NOT IN ('__proto__', 'constructor', 'prototype')))
      AND (proposed_column IS NULL OR (proposed_column ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'
        AND lower(proposed_column) NOT IN ('__proto__', 'constructor', 'prototype')))
    END
  );
