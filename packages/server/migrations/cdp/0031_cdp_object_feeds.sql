-- Store bounded, named feed definitions on the object type, under its workspace policy.
-- Removing a person's last record must never turn a linked type into a public feed.
ALTER TABLE cdp_custom_object_types
  ADD COLUMN IF NOT EXISTS feed_definitions jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(feed_definitions) = 'object'),
  ADD COLUMN IF NOT EXISTS has_profile_link boolean NOT NULL DEFAULT false;

UPDATE cdp_custom_object_types t
SET has_profile_link = true
WHERE NOT t.has_profile_link AND EXISTS (
  SELECT 1 FROM cdp_custom_object_records r
  WHERE r.workspace_id = t.workspace_id AND r.object_type_id = t.object_type_id AND r.profile_id IS NOT NULL
);
