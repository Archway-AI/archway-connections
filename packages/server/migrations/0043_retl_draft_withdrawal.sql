-- A withdrawal records the author's decision time and resource version.
-- Only approval and rejection have a second person's reviewer hash.
ALTER TABLE retl_sync_drafts
  DROP CONSTRAINT retl_sync_drafts_status_check,
  DROP CONSTRAINT retl_sync_drafts_check2,
  ADD CONSTRAINT retl_sync_drafts_status_check
    CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  ADD CONSTRAINT retl_sync_drafts_reviewer_check
    CHECK ((status IN ('pending', 'withdrawn')) = (reviewer_hash IS NULL));
