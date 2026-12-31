import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import type pg from "pg";
import type { DbTx } from "../src/db/client.ts";

const legacyQuery = `
WITH definitions AS (
  SELECT 'routine' AS kind, p.oid::regprocedure::text AS object_name,
         CASE WHEN p.prokind IN ('f','p') THEN pg_get_functiondef(p.oid) END AS body
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname NOT IN ('pg_catalog','information_schema')
  UNION ALL
  SELECT 'policy', polrelid::regclass::text || '.' || polname,
         concat_ws(' ', pg_get_expr(polqual,polrelid), pg_get_expr(polwithcheck,polrelid))
    FROM pg_policy
  UNION ALL
  SELECT 'view', c.oid::regclass::text, pg_get_viewdef(c.oid,true)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('v','m') AND n.nspname NOT IN ('pg_catalog','information_schema')
)
SELECT kind, object_name FROM definitions
 WHERE body ~* '(archway[.](workspace_id|system_scope)|app[.](current_org_id|current_user_id|tenant_id|current_tenant_id|worker_bypass))'
 ORDER BY 1,2
  `;

export async function assertNoLegacy(client: pg.Pool | pg.PoolClient) {
  const result = await client.query(legacyQuery);
  assert.deepEqual(result.rows, []);
}

export async function assertNoLegacyInTx(tx: DbTx) {
  const result = await tx.execute(sql.raw(legacyQuery));
  assert.deepEqual(result.rows, []);
}
