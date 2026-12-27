// `pnpm sink:backfill -- --from 2026-12-01 --to 2026-12-07 --workspace <id or slug> --batch 1000`
// Copies post-consent events from Postgres to ClickHouse. Safe to run again over any range. Needs DATABASE_URL and CLICKHOUSE_URL (and CLICKHOUSE_USER, CLICKHOUSE_PASSWORD).
import { applySchema } from "@archwayai/connections-destinations";
import { createDb } from "../db/client.ts";
import { backfillEvents } from "./backfill.ts";
import { clickHouseFromEnv, parseBackfillArgs, parseDate, parsePositive, resolveWorkspace } from "./env.ts";

const args = parseBackfillArgs(process.argv.slice(2));
const ch = clickHouseFromEnv();
const { db, pool } = createDb(process.env.DATABASE_URL!, { max: 2 });
try {
  const result = await backfillEvents(db, ch, {
    from: parseDate("from", args.from), to: parseDate("to", args.to), workspaceId: await resolveWorkspace(db, args.workspace), batchSize: parsePositive("batch", args.batch),
    estimate: args.estimate, resendConfirmed: args["resend-confirmed"], maxRows: parsePositive("max-rows", args["max-rows"]), resume: args.resume,
    prepareSink: async () => { await applySchema(ch); },
    log: (line) => process.stdout.write(JSON.stringify(line) + "\n"),
  });
  process.stdout.write(JSON.stringify({ msg: result.status === "complete" ? "backfill done" : "backfill " + result.status, ...result }) + "\n");
} finally {
  await pool.end();
}
