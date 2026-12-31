import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runPgDumpSchema } from "../../../scripts/db-schema.mjs";
import { createTestDb } from "./helpers.ts";

const SCHEMA_SQL_URL = new URL("../db/schema.sql", import.meta.url);

describe("PostgreSQL 18 schema snapshot & table comments", () => {
  it("documents every public table with COMMENT ON TABLE and keeps packages/server/db/schema.sql drift-free", async (ctx) => {
    const t = await createTestDb({ cdpEnabled: true });
    ctx.after(() => t.drop());

    const { rows } = await t.pool.query<{ tablename: string; description: string | null }>(`
      SELECT
        c.relname AS tablename,
        pg_catalog.obj_description(c.oid, 'pg_class') AS description
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
      ORDER BY c.relname
    `);

    assert.ok(rows.length >= 68, `expected at least 68 public tables, found ${rows.length}`);
    const undocumented = rows
      .filter((r) => !r.description || r.description.trim().length < 10)
      .map((r) => r.tablename);
    assert.deepEqual(undocumented, [], `tables missing COMMENT ON TABLE: ${undocumented.join(", ")}`);

    const committed = readFileSync(SCHEMA_SQL_URL, "utf8").replace(/\r\n/g, "\n");
    const actual = runPgDumpSchema(t.url);
    if (committed !== actual) {
      const a = committed.split("\n");
      const b = actual.split("\n");
      let firstDiff = "length mismatch";
      for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
        if (a[i] !== b[i]) {
          firstDiff = `line ${i + 1}:\n  expected: ${JSON.stringify(a[i])}\n  actual:   ${JSON.stringify(b[i])}`;
          break;
        }
      }
      assert.fail(
        `packages/server/db/schema.sql drifted from fresh PostgreSQL 18 migrations. Run \`pnpm db:schema:dump\` to update.\nFirst difference at ${firstDiff}`,
      );
    }
  });
});
