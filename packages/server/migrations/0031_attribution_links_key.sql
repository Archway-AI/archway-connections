-- The links of attribution by the key that they lead to: from a visitor or a person to the orders and checkouts that a message named together with one (order-attribution.ts).
-- Equality on text is leakproof, so the index is used under FORCE ROW LEVEL SECURITY too.
-- Operations notes:
--   1. All waiting migrations run in one transaction, which keeps every lock until its end. CREATE INDEX takes a SHARE lock on attribution_links, and an earlier migration of the same
--      start can already lock this table and others against reads and writes. With writers running, requests wait until the end, and one of them can end with a deadlock.
--   2. So build the index before the migrations, or stop the API and every worker while they run. To build it before, run, outside a transaction:
--        CREATE INDEX CONCURRENTLY attribution_links_key_ix ON attribution_links USING btree (workspace_id, key_hash);
--      and check that it is valid: SELECT indisvalid FROM pg_index WHERE indexrelid = 'attribution_links_key_ix'::regclass. The statement below accepts any index of this name, also one that is not valid.
--   3. Without the index the code gives the same results and reads the whole table.
CREATE INDEX IF NOT EXISTS "attribution_links_key_ix" ON "attribution_links" USING btree ("workspace_id", "key_hash");
