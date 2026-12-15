-- Contracts are available on routing-only installs. The optional CDP migration runs separately.
CREATE TABLE tracking_plans (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft','active','disabled')),
  enforcement_mode text NOT NULL CHECK (enforcement_mode IN ('observe','quarantine','drop')),
  rules_json jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, name)
);
--> statement-breakpoint
CREATE UNIQUE INDEX tracking_plans_active_ix ON tracking_plans (workspace_id) WHERE status = 'active';
--> statement-breakpoint
CREATE TABLE tracking_plan_violations (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_id uuid NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES tracking_plans(id) ON DELETE CASCADE,
  event_id text NOT NULL,
  event_name text NOT NULL,
  rule_code text NOT NULL,
  action_taken text NOT NULL,
  sample_path text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX tracking_plan_violations_recent_ix ON tracking_plan_violations (workspace_id, occurred_at DESC);
--> statement-breakpoint
CREATE INDEX tracking_plan_violations_prune_ix ON tracking_plan_violations (occurred_at);
--> statement-breakpoint
CREATE TABLE tracking_plan_windows (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_id uuid NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  event_name text NOT NULL,
  minute timestamptz NOT NULL,
  count integer NOT NULL,
  PRIMARY KEY (workspace_id, source_id, event_name, minute)
);
--> statement-breakpoint
CREATE INDEX tracking_plan_windows_prune_ix ON tracking_plan_windows (minute);
