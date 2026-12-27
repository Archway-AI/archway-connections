// Postgres 18 DDL split cleanly between:
//   - PRIVACY_TOMBSTONES_SQL: 2 always-on privacy tables required in every Connections installation (even with CDP off)
//   - CDP_OPTIONAL_SQL:       20 optional CDP, Unified JourneyEngine, and Signed-Token In-App / Bell Inbox tables (opt-in via CONNECTIONS_CDP_ENABLED)
//   - CDP_JOURNEYS_INAPP_SQL: combined 22-table DDL preserved for standalone `@archwayai/connections-cdp` consumers

export const PRIVACY_TOMBSTONES_SQL = `
CREATE TABLE IF NOT EXISTS privacy_erasure_tombstones (
  workspace_id    UUID NOT NULL,
  person_key_hash TEXT NOT NULL,
  erased_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  request_id      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, person_key_hash)
);

CREATE TABLE IF NOT EXISTS privacy_erasure_pending_sinks (
  workspace_id      UUID NOT NULL,
  key_hash          TEXT NOT NULL,
  encrypted_payload TEXT NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, key_hash)
);
`;

export const CDP_BASE_SQL = `
CREATE TABLE IF NOT EXISTS cdp_profiles (
  workspace_id    UUID NOT NULL,
  profile_id      UUID NOT NULL,
  collection      TEXT NOT NULL DEFAULT 'users',
  attributes      JSONB NOT NULL DEFAULT '{}'::jsonb,
  traits_cache    JSONB NOT NULL DEFAULT '{}'::jsonb,
  audiences_cache JSONB NOT NULL DEFAULT '{}'::jsonb,
  suppressed_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, profile_id)
);

CREATE TABLE IF NOT EXISTS cdp_identities (
  workspace_id    UUID NOT NULL,
  id_type         TEXT NOT NULL CHECK (id_type IN ('customer_id', 'email_hash', 'phone_hash', 'instance_id', 'external_id')),
  id_value_norm   TEXT NOT NULL,
  profile_id      UUID NOT NULL,
  priority        SMALLINT NOT NULL,
  first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id_type, id_value_norm)
);

CREATE COLLATION IF NOT EXISTS public.archway_ci (
  provider = icu,
  locale = 'und-u-ks-level2',
  deterministic = false
);

CREATE INDEX IF NOT EXISTS cdp_identities_profile_ix
  ON cdp_identities (workspace_id, profile_id);

CREATE INDEX IF NOT EXISTS cdp_identities_lower_uuid_ix
  ON cdp_identities (workspace_id, id_type, id_value_norm COLLATE public.archway_ci)
  WHERE id_type IN ('customer_id', 'external_id');

CREATE TABLE IF NOT EXISTS cdp_profile_merges (
  merge_id        UUID PRIMARY KEY,
  workspace_id    UUID NOT NULL,
  from_profile_id UUID NOT NULL,
  to_profile_id   UUID NOT NULL,
  reason          TEXT NOT NULL CHECK (reason IN ('anon_to_known', 'governed_manual_merge', 'priority_demotion')),
  base_receipt_id TEXT,
  merged_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cdp_channel_endpoints (
  workspace_id     UUID NOT NULL,
  endpoint_id      UUID NOT NULL,
  profile_id       UUID NOT NULL,
  channel          TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'push_apns', 'push_fcm', 'push_web', 'in_app_web', 'in_app_mobile')),
  address_or_token TEXT NOT NULL,
  address_hash     TEXT NOT NULL,
  platform         TEXT,
  app_version      TEXT,
  locale           TEXT,
  timezone         TEXT,
  os_permission    TEXT CHECK (os_permission IS NULL OR os_permission IN ('granted', 'denied', 'provisional', 'not_determined')),
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'bounced', 'unregistered', 'revoked', 'suppressed')),
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, endpoint_id),
  UNIQUE (workspace_id, channel, address_hash)
);

CREATE INDEX IF NOT EXISTS cdp_channel_endpoints_profile_ix
  ON cdp_channel_endpoints (workspace_id, profile_id, channel);

CREATE TABLE IF NOT EXISTS cdp_consent_ledger (
  consent_id      UUID PRIMARY KEY,
  workspace_id    UUID NOT NULL,
  profile_id      UUID NOT NULL,
  endpoint_id     UUID,
  channel         TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'push', 'in_app', 'ads', 'analytics')),
  purpose         TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('subscribed', 'not_subscribed', 'unsubscribed', 'suppressed', 'pending_double_opt_in')),
  source          TEXT NOT NULL,
  evidence        JSONB NOT NULL DEFAULT '{}'::jsonb,
  effective_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cdp_consent_ledger_profile_ix
  ON cdp_consent_ledger (workspace_id, profile_id, channel, purpose, effective_at DESC);

CREATE TABLE IF NOT EXISTS cdp_audiences (
  workspace_id     UUID NOT NULL,
  audience_id      UUID NOT NULL,
  name             TEXT NOT NULL,
  portability_tier TEXT NOT NULL CHECK (portability_tier IN ('shopify_core', 'archway_cdp')),
  ir_json          JSONB NOT NULL,
  priority_list_id UUID,
  priority_rank    INTEGER,
  holdout_pct      SMALLINT NOT NULL DEFAULT 0 CHECK (holdout_pct >= 0 AND holdout_pct <= 50),
  holdout_salt     TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, audience_id),
  UNIQUE (workspace_id, name)
);

CREATE TABLE IF NOT EXISTS cdp_holdout_logs (
  workspace_id    UUID NOT NULL,
  audience_id     UUID NOT NULL,
  profile_id      UUID NOT NULL,
  arm             TEXT NOT NULL CHECK (arm IN ('treatment', 'holdout')),
  bucket          INTEGER NOT NULL CHECK (bucket >= 0 AND bucket < 10000),
  assigned_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, audience_id, profile_id)
);

CREATE TABLE IF NOT EXISTS journeys (
  workspace_id      UUID NOT NULL,
  journey_id        UUID NOT NULL,
  name              TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  active_version_id UUID,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, journey_id),
  UNIQUE (workspace_id, name)
);

CREATE TABLE IF NOT EXISTS journey_versions (
  workspace_id   UUID NOT NULL,
  version_id     UUID NOT NULL,
  journey_id     UUID NOT NULL,
  version_num    INTEGER NOT NULL,
  graph_json     JSONB NOT NULL,
  exit_rules     JSONB NOT NULL DEFAULT '[]'::jsonb,
  actor_kind     TEXT NOT NULL DEFAULT 'person',
  actor_id       TEXT,
  published_at   TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, version_id),
  UNIQUE (workspace_id, journey_id, version_num)
);

CREATE TABLE IF NOT EXISTS journey_node_status (
  workspace_id UUID NOT NULL,
  journey_id   UUID NOT NULL,
  node_id      TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('draft', 'live', 'manual', 'disabled')),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, journey_id, node_id)
);

CREATE TABLE IF NOT EXISTS journey_runs (
  workspace_id           UUID NOT NULL,
  run_id                 UUID NOT NULL,
  journey_id             UUID NOT NULL,
  journey_version_id     UUID NOT NULL,
  profile_id             UUID NOT NULL,
  correlation_key        TEXT NOT NULL DEFAULT '',
  entry_seq              INTEGER NOT NULL DEFAULT 1,
  trigger_event_id       TEXT,
  trigger_payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
  current_node_id        TEXT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN (
    'running', 'waiting_time', 'waiting_event', 'waiting_delivery', 'awaiting_review', 'exited', 'completed', 'failed'
  )),
  next_wake_at           TIMESTAMPTZ,
  waiting_for_event      TEXT,
  waiting_for_delivery_id TEXT,
  timeout_at             TIMESTAMPTZ,
  context_vars           JSONB NOT NULL DEFAULT '{}'::jsonb,
  lease_owner            TEXT,
  lease_expires_at       TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, run_id),
  UNIQUE (workspace_id, journey_id, profile_id, correlation_key, entry_seq)
);

CREATE INDEX IF NOT EXISTS journey_runs_wake_ix
  ON journey_runs (status, next_wake_at)
  WHERE status IN ('waiting_time', 'waiting_event', 'waiting_delivery');

CREATE INDEX IF NOT EXISTS journey_runs_profile_active_ix
  ON journey_runs (workspace_id, profile_id)
  WHERE status IN ('running', 'waiting_time', 'waiting_event', 'waiting_delivery', 'awaiting_review');

CREATE INDEX IF NOT EXISTS journey_runs_workspace_profile_ix
  ON journey_runs (workspace_id, profile_id);

CREATE TABLE IF NOT EXISTS journey_exit_subscriptions (
  workspace_id UUID NOT NULL,
  run_id       UUID NOT NULL,
  profile_id   UUID NOT NULL,
  event_name   TEXT NOT NULL,
  correlation_key TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, run_id, event_name)
);

CREATE INDEX IF NOT EXISTS journey_exit_sub_lookup_ix
  ON journey_exit_subscriptions (workspace_id, profile_id, event_name);

CREATE TABLE IF NOT EXISTS journey_run_steps (
  step_log_id  BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL,
  run_id       UUID NOT NULL,
  node_id      TEXT NOT NULL,
  outcome      TEXT NOT NULL,
  detail       JSONB NOT NULL DEFAULT '{}'::jsonb,
  executed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS journey_run_steps_workspace_run_split_ix
  ON journey_run_steps (workspace_id, run_id)
  WHERE outcome = 'random_split';

CREATE TABLE IF NOT EXISTS in_app_campaigns (
  workspace_id           UUID NOT NULL,
  campaign_id            UUID NOT NULL,
  name                   TEXT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN ('draft', 'live', 'paused', 'archived')),
  priority               INTEGER NOT NULL DEFAULT 100,
  allow_anonymous        BOOLEAN NOT NULL DEFAULT false,
  required_audience_ids  JSONB NOT NULL DEFAULT '[]'::jsonb,
  excluded_audience_ids  JSONB NOT NULL DEFAULT '[]'::jsonb,
  trigger_rule           JSONB NOT NULL,
  elements_json          JSONB NOT NULL,
  min_trigger_interval_sec INTEGER NOT NULL DEFAULT 86400,
  max_impressions        INTEGER NOT NULL DEFAULT 3,
  starts_at              TIMESTAMPTZ,
  ends_at                TIMESTAMPTZ,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, campaign_id)
);

CREATE TABLE IF NOT EXISTS in_app_messages (
  workspace_id    UUID NOT NULL,
  message_id      UUID NOT NULL,
  profile_id      UUID NOT NULL,
  feed_id         TEXT NOT NULL DEFAULT 'default',
  source_module   TEXT NOT NULL,
  campaign_id     UUID,
  journey_run_id  UUID,
  payload_json    JSONB NOT NULL,
  action_url      TEXT,
  priority        INTEGER NOT NULL DEFAULT 100,
  delivery_status TEXT NOT NULL DEFAULT 'delivered' CHECK (delivery_status IN ('queued', 'delivered', 'retracted', 'expired')),
  expires_at      TIMESTAMPTZ,
  seen_at         TIMESTAMPTZ,
  read_at         TIMESTAMPTZ,
  interacted_at   TIMESTAMPTZ,
  archived_at     TIMESTAMPTZ,
  retracted_at    TIMESTAMPTZ,
  retract_reason  TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, message_id)
);

CREATE INDEX IF NOT EXISTS in_app_messages_inbox_ix
  ON in_app_messages (workspace_id, profile_id, feed_id, created_at DESC)
  WHERE retracted_at IS NULL AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS in_app_messages_journey_ix
  ON in_app_messages (workspace_id, journey_run_id)
  WHERE journey_run_id IS NOT NULL AND retracted_at IS NULL;

CREATE TABLE IF NOT EXISTS cdp_events (
  workspace_id UUID NOT NULL,
  event_id     TEXT NOT NULL,
  profile_id   UUID NOT NULL,
  event_name   TEXT NOT NULL,
  effective_at TIMESTAMPTZ NOT NULL,
  properties   JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, event_id)
);

CREATE INDEX IF NOT EXISTS cdp_events_profile_name_time_ix
  ON cdp_events (workspace_id, profile_id, event_name, effective_at DESC);

CREATE TABLE IF NOT EXISTS commerce_orders (
  workspace_id UUID NOT NULL,
  order_id     TEXT NOT NULL,
  profile_id   UUID NOT NULL,
  total_minor  BIGINT NOT NULL DEFAULT 0,
  currency     TEXT NOT NULL DEFAULT 'USD',
  status       TEXT NOT NULL DEFAULT 'paid',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, order_id)
);

CREATE INDEX IF NOT EXISTS commerce_orders_profile_ix
  ON commerce_orders (workspace_id, profile_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cdp_cohort_outbox (
  workspace_id UUID NOT NULL,
  event_id     TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  PRIMARY KEY (workspace_id, event_id)
);

CREATE INDEX IF NOT EXISTS cdp_cohort_outbox_pending_ix
  ON cdp_cohort_outbox (workspace_id, created_at ASC)
  WHERE delivered_at IS NULL;
`;

export const CDP_LISTS_SQL = `
CREATE TABLE IF NOT EXISTS cdp_lists (
  workspace_id UUID NOT NULL,
  list_id      UUID NOT NULL DEFAULT uuidv7(),
  name         TEXT NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 200),
  description  TEXT CHECK (length(description) BETWEEN 1 AND 1000),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, list_id),
  UNIQUE (workspace_id, name)
);

CREATE TABLE IF NOT EXISTS cdp_list_memberships (
  workspace_id UUID NOT NULL,
  list_id      UUID NOT NULL,
  profile_id   UUID NOT NULL,
  linked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, list_id, profile_id),
  FOREIGN KEY (workspace_id, list_id) REFERENCES cdp_lists (workspace_id, list_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, profile_id) REFERENCES cdp_profiles (workspace_id, profile_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS cdp_list_memberships_profile_ix
  ON cdp_list_memberships (workspace_id, profile_id);
`;

export const CDP_OPTIONAL_SQL = `${CDP_BASE_SQL}\n${CDP_LISTS_SQL}`;
export const CDP_JOURNEYS_INAPP_SQL = `${PRIVACY_TOMBSTONES_SQL}\n${CDP_OPTIONAL_SQL}`;

// Persisted workspace schema validation shares the public CDP schema entrypoint.
export * from "./data-graph.ts";
