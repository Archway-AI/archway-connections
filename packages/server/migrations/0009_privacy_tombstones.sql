-- Required always-on privacy state present in every Connections installation (whether optional CDP is enabled or not).
-- Blocks resurrection of erased identities across ingest/backfills and preserves crash-safe pending external sink deletions.
CREATE TABLE IF NOT EXISTS privacy_erasure_tombstones (
  workspace_id    UUID NOT NULL,
  person_key_hash TEXT NOT NULL,
  erased_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  request_id      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, person_key_hash)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS privacy_erasure_pending_sinks (
  workspace_id      UUID NOT NULL,
  key_hash          TEXT NOT NULL,
  encrypted_payload TEXT NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, key_hash)
);
