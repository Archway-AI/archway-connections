// `pnpm sink:backfill -- --from 2026-12-01 --to 2026-12-07 --workspace <id or slug> --batch 1000`
// Copies post-consent events from Postgres to ClickHouse. Safe to run again over any range. Needs DATABASE_URL and CLICKHOUSE_URL (and CLICKHOUSE_USER, CLICKHOUSE_PASSWORD).
import { applySchema } from "@archwayai/connections-destinations";
import { createDb } from "../db/client.ts";
import { backfillEvents } from "./backfill.ts";
import { clickHouseFromEnv, parseDate, parsePositive, parseSinkArgs, resolveWorkspace } from "./env.ts";

const args = parseSinkArgs(process.argv.slice(2));
const ch = clickHouseFromEnv();
const { db, pool } = createDb(process.env.DATABASE_URL!, { max: 2 });
try {
  await applySchema(ch);
  const result = await backfillEvents(db, ch, {
    from: parseDate("from", args.from), to: parseDate("to", args.to), workspaceId: await resolveWorkspace(db, args.workspace), batchSize: parsePositive("batch", args.batch),
    log: (line) => process.stdout.write(JSON.stringify(line) + "\n"),
  });
  process.stdout.write(JSON.stringify({ msg: "backfill done", ...result }) + "\n");
} finally {
  await pool.end();
}
