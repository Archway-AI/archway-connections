-- CDP parity with archway-campaigns. Applied by runCdpMigrations after 0014_cdp_lists.sql.
-- 0018 is left free for the core PG18 RLS migration.
-- Each section belongs to one workstream. Keep DDL idempotent (IF NOT EXISTS / DROP ... IF EXISTS).

-- ===== Section: consent, endpoints and profiles =====
-- (no DDL yet)



-- ===== Section: catalog and custom objects =====
-- (no DDL yet)



-- ===== Section: journey runtime =====
-- (no DDL yet)



-- ===== End =====
SELECT 1;
