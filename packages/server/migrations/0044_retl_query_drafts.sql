-- Keep the three changes disjoint. An empty schedule value means manual runs
-- only on a schedule draft. No customer samples are retained with a review.
ALTER TABLE retl_sync_drafts
  ADD COLUMN before_query_sql text,
  ADD COLUMN proposed_query_sql text,
  ADD COLUMN query_digest text,
  ADD COLUMN query_rows integer,
  ADD COLUMN query_changed integer,
  ADD COLUMN query_held integer,
  DROP CONSTRAINT retl_sync_drafts_change,
  ADD CONSTRAINT retl_sync_drafts_change CHECK (
    CASE WHEN num_nonnulls(before_query_sql, proposed_query_sql, query_digest, query_rows, query_changed, query_held) > 0 THEN
      num_nulls(before_query_sql, proposed_query_sql, query_digest, query_rows, query_changed, query_held) = 0
      AND num_nonnulls(before_schedule_minutes, proposed_schedule_minutes, mapping_field, before_column, proposed_column) = 0
      AND before_query_sql <> proposed_query_sql
      AND length(before_query_sql) BETWEEN 1 AND 16384 AND before_query_sql ~ '[^[:space:]]'
      AND length(proposed_query_sql) BETWEEN 1 AND 16384 AND proposed_query_sql ~ '[^[:space:]]'
      AND query_digest ~ '^[0-9a-f]{64}$' AND query_rows BETWEEN 1 AND 10000
      AND query_changed BETWEEN 0 AND query_rows AND query_held BETWEEN 0 AND query_rows
    WHEN mapping_field IS NULL THEN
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
