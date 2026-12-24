-- Workspace frequency cap policies and the per-profile send ledger the journey worker checks before each send.
-- Also indexes the Stripe checkout lookup by payment intent that connector reconciliation runs on every purchase.
-- Operations notes:
--   1. CREATE INDEX inside a transactional migration acquires a SHARE lock on public.events; on large production
--      tables, pre-create events_stripe_checkout_pi_idx CONCURRENTLY before running migrations.
--   2. Core migrations run before the optional CDP tables exist, so the CDP tables are created only when
--      public.cdp_profiles exists. runCdpMigrations applies this file again after it creates the CDP tables.
CREATE INDEX IF NOT EXISTS events_stripe_checkout_pi_idx
  ON public.events (workspace_id, source_id, (payload -> 'properties' ->> 'payment_intent_id'))
  WHERE event_name = 'stripe_checkout_completed';
--> statement-breakpoint
DO $$
DECLARE
  tbl text;
BEGIN
  IF to_regclass('public.cdp_profiles') IS NOT NULL THEN
    CREATE TABLE IF NOT EXISTS public.cdp_frequency_cap_policies (
      workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
      policy_json jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    -- Erasing a profile deletes its cdp_profiles row, and the foreign key deletes its send ledger with it.
    CREATE TABLE IF NOT EXISTS public.cdp_frequency_sends (
      workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
      profile_id uuid NOT NULL,
      channel text NOT NULL CHECK (channel IN ('email', 'sms', 'push', 'in_app')),
      transactional boolean NOT NULL DEFAULT false,
      journey_run_id uuid,
      node_id text,
      idempotency_key text NOT NULL,
      sent_at timestamptz NOT NULL,
      PRIMARY KEY (workspace_id, idempotency_key),
      FOREIGN KEY (workspace_id, profile_id) REFERENCES public.cdp_profiles(workspace_id, profile_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS cdp_frequency_sends_profile_sent_ix
      ON public.cdp_frequency_sends (workspace_id, profile_id, sent_at DESC);

    FOREACH tbl IN ARRAY ARRAY['cdp_frequency_cap_policies', 'cdp_frequency_sends'] LOOP
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS archway_workspace_isolation ON public.%I', tbl);
      EXECUTE format(
        'CREATE POLICY archway_workspace_isolation ON public.%I FOR ALL '
        || 'USING (workspace_id::text = current_setting(''archway.workspace_id'', true) OR current_setting(''archway.system_scope'', true) = ''1'') '
        || 'WITH CHECK (workspace_id::text = current_setting(''archway.workspace_id'', true) OR current_setting(''archway.system_scope'', true) = ''1'')',
        tbl
      );
      IF EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'workspaces' AND c.relforcerowsecurity
      ) THEN
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
      END IF;
    END LOOP;
  END IF;
END
$$;
