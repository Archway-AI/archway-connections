-- PostgreSQL 18 tenant isolation hardening — Step 2:
-- Enforce FORCE ROW LEVEL SECURITY across all core and optional CDP tables
-- (including table-owner connections) now that every runtime route, worker,
-- CLI, and backup path establishes explicit transaction-local RLS scope.
--
-- Idempotent: safe to re-apply on core-only installs, core+CDP installs,
-- and followed by later `runCdpMigrations()` upgrades (which also invokes
-- `public.archway_force_workspace_rls()` when `workspaces` is forced).
SELECT public.archway_apply_workspace_rls();
--> statement-breakpoint
SELECT public.archway_force_workspace_rls();
